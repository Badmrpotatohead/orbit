#!/bin/bash
set -euo pipefail

readonly ROOT=/var/tmp/orbit-phase7c2-5824-build
readonly SOURCE="$ROOT/source"
readonly NODE_VERSION=20.18.3
readonly NODE_SHA256=595bcc9a28e6d1ee5fc7277b5c3cb029275b98ec0524e162a0c566c992a7ee5c
readonly NODE_ARCHIVE="node-v${NODE_VERSION}-linux-x64.tar.xz"
readonly NODE_ROOT="$ROOT/node-v${NODE_VERSION}-linux-x64"
readonly VERSION=2.163.12

test "$(id -u)" -eq 0
test "$(uname -m)" = x86_64
test "$(stat -f -c %T "$ROOT")" != 9p
case "$ROOT:$SOURCE" in *"/mnt/"*|*\\*) exit 90 ;; esac

export DEBIAN_FRONTEND=noninteractive
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
apt-get update
apt-get install -y --no-install-recommends \
  build-essential ca-certificates libasound2 libatk-bridge2.0-0 libatk1.0-0 \
  libcups2 libdrm2 libgbm1 libgtk-3-0 libnss3 libsecret-1-dev pkg-config \
  python3 python3-cryptography wget xz-utils

mkdir -p "$ROOT/downloads" "$ROOT/cache"
cd "$ROOT/downloads"
if ! test -f SHASUMS256.txt; then
  wget --https-only -q "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"
fi
if ! test -f "$NODE_ARCHIVE"; then
  wget --https-only -q -O "$NODE_ARCHIVE.part" "https://nodejs.org/dist/v${NODE_VERSION}/${NODE_ARCHIVE}"
  mv "$NODE_ARCHIVE.part" "$NODE_ARCHIVE"
fi
echo "$NODE_SHA256  $NODE_ARCHIVE" | sha256sum --check
grep " $NODE_ARCHIVE$" SHASUMS256.txt | grep -F "$NODE_SHA256" >/dev/null
if ! test -x "$NODE_ROOT/bin/node"; then tar -xJf "$NODE_ARCHIVE" -C "$ROOT"; fi

export PATH="$NODE_ROOT/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export npm_config_cache="$ROOT/cache"
export npm_config_update_notifier=false npm_config_audit=false npm_config_fund=false
unset NODE_PATH
test "$(node --version)" = "v$NODE_VERSION"
for tool in node npm npx python3 make gcc g++; do
  case "$(readlink -f "$(command -v "$tool")")" in /mnt/*|*\\*) exit 91 ;; esac
done

cd "$SOURCE"
npm ci --ignore-scripts
node node_modules/electron/install.js
for native_module in better-sqlite3 node-pty keytar; do
  node_modules/.bin/electron-rebuild --version 33.4.11 --force --module-dir . --which-module "$native_module"
done
cp -a node_modules/electron/dist "$ROOT/electron-dist"
npm prune --omit=dev --ignore-scripts

mkdir -p "$ROOT/artifacts"
node scripts/wsl-node/build-artifact.mjs "$SOURCE" "$SOURCE" "$ROOT/electron-dist" \
  "$ROOT/artifacts/orbit-node-$VERSION"
python3 "$SOURCE/scripts/wsl-node/verify-package.py" "$ROOT/artifacts/orbit-node-$VERSION"
sha256sum "$ROOT/artifacts/orbit-node-$VERSION/manifest.json"
tar -C "$ROOT/artifacts" -czf "$ROOT/orbit-node-$VERSION.tar.gz" "orbit-node-$VERSION"
sha256sum "$ROOT/orbit-node-$VERSION.tar.gz"
