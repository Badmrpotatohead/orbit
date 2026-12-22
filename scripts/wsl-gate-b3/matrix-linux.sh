#!/bin/bash
set -euo pipefail

readonly PHASE="${1:?pre-restart|post-restart required}"
readonly RELEASE="${2:?release required}"
readonly ARTIFACT_SHA="${3:?artifact SHA required}"
readonly MANIFEST_SHA="${4:?manifest SHA required}"
readonly ROOT=/var/tmp/orbit-gate-b3
readonly PACKAGES="$ROOT/packages"
readonly A="$PACKAGES/orbit-node-2.163.9"
readonly B="$PACKAGES/orbit-node-2.163.10"
readonly C="$PACKAGES/orbit-node-2.163.11"
readonly STATE=/var/lib/orbit-node/.orbit
readonly HARNESS="$STATE/gate-b3-harness"
readonly EVIDENCE="$ROOT/evidence"

test "$(id -u)" -eq 0
test "$RELEASE" = 22.04 -o "$RELEASE" = 24.04
test "$(uname -m)" = x86_64
grep -qi microsoft-standard-wsl2 /proc/sys/kernel/osrelease
test "$(cat /proc/1/comm)" = systemd
test "$(stat -f -c %T "$ROOT")" != 9p
case "$ROOT:$A:$B:$C" in *"/mnt/"*|*\\*) exit 90 ;; esac
mkdir -p "$EVIDENCE"

failure_diagnostics() {
  systemctl status orbit-credential-broker.service orbit-node.service --no-pager \
    > "$EVIDENCE/failure-systemctl-status.txt" 2>&1 || true
  journalctl -u orbit-credential-broker.service -u orbit-node.service --no-pager \
    > "$EVIDENCE/failure-journal.txt" 2>&1 || true
  ss -ltnup > "$EVIDENCE/failure-listeners.txt" 2>&1 || true
  find "$ROOT" -maxdepth 2 -printf '%M %u:%g %p\n' \
    > "$EVIDENCE/failure-staging-permissions.txt" 2>&1 || true
}
trap failure_diagnostics ERR

json_file() {
  python3 - "$@"
}

wait_healthy() {
  local attempt
  for attempt in $(seq 1 60); do
    if test "$(systemctl is-active orbit-credential-broker.service 2>/dev/null || true)" = active \
        && test "$(systemctl is-active orbit-node.service 2>/dev/null || true)" = active \
        && test -S /run/orbit/credential-broker.sock \
        && python3 -c 'import json,urllib.request; value=json.load(urllib.request.urlopen("http://127.0.0.1:4853/health",timeout=2)); raise SystemExit(value.get("ready", True) is False)' \
          >/dev/null 2>&1; then
      return
    fi
    sleep 1
  done
  return 1
}

run_vault() {
  local mode="$1"
  local current
  current="$(readlink -f /opt/orbit-node/current)"
  runuser -u orbit-node -- env \
    ORBIT_NODE_MODE=wsl-node \
    ORBIT_CONFIG_DIR="$STATE" \
    ORBIT_NODE_ID="$(tr -d '\r\n' < "$STATE/node_id")" \
    ORBIT_GATE_B3_VERSION_ROOT="$current" \
    ELECTRON_RUN_AS_NODE=1 \
    "$current/runtime/electron/electron" "$HARNESS/vault-smoke.mjs" "$mode"
}

snapshot_hashes() {
  sha256sum "$STATE/node_id" "$STATE/vault.json" "$STATE/gate-b3-state.db" \
    "$STATE/gate-b3.log" "$STATE/gate-b3-project-metadata.json" \
    /etc/orbit-node/credential-master.key \
    | sort -k2
}

if test "$PHASE" = pre-restart; then
  . /etc/os-release
  test "$ID" = ubuntu
  test "$VERSION_ID" = "$RELEASE"
  test ! -e /opt/orbit-node
  test ! -e /etc/orbit-node
  test ! -e /var/lib/orbit-node
  test ! -e /var/lib/orbit/credential-broker
  test ! -e /run/orbit
  test -z "$(getent passwd orbit-node || true)"
  test -z "$(getent passwd orbit-credential-broker || true)"
  test -z "$(getent group orbit-node-access || true)"
  test -z "$(systemctl list-unit-files 'orbit-*' --no-legend 2>/dev/null || true)"
  for tool in node npm npx gcc g++ make node-gyp; do
    if command -v "$tool" >/dev/null 2>&1; then
      case "$(readlink -f "$(command -v "$tool")")" in /mnt/*|*\\*|*.exe) ;; *) exit 91 ;; esac
    fi
  done
  dpkg-query -W -f='${binary:Package}\t${Version}\n' | sort > "$EVIDENCE/packages-initial.tsv"

  export DEBIAN_FRONTEND=noninteractive
  export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  apt-get update
  if test "$RELEASE" = 22.04; then
    direct=(ca-certificates libasound2 libatk-bridge2.0-0 libatk1.0-0 libcups2 libdrm2 libgbm1 libgtk-3-0 libnss3 python3 python3-cryptography)
  else
    direct=(ca-certificates libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libcups2t64 libdrm2 libgbm1 libgtk-3-0t64 libnss3 python3 python3-cryptography)
  fi
  apt-get install -y --no-install-recommends "${direct[@]}"
  dpkg-query -W -f='${binary:Package}\t${Version}\n' | sort > "$EVIDENCE/packages-runtime.tsv"
  printf '%s\n' "${direct[@]}" > "$EVIDENCE/packages-direct.txt"
  for tool in npm npx gcc g++ make node-gyp; do ! command -v "$tool" >/dev/null 2>&1; done

  test "$(sha256sum "$ROOT/orbit-node-2.163.9.tar.gz" | cut -d' ' -f1)" = "$ARTIFACT_SHA"
  test "$(sha256sum "$A/manifest.json" | cut -d' ' -f1)" = "$MANIFEST_SHA"
  python3 "$A/admin/verify-package.py" "$A" > "$EVIDENCE/verified-a.json"
  python3 "$B/admin/verify-package.py" "$B" > "$EVIDENCE/verified-b.json"
  python3 "$C/admin/verify-package.py" "$C" > "$EVIDENCE/verified-c.json"

  "$A/admin/orbit-node-admin.sh" install "$A" > "$EVIDENCE/install.json"
  wait_healthy
  test "$(readlink -f /opt/orbit-node/current)" = "/opt/orbit-node/versions/2.163.9"
  install -d -o orbit-node -g orbit-node -m 0700 "$HARNESS"
  install -o orbit-node -g orbit-node -m 0600 \
    "$ROOT/vault-smoke.mjs" "$ROOT/native-smoke.cjs" "$HARNESS/"

  run_vault set > "$EVIDENCE/vault-set.json"
  run_vault get > "$EVIDENCE/vault-get-fresh.json"
  systemctl restart orbit-credential-broker.service
  run_vault get > "$EVIDENCE/vault-get-broker-restart.json"
  systemctl restart orbit-node.service
  wait_healthy
  run_vault get > "$EVIDENCE/vault-get-node-restart.json"
  test "$(python3 -c 'import json;print(json.load(open("'"$EVIDENCE"'/vault-set.json"))["fingerprint"])')" \
    = "$(python3 -c 'import json;print(json.load(open("'"$EVIDENCE"'/vault-get-fresh.json"))["fingerprint"])')"
  test "$(python3 -c 'import json;print(json.load(open("'"$EVIDENCE"'/vault-set.json"))["fingerprint"])')" \
    = "$(python3 -c 'import json;print(json.load(open("'"$EVIDENCE"'/vault-get-broker-restart.json"))["fingerprint"])')"
  test "$(python3 -c 'import json;print(json.load(open("'"$EVIDENCE"'/vault-set.json"))["fingerprint"])')" \
    = "$(python3 -c 'import json;print(json.load(open("'"$EVIDENCE"'/vault-get-node-restart.json"))["fingerprint"])')"
  journalctl -u orbit-node.service -u orbit-credential-broker.service --no-pager \
    | run_vault audit > "$EVIDENCE/secret-scan.json"
  test ! -e "$STATE/vault-key"

  current="$(readlink -f /opt/orbit-node/current)"
  runuser -u orbit-node -- env ORBIT_GATE_B3_VERSION_ROOT="$current" ELECTRON_RUN_AS_NODE=1 \
    "$current/runtime/electron/electron" "$HARNESS/native-smoke.cjs" \
    > "$EVIDENCE/native.json" 2> "$EVIDENCE/native-stderr.txt"

  runuser -u orbit-node -- python3 - <<'PY'
import json
import sqlite3
from pathlib import Path
root = Path("/var/lib/orbit-node/.orbit")
config = json.loads((root / "config.json").read_text())
config.setdefault("projects", {})["gate-b3-metadata"] = {
    "display_name": "Gate B3 synthetic metadata",
    "path": "/var/lib/orbit-node/gate-b3-synthetic-project",
    "source": "gate-b3-matrix",
}
(root / "config.json").write_text(json.dumps(config, indent=2) + "\n")
db = sqlite3.connect(root / "gate-b3-state.db")
db.execute("create table proof (id integer primary key, value text not null)")
db.execute("insert into proof values (1, 'preserved')")
db.commit()
db.close()
(root / "gate-b3.log").write_text("Gate B3 synthetic log\n")
(root / "gate-b3-project-metadata.json").write_text('{"kind":"synthetic","phase4Workload":false}\n')
PY
  snapshot_hashes > "$EVIDENCE/state-before-repair.sha256"

  /usr/lib/orbit-node/orbit-node-admin.sh repair
  /usr/lib/orbit-node/orbit-node-admin.sh repair
  wait_healthy
  snapshot_hashes > "$EVIDENCE/state-after-repair.sha256"
  cmp "$EVIDENCE/state-before-repair.sha256" "$EVIDENCE/state-after-repair.sha256"
  grep -q gate-b3-metadata "$STATE/config.json"
  test "$(python3 -c 'import sqlite3; print(sqlite3.connect("'"$STATE"'/queue.db").execute("pragma integrity_check").fetchone()[0])')" = ok
  stat -c '%U:%G:%a:%n' "$STATE" "$STATE/node_id" "$STATE/vault.json" \
    /etc/orbit-node/credential-master.key /var/lib/orbit/credential-broker \
    /run/orbit/credential-broker.sock > "$EVIDENCE/permissions.txt"

  python3 "$ROOT/package-negatives.py" "$B" > "$EVIDENCE/package-negatives.json"
  /usr/lib/orbit-node/orbit-node-admin.sh upgrade "$B" > "$EVIDENCE/upgrade.json"
  wait_healthy
  test "$(readlink -f /opt/orbit-node/current)" = "/opt/orbit-node/versions/2.163.10"
  set +e
  /usr/lib/orbit-node/orbit-node-admin.sh upgrade "$C" > "$EVIDENCE/unhealthy-activation.out" 2>&1
  unhealthy_status=$?
  set -e
  test "$unhealthy_status" -ne 0
  test "$(readlink -f /opt/orbit-node/current)" = "/opt/orbit-node/versions/2.163.10"
  wait_healthy
  snapshot_hashes > "$EVIDENCE/state-before-restart.sha256"

  python3 - "$RELEASE" "$ARTIFACT_SHA" "$MANIFEST_SHA" "$EVIDENCE" <<'PY' | tee "$ROOT/pre-result.json"
import hashlib
import json
import os
import platform
import subprocess
import sys
from pathlib import Path
release, artifact_sha, manifest_sha, evidence_dir = sys.argv[1:]
e = Path(evidence_dir)
read_json = lambda name: json.loads((e / name).read_text())
node_id = Path("/var/lib/orbit-node/.orbit/node_id").read_text().strip()
value = {
    "status": "pass",
    "release": release,
    "artifactSha256": artifact_sha,
    "manifestSha256": manifest_sha,
    "os": dict(line.rstrip().split("=", 1) for line in Path("/etc/os-release").read_text().splitlines() if "=" in line),
    "kernel": platform.release(),
    "systemd": subprocess.check_output(["systemd", "--version"], text=True).splitlines()[0],
    "python": platform.python_version(),
    "cryptography": subprocess.check_output(["python3", "-c", "import cryptography;print(cryptography.__version__)"], text=True).strip(),
    "bootIdentity": hashlib.sha256((
        Path("/etc/machine-id").read_text().strip() + ":" +
        Path("/proc/1/stat").read_text().rsplit(")", 1)[1].split()[19]
    ).encode()).hexdigest(),
    "nodeIdentityFingerprint": hashlib.sha256(node_id.encode()).hexdigest()[:12],
    "nodeIdentity": node_id,
    "install": read_json("install.json"),
    "credential": {
        "set": read_json("vault-set.json"),
        "freshGet": read_json("vault-get-fresh.json"),
        "brokerRestartGet": read_json("vault-get-broker-restart.json"),
        "nodeRestartGet": read_json("vault-get-node-restart.json"),
        "leakScan": read_json("secret-scan.json"),
    },
    "native": read_json("native.json"),
    "negativePackages": read_json("package-negatives.json"),
    "repairStateUnchanged": (e / "state-before-repair.sha256").read_text() == (e / "state-after-repair.sha256").read_text(),
    "currentVersion": os.path.basename(os.path.realpath("/opt/orbit-node/current")),
    "unhealthyRollback": True,
    "phase4WorkloadRun": False,
}
print(json.dumps(value, sort_keys=True))
PY
elif test "$PHASE" = post-restart; then
  wait_healthy
  test "$(readlink -f /opt/orbit-node/current)" = "/opt/orbit-node/versions/2.163.10"
  snapshot_hashes > "$EVIDENCE/state-after-restart.sha256"
  cmp "$EVIDENCE/state-before-restart.sha256" "$EVIDENCE/state-after-restart.sha256"
  run_vault get > "$EVIDENCE/vault-get-distro-restart.json"
  sqlite3_value="$(python3 - <<'PY'
import sqlite3
db=sqlite3.connect("/var/lib/orbit-node/.orbit/gate-b3-state.db")
print(db.execute("select value from proof where id=1").fetchone()[0])
db.close()
PY
)"
  test "$sqlite3_value" = preserved
  grep -q gate-b3-metadata "$STATE/config.json"
  test -s "$STATE/gate-b3.log"
  test -s "$STATE/gate-b3-project-metadata.json"

  /usr/lib/orbit-node/orbit-node-admin.sh uninstall
  test ! -e /opt/orbit-node
  test ! -e /etc/orbit-node
  test ! -e /var/lib/orbit/credential-broker
  test ! -e /run/orbit
  test ! -e /usr/bin/orbit-node
  test ! -e /etc/systemd/system/orbit-node.service
  test ! -e /etc/systemd/system/orbit-credential-broker.service
  test -s "$STATE/node_id"
  test -s "$STATE/vault.json"
  test -s "$STATE/queue.db"
  test -s "$STATE/gate-b3-state.db"

  rm -rf -- "$STATE"
  userdel -r orbit-node >/dev/null 2>&1 || true
  groupdel orbit-node-access >/dev/null 2>&1 || true
  test ! -e /var/lib/orbit-node
  test -z "$(getent passwd orbit-node || true)"
  test -z "$(getent passwd orbit-credential-broker || true)"
  test -z "$(getent group orbit-node-access || true)"

  python3 - "$RELEASE" "$ARTIFACT_SHA" "$MANIFEST_SHA" "$EVIDENCE" <<'PY'
import hashlib
import json
import platform
import sys
from pathlib import Path
release, artifact_sha, manifest_sha, evidence_dir = sys.argv[1:]
e = Path(evidence_dir)
before = json.loads((e / "../pre-result.json").resolve().read_text())
restart_get = json.loads((e / "vault-get-distro-restart.json").read_text())
if restart_get["fingerprint"] != before["credential"]["set"]["fingerprint"]:
    raise SystemExit("credential changed across distro restart")
print(json.dumps({
    "status": "pass",
    "release": release,
    "artifactSha256": artifact_sha,
    "manifestSha256": manifest_sha,
    "bootIdentity": hashlib.sha256((
        Path("/etc/machine-id").read_text().strip() + ":" +
        Path("/proc/1/stat").read_text().rsplit(")", 1)[1].split()[19]
    ).encode()).hexdigest(),
    "nodeIdentityFingerprint": before["nodeIdentityFingerprint"],
    "credentialAfterRestart": restart_get,
    "statePreservedAcrossRestart": True,
    "normalUninstallPreservedState": True,
    "normalUninstallRemovedApplication": True,
    "syntheticStateCleanup": True,
}, sort_keys=True))
PY
else
  exit 64
fi
