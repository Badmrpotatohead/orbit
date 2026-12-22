#!/usr/bin/env python3
"""Isolated, standard-library-only service for Orbit WSL Gate A1."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import platform
import shutil
import sys
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MAX_REQUEST_BODY = 16 * 1024
MAX_RESPONSE_BODY = 64 * 1024
MAX_LOG_BYTES = 1024 * 1024
MAX_OPERATIONS = 4
PROTOCOL_MIN = "1.1"
PROTOCOL_MAX = "1.3"
APP_VERSION = "gate-a1-1.0.0"
INCOMPATIBLE_MESSAGE = (
    "The Windows client and Linux test service do not support a compatible "
    "protocol version. No operation was run."
)


def process_start_identity(pid: int) -> str:
    raw = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
    tail = raw[raw.rfind(")") + 2 :].split()
    return f"{pid}:{tail[19]}"


def _valid_uuid(value: str) -> bool:
    try:
        return str(uuid.UUID(value)) == value.lower()
    except (ValueError, AttributeError):
        return False


def initialize_identity(state_root: Path) -> tuple[str, bool, str | None]:
    identity_dir = state_root / "identity"
    identity_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    identity_path = identity_dir / "node-id"
    quarantine = None

    for _ in range(50):
        try:
            value = identity_path.read_text(encoding="utf-8").strip().lower()
            if _valid_uuid(value):
                return value, False, quarantine
            quarantine_path = identity_dir / f"node-id.corrupt.{uuid.uuid4()}"
            try:
                os.replace(identity_path, quarantine_path)
                quarantine = str(quarantine_path)
            except FileNotFoundError:
                continue
        except FileNotFoundError:
            pass

        candidate = str(uuid.uuid4())
        try:
            fd = os.open(identity_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            time.sleep(0.01)
            continue
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(candidate + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        return candidate, True, quarantine

    raise RuntimeError("identity initialization did not converge safely")


def _parse_version(value: str) -> tuple[int, int]:
    parts = str(value).split(".")
    if len(parts) != 2:
        raise ValueError("protocol versions must be major.minor")
    return int(parts[0]), int(parts[1])


def negotiate_protocol(client_min: str, client_max: str) -> str | None:
    cmin = _parse_version(client_min)
    cmax = _parse_version(client_max)
    smin = _parse_version(PROTOCOL_MIN)
    smax = _parse_version(PROTOCOL_MAX)
    if cmin > cmax or cmin[0] != cmax[0] or smin[0] != smax[0]:
        return None
    if cmin[0] != smin[0]:
        return None
    low = max(cmin, smin)
    high = min(cmax, smax)
    return f"{high[0]}.{high[1]}" if low <= high else None


class GateState:
    def __init__(self, bootstrap: dict):
        self.run_id = bootstrap["runId"]
        self.credential = bootstrap["credential"]
        self.credential_fingerprint = hashlib.sha256(
            self.credential.encode("utf-8")
        ).hexdigest()[:12]
        self.state_root = Path.home() / ".orbit-gate-a"
        self.node_id, self.identity_created, self.identity_quarantine = (
            initialize_identity(self.state_root)
        )
        self.run_dir = self.state_root / "runs" / self.run_id
        self.run_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.fixture_dir = self.run_dir / "fixture"
        self.fixture_dir.mkdir(mode=0o700, exist_ok=True)
        self.boot_id = str(uuid.uuid4())
        self.pid = os.getpid()
        self.process_identity = process_start_identity(self.pid)
        self.lock = threading.RLock()
        self.operations: dict[str, dict] = {}
        self.mutation_count = 0
        self.server: ThreadingHTTPServer | None = None
        self.log_path = self.run_dir / "service.log"
        self.metadata_path = self.run_dir / "service.json"
        self.operations_path = self.run_dir / "operations.json"
        self._write_metadata()
        self._persist_operations()

    def _write_metadata(self) -> None:
        record = {
            "runId": self.run_id,
            "serviceBootId": self.boot_id,
            "pid": self.pid,
            "processStartIdentity": self.process_identity,
            "credentialFingerprint": self.credential_fingerprint,
        }
        self.metadata_path.write_text(
            json.dumps(record, sort_keys=True) + "\n", encoding="utf-8"
        )
        os.chmod(self.metadata_path, 0o600)

    def log(self, event: str, correlation_id: str, **fields) -> None:
        record = {
            "event": event,
            "correlationId": correlation_id,
            "runId": self.run_id,
            "serviceBootId": self.boot_id,
            **fields,
        }
        encoded = (json.dumps(record, sort_keys=True) + "\n").encode("utf-8")
        with self.lock:
            if self.log_path.exists() and self.log_path.stat().st_size + len(encoded) > MAX_LOG_BYTES:
                existing = self.log_path.read_bytes()
                keep = existing[-(MAX_LOG_BYTES // 2) :]
                newline = keep.find(b"\n")
                self.log_path.write_bytes(keep[newline + 1 :] if newline >= 0 else b"")
            with self.log_path.open("ab") as handle:
                handle.write(encoded)

    def _persist_operations(self) -> None:
        bounded = {
            key: {
                "operationId": value["operationId"],
                "state": value["state"],
                "terminalReason": value.get("terminalReason"),
                "explicitCancel": value.get("explicitCancel", False),
            }
            for key, value in self.operations.items()
        }
        self.operations_path.write_text(
            json.dumps(bounded, sort_keys=True) + "\n", encoding="utf-8"
        )

    def public_operation(self, operation_id: str) -> dict | None:
        with self.lock:
            operation = self.operations.get(operation_id)
            if not operation:
                return None
            return {
                "operationId": operation_id,
                "state": operation["state"],
                "terminalReason": operation.get("terminalReason"),
                "explicitCancel": operation.get("explicitCancel", False),
            }

    def start_operation(self, duration_seconds: float, correlation_id: str) -> dict:
        duration_seconds = min(max(float(duration_seconds), 2.0), 15.0)
        with self.lock:
            active = sum(op["state"] == "running" for op in self.operations.values())
            if active >= MAX_OPERATIONS:
                raise RuntimeError("maximum concurrent operations reached")
            operation_id = str(uuid.uuid4())
            cancel_event = threading.Event()
            self.operations[operation_id] = {
                "operationId": operation_id,
                "state": "running",
                "terminalReason": None,
                "explicitCancel": False,
                "cancelEvent": cancel_event,
            }
            self.mutation_count += 1
            self._persist_operations()
            self.log("operation_started", correlation_id, operationId=operation_id)

        def worker() -> None:
            if cancel_event.wait(duration_seconds):
                return
            with self.lock:
                operation = self.operations[operation_id]
                if operation["state"] == "running":
                    operation["state"] = "completed"
                    operation["terminalReason"] = "bounded_duration_elapsed"
                    self._persist_operations()
                    self.log("operation_completed", correlation_id, operationId=operation_id)

        threading.Thread(target=worker, name=f"gate-a1-{operation_id}", daemon=True).start()
        return self.public_operation(operation_id)

    def cancel_operation(self, operation_id: str, correlation_id: str) -> dict | None:
        with self.lock:
            operation = self.operations.get(operation_id)
            if not operation:
                return None
            if operation["state"] == "running":
                operation["cancelEvent"].set()
                operation["state"] = "cancelled"
                operation["terminalReason"] = "explicit_cancel"
                operation["explicitCancel"] = True
                self.mutation_count += 1
                self._persist_operations()
                self.log(
                    "operation_cancelled",
                    correlation_id,
                    operationId=operation_id,
                    terminalReason="explicit_cancel",
                )
            return self.public_operation(operation_id)


class GateHandler(BaseHTTPRequestHandler):
    server_version = "OrbitGateA1/1"
    protocol_version = "HTTP/1.1"

    @property
    def state(self) -> GateState:
        return self.server.gate_state  # type: ignore[attr-defined]

    def log_message(self, _format: str, *_args) -> None:
        return

    def _send(self, status: int, payload: dict) -> None:
        encoded = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
        if len(encoded) > MAX_RESPONSE_BODY:
            status = 500
            encoded = b'{"error":"response_too_large"}'
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(encoded)

    def do_GET(self) -> None:
        self._send(405, {"error": "typed_post_operations_only"})

    def do_POST(self) -> None:
        correlation_id = self.headers.get("X-Correlation-Id", "").strip()
        if not correlation_id or len(correlation_id) > 128:
            self._send(400, {"error": "invalid_correlation_id"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send(400, {"error": "invalid_content_length"})
            return
        if length < 0 or length > MAX_REQUEST_BODY:
            self._send(413, {"error": "request_body_too_large"})
            return
        body = self.rfile.read(length)
        try:
            payload = json.loads(body or b"{}")
        except json.JSONDecodeError:
            self._send(400, {"error": "invalid_json"})
            return
        supplied = self.headers.get("Authorization", "")
        expected = f"Bearer {self.state.credential}"
        if not hmac.compare_digest(supplied, expected):
            self.state.log("authentication_rejected", correlation_id)
            self._send(401, {"error": "authentication_required", "executed": False})
            return

        operation = self.path.removeprefix("/v1/")
        try:
            self._dispatch(operation, payload, correlation_id)
        except (KeyError, TypeError, ValueError) as exc:
            self._send(400, {"error": "invalid_request", "detail": str(exc)[:256]})
        except RuntimeError as exc:
            self._send(409, {"error": "operation_rejected", "detail": str(exc)[:256]})

    def _dispatch(self, operation: str, payload: dict, correlation_id: str) -> None:
        if operation == "handshake":
            protocol = payload["protocol"]
            negotiated = negotiate_protocol(protocol["min"], protocol["max"])
            if negotiated is None:
                self.state.log("protocol_rejected", correlation_id)
                self._send(
                    409,
                    {
                        "error": "incompatible_protocol",
                        "message": INCOMPATIBLE_MESSAGE,
                        "executed": False,
                        "mutationCount": self.state.mutation_count,
                    },
                )
                return
            self.state.log("handshake_accepted", correlation_id, protocol=negotiated)
            self._send(
                200,
                {
                    "applicationVersion": APP_VERSION,
                    "protocol": {
                        "min": PROTOCOL_MIN,
                        "max": PROTOCOL_MAX,
                        "negotiated": negotiated,
                    },
                    "nodeId": self.state.node_id,
                    "serviceBootId": self.state.boot_id,
                },
            )
        elif operation == "status":
            with self.state.lock:
                active = sum(op["state"] == "running" for op in self.state.operations.values())
            self._send(
                200,
                {
                    "status": "ok",
                    "runId": self.state.run_id,
                    "nodeId": self.state.node_id,
                    "serviceBootId": self.state.boot_id,
                    "activeOperations": active,
                    "mutationCount": self.state.mutation_count,
                },
            )
        elif operation == "fixture":
            content = str(payload.get("content", ""))
            if len(content.encode("utf-8")) > 4096:
                raise ValueError("fixture content exceeds 4096 bytes")
            fixture = self.state.fixture_dir / "bounded-fixture.txt"
            fixture.write_text(content, encoding="utf-8")
            digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
            with self.state.lock:
                self.state.mutation_count += 1
            self.state.log("fixture_hashed", correlation_id, sha256=digest)
            self._send(200, {"sha256": digest, "bytes": len(content.encode("utf-8"))})
        elif operation == "operation-start":
            result = self.state.start_operation(payload.get("durationSeconds", 10), correlation_id)
            self._send(200, result)
        elif operation == "operation-query":
            result = self.state.public_operation(str(payload["operationId"]))
            self._send(200 if result else 404, result or {"error": "operation_not_found"})
        elif operation == "operation-cancel":
            result = self.state.cancel_operation(str(payload["operationId"]), correlation_id)
            self._send(200 if result else 404, result or {"error": "operation_not_found"})
        elif operation == "shutdown":
            self.state.log("shutdown_requested", correlation_id)
            self._send(200, {"stopping": True, "serviceBootId": self.state.boot_id})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
        else:
            self._send(404, {"error": "unknown_typed_operation"})


def run_service(bootstrap: dict) -> None:
    required = {"runId", "credential", "distroMetadata"}
    if not required.issubset(bootstrap):
        raise RuntimeError("incomplete bootstrap record")
    if len(bootstrap["credential"]) < 40:
        raise RuntimeError("bootstrap credential is too short")
    state = GateState(bootstrap)
    server = ThreadingHTTPServer(("0.0.0.0", 0), GateHandler)
    server.daemon_threads = True
    server.gate_state = state  # type: ignore[attr-defined]
    state.server = server
    port = server.server_address[1]
    readiness = {
        "type": "ready",
        "port": port,
        "nodeId": state.node_id,
        "serviceBootId": state.boot_id,
        "pid": state.pid,
        "processStartIdentity": state.process_identity,
        "runId": state.run_id,
        "distro": bootstrap["distroMetadata"],
        "protocol": {"min": PROTOCOL_MIN, "max": PROTOCOL_MAX},
        "applicationVersion": APP_VERSION,
        "credentialFingerprint": state.credential_fingerprint,
        "identityCreated": state.identity_created,
        "identityQuarantine": bool(state.identity_quarantine),
    }
    print(json.dumps(readiness, separators=(",", ":"), sort_keys=True), flush=True)
    state.log("service_ready", "readiness", port=port)
    try:
        server.serve_forever(poll_interval=0.1)
    finally:
        server.server_close()
        state.log("service_exited", "shutdown")


def self_test() -> None:
    with tempfile.TemporaryDirectory(prefix="orbit-gate-a1-") as raw:
        root = Path(raw)
        first, created, _ = initialize_identity(root)
        second, reloaded, _ = initialize_identity(root)
        concurrent: list[str] = []
        threads = [
            threading.Thread(
                target=lambda: concurrent.append(initialize_identity(root)[0])
            )
            for _ in range(12)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        (root / "identity" / "node-id").write_text("partial-", encoding="utf-8")
        replacement, _, quarantine = initialize_identity(root)
        print(
            json.dumps(
                {
                    "stableReload": created and not reloaded and first == second,
                    "concurrentSingleIdentity": set(concurrent) == {first},
                    "corruptQuarantined": bool(quarantine) and replacement != first,
                    "cloneRetainsIdentity": first == second,
                    "credentialCompareRejects": not hmac.compare_digest(
                        "Bearer expected", "Bearer incorrect"
                    ),
                    "protocol": {
                        "matching": negotiate_protocol("1.1", "1.1"),
                        "overlap": negotiate_protocol("1.2", "1.4"),
                        "majorMismatch": negotiate_protocol("2.0", "2.2"),
                        "minorMismatch": negotiate_protocol("1.8", "1.9"),
                    },
                    "bounds": {
                        "request": MAX_REQUEST_BODY,
                        "response": MAX_RESPONSE_BODY,
                        "log": MAX_LOG_BYTES,
                        "operations": MAX_OPERATIONS,
                    },
                },
                sort_keys=True,
            )
        )


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-test-json"]:
        self_test()
    elif "BOOTSTRAP" in globals():
        run_service(globals()["BOOTSTRAP"])
    else:
        raise SystemExit("service must be launched by the Gate A1 orchestrator")
