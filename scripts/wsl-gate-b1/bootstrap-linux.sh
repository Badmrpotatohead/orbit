#!/bin/bash
set -euo pipefail

ROOT="${ORBIT_GATE_B1_ROOT:-$HOME/.local/orbit-gate-b1}"
NODE_VERSION=20.18.3
NODE_SHA256=595bcc9a28e6d1ee5fc7277b5c3cb029275b98ec0524e162a0c566c992a7ee5c
NODE_ARCHIVE="node-v${NODE_VERSION}-linux-x64.tar.xz"
NODE_URL="https://nodejs.org/dist/v${NODE_VERSION}/${NODE_ARCHIVE}"
NODE_ROOT="$ROOT/runtime/node-v${NODE_VERSION}-linux-x64"

reject_windows_path() {
  case "${1//\\//}" in
    /mnt/[a-zA-Z]/*|//*|*"/Windows/"*|*"/Program Files/"*)
      echo "Rejected Windows/interop path: $1" >&2
      exit 1
      ;;
  esac
}

for candidate in "$ROOT" "$PWD" "${TMPDIR:-/tmp}"; do
  reject_windows_path "$candidate"
done
test "$(stat -f -c %T "$ROOT")" != "9p"

mkdir -p "$ROOT"/{downloads,runtime,work,cache,state,evidence}
cd "$ROOT/downloads"
wget --https-only -q "$NODE_URL" "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"
actual="$(sha256sum "$NODE_ARCHIVE" 2>/dev/null | awk '{print $1}' || true)"
if test "$actual" != "$NODE_SHA256"; then
  wget --https-only -q -O "$NODE_ARCHIVE.part" "$NODE_URL"
  mv "$NODE_ARCHIVE.part" "$NODE_ARCHIVE"
fi
echo "$NODE_SHA256  $NODE_ARCHIVE" | sha256sum --check
grep " $NODE_ARCHIVE$" SHASUMS256.txt | grep -F "$NODE_SHA256" >/dev/null

if test ! -x "$NODE_ROOT/bin/node"; then
  tar -xJf "$NODE_ARCHIVE" -C "$ROOT/runtime"
fi
export PATH="$NODE_ROOT/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export npm_config_cache="$ROOT/cache/npm"
export npm_config_update_notifier=false npm_config_audit=false npm_config_fund=false
unset NODE_PATH

for executable in node npm npx python3 make gcc g++; do
  resolved="$(readlink -f "$(command -v "$executable")")"
  reject_windows_path "$resolved"
done
test "$(node --version)" = "v$NODE_VERSION"

cd "$ROOT/work"
cp "$ORBIT_GATE_B1_STAGING/package.json" package.json
cp "$ORBIT_GATE_B1_STAGING/native-smoke.cjs" native-smoke.cjs
npm install --ignore-scripts
node node_modules/electron/install.js
for native_module in better-sqlite3 node-pty keytar; do
  node_modules/.bin/electron-rebuild --version 33.4.11 --force --module-dir . \
    --which-module "$native_module"
done

"$ORBIT_GATE_B1_STAGING/start-secret-service-linux.sh"
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/orbit-gate-b1-bus"
set +e
ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron ./native-smoke.cjs
smoke_status=$?
set -e
"$ORBIT_GATE_B1_STAGING/cleanup-linux.sh"
exit "$smoke_status"
