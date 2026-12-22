#!/usr/bin/python3
"""Offline verifier for an unpacked Orbit WSL node package."""

import hashlib
import json
import os
import platform
import stat
import sys
import re
from pathlib import Path

root = Path(sys.argv[1]).resolve()
if not str(root).startswith("/") or str(root).startswith("/mnt/"):
    raise SystemExit("artifact must be on native Linux storage")
manifest = json.loads((root / "manifest.json").read_text())
if manifest.get("format") != "orbit-wsl-node-package" or manifest.get("formatVersion") != 1:
    raise SystemExit("unsupported artifact format")
if not re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?", manifest.get("applicationVersion", "")):
    raise SystemExit("invalid application version")
if manifest.get("architecture") != "x64" or platform.machine() != "x86_64":
    raise SystemExit("wrong architecture")
if manifest.get("electronVersion") != "33.4.11" or str(manifest.get("electronAbi")) != "130":
    raise SystemExit("wrong Electron ABI")
protocol = manifest.get("protocolRange", {})
if protocol.get("min", 999) > 1 or protocol.get("max", -1) < 1:
    raise SystemExit("unsupported protocol package")
expected_runtime_packages = {
    "Ubuntu 22.04": [
        "ca-certificates", "libdrm2", "libgbm1", "libnss3", "python3",
        "python3-cryptography", "libasound2", "libatk-bridge2.0-0",
        "libatk1.0-0", "libcups2", "libgtk-3-0",
    ],
    "Ubuntu 24.04": [
        "ca-certificates", "libdrm2", "libgbm1", "libnss3", "python3",
        "python3-cryptography", "libasound2t64", "libatk-bridge2.0-0t64",
        "libatk1.0-0t64", "libcups2t64", "libgtk-3-0t64",
    ],
}
if manifest.get("runtimePackagesByDistro") != expected_runtime_packages:
    raise SystemExit("unsupported runtime package matrix")
if json.loads((root / "app" / "package.json").read_text()).get("version") != manifest["applicationVersion"]:
    raise SystemExit("application version binding mismatch")
if os.environ.get("ORBIT_ENFORCE_PACKAGE_SIGNATURE") == "1":
    if not manifest.get("signature") or not Path("/etc/orbit-node/trusted-manifest-key.pem").is_file():
        raise SystemExit("production signature trust material unavailable")
    raise SystemExit("Phase 7 signature verifier is not installed")

expected = {item["path"]: item for item in manifest.get("files", [])}
actual = {}
for path in sorted(root.rglob("*")):
    rel = path.relative_to(root).as_posix()
    # The installer writes .orbit-update-complete after verification; a later
    # repair or same-version upgrade re-verifies the installed tree with it present.
    if rel in ("manifest.json", ".orbit-update-complete"):
        continue
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or (not stat.S_ISDIR(info.st_mode) and not stat.S_ISREG(info.st_mode)):
        raise SystemExit(f"unsupported package entry: {rel}")
    if stat.S_ISREG(info.st_mode):
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        actual[rel] = {"path": rel, "mode": stat.S_IMODE(info.st_mode), "size": info.st_size, "sha256": digest}
if actual != expected:
    raise SystemExit("artifact manifest digest mismatch")
print(json.dumps({
    "applicationVersion": manifest["applicationVersion"],
    "protocolRange": manifest["protocolRange"],
    "files": len(actual),
}, separators=(",", ":"), sort_keys=True))
