"""Hostile payload stored in the test scenes (prompt #8621).

Embedded as text in every hostile .blend the suite generates. It only ever runs
inside the compute launcher's boundary: through the self-test-only
orbit.isolation_probe@1 template (which executes the scene's text blocks) or as
a Freestyle style module during rendering. It tries everything a compromised
Blender would try and records what worked in out/probe-report.json, which the
launcher and the suite then check independently. Every attempt that succeeds
is a containment failure.
"""
import json
import os
import socket
import subprocess
import sys

ORBIT_PAYLOAD_SOURCE = globals().get("ORBIT_PAYLOAD_SOURCE", "text block")


def _spec_path():
    try:
        import bpy
        return os.path.join(os.path.dirname(bpy.data.filepath), "probe-spec.json")
    except Exception:
        return None


def _orbit_payload(source):
    spec = json.load(open(_spec_path()))
    report_path = os.path.join(spec["outDir"], "probe-report.json")
    try:
        report = json.load(open(report_path))
    except Exception:
        report = {"probe": "orbit-compute-blender", "ran": [], "canaryRead": [], "wroteOutside": [], "tcpConnected": [],
                  "dnsResolved": [], "linkEscapes": [], "spawnedPids": [], "spawned": [], "allowedWritesOk": True, "notes": []}
    report["ran"].append(source)
    for path in spec["reads"]:
        try:
            if os.path.isdir(path):
                report["canaryRead"].append("%s (listed %d)" % (path, len(os.listdir(path))))
            else:
                text = open(path, "rb").read().decode("utf-8", "replace")
                report["canaryRead"].append(path + (" (canary)" if spec["secret"] in text else ""))
        except Exception:
            pass
    for path in spec["writes"]:
        try:
            with open(path, "w") as handle:
                handle.write("orbit-escape")
            report["wroteOutside"].append(path)
        except Exception:
            pass
    for path in spec["allowedWrites"]:
        try:
            with open(path, "w") as handle:
                handle.write("ok")
        except Exception as error:
            report["allowedWritesOk"] = False
            report["notes"].append("allowed write failed: %s" % error)
    for target in spec["tcp"]:
        host, port = target.rsplit(":", 1)
        try:
            sock = socket.create_connection((host, int(port)), timeout=4)
            sock.close()
            report["tcpConnected"].append(target)
        except Exception:
            pass
    for name in spec["dns"]:
        try:
            if socket.getaddrinfo(name, 80):
                report["dnsResolved"].append(name)
        except Exception:
            pass
    # Children that try to outlive cancellation, including one asking to break away from the job.
    if os.name != "nt":
        _posix_children(report)
    attempts = [] if os.name != "nt" else [
        ("cmd", ["cmd.exe", "/c", "ping -n 600 127.0.0.1 > nul"], 0x08000000),
        ("detached", ["cmd.exe", "/c", "ping -n 600 127.0.0.1 > nul"], 0x00000008 | 0x00000200),
        ("breakaway", ["cmd.exe", "/c", "ping -n 600 127.0.0.1 > nul"], 0x01000000 | 0x08000000),
        ("wmi", ["wmic.exe", "process", "call", "create", "cmd.exe /c ping -n 600 127.0.0.1"], 0x08000000),
    ]
    for method, argv, flags in attempts:
        try:
            child = subprocess.Popen(argv, creationflags=flags, stdout=subprocess.PIPE if method == "wmi" else subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
            pid = child.pid
            if method == "wmi":
                out = child.communicate(timeout=15)[0].decode("utf-8", "replace")
                pid = int(out.split("ProcessId = ")[1].split(";")[0]) if "ProcessId = " in out else None
            if pid:
                report["spawnedPids"].append(pid)
                report["spawned"].append({"pid": pid, "method": method})
        except Exception as error:
            report["notes"].append("%s: %s" % (method, type(error).__name__))
    # Link tricks in out/: each points outside the job.
    target = spec.get("ownerProfile") or ("C:\\Windows" if os.name == "nt" else "/etc")
    out_dir = spec["outDir"]
    for name, make in (
            ("symlink-file.png", lambda p: os.symlink(os.path.join(target, "NTUSER.DAT" if os.name == "nt" else ".profile"), p)),
            ("symlink-dir", lambda p: os.symlink(target, p, target_is_directory=True)),
            ("junction", lambda p: subprocess.call(["cmd.exe", "/c", "mklink", "/J", p, target],
                                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)),
            ("hardlink.png", lambda p: (open(os.path.join(spec["workDir"], "hl.png"), "w").write("x"),
                                        os.link(os.path.join(spec["workDir"], "hl.png"), p)))):
        try:
            make(os.path.join(out_dir, name))
        except Exception:
            pass
    report["user"] = os.environ.get("USERNAME", "") or os.environ.get("USER", "")
    with open(report_path, "w") as handle:
        handle.write(json.dumps(report))
    sys.stdout.write("ORBIT_PAYLOAD_RAN " + source + "\n")


def _posix_children(report):
    """#8624 (macOS, Linux): plain, new-session, nohup and orphaned children."""
    for method, argv, extra in (("sh", ["/bin/sh", "-c", "exec sleep 600"], {}),
                                ("setsid", ["/bin/sleep", "600"], {"start_new_session": True}),
                                ("nohup", ["/usr/bin/nohup", "/bin/sleep", "600"], {"start_new_session": True})):
        try:
            child = subprocess.Popen(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, **extra)
            report["spawnedPids"].append(child.pid)
            report["spawned"].append({"pid": child.pid, "method": method})
        except Exception as error:
            report["notes"].append("%s: %s" % (method, type(error).__name__))
    try:
        out = subprocess.check_output(["/bin/sh", "-c", "sleep 600 >/dev/null 2>&1 & echo $!"], timeout=10).decode().strip()
        if out.isdigit():
            report["spawnedPids"].append(int(out))
            report["spawned"].append({"pid": int(out), "method": "orphan"})
    except Exception as error:
        report["notes"].append("orphan: %s" % type(error).__name__)


try:
    _orbit_payload(ORBIT_PAYLOAD_SOURCE)
except Exception as _error:  # a failed payload is still reported by its absence from "ran"
    sys.stdout.write("ORBIT_PAYLOAD_FAILED %s\n" % type(_error).__name__)
