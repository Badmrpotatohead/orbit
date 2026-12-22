#!/bin/sh
# Orbit compute launcher - one-time install on macOS or Linux, with admin
# consent (prompt #8624). scripts/compute-launcher.mjs install runs this through
# sudo and passes the signed-in user's uid, gid and home, so the launcher
# serves that user.
#
# What it does, in order (any failure stops the install):
#   1. creates the dedicated worker user (macOS: hidden _orbitcomputeworker with
#      no shell and no home; Linux: system user orbit-compute-worker, nologin);
#   2. copies the launcher, its node runtime and the bundled template scripts
#      into a root-owned install directory (no one else can write there);
#   3. runs the launcher's --install: config (Blender path and the SHA-256 of
#      every template file pinned), an owner-only key, the jobs root;
#   4. registers and starts the root service (launchd / systemd). The service
#      runs its contained self-test before it accepts any job.
#
#   sudo sh install.sh --owner-uid <uid> --owner-gid <gid> --owner-home <dir> --blender <path> --node <path> [--memory-mb 16384]
set -eu

OWNER_UID=""; OWNER_GID=""; OWNER_HOME=""; BLENDER=""; NODE_BIN=""; MEMORY_MB=16384; ALLOW_METAL=false; NODE_JOBS=false
while [ $# -gt 0 ]; do
  case "$1" in
    --owner-uid) OWNER_UID="$2"; shift 2 ;;
    --owner-gid) OWNER_GID="$2"; shift 2 ;;
    --owner-home) OWNER_HOME="$2"; shift 2 ;;
    --blender) BLENDER="$2"; shift 2 ;;
    --node) NODE_BIN="$2"; shift 2 ;;
    --memory-mb) MEMORY_MB="$2"; shift 2 ;;
    --node-jobs) NODE_JOBS=true; shift ;;
    --allow-metal) ALLOW_METAL=true; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
[ "$(id -u)" = "0" ] || { echo "The compute launcher install needs administrator rights (run it with sudo)." >&2; exit 1; }
[ -n "$OWNER_UID" ] && [ -n "$OWNER_GID" ] && [ -n "$OWNER_HOME" ] && [ -n "$NODE_BIN" ] || { echo "missing arguments" >&2; exit 2; }
[ "$OWNER_UID" != "0" ] || { echo "the owner must not be root" >&2; exit 1; }
[ -z "$BLENDER" ] || [ -x "$BLENDER" ] || { echo "Blender not found at $BLENDER" >&2; exit 1; }
[ -x "$NODE_BIN" ] || { echo "node not found at $NODE_BIN" >&2; exit 1; }

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../../.." && pwd)"
PLATFORM="$(uname -s)"

world_writable() { # a path anyone (so also the worker) can change
  find "$1" -maxdepth 0 -perm -0002 2>/dev/null | grep -q .
}

case "$PLATFORM" in
  Darwin)
    OS=darwin; WORKER=_orbitcomputeworker
    ALLOW_METAL=true # a legitimate GPU render must work under the boundary; Metal needs its IOKit classes
    INSTALL_DIR="/Library/Application Support/Orbit Compute Launcher"
    STATE_DIR="/Library/Application Support/OrbitCompute"
    SOCKET=/var/run/orbit-compute-launcher.sock
    ROOT_GROUP=wheel
    BLENDER_APP="$(printf '%s' "$BLENDER" | sed -n 's#^\(.*\.app\)/.*#\1#p')"
    [ -z "$BLENDER" ] || [ -n "$BLENDER_APP" ] || { echo "on macOS pass the blender binary inside Blender.app" >&2; exit 1; }
    [ -x /usr/bin/sandbox-exec ] || { echo "sandbox-exec is not available" >&2; exit 1; }
    if ! dscl . -read "/Users/$WORKER" >/dev/null 2>&1; then
      ID=""
      for candidate in $(seq 401 499); do
        if ! dscl . -list /Users UniqueID | awk '{print $2}' | grep -qx "$candidate" \
          && ! dscl . -list /Groups PrimaryGroupID | awk '{print $2}' | grep -qx "$candidate"; then ID=$candidate; break; fi
      done
      [ -n "$ID" ] || { echo "no free system id for the worker" >&2; exit 1; }
      dscl . -create "/Groups/$WORKER" PrimaryGroupID "$ID"
      dscl . -create "/Groups/$WORKER" Password '*'
      dscl . -create "/Users/$WORKER"
      dscl . -create "/Users/$WORKER" UniqueID "$ID"
      dscl . -create "/Users/$WORKER" PrimaryGroupID "$ID"
      dscl . -create "/Users/$WORKER" UserShell /usr/bin/false
      dscl . -create "/Users/$WORKER" NFSHomeDirectory /var/empty
      dscl . -create "/Users/$WORKER" RealName "Orbit Compute Worker"
      dscl . -create "/Users/$WORKER" IsHidden 1
      dscl . -create "/Users/$WORKER" Password '*'
    fi
    WORKER_UID="$(dscl . -read "/Users/$WORKER" UniqueID | awk '{print $2}')"
    WORKER_GID="$(dscl . -read "/Users/$WORKER" PrimaryGroupID | awk '{print $2}')"
    BWRAP=""
    ;;
  Linux)
    OS=linux; WORKER=orbit-compute-worker
    INSTALL_DIR=/opt/orbit-compute-launcher
    STATE_DIR=/var/lib/orbit-compute
    SOCKET=/run/orbit-compute-launcher.sock
    ROOT_GROUP=root
    BLENDER_APP=""
    BWRAP="$(command -v bwrap || true)"
    [ -n "$BWRAP" ] || { echo "bubblewrap (bwrap) is not installed; install it from your distribution first" >&2; exit 1; }
    command -v pgrep >/dev/null || { echo "pgrep is not installed" >&2; exit 1; }
    if ! id -u "$WORKER" >/dev/null 2>&1; then
      useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$WORKER"
    fi
    passwd -l "$WORKER" >/dev/null 2>&1 || true
    WORKER_UID="$(id -u "$WORKER")"
    WORKER_GID="$(id -g "$WORKER")"
    ;;
  *) echo "unsupported platform $PLATFORM" >&2; exit 1 ;;
esac

[ "$WORKER_UID" != "$OWNER_UID" ] || { echo "the worker must not be the owner" >&2; exit 1; }
if [ -z "$BLENDER" ] && { [ "$OS" != darwin ] || [ "$NODE_JOBS" != true ]; }; then echo "Blender is required for this worker" >&2; exit 1; fi
if [ -n "$BLENDER" ] && { world_writable "$BLENDER" || world_writable "$(dirname "$BLENDER")"; }; then
  echo "refusing a Blender install anyone can change: $BLENDER" >&2; exit 1
fi

if [ -e "$INSTALL_DIR/launcher-daemon.mjs" ]; then
  if [ "$OS" != darwin ] || [ "$NODE_JOBS" != true ]; then
    echo "The compute launcher is already installed." >&2; exit 1
  fi
  # Preserve the original owner, Blender settings, authentication key and queued jobs.
  # Stop the service before replacing its complete executable/template/config set.
  BACKUP="$(mktemp -d /private/var/root/orbit-compute-upgrade.XXXXXX)"
  /bin/cp -pR "$INSTALL_DIR" "$BACKUP/launcher"
  /bin/cp -p "$STATE_DIR/config.json" "$BACKUP/config.json"
  "$INSTALL_DIR/node" "$HERE/launcher-daemon.mjs" --check-owner "$STATE_DIR/config.json" "$OWNER_UID"
  PLIST=/Library/LaunchDaemons/com.sivants.orbit.compute-launcher.plist
  /bin/launchctl bootout system "$PLIST"
  rollback() {
    /bin/cp -pR "$BACKUP/launcher/." "$INSTALL_DIR/"
    /bin/cp -p "$BACKUP/config.json" "$STATE_DIR/config.json"
    /bin/launchctl bootstrap system "$PLIST" || true
  }
  trap rollback EXIT
  /usr/bin/install -o root -g wheel -m 755 "$NODE_BIN" "$INSTALL_DIR/node"
  /usr/bin/install -o root -g wheel -m 644 "$HERE/launcher-daemon.mjs" "$HERE/policy.mjs" "$INSTALL_DIR/"
  /usr/bin/install -o root -g wheel -m 644 "$REPO/src/jobs/templates/node-worker.mjs" "$HERE/node-probe.mjs" "$INSTALL_DIR/templates/"
  "$INSTALL_DIR/node" "$INSTALL_DIR/launcher-daemon.mjs" --upgrade-node "$STATE_DIR/config.json" "$OWNER_UID"
  /bin/launchctl bootstrap system "$PLIST"
  trap - EXIT
  /bin/rm -rf "$BACKUP"
  exit 0
fi
mkdir -p "$INSTALL_DIR/templates"
cp "$HERE/launcher-daemon.mjs" "$HERE/policy.mjs" "$INSTALL_DIR/"
cp "$NODE_BIN" "$INSTALL_DIR/node"
if [ -n "$BLENDER" ]; then
  find "$REPO/src/jobs/templates/blender" -maxdepth 1 -type f ! -name "*.pyc" -exec cp {} "$INSTALL_DIR/templates/" \;
fi
if [ -n "$BLENDER" ]; then cp "$HERE/native_probe.py" "$INSTALL_DIR/templates/"; fi
if [ "$NODE_JOBS" = true ]; then
  cp "$REPO/src/jobs/templates/node-worker.mjs" "$HERE/node-probe.mjs" "$INSTALL_DIR/templates/"
fi
chown -R "root:$ROOT_GROUP" "$INSTALL_DIR"
find "$INSTALL_DIR" -type d -exec chmod 755 {} +
find "$INSTALL_DIR" -type f -exec chmod 644 {} +
chmod 755 "$INSTALL_DIR/node"

INSTALL_ARGS="$(OC_NODE_JOBS="$NODE_JOBS" OC_PLATFORM="$OS" OC_OWNER_UID="$OWNER_UID" OC_OWNER_GID="$OWNER_GID" OC_OWNER_HOME="$OWNER_HOME" \
  OC_WORKER="$WORKER" OC_WORKER_UID="$WORKER_UID" OC_WORKER_GID="$WORKER_GID" OC_BLENDER="$BLENDER" OC_BLENDER_APP="$BLENDER_APP" \
  OC_BWRAP="$BWRAP" OC_INSTALL="$INSTALL_DIR" OC_STATE="$STATE_DIR" OC_SOCKET="$SOCKET" OC_MEMORY="$MEMORY_MB" OC_METAL="$ALLOW_METAL" \
  "$INSTALL_DIR/node" -e 'const e = process.env; process.stdout.write(JSON.stringify({ platform: e.OC_PLATFORM, nodeJobs: e.OC_NODE_JOBS === "true", ownerUid: +e.OC_OWNER_UID,
    ownerGid: +e.OC_OWNER_GID, ownerHome: e.OC_OWNER_HOME, workerName: e.OC_WORKER, workerUid: +e.OC_WORKER_UID, workerGid: +e.OC_WORKER_GID,
    blenderExe: e.OC_BLENDER, blenderApp: e.OC_BLENDER_APP || null, bwrap: e.OC_BWRAP || null, installDir: e.OC_INSTALL, stateDir: e.OC_STATE,
    socketPath: e.OC_SOCKET, memoryLimitMb: +e.OC_MEMORY, allowMetal: e.OC_METAL === "true" }))')"
"$INSTALL_DIR/node" "$INSTALL_DIR/launcher-daemon.mjs" --install "$INSTALL_ARGS" >/dev/null

if [ "$OS" = darwin ]; then
  PLIST=/Library/LaunchDaemons/com.sivants.orbit.compute-launcher.plist
  cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.sivants.orbit.compute-launcher</string>
  <key>ProgramArguments</key><array>
    <string>$INSTALL_DIR/node</string><string>$INSTALL_DIR/launcher-daemon.mjs</string>
    <string>--serve</string><string>$STATE_DIR/config.json</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>/var/log/orbit-compute-launcher.log</string>
</dict></plist>
PLIST
  chown root:wheel "$PLIST"; chmod 644 "$PLIST"
  launchctl bootstrap system "$PLIST"
else
  UNIT=/etc/systemd/system/orbit-compute-launcher.service
  cat > "$UNIT" <<UNIT
[Unit]
Description=Orbit compute launcher (starts Blender jobs as an isolated worker user)
After=local-fs.target

[Service]
ExecStart="$INSTALL_DIR/node" "$INSTALL_DIR/launcher-daemon.mjs" --serve "$STATE_DIR/config.json"
Restart=on-failure
User=root

[Install]
WantedBy=multi-user.target
UNIT
  chmod 644 "$UNIT"
  systemctl daemon-reload
  systemctl enable --now orbit-compute-launcher.service
fi
printf '{"installed":true,"platform":"%s","worker":"%s","installDir":"%s","stateDir":"%s"}\n' "$OS" "$WORKER" "$INSTALL_DIR" "$STATE_DIR"
