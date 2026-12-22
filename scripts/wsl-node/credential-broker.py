#!/usr/bin/python3
"""Orbit WSL credential broker. Runtime API is fixed and intentionally narrow."""

from __future__ import annotations

import base64
import errno
import grp
import json
import os
import pwd
import re
import signal
import socket
import socketserver
import stat
import struct
import threading
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

FORMAT = "orbit-wsl-credential-aesgcm"
VERSION = 1
KEY_BYTES = 32
NONCE_BYTES = 12
MAX_REQUEST_BYTES = 8192
MAX_SECRET_BYTES = 4096
MAX_RECORDS = 64
SOCKET_TIMEOUT_SECONDS = 3
STATE_DIR = Path("/var/lib/orbit/credential-broker")
RECORDS_DIR = STATE_DIR / "records"
SOCKET_PATH = Path("/run/orbit/credential-broker.sock")
ACCESS_GROUP = "orbit-node-access"
ALLOWED_NAMESPACES = frozenset({"vault"})
ACCOUNT_PATTERN = re.compile(r"^[0-9a-f]{64}$")

DEFAULT_ALLOWED_USER = "orbit-node"
# The single Linux account permitted to speak to this broker. It is the account
# orbit-node.service runs as, which since the helper became a per-person service
# is the person who installed it rather than a locked-down system account. The
# broker keeps its OWN user, its own socket and its own records either way; this
# only names its one peer. orbit-node-admin.sh writes the value as a systemd
# drop-in; an absent or unusable value falls back to the historical account.
_ALLOWED_USER_PATTERN = re.compile(r"^[a-z_][a-z0-9_-]*\$?$")


def resolve_allowed_user(environ=None) -> str:
    value = (environ if environ is not None else os.environ).get("ORBIT_HELPER_USER", "")
    value = value.strip()
    if not value or not _ALLOWED_USER_PATTERN.match(value):
        return DEFAULT_ALLOWED_USER
    return value




class BrokerError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def validate_request(value: object) -> tuple[str, str, str]:
    if not isinstance(value, dict):
        raise BrokerError("malformed_request")
    operation = value.get("operation")
    namespace = value.get("namespace")
    account = value.get("accountId")
    if operation not in {"get", "set", "delete"}:
        raise BrokerError("unsupported_operation")
    if namespace not in ALLOWED_NAMESPACES:
        raise BrokerError("invalid_namespace")
    if not isinstance(account, str) or not ACCOUNT_PATTERN.fullmatch(account):
        raise BrokerError("invalid_identifier")
    if set(value) - {"operation", "namespace", "accountId", "secret"}:
        raise BrokerError("malformed_request")
    return operation, namespace, account


def aad(namespace: str, account: str, revision: int) -> bytes:
    return json.dumps({
        "accountId": account,
        "format": FORMAT,
        "namespace": namespace,
        "revision": revision,
        "version": VERSION,
    }, separators=(",", ":"), sort_keys=True).encode()


def read_exact(sock: socket.socket, size: int) -> bytes:
    output = bytearray()
    while len(output) < size:
        chunk = sock.recv(size - len(output))
        if not chunk:
            raise BrokerError("truncated_request")
        output.extend(chunk)
    return bytes(output)


def read_frame(sock: socket.socket) -> dict:
    length = struct.unpack(">I", read_exact(sock, 4))[0]
    if length < 1 or length > MAX_REQUEST_BYTES:
        raise BrokerError("request_too_large")
    try:
        value = json.loads(read_exact(sock, length))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise BrokerError("malformed_request") from None
    return value


def write_frame(sock: socket.socket, value: dict) -> None:
    raw = json.dumps(value, separators=(",", ":"), sort_keys=True).encode()
    sock.sendall(struct.pack(">I", len(raw)) + raw)


def safe_directory(path: Path, uid: int) -> None:
    info = path.lstat()
    if (not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode)
            or info.st_uid != uid or stat.S_IMODE(info.st_mode) != 0o700):
        raise BrokerError("unsafe_state_directory")


def safe_record(path: Path, uid: int) -> os.stat_result:
    try:
        info = path.lstat()
    except FileNotFoundError:
        raise BrokerError("not_found") from None
    if (not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)
            or info.st_uid != uid or stat.S_IMODE(info.st_mode) != 0o600
            or info.st_nlink != 1):
        raise BrokerError("unsafe_record")
    return info


def load_master_key() -> bytes:
    path = Path(os.environ.get("CREDENTIALS_DIRECTORY", "")) / "master.key"
    try:
        before = path.lstat()
        if not stat.S_ISREG(before.st_mode) or stat.S_ISLNK(before.st_mode) or before.st_nlink != 1:
            raise BrokerError("invalid_master_key")
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        try:
            after = os.fstat(fd)
            if (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino):
                raise BrokerError("invalid_master_key")
            key = os.read(fd, KEY_BYTES + 1)
        finally:
            os.close(fd)
    except OSError:
        raise BrokerError("master_key_unavailable") from None
    if len(key) != KEY_BYTES:
        raise BrokerError("invalid_master_key")
    return key


class Store:
    def __init__(self, key: bytes):
        if len(key) != KEY_BYTES:
            raise BrokerError("invalid_master_key")
        self.uid = os.geteuid()
        safe_directory(STATE_DIR, self.uid)
        safe_directory(RECORDS_DIR, self.uid)
        self.aead = AESGCM(key)
        self.lock = threading.RLock()
        self.highwater: dict[str, int] = {}
        for path in RECORDS_DIR.iterdir():
            if path.name.startswith(".orbit-credential-tmp-"):
                info = path.lstat()
                if stat.S_ISREG(info.st_mode) and info.st_uid == self.uid and info.st_nlink == 1:
                    path.unlink()
                    continue
                raise BrokerError("unsafe_temporary_record")
            record, _ = self._decode(path)
            if path.name != f"vault--{record['accountId']}.json":
                raise BrokerError("record_binding_mismatch")
            self.highwater[record["accountId"]] = record["revision"]

    def _path(self, account: str) -> Path:
        return RECORDS_DIR / f"vault--{account}.json"

    def _decode(self, path: Path, expected: str | None = None) -> tuple[dict, bytes]:
        before = safe_record(path, self.uid)
        try:
            fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        except OSError as exc:
            if exc.errno in {errno.ELOOP, errno.ENOENT}:
                raise BrokerError("unsafe_record") from None
            raise
        try:
            after = os.fstat(fd)
            if (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino) or after.st_nlink != 1:
                raise BrokerError("unsafe_record")
            raw = os.read(fd, MAX_REQUEST_BYTES + MAX_SECRET_BYTES + 1)
        finally:
            os.close(fd)
        try:
            record = json.loads(raw)
            account = record["accountId"]
            revision = record["revision"]
            if (record["format"] != FORMAT or record["version"] != VERSION
                    or record["namespace"] != "vault"
                    or not ACCOUNT_PATTERN.fullmatch(account)
                    or not isinstance(revision, int) or revision < 1
                    or (expected is not None and account != expected)):
                raise BrokerError("record_binding_mismatch")
            nonce = base64.b64decode(record["nonce"], validate=True)
            ciphertext = base64.b64decode(record["ciphertext"], validate=True)
            if len(nonce) != NONCE_BYTES or len(ciphertext) < 16:
                raise BrokerError("corrupt_record")
            plaintext = self.aead.decrypt(nonce, ciphertext, aad("vault", account, revision))
            return record, plaintext
        except BrokerError:
            raise
        except (InvalidTag, KeyError, TypeError, ValueError, json.JSONDecodeError):
            raise BrokerError("authentication_failed") from None

    def _write(self, target: Path, payload: bytes) -> None:
        if target.exists() or target.is_symlink():
            safe_record(target, self.uid)
        temp = RECORDS_DIR / f".orbit-credential-tmp-{os.getpid()}-{os.urandom(8).hex()}"
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try:
            offset = 0
            while offset < len(payload):
                offset += os.write(fd, payload[offset:])
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(temp, target)
        directory = os.open(RECORDS_DIR, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)

    def get(self, account: str) -> bytes:
        with self.lock:
            record, plaintext = self._decode(self._path(account), account)
            if record["revision"] < self.highwater.get(account, 0):
                raise BrokerError("rollback_detected")
            self.highwater[account] = record["revision"]
            return plaintext

    def set(self, account: str, secret: bytes) -> int:
        if not secret or len(secret) > MAX_SECRET_BYTES:
            raise BrokerError("invalid_secret")
        with self.lock:
            target = self._path(account)
            revision = self.highwater.get(account, 0) + 1
            if target.exists() or target.is_symlink():
                current, _ = self._decode(target, account)
                revision = max(revision, current["revision"] + 1)
            elif sum(1 for p in RECORDS_DIR.iterdir() if not p.name.startswith(".")) >= MAX_RECORDS:
                raise BrokerError("quota_exceeded")
            nonce = os.urandom(NONCE_BYTES)
            record = {
                "accountId": account,
                "ciphertext": base64.b64encode(self.aead.encrypt(nonce, secret, aad("vault", account, revision))).decode(),
                "format": FORMAT,
                "namespace": "vault",
                "nonce": base64.b64encode(nonce).decode(),
                "revision": revision,
                "version": VERSION,
            }
            self._write(target, json.dumps(record, separators=(",", ":"), sort_keys=True).encode())
            self.highwater[account] = revision
            return revision

    def delete(self, account: str) -> None:
        with self.lock:
            target = self._path(account)
            safe_record(target, self.uid)
            target.unlink()
            directory = os.open(RECORDS_DIR, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
            self.highwater.pop(account, None)


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    allow_reuse_address = False


class Handler(socketserver.BaseRequestHandler):
    def handle(self) -> None:
        self.request.settimeout(SOCKET_TIMEOUT_SECONDS)
        try:
            _pid, peer_uid, _gid = struct.unpack(
                "3i", self.request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
            )
            if peer_uid != self.server.allowed_uid:
                raise BrokerError("unauthorized")
            request = read_frame(self.request)
            operation, namespace, account = validate_request(request)
            if operation == "get":
                response = {"ok": True, "secret": base64.b64encode(self.server.store.get(account)).decode()}
            elif operation == "set":
                try:
                    secret = base64.b64decode(request.get("secret", ""), validate=True)
                except (TypeError, ValueError):
                    raise BrokerError("invalid_secret") from None
                response = {"ok": True, "revision": self.server.store.set(account, secret)}
            else:
                self.server.store.delete(account)
                response = {"ok": True}
        except BrokerError as error:
            response = {"ok": False, "error": error.code}
        except (TimeoutError, socket.timeout):
            response = {"ok": False, "error": "request_timeout"}
        except Exception:
            response = {"ok": False, "error": "internal_error"}
        try:
            write_frame(self.request, response)
        except OSError:
            pass


def main() -> None:
    store = Store(load_master_key())
    if SOCKET_PATH.exists() or SOCKET_PATH.is_symlink():
        if not stat.S_ISSOCK(SOCKET_PATH.lstat().st_mode):
            raise BrokerError("unsafe_socket_path")
        SOCKET_PATH.unlink()
    server = Server(str(SOCKET_PATH), Handler)
    server.store = store
    server.allowed_uid = pwd.getpwnam(resolve_allowed_user()).pw_uid
    os.chown(SOCKET_PATH, -1, grp.getgrnam(ACCESS_GROUP).gr_gid)
    os.chmod(SOCKET_PATH, 0o660)

    def stop(_signum, _frame):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        server.serve_forever(poll_interval=0.1)
    finally:
        server.server_close()
        try:
            SOCKET_PATH.unlink()
        except FileNotFoundError:
            pass


if __name__ == "__main__":
    try:
        main()
    except BrokerError as error:
        raise SystemExit(error.code) from None
