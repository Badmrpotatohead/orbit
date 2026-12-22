#!/usr/bin/python3
import json
import os
import shutil
import subprocess
from pathlib import Path

BASE = Path("/var/tmp/orbit-b2b-build/artifacts/orbit-node-2.163.10")
ROOT = Path("/var/tmp/orbit-b2b-build/package-negatives")
VERIFY = BASE / "admin" / "verify-package.py"


def clone(name):
    target = ROOT / name
    shutil.rmtree(target, ignore_errors=True)
    shutil.copytree(BASE, target, copy_function=os.link)
    return target


def replace_manifest(target, mutate):
    path = target / "manifest.json"
    value = json.loads(path.read_text())
    mutate(value)
    temporary = path.with_suffix(".new")
    temporary.write_text(json.dumps(value, indent=2) + "\n")
    os.replace(temporary, path)


def rejected(name, mutate=None, remove=None, corrupt=False, signature=False):
    target = clone(name)
    if corrupt:
        (target / "manifest.json").unlink()
        (target / "manifest.json").write_text("{")
    elif mutate:
        replace_manifest(target, mutate)
    if remove:
        (target / remove).unlink()
    env = os.environ.copy()
    if signature:
        env["ORBIT_ENFORCE_PACKAGE_SIGNATURE"] = "1"
    result = subprocess.run(
        ["python3", str(VERIFY), str(target)],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    if result.returncode == 0:
        raise SystemExit(f"{name} was accepted")
    print(f"{name}=rejected")


shutil.rmtree(ROOT, ignore_errors=True)
ROOT.mkdir(mode=0o700)
rejected("corrupt-manifest", corrupt=True)
rejected("wrong-digest", lambda value: value["files"][0].update(sha256="0" * 64))
rejected("wrong-abi", lambda value: value.update(electronAbi="999"))
rejected("wrong-architecture", lambda value: value.update(architecture="arm64"))
rejected("wrong-protocol", lambda value: value.update(protocolRange={"min": 9, "max": 10}))
rejected("missing-file", remove="app/src/index.js")
rejected("signature-required", signature=True)
shutil.rmtree(ROOT)
