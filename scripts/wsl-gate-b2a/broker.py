#!/usr/bin/python3
"""Isolated Gate B2a credential broker. Not production Orbit integration."""

from __future__ import annotations

import argparse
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
import sys
import threading
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

FORMAT = "orbit-gate-b2a-aesgcm"
VERSION = 1
NONCE_BYTES = 12
KEY_BYTES = 32
MAX_REQUEST_BYTES = 8192
MAX_SECRET_BYTES = 4096
MAX_RECORDS = 32
SOCKET_TIMEOUT_SECONDS = 2
ALLOWED_NAMESPACES = frozenset({"test"})
ID_PATTERN = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")


class BrokerError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def validate_identifier(value: object, *, namespace: bool = False) -> str:
    if not isinstance(value, str) or not ID_PATTERN.fullmatch(value):
        raise BrokerError("invalid_identifier")
    if ".." in value or value in {".", ".."}:
        raise BrokerError("invalid_identifier")
    if namespace and value not in ALLOWED_NAMESPACES:
        raise BrokerError("invalid_namespace")
    return value


def aad_for(namespace: str, account_id: str, revision: int) -> bytes:
    return json.dumps(
        {
            "accountId": account_id,
            "format": FORMAT,
            "namespace": namespace,
            "revision": revision,
            "version": VERSION,
        },
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")


def read_exact(sock: socket.socket, size: int) -> bytes:
    chunks = bytearray()
    while len(chunks) < size:
        chunk = sock.recv(size - len(chunks))
        if not chunk:
            raise BrokerError("truncated_request")
        chunks.extend(chunk)
    return bytes(chunks)


def read_frame(sock: socket.socket) -> dict:
    header = read_exact(sock, 4)
    length = struct.unpack(">I", header)[0]
    if length == 0:
        raise BrokerError("malformed_request")
    if length > MAX_REQUEST_BYTES:
        raise BrokerError("request_too_large")
    raw = read_exact(sock, length)
    try:
        value = json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise BrokerError("malformed_request") from None
    if not isinstance(value, dict):
        raise BrokerError("malformed_request")
    return value


def write_frame(sock: socket.socket, payload: dict) -> None:
    raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    sock.sendall(struct.pack(">I", len(raw)) + raw)


def secure_directory(path: Path, expected_uid: int) -> None:
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
        raise BrokerError("unsafe_state_directory")
    if info.st_uid != expected_uid or stat.S_IMODE(info.st_mode) != 0o700:
        raise BrokerError("unsafe_state_directory")


def secure_record_stat(path: Path, expected_uid: int) -> os.stat_result:
    try:
        before = path.lstat()
    except FileNotFoundError:
        raise BrokerError("not_found") from None
    if (
        not stat.S_ISREG(before.st_mode)
        or stat.S_ISLNK(before.st_mode)
        or before.st_uid != expected_uid
        or stat.S_IMODE(before.st_mode) != 0o600
        or before.st_nlink != 1
    ):
        raise BrokerError("unsafe_record")
    return before


class Store:
    def __init__(self, state_dir: Path, key: bytes):
        if len(key) != KEY_BYTES:
            raise BrokerError("invalid_master_key")
        self.state_dir = state_dir
        self.records_dir = state_dir / "records"
        self.uid = os.geteuid()
        secure_directory(self.state_dir, self.uid)
        secure_directory(self.records_dir, self.uid)
        self.aead = AESGCM(key)
        self.lock = threading.RLock()
        self.highwater: dict[tuple[str, str], int] = {}
        self._remove_stale_temps()
        self._validate_existing()

    def _remove_stale_temps(self) -> None:
        for candidate in self.records_dir.iterdir():
            if candidate.name.startswith(".gate-b2a-tmp-"):
                info = candidate.lstat()
                if (
                    stat.S_ISREG(info.st_mode)
                    and info.st_uid == self.uid
                    and info.st_nlink == 1
                ):
                    candidate.unlink()
                else:
                    raise BrokerError("unsafe_temporary_record")

    def _path(self, namespace: str, account_id: str) -> Path:
        return self.records_dir / f"{namespace}--{account_id}.json"

    def _decode_record(
        self, path: Path, expected_namespace: str | None = None, expected_account: str | None = None
    ) -> tuple[dict, bytes]:
        before = secure_record_stat(path, self.uid)
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        try:
            fd = os.open(path, flags)
        except OSError as exc:
            if exc.errno in {errno.ELOOP, errno.ENOENT}:
                raise BrokerError("unsafe_record") from None
            raise
        try:
            after = os.fstat(fd)
            if (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino):
                raise BrokerError("unsafe_record")
            if after.st_nlink != 1:
                raise BrokerError("unsafe_record")
            raw = os.read(fd, MAX_REQUEST_BYTES + MAX_SECRET_BYTES)
            if len(raw) > MAX_REQUEST_BYTES + MAX_SECRET_BYTES:
                raise BrokerError("corrupt_record")
        finally:
            os.close(fd)
        try:
            record = json.loads(raw)
            namespace = validate_identifier(record["namespace"], namespace=True)
            account_id = validate_identifier(record["accountId"])
            revision = record["revision"]
            if (
                record["format"] != FORMAT
                or record["version"] != VERSION
                or not isinstance(revision, int)
                or revision < 1
            ):
                raise BrokerError("corrupt_record")
            if expected_namespace is not None and namespace != expected_namespace:
                raise BrokerError("record_binding_mismatch")
            if expected_account is not None and account_id != expected_account:
                raise BrokerError("record_binding_mismatch")
            nonce = base64.b64decode(record["nonce"], validate=True)
            ciphertext = base64.b64decode(record["ciphertext"], validate=True)
            if len(nonce) != NONCE_BYTES or len(ciphertext) < 16:
                raise BrokerError("corrupt_record")
            plaintext = self.aead.decrypt(
                nonce, ciphertext, aad_for(namespace, account_id, revision)
            )
        except BrokerError:
            raise
        except (InvalidTag, KeyError, TypeError, ValueError, json.JSONDecodeError):
            raise BrokerError("authentication_failed") from None
        return record, plaintext

    def _validate_existing(self) -> None:
        for path in self.records_dir.iterdir():
            if path.name.startswith("."):
                continue
            record, _ = self._decode_record(path)
            expected = f"{record['namespace']}--{record['accountId']}.json"
            if path.name != expected:
                raise BrokerError("record_binding_mismatch")
            key = (record["namespace"], record["accountId"])
            self.highwater[key] = max(self.highwater.get(key, 0), record["revision"])

    def _atomic_write(self, target: Path, payload: bytes) -> None:
        if target.exists() or target.is_symlink():
            secure_record_stat(target, self.uid)
        temp = self.records_dir / f".gate-b2a-tmp-{os.getpid()}-{os.urandom(8).hex()}"
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(temp, flags, 0o600)
        try:
            offset = 0
            while offset < len(payload):
                offset += os.write(fd, payload[offset:])
            os.fsync(fd)
        finally:
            os.close(fd)
        if os.environ.get("ORBIT_GATE_B2A_TEST_CRASH_POINT") == "before_replace":
            os._exit(91)
        os.replace(temp, target)
        directory_fd = os.open(self.records_dir, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)

    def set(self, namespace: str, account_id: str, secret: bytes) -> int:
        if not secret or len(secret) > MAX_SECRET_BYTES:
            raise BrokerError("invalid_secret")
        with self.lock:
            key = (namespace, account_id)
            path = self._path(namespace, account_id)
            revision = self.highwater.get(key, 0) + 1
            if path.exists() or path.is_symlink():
                record, _ = self._decode_record(path, namespace, account_id)
                revision = max(revision, record["revision"] + 1)
            elif len([p for p in self.records_dir.iterdir() if not p.name.startswith(".")]) >= MAX_RECORDS:
                raise BrokerError("quota_exceeded")
            nonce = os.urandom(NONCE_BYTES)
            ciphertext = self.aead.encrypt(
                nonce, secret, aad_for(namespace, account_id, revision)
            )
            record = {
                "accountId": account_id,
                "ciphertext": base64.b64encode(ciphertext).decode("ascii"),
                "format": FORMAT,
                "namespace": namespace,
                "nonce": base64.b64encode(nonce).decode("ascii"),
                "revision": revision,
                "version": VERSION,
            }
            payload = json.dumps(
                record, separators=(",", ":"), sort_keys=True
            ).encode("ascii")
            self._atomic_write(path, payload)
            self.highwater[key] = revision
            return revision

    def get(self, namespace: str, account_id: str) -> bytes:
        with self.lock:
            record, plaintext = self._decode_record(
                self._path(namespace, account_id), namespace, account_id
            )
            key = (namespace, account_id)
            if record["revision"] < self.highwater.get(key, 0):
                raise BrokerError("rollback_detected")
            self.highwater[key] = record["revision"]
            return plaintext

    def delete(self, namespace: str, account_id: str) -> None:
        with self.lock:
            path = self._path(namespace, account_id)
            secure_record_stat(path, self.uid)
            path.unlink()
            directory_fd = os.open(self.records_dir, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
            self.highwater.pop((namespace, account_id), None)


class ThreadedUnixServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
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
            operation = request.get("operation")
            namespace = validate_identifier(request.get("namespace"), namespace=True)
            account_id = validate_identifier(request.get("accountId"))
            if operation == "set":
                try:
                    secret = base64.b64decode(request.get("secret", ""), validate=True)
                except (TypeError, ValueError):
                    raise BrokerError("invalid_secret") from None
                revision = self.server.store.set(namespace, account_id, secret)
                response = {"ok": True, "revision": revision}
            elif operation == "get":
                secret = self.server.store.get(namespace, account_id)
                response = {
                    "ok": True,
                    "secret": base64.b64encode(secret).decode("ascii"),
                }
            elif operation == "delete":
                self.server.store.delete(namespace, account_id)
                response = {"ok": True}
            else:
                raise BrokerError("unsupported_operation")
        except BrokerError as exc:
            response = {"error": exc.code, "ok": False}
        except (TimeoutError, socket.timeout):
            response = {"error": "request_timeout", "ok": False}
        except Exception:
            response = {"error": "internal_error", "ok": False}
        try:
            write_frame(self.request, response)
        except OSError:
            pass


def load_key(path: Path) -> bytes:
    try:
        before = path.lstat()
        if (
            not stat.S_ISREG(before.st_mode)
            or stat.S_ISLNK(before.st_mode)
            or before.st_nlink != 1
        ):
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


def serve(args: argparse.Namespace) -> None:
    key = load_key(Path(args.key_path))
    store = Store(Path(args.state_dir), key)
    socket_path = Path(args.socket)
    if socket_path.exists() or socket_path.is_symlink():
        info = socket_path.lstat()
        if not stat.S_ISSOCK(info.st_mode):
            raise BrokerError("unsafe_socket_path")
        socket_path.unlink()
    allowed_uid = pwd.getpwnam(args.allowed_user).pw_uid
    access_gid = grp.getgrnam(args.access_group).gr_gid
    server = ThreadedUnixServer(str(socket_path), Handler)
    server.store = store
    server.allowed_uid = allowed_uid
    os.chown(socket_path, -1, access_gid)
    os.chmod(socket_path, 0o660)

    def stop(_signum, _frame):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        server.serve_forever(poll_interval=0.1)
    finally:
        server.server_close()
        try:
            socket_path.unlink()
        except FileNotFoundError:
            pass


def validate_key(args: argparse.Namespace) -> None:
    if args.key_stdin:
        key = sys.stdin.buffer.read(KEY_BYTES + 1)
    else:
        key = load_key(Path(args.key_path))
    Store(Path(args.state_dir), key)


def main() -> int:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    serve_parser = sub.add_parser("serve")
    serve_parser.add_argument("--state-dir", required=True)
    serve_parser.add_argument("--socket", required=True)
    serve_parser.add_argument("--allowed-user", required=True)
    serve_parser.add_argument("--access-group", required=True)
    serve_parser.add_argument(
        "--key-path",
        default=os.path.join(os.environ.get("CREDENTIALS_DIRECTORY", ""), "master.key"),
    )
    validate_parser = sub.add_parser("validate")
    validate_parser.add_argument("--state-dir", required=True)
    validate_parser.add_argument("--key-path", default="")
    validate_parser.add_argument("--key-stdin", action="store_true")
    args = parser.parse_args()
    try:
        if args.command == "serve":
            serve(args)
        else:
            validate_key(args)
        return 0
    except BrokerError as exc:
        print(exc.code, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
