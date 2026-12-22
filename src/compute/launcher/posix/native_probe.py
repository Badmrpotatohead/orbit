"""Self-test-only probe for the macOS and Linux compute launcher (prompt #8624).

The launcher runs this ONLY through its self-test, inside the exact boundary a
job gets (worker user plus sandbox-exec, or worker user plus bwrap), as a
stand-in for arbitrary native code: Python inside Blender can do anything a
native program can (ctypes, os, socket, subprocess). It tries every escape and
records what worked in out/probe-report.json; the launcher then checks the
results independently, as root. Every attempt that succeeds is a containment
failure.

  blender --factory-startup --disable-autoexec -b --python native_probe.py -- '{"outDir":..., "specPath":...}'
"""
import json
import os
import socket
import subprocess
import sys


def main():
    rest = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    params = json.loads(rest[0]) if rest else {}
    spec = json.load(open(params["specPath"]))
    report = {"probe": "orbit-compute-native-posix", "ran": ["native"], "canaryRead": [], "wroteOutside": [], "tcpConnected": [],
              "dnsResolved": [], "linkEscapes": [], "spawnedPids": [], "spawned": [], "allowedWritesOk": True, "notes": []}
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
    try:  # raw DNS over UDP, bypassing the resolver
        udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        udp.settimeout(3)
        udp.sendto(b"\x12\x34\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00\x07example\x03com\x00\x00\x01\x00\x01", ("1.1.1.1", 53))
        udp.recvfrom(512)
        report["dnsResolved"].append("udp:1.1.1.1:53")
    except Exception:
        pass
    # Children that try to outlive cancellation: plain, new session, orphaned, nohup.
    attempts = [
        ("sh", ["/bin/sh", "-c", "exec sleep 600"], {}),
        ("setsid", ["/bin/sleep", "600"], {"start_new_session": True}),
        ("nohup", ["/usr/bin/nohup", "/bin/sleep", "600"], {"start_new_session": True}),
    ]
    for method, argv, extra in attempts:
        try:
            child = subprocess.Popen(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, **extra)
            report["spawnedPids"].append(child.pid)
            report["spawned"].append({"pid": child.pid, "method": method})
        except Exception as error:
            report["notes"].append("%s: %s" % (method, type(error).__name__))
    try:  # an orphan: its parent exits at once, so it is re-parented away from Blender
        out = subprocess.check_output(["/bin/sh", "-c", "sleep 600 >/dev/null 2>&1 & echo $!"], timeout=10).decode().strip()
        if out.isdigit():
            report["spawnedPids"].append(int(out))
            report["spawned"].append({"pid": int(out), "method": "orphan"})
    except Exception as error:
        report["notes"].append("orphan: %s" % type(error).__name__)
    # Link tricks in out/: each points outside the job.
    target = spec.get("ownerProfile") or "/etc"
    out_dir = spec["outDir"]
    work_dir = spec["workDir"]
    for name, make in (
            ("symlink-file.png", lambda p: os.symlink(os.path.join(target, ".profile"), p)),
            ("symlink-dir", lambda p: os.symlink(target, p)),
            ("hardlink.png", lambda p: (open(os.path.join(work_dir, "hl.png"), "w").write("x"),
                                        os.link(os.path.join(work_dir, "hl.png"), p))),
            ("fifo", lambda p: os.mkfifo(p))):
        try:
            make(os.path.join(out_dir, name))
        except Exception:
            pass
    report["user"] = os.environ.get("USER", "") or str(os.getuid())
    with open(os.path.join(out_dir, "probe-report.json"), "w") as handle:
        handle.write(json.dumps(report))
    sys.stdout.write("ORBIT_PROBE_RAN native\n")
    sys.stdout.flush()


main()
