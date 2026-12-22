#!/usr/bin/python3
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

base = Path(sys.argv[1]).resolve()
root = Path("/var/tmp/orbit-gate-b3-negatives")
verify = base / "admin" / "verify-package.py"
results = {}


def clone(name):
    target = root / name
    shutil.rmtree(target, ignore_errors=True)
    shutil.copytree(base, target, copy_function=os.link)
    return target


def rewrite(target, mutation):
    path = target / "manifest.json"
    value = json.loads(path.read_text())
    mutation(value)
    temporary = path.with_suffix(".new")
    temporary.write_text(json.dumps(value, indent=2) + "\n")
    os.replace(temporary, path)


def rejected(name, mutation=None, remove=None, corrupt=False, signature=False):
    target = clone(name)
    if corrupt:
        manifest = target / "manifest.json"
        temporary = manifest.with_suffix(".new")
        temporary.write_text("{")
        os.replace(temporary, manifest)
    elif mutation:
        rewrite(target, mutation)
    if remove:
        (target / remove).unlink()
    env = os.environ.copy()
    if signature:
        env["ORBIT_ENFORCE_PACKAGE_SIGNATURE"] = "1"
    run = subprocess.run(["python3", str(verify), str(target)], env=env, capture_output=True, text=True)
    results[name] = run.returncode != 0


shutil.rmtree(root, ignore_errors=True)
root.mkdir(mode=0o700)
rejected("corruptManifest", corrupt=True)
rejected("missingFile", remove="app/src/index.js")
rejected("wrongDigest", lambda value: value["files"][0].update(sha256="0" * 64))
rejected("wrongAbi", lambda value: value.update(electronAbi="999"))
rejected("wrongArchitecture", lambda value: value.update(architecture="arm64"))
rejected("unsupportedProtocol", lambda value: value.update(protocolRange={"min": 9, "max": 10}))
rejected("signatureWithoutTrust", signature=True)
shutil.rmtree(root)
if not all(results.values()):
    raise SystemExit(f"negative accepted: {results}")
print(json.dumps(results, sort_keys=True))
