#!/usr/bin/python3
"""Framed stdin/socket client for the isolated Gate B2a broker."""

from __future__ import annotations

import argparse
import base64
import json
import socket
import struct
import sys

MAX_RESPONSE_BYTES = 8192


def read_exact(sock: socket.socket, size: int) -> bytes:
    value = bytearray()
    while len(value) < size:
        chunk = sock.recv(size - len(value))
        if not chunk:
            raise RuntimeError("truncated_response")
        value.extend(chunk)
    return bytes(value)


def request(socket_path: str, payload: dict) -> dict:
    raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(3)
        sock.connect(socket_path)
        sock.sendall(struct.pack(">I", len(raw)) + raw)
        length = struct.unpack(">I", read_exact(sock, 4))[0]
        if length > MAX_RESPONSE_BYTES:
            raise RuntimeError("response_too_large")
        return json.loads(read_exact(sock, length))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--socket", required=True)
    parser.add_argument("operation", choices=("set", "get", "delete"))
    parser.add_argument("namespace")
    parser.add_argument("account_id")
    args = parser.parse_args()
    payload = {
        "accountId": args.account_id,
        "namespace": args.namespace,
        "operation": args.operation,
    }
    if args.operation == "set":
        secret = sys.stdin.buffer.read(4097)
        payload["secret"] = base64.b64encode(secret).decode("ascii")
    response = request(args.socket, payload)
    if not response.get("ok"):
        print(response.get("error", "request_failed"), file=sys.stderr)
        return 1
    if args.operation == "get":
        sys.stdout.buffer.write(base64.b64decode(response["secret"], validate=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
