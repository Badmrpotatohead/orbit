#!/usr/bin/python3
"""Live lifecycle and negative tests. All test secrets remain process-local."""

from __future__ import annotations

import base64
import hashlib
import json
import multiprocessing
import os
import pwd
import shutil
import socket
import struct
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, "/usr/local/lib/orbit-gate-b2a")
import client  # noqa: E402

SOCKET_PATH = "/run/orbit-gate-b2a/broker.sock"
STATE = Path("/var/lib/orbit-gate-b2a")
RECORDS = STATE / "records"
BROKER = "/usr/local/lib/orbit-gate-b2a/broker.py"
AUTHORIZED = pwd.getpwnam("orbit-gate-b2a-client")
BROKER_USER = pwd.getpwnam("orbit-gate-b2a-broker")


def digest(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def child_request(connection, payload, raw_kind=None, identity=None):
    try:
        uid, gid = identity or (AUTHORIZED.pw_uid, AUTHORIZED.pw_gid)
        os.setgroups([])
        os.setgid(gid)
        os.setuid(uid)
        if raw_kind:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
                sock.settimeout(3)
                sock.connect(SOCKET_PATH)
                if raw_kind == "malformed":
                    body = b"{"
                    sock.sendall(struct.pack(">I", len(body)) + body)
                else:
                    sock.sendall(struct.pack(">I", 8193))
                length = struct.unpack(">I", client.read_exact(sock, 4))[0]
                result = json.loads(client.read_exact(sock, length))
        else:
            result = client.request(SOCKET_PATH, payload)
        connection.send_bytes(json.dumps(result).encode())
    except Exception as exc:
        connection.send_bytes(
            json.dumps({"exception": type(exc).__name__, "message": str(exc)[:80]}).encode()
        )
    finally:
        connection.close()


def as_authorized(payload, raw_kind=None, identity=None):
    parent, child = multiprocessing.Pipe(duplex=False)
    process = multiprocessing.Process(
        target=child_request, args=(child, payload, raw_kind, identity)
    )
    process.start()
    child.close()
    result = json.loads(parent.recv_bytes())
    process.join(5)
    if process.exitcode != 0:
        raise RuntimeError("authorized client process failed")
    return result


def request(operation: str, account: str, secret: bytes | None = None, **extra):
    payload = {
        "accountId": account,
        "namespace": "test",
        "operation": operation,
        **extra,
    }
    if secret is not None:
        payload["secret"] = base64.b64encode(secret).decode()
    return as_authorized(payload)


def get_secret(account: str) -> bytes:
    response = request("get", account)
    if not response.get("ok"):
        raise RuntimeError(response.get("error"))
    return base64.b64decode(response["secret"], validate=True)


def set_secret(account: str, secret: bytes):
    response = request("set", account, secret)
    if not response.get("ok"):
        raise RuntimeError(response.get("error"))
    return response


def wait_for_secret(account: str, expected: bytes, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        try:
            if get_secret(account) == expected:
                return
        except (RuntimeError, FileNotFoundError, PermissionError) as exc:
            last = exc
        time.sleep(0.05)
    raise AssertionError(f"broker readiness timed out: {type(last).__name__}")


def record_path(account: str) -> Path:
    return RECORDS / f"test--{account}.json"


def atomic_restore(path: Path, value: bytes):
    temp = path.with_name(".gate-b2a-restore")
    temp.write_bytes(value)
    os.chown(temp, BROKER_USER.pw_uid, BROKER_USER.pw_gid)
    os.chmod(temp, 0o600)
    os.replace(temp, path)


def assert_error(response, expected):
    if response.get("ok") or response.get("error") != expected:
        raise AssertionError(f"expected {expected}, received {response}")


def scan_for_plaintext(secrets: list[bytes]) -> dict:
    roots = [
        Path("/var/lib/orbit-gate-b2a"),
        Path("/etc/orbit-gate-b2a"),
        Path("/tmp"),
        Path("/var/tmp"),
    ]
    home_orbit = [path / ".orbit" for path in Path("/home").iterdir() if path.is_dir()]
    roots.extend(home_orbit)
    hits = []
    for root in roots:
        if not root.exists():
            continue
        for path in ([root] if root.is_file() else root.rglob("*")):
            try:
                if path.is_file() and path.stat().st_size <= 2_000_000:
                    data = path.read_bytes()
                    if any(secret in data for secret in secrets):
                        hits.append(str(path))
            except (OSError, PermissionError):
                pass
    journal = subprocess.run(
        ["journalctl", "-u", "orbit-gate-b2a.service", "--output=cat", "--no-pager"],
        check=True,
        capture_output=True,
    ).stdout
    if any(secret in journal for secret in secrets):
        hits.append("journal")
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        for name in ("cmdline", "environ"):
            try:
                data = (entry / name).read_bytes()
                if any(secret in data for secret in secrets):
                    hits.append(f"/proc/{entry.name}/{name}")
            except (OSError, PermissionError):
                pass
    key = Path("/etc/orbit-gate-b2a/master.key").read_bytes()
    orbit_key_hits = []
    for root in home_orbit:
        if not root.exists():
            continue
        for path in root.rglob("*"):
            try:
                if path.is_file() and key in path.read_bytes():
                    orbit_key_hits.append(str(path))
            except (OSError, PermissionError):
                pass
    return {"plaintextHits": hits, "orbitKeyHits": orbit_key_hits}


def service_properties() -> dict:
    names = [
        "User",
        "Group",
        "PrivateTmp",
        "PrivateDevices",
        "NoNewPrivileges",
        "ProtectSystem",
        "ProtectHome",
        "RestrictAddressFamilies",
        "CapabilityBoundingSet",
        "AmbientCapabilities",
        "MemoryMax",
        "TasksMax",
        "LimitNOFILE",
        "LoadCredential",
    ]
    output = subprocess.run(
        ["systemctl", "show", "orbit-gate-b2a.service", *[f"--property={name}" for name in names]],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    return dict(line.split("=", 1) for line in output.splitlines() if "=" in line)


def phase_one() -> dict:
    secrets: list[bytes] = []
    lifecycle = b"gate-b2a-" + os.urandom(32).hex().encode()
    secrets.append(lifecycle)
    set_secret("lifecycle", lifecycle)
    if get_secret("lifecycle") != lifecycle:
        raise AssertionError("fresh process retrieval mismatch")

    before_pid = subprocess.run(
        ["systemctl", "show", "-p", "MainPID", "--value", "orbit-gate-b2a.service"],
        check=True, capture_output=True, text=True,
    ).stdout.strip()
    subprocess.run(["systemctl", "restart", "orbit-gate-b2a.service"], check=True)
    after_pid = subprocess.run(
        ["systemctl", "show", "-p", "MainPID", "--value", "orbit-gate-b2a.service"],
        check=True, capture_output=True, text=True,
    ).stdout.strip()
    wait_for_secret("lifecycle", lifecycle)
    if not before_pid or before_pid == after_pid:
        raise AssertionError("exact broker restart persistence failed")

    nobody = pwd.getpwnam("nobody")
    parent, child = multiprocessing.Pipe(duplex=False)
    process = multiprocessing.Process(
        target=child_request,
        args=(
            child,
            {"accountId": "lifecycle", "namespace": "test", "operation": "get"},
            None,
            (nobody.pw_uid, nobody.pw_gid),
        ),
    )
    process.start()
    child.close()
    denied = json.loads(parent.recv_bytes())
    process.join(5)
    if denied.get("ok"):
        raise AssertionError("unauthorized UID was accepted")

    spoofed = client.request(
        SOCKET_PATH,
        {
            "accountId": "lifecycle",
            "namespace": "test",
            "operation": "get",
            "uid": AUTHORIZED.pw_uid,
        },
    )
    assert_error(spoofed, "unauthorized")
    assert_error(as_authorized({}, "malformed"), "malformed_request")
    assert_error(as_authorized({}, "oversized"), "request_too_large")
    for invalid in ("../escape", "..", "/etc/passwd", "a" * 65):
        response = as_authorized(
            {"accountId": invalid, "namespace": "test", "operation": "get"}
        )
        assert_error(response, "invalid_identifier")

    primary = b"negative-" + os.urandom(32).hex().encode()
    secondary = b"secondary-" + os.urandom(32).hex().encode()
    secrets.extend([primary, secondary])
    set_secret("negative-a", primary)
    set_secret("negative-b", secondary)
    path_a = record_path("negative-a")
    path_b = record_path("negative-b")
    original_a = path_a.read_bytes()
    original_b = path_b.read_bytes()

    tampered = bytearray(original_a)
    tampered[-3] ^= 1
    atomic_restore(path_a, bytes(tampered))
    if request("get", "negative-a").get("ok"):
        raise AssertionError("tampered ciphertext accepted")
    atomic_restore(path_a, original_a)

    atomic_restore(path_a, original_a[: len(original_a) // 2])
    if request("get", "negative-a").get("ok"):
        raise AssertionError("truncated ciphertext accepted")
    atomic_restore(path_a, original_a)

    atomic_restore(path_a, original_b)
    assert_error(request("get", "negative-a"), "record_binding_mismatch")
    atomic_restore(path_a, original_a)

    wrong_key = os.urandom(32)
    wrong = subprocess.run(
        [
            "runuser", "-u", "orbit-gate-b2a-broker", "--", "python3", BROKER,
            "validate", "--state-dir", str(STATE), "--key-stdin",
        ],
        input=wrong_key, capture_output=True,
    )
    if wrong.returncode == 0:
        raise AssertionError("wrong key accepted")
    missing = subprocess.run(
        [
            "runuser", "-u", "orbit-gate-b2a-broker", "--", "python3", BROKER,
            "validate", "--state-dir", str(STATE),
            "--key-path", "/run/orbit-gate-b2a/definitely-missing",
        ],
        capture_output=True,
    )
    if missing.returncode == 0:
        raise AssertionError("missing key accepted with ciphertext")

    rollback_one = b"rollback-one-" + os.urandom(24).hex().encode()
    rollback_two = b"rollback-two-" + os.urandom(24).hex().encode()
    secrets.extend([rollback_one, rollback_two])
    set_secret("rollback", rollback_one)
    old_record = record_path("rollback").read_bytes()
    set_secret("rollback", rollback_two)
    current_record = record_path("rollback").read_bytes()
    atomic_restore(record_path("rollback"), old_record)
    assert_error(request("get", "rollback"), "rollback_detected")
    atomic_restore(record_path("rollback"), current_record)
    if get_secret("rollback") != rollback_two:
        raise AssertionError("current record replay failed")
    atomic_restore(record_path("rollback"), current_record)
    if get_secret("rollback") != rollback_two:
        raise AssertionError("identical replay was not idempotent")

    safe_bytes = path_a.read_bytes()
    path_a.unlink()
    path_a.symlink_to("/etc/passwd")
    assert_error(request("get", "negative-a"), "unsafe_record")
    path_a.unlink()
    atomic_restore(path_a, safe_bytes)
    hardlink = RECORDS / "hardlink-attack"
    os.link(path_a, hardlink)
    assert_error(request("get", "negative-a"), "unsafe_record")
    hardlink.unlink()

    concurrent = [
        b"concurrent-" + os.urandom(24).hex().encode() for _ in range(8)
    ]
    secrets.extend(concurrent)
    workers = []
    for value in concurrent:
        worker = multiprocessing.Process(target=set_secret, args=("concurrent", value))
        worker.start()
        workers.append(worker)
    for worker in workers:
        worker.join(10)
        if worker.exitcode != 0:
            raise AssertionError("concurrent writer failed")
    if get_secret("concurrent") not in concurrent:
        raise AssertionError("concurrent writes produced a torn record")

    crash_prior = b"crash-prior-" + os.urandom(24).hex().encode()
    crash_new = b"crash-new-" + os.urandom(24).hex().encode()
    secrets.extend([crash_prior, crash_new])
    set_secret("crash", crash_prior)
    dropin = Path("/etc/systemd/system/orbit-gate-b2a.service.d")
    dropin.mkdir(mode=0o755, exist_ok=True)
    (dropin / "crash.conf").write_text(
        "[Service]\nEnvironment=ORBIT_GATE_B2A_TEST_CRASH_POINT=before_replace\n"
    )
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "restart", "orbit-gate-b2a.service"], check=True)
    crash_response = request("set", "crash", crash_new)
    if crash_response.get("ok"):
        raise AssertionError("crash injection did not terminate the broker")
    (dropin / "crash.conf").unlink()
    dropin.rmdir()
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "start", "orbit-gate-b2a.service"], check=True)
    wait_for_secret("crash", crash_prior)

    scan = scan_for_plaintext(secrets)
    if scan["plaintextHits"] or scan["orbitKeyHits"]:
        raise AssertionError(f"secret persistence scan failed: {scan}")

    props = service_properties()
    required = {
        "User": "orbit-gate-b2a-broker",
        "Group": "orbit-gate-b2a-broker",
        "PrivateTmp": "yes",
        "PrivateDevices": "yes",
        "NoNewPrivileges": "yes",
        "ProtectSystem": "strict",
        "ProtectHome": "yes",
    }
    for name, expected in required.items():
        if props.get(name) != expected:
            raise AssertionError(f"hardening property {name}={props.get(name)}")
    security = subprocess.run(
        ["systemd-analyze", "security", "orbit-gate-b2a.service", "--no-pager"],
        check=True, capture_output=True, text=True,
    ).stdout

    return {
        "authorizedFreshProcessGet": True,
        "brokerRestarted": before_pid != after_pid,
        "concurrentWritesAtomic": True,
        "crashPreservedPrior": True,
        "lifecycleDigest": digest(lifecycle),
        "missingKeyFailedClosed": True,
        "negativeCases": {
            "hardlink": "rejected",
            "malformed": "rejected",
            "oversized": "rejected",
            "recordSwap": "rejected",
            "rollback": "detected while broker retained high-water state",
            "spoofedUid": "ignored and denied",
            "symlink": "rejected",
            "tamper": "rejected",
            "truncation": "rejected",
            "unauthorizedUid": "denied",
            "wrongKey": "rejected",
        },
        "plaintextScan": scan,
        "recordMode": oct(record_path("lifecycle").stat().st_mode & 0o777),
        "securityAnalysisPresent": "orbit-gate-b2a.service" in security,
        "securityAnalysisSummary": [
            line.strip() for line in security.splitlines() if line.strip()
        ][-1],
        "serviceProperties": props,
    }


def phase_two() -> dict:
    lifecycle = get_secret("lifecycle")
    lifecycle_digest = digest(lifecycle)
    response = request("delete", "lifecycle")
    if not response.get("ok"):
        raise AssertionError("delete failed")
    assert_error(request("get", "lifecycle"), "not_found")
    scan = scan_for_plaintext([lifecycle])
    if scan["plaintextHits"] or scan["orbitKeyHits"]:
        raise AssertionError(f"post-restart secret scan failed: {scan}")
    return {
        "deleted": True,
        "freshProcessAbsent": True,
        "lifecycleDigest": lifecycle_digest,
        "postWslRestartFreshProcessGet": True,
        "plaintextScan": scan,
    }


if __name__ == "__main__":
    if sys.argv[1:] == ["phase1"]:
        result = phase_one()
    elif sys.argv[1:] == ["phase2"]:
        result = phase_two()
    else:
        raise SystemExit("usage: live-test.py phase1|phase2")
    print(json.dumps(result, separators=(",", ":"), sort_keys=True))
