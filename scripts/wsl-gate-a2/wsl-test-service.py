#!/usr/bin/env python3
"""Standard-library-only service for the disposable Orbit WSL Gate A2 distro."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import sys
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MAX_REQUEST_BODY = 16 * 1024
MAX_RESPONSE_BODY = 64 * 1024
MAX_LOG_BYTES = 1024 * 1024
MAX_OPERATIONS = 4
APP_VERSION = "gate-a2-1.0.0"


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def process_start_identity(pid: int) -> str:
    raw = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
    tail = raw[raw.rfind(")") + 2 :].split()
    return f"{pid}:{tail[19]}"


def distro_boot_marker() -> str:
    return process_start_identity(1)


def _valid_uuid(value: str) -> bool:
    try:
        return str(uuid.UUID(value)) == value.lower()
    except (ValueError, AttributeError):
        return False


def initialize_identity(state_root: Path) -> tuple[str, bool]:
    identity_dir = state_root / "identity"
    identity_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    identity_path = identity_dir / "node-id"
    for _ in range(50):
        try:
            value = identity_path.read_text(encoding="utf-8").strip().lower()
            if _valid_uuid(value):
                return value, False
            raise RuntimeError("Gate A2 identity is corrupt; refusing to replace it")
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
        return candidate, True
    raise RuntimeError("Gate A2 identity initialization did not converge")


def atomic_write_json(path: Path, record: dict) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.tmp.{os.getpid()}.{uuid.uuid4().hex}")
    encoded = (json.dumps(record, separators=(",", ":"), sort_keys=True) + "\n").encode()
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
        try:
            directory_fd = os.open(path.parent, os.O_RDONLY)
        except PermissionError:
            directory_fd = None
        if directory_fd is not None:
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
    finally:
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass


def recover_operation_record(
    record: dict, current_service_boot_id: str, current_distro_boot_marker: str
) -> dict:
    recovered = dict(record)
    if recovered.get("state") != "running":
        return recovered
    if recovered.get("distroBootMarker") != current_distro_boot_marker:
        recovered["state"] = "interrupted"
        recovered["terminalReason"] = "interrupted_wsl_restart"
    elif recovered.get("serviceBootId") != current_service_boot_id:
        recovered["state"] = "interrupted"
        recovered["terminalReason"] = "interrupted_service_restart"
    recovered["lastHeartbeatAt"] = utc_now()
    return recovered


class GateState:
    def __init__(self, bootstrap: dict):
        self.run_id = bootstrap["runId"]
        self.credential = bootstrap["credential"]
        self.credential_fingerprint = hashlib.sha256(
            self.credential.encode("utf-8")
        ).hexdigest()[:12]
        self.state_root = Path.home() / ".orbit-gate-a2"
        self.node_id, self.identity_created = initialize_identity(self.state_root)
        self.run_dir = self.state_root / "runs" / self.run_id
        self.run_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.operations_dir = self.run_dir / "operations"
        self.operations_dir.mkdir(mode=0o700, exist_ok=True)
        self.boot_id = str(uuid.uuid4())
        self.distro_marker = distro_boot_marker()
        if bootstrap["distroBootMarker"] != self.distro_marker:
            raise RuntimeError("bootstrap distro boot marker does not match this instance")
        self.pid = os.getpid()
        self.process_identity = process_start_identity(self.pid)
        self.lock = threading.RLock()
        self.operations: dict[str, dict] = {}
        self.cancel_events: dict[str, threading.Event] = {}
        self.server: ThreadingHTTPServer | None = None
        self.log_path = self.run_dir / "service.log"
        self.metadata_path = self.run_dir / "service.json"
        self.recovery_events: list[dict] = []
        self._load_and_recover_operations()
        self._write_metadata()

    def _operation_path(self, operation_id: str) -> Path:
        return self.operations_dir / f"{uuid.UUID(operation_id)}.json"

    def _write_metadata(self) -> None:
        atomic_write_json(
            self.metadata_path,
            {
                "runId": self.run_id,
                "serviceBootId": self.boot_id,
                "distroBootMarker": self.distro_marker,
                "pid": self.pid,
                "processStartIdentity": self.process_identity,
                "credentialFingerprint": self.credential_fingerprint,
            },
        )

    def _load_and_recover_operations(self) -> None:
        for path in sorted(self.operations_dir.glob("*.json")):
            try:
                record = json.loads(path.read_text(encoding="utf-8"))
                operation_id = str(uuid.UUID(record["operationId"]))
            except (OSError, ValueError, KeyError, json.JSONDecodeError):
                raise RuntimeError(f"invalid persisted operation record: {path.name}")
            recovered = recover_operation_record(
                record, self.boot_id, self.distro_marker
            )
            self.operations[operation_id] = recovered
            if recovered != record:
                atomic_write_json(path, recovered)
                self.recovery_events.append(
                    {
                        "operationId": operation_id,
                        "terminalReason": recovered["terminalReason"],
                    }
                )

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

    def _persist_operation(self, operation: dict) -> None:
        atomic_write_json(self._operation_path(operation["operationId"]), operation)

    def public_operation(self, operation_id: str) -> dict | None:
        with self.lock:
            operation = self.operations.get(operation_id)
            return dict(operation) if operation else None

    def start_operation(self, duration_seconds: float, correlation_id: str) -> dict:
        duration_seconds = min(max(float(duration_seconds), 5.0), 300.0)
        with self.lock:
            active = sum(op["state"] == "running" for op in self.operations.values())
            if active >= MAX_OPERATIONS:
                raise RuntimeError("maximum concurrent operations reached")
            operation_id = str(uuid.uuid4())
            now = utc_now()
            operation = {
                "operationId": operation_id,
                "state": "running",
                "serviceBootId": self.boot_id,
                "distroBootMarker": self.distro_marker,
                "startedAt": now,
                "lastHeartbeatAt": now,
                "terminalReason": None,
                "explicitCancel": False,
            }
            cancel_event = threading.Event()
            self.operations[operation_id] = operation
            self.cancel_events[operation_id] = cancel_event
            self._persist_operation(operation)
            self.log("operation_started", correlation_id, operationId=operation_id)

        def worker() -> None:
            deadline = time.monotonic() + duration_seconds
            while not cancel_event.wait(0.25):
                with self.lock:
                    current = self.operations[operation_id]
                    if current["state"] != "running":
                        return
                    if time.monotonic() >= deadline:
                        current["state"] = "completed"
                        current["terminalReason"] = "bounded_duration_elapsed"
                        current["lastHeartbeatAt"] = utc_now()
                        self._persist_operation(current)
                        self.log(
                            "operation_completed",
                            correlation_id,
                            operationId=operation_id,
                        )
                        return
                    current["lastHeartbeatAt"] = utc_now()
                    self._persist_operation(current)

        threading.Thread(
            target=worker, name=f"gate-a2-{operation_id}", daemon=True
        ).start()
        return self.public_operation(operation_id)

    def cancel_operation(self, operation_id: str, correlation_id: str) -> dict | None:
        with self.lock:
            operation = self.operations.get(operation_id)
            if not operation:
                return None
            if operation["state"] == "running":
                self.cancel_events[operation_id].set()
                operation["state"] = "cancelled"
                operation["terminalReason"] = "explicit_cancel"
                operation["explicitCancel"] = True
                operation["lastHeartbeatAt"] = utc_now()
                self._persist_operation(operation)
                self.log(
                    "operation_cancelled",
                    correlation_id,
                    operationId=operation_id,
                    terminalReason="explicit_cancel",
                )
            return dict(operation)


class GateHandler(BaseHTTPRequestHandler):
    server_version = "OrbitGateA2/1"
    protocol_version = "HTTP/1.1"

    @property
    def state(self) -> GateState:
        return self.server.gate_state  # type: ignore[attr-defined]

    def log_message(self, _format: str, *_args) -> None:
        return

    def _send(self, status: int, payload: dict) -> None:
        encoded = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode()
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
        try:
            payload = json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            self._send(400, {"error": "invalid_json"})
            return
        expected = f"Bearer {self.state.credential}"
        if not hmac.compare_digest(self.headers.get("Authorization", ""), expected):
            self.state.log("authentication_rejected", correlation_id)
            self._send(401, {"error": "authentication_required", "executed": False})
            return
        try:
            self._dispatch(self.path.removeprefix("/v1/"), payload, correlation_id)
        except (KeyError, TypeError, ValueError) as exc:
            self._send(400, {"error": "invalid_request", "detail": str(exc)[:256]})
        except RuntimeError as exc:
            self._send(409, {"error": "operation_rejected", "detail": str(exc)[:256]})

    def _dispatch(self, operation: str, payload: dict, correlation_id: str) -> None:
        if operation == "status":
            active = sum(
                item["state"] == "running" for item in self.state.operations.values()
            )
            self._send(
                200,
                {
                    "status": "ok",
                    "runId": self.state.run_id,
                    "nodeId": self.state.node_id,
                    "serviceBootId": self.state.boot_id,
                    "distroBootMarker": self.state.distro_marker,
                    "activeOperations": active,
                    "recoveryEvents": self.state.recovery_events,
                },
            )
        elif operation == "operation-start":
            self._send(
                200,
                self.state.start_operation(
                    payload.get("durationSeconds", 120), correlation_id
                ),
            )
        elif operation == "operation-query":
            result = self.state.public_operation(str(payload["operationId"]))
            self._send(200 if result else 404, result or {"error": "operation_not_found"})
        elif operation == "operation-cancel":
            result = self.state.cancel_operation(
                str(payload["operationId"]), correlation_id
            )
            self._send(200 if result else 404, result or {"error": "operation_not_found"})
        elif operation == "shutdown":
            self.state.log("shutdown_requested", correlation_id)
            self._send(200, {"stopping": True, "serviceBootId": self.state.boot_id})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
        else:
            self._send(404, {"error": "unknown_typed_operation"})


def run_service(bootstrap: dict) -> None:
    required = {"runId", "credential", "distroBootMarker"}
    if not required.issubset(bootstrap):
        raise RuntimeError("incomplete bootstrap record")
    if len(bootstrap["credential"]) < 40:
        raise RuntimeError("bootstrap credential is too short")
    state = GateState(bootstrap)
    server = ThreadingHTTPServer(("0.0.0.0", 0), GateHandler)
    server.daemon_threads = True
    server.gate_state = state  # type: ignore[attr-defined]
    state.server = server
    readiness = {
        "type": "ready",
        "port": server.server_address[1],
        "nodeId": state.node_id,
        "serviceBootId": state.boot_id,
        "distroBootMarker": state.distro_marker,
        "pid": state.pid,
        "processStartIdentity": state.process_identity,
        "runId": state.run_id,
        "applicationVersion": APP_VERSION,
        "credentialFingerprint": state.credential_fingerprint,
        "identityCreated": state.identity_created,
        "recoveredOperations": state.recovery_events,
    }
    print(json.dumps(readiness, separators=(",", ":"), sort_keys=True), flush=True)
    state.log("service_ready", "readiness", port=server.server_address[1])
    try:
        server.serve_forever(poll_interval=0.1)
    finally:
        server.server_close()
        state.log("service_exited", "shutdown")


def self_test() -> None:
    with tempfile.TemporaryDirectory(prefix="orbit-gate-a2-") as raw:
        root = Path(raw)
        first, created = initialize_identity(root)
        second, reloaded = initialize_identity(root)
        target = root / "operations" / "one.json"
        baseline = {
            "operationId": str(uuid.uuid4()),
            "state": "running",
            "serviceBootId": "service-a",
            "distroBootMarker": "distro-a",
            "startedAt": "start",
            "lastHeartbeatAt": "heartbeat",
            "terminalReason": None,
        }
        atomic_write_json(target, baseline)
        partial = target.with_name(f".{target.name}.tmp.partial")
        partial.write_text('{"operationId":', encoding="utf-8")
        intact = json.loads(target.read_text(encoding="utf-8")) == baseline
        distro_restart = recover_operation_record(baseline, "service-b", "distro-b")
        service_restart = recover_operation_record(baseline, "service-b", "distro-a")
        cancelled = {**baseline, "state": "cancelled", "terminalReason": "explicit_cancel"}
        completed = {
            **baseline,
            "state": "completed",
            "terminalReason": "bounded_duration_elapsed",
        }
        print(
            json.dumps(
                {
                    "identityPersists": created and not reloaded and first == second,
                    "distroRestartReason": distro_restart["terminalReason"],
                    "serviceRestartReason": service_restart["terminalReason"],
                    "explicitCancelPreserved": recover_operation_record(
                        cancelled, "service-b", "distro-b"
                    )
                    == cancelled,
                    "naturalCompletionPreserved": recover_operation_record(
                        completed, "service-b", "distro-b"
                    )
                    == completed,
                    "atomicTargetIntactWithPartial": intact and partial.exists(),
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
        raise SystemExit("service must be launched by the Gate A2 orchestrator")
