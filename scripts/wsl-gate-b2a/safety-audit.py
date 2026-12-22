#!/usr/bin/python3
"""Fail-closed Ubuntu-22.04 process audit used before exact distro termination."""

from __future__ import annotations

import json
import os
import re
import subprocess
from pathlib import Path

ALLOWED_USER_INFRA = {
    "(sd-pam)",
    "dbus-broker",
    "gpg-agent",
    "pipewire",
    "pipewire-pulse",
    "pulseaudio",
    "systemd",
    "wireplumber",
}


def status(pid: int) -> dict[str, str]:
    return {
        line.split(":", 1)[0]: line.split(":", 1)[1].strip()
        for line in Path(f"/proc/{pid}/status").read_text().splitlines()
        if ":" in line
    }


def process(pid: int) -> dict:
    entry = Path(f"/proc/{pid}")
    raw = (entry / "stat").read_text()
    tail = raw[raw.rfind(")") + 2 :].split()
    args = [
        part.decode(errors="replace")
        for part in (entry / "cmdline").read_bytes().split(b"\0")
        if part
    ]
    info = status(pid)
    return {
        "args": args,
        "cgroup": (entry / "cgroup").read_text().strip(),
        "comm": (entry / "comm").read_text().strip(),
        "foreground": int(tail[5]),
        "pid": pid,
        "ppid": int(info.get("PPid", "0")),
        "processGroup": int(tail[2]),
        "start": f"{pid}:{tail[19]}",
        "tty": int(tail[4]),
        "uid": int(info["Uid"].split()[0]),
    }


audit_pids: set[int] = set()
current = os.getpid()
while current > 0 and current not in audit_pids:
    audit_pids.add(current)
    try:
        current = int(status(current).get("PPid", "0"))
    except (FileNotFoundError, ValueError):
        break

processes = []
for entry in Path("/proc").iterdir():
    if not entry.name.isdigit():
        continue
    try:
        processes.append(process(int(entry.name)))
    except (FileNotFoundError, ProcessLookupError, KeyError, ValueError):
        pass

for item in list(processes):
    relay = re.fullmatch(r"Relay\((\d+)\)", item["comm"])
    if relay and int(relay.group(1)) in audit_pids:
        audit_pids.update({item["pid"], item["ppid"]})

children: dict[int, list[dict]] = {}
for item in processes:
    children.setdefault(item["ppid"], []).append(item)

login_candidates = [item for item in processes if item["comm"] == "login"]
bash_candidates = [item for item in processes if item["comm"] == "bash"]
allowed_bootstrap: set[int] = set()
if len(login_candidates) == 1 and len(bash_candidates) == 1:
    login = login_candidates[0]
    shell = bash_candidates[0]
    exact = (
        login["uid"] == 0
        and login["ppid"] == 2
        and len(login["args"]) == 2
        and login["args"][-1] == "-f"
        and shell["ppid"] == login["pid"]
        and shell["args"] == ["-bash"]
        and children.get(login["pid"], []) == [shell]
        and not children.get(shell["pid"])
        and login["tty"] != 0
        and login["tty"] == shell["tty"]
        and login["cgroup"] == shell["cgroup"]
        and shell["processGroup"] == shell["foreground"]
        and re.search(r"/session-[^/]+\.scope", login["cgroup"])
    )
    if exact:
        allowed_bootstrap = {login["pid"], shell["pid"]}

who_lines = [
    line for line in subprocess.run(
        ["who"], check=True, capture_output=True, text=True
    ).stdout.splitlines() if line.strip()
]
if who_lines and not allowed_bootstrap:
    allowed_bootstrap.clear()
if len(who_lines) > 1:
    allowed_bootstrap.clear()

classified = []
unexpected = []
for item in processes:
    root_system = (
        item["pid"] == 1
        or "/system.slice/" in item["cgroup"]
        or (item["uid"] == 0 and item["comm"] == "init")
    )
    user_infra = (
        item["tty"] == 0
        and "/user.slice/" in item["cgroup"]
        and ".service" in item["cgroup"]
        and item["comm"] in ALLOWED_USER_INFRA
    )
    wsl_infra = (
        item["uid"] == 0
        and item["tty"] == 0
        and (item["comm"] == "SessionLeader" or re.fullmatch(r"Relay\(\d+\)", item["comm"]))
    )
    if item["pid"] in audit_pids:
        role = "audit"
    elif item["pid"] in allowed_bootstrap:
        role = "cold_start_bootstrap"
    elif root_system:
        role = "systemd_service"
    elif user_infra:
        role = "user_systemd"
    elif wsl_infra:
        role = "wsl_infrastructure"
    else:
        role = None
    if role:
        classified.append({"comm": item["comm"], "pid": item["pid"], "role": role})
    else:
        unexpected.append(
            {
                "args": item["args"],
                "comm": item["comm"],
                "pid": item["pid"],
                "start": item["start"],
                "tty": item["tty"],
                "uid": item["uid"],
            }
        )

result = {
    "classifiedCount": len(classified),
    "loginSessions": who_lines,
    "pass": not unexpected and (not who_lines or bool(allowed_bootstrap)),
    "unexpected": unexpected,
}
print(json.dumps(result, separators=(",", ":"), sort_keys=True))
raise SystemExit(0 if result["pass"] else 1)
