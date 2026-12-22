#!/bin/bash
set -euo pipefail

readonly ROOT=/var/tmp/orbit-gate-b3-build
readonly SOURCE="$ROOT/source"
readonly NODE_VERSION=20.18.3
readonly NODE_SHA256=595bcc9a28e6d1ee5fc7277b5c3cb029275b98ec0524e162a0c566c992a7ee5c
readonly NODE_ARCHIVE="node-v${NODE_VERSION}-linux-x64.tar.xz"
readonly NODE_ROOT="$ROOT/node-v${NODE_VERSION}-linux-x64"
readonly VERSION_A=2.163.9
readonly VERSION_B=2.163.10
readonly VERSION_C=2.163.11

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
wget --https-only -q "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"
wget --https-only -q -O "$NODE_ARCHIVE.part" "https://nodejs.org/dist/v${NODE_VERSION}/${NODE_ARCHIVE}"
mv "$NODE_ARCHIVE.part" "$NODE_ARCHIVE"
echo "$NODE_SHA256  $NODE_ARCHIVE" | sha256sum --check
grep " $NODE_ARCHIVE$" SHASUMS256.txt | grep -F "$NODE_SHA256" >/dev/null
tar -xJf "$NODE_ARCHIVE" -C "$ROOT"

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
  "$ROOT/artifacts/orbit-node-$VERSION_A"

cp -a "$SOURCE" "$ROOT/source-b"
node - "$ROOT/source-b" "$VERSION_B" <<'NODE'
const fs = require('fs');
const [root, version] = process.argv.slice(2);
for (const name of ['package.json', 'package-lock.json']) {
  const path = `${root}/${name}`;
  const value = JSON.parse(fs.readFileSync(path));
  value.version = version;
  if (value.packages?.['']) value.packages[''].version = version;
  fs.writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}
NODE
node "$ROOT/source-b/scripts/wsl-node/build-artifact.mjs" "$ROOT/source-b" "$SOURCE" "$ROOT/electron-dist" \
  "$ROOT/artifacts/orbit-node-$VERSION_B"

cp -a "$ROOT/artifacts/orbit-node-$VERSION_B" "$ROOT/artifacts/orbit-node-$VERSION_C"
node - "$ROOT/artifacts/orbit-node-$VERSION_C" "$VERSION_C" "$SOURCE" <<'NODE'
(async () => {
  const fs = require('fs');
  const { pathToFileURL } = require('url');
  const [root, version, source] = process.argv.slice(2);
  const pkgPath = `${root}/app/package.json`;
  const pkg = JSON.parse(fs.readFileSync(pkgPath));
  pkg.version = version;
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  fs.writeFileSync(`${root}/app/src/index.js`, "process.stderr.write('Gate B3 unhealthy fixture\\n'); process.exit(78);\\n");
  const contract = await import(pathToFileURL(`${source}/scripts/wsl-node/package-contract.mjs`));
  const manifestPath = `${root}/manifest.json`;
  const manifest = JSON.parse(fs.readFileSync(manifestPath));
  manifest.applicationVersion = version;
  manifest.files = await contract.collectManifestFiles(root);
  fs.writeFileSync(manifestPath, contract.canonicalManifest(manifest));
})().catch(error => { console.error(error); process.exit(1); });
NODE

for version in "$VERSION_A" "$VERSION_B" "$VERSION_C"; do
  python3 "$SOURCE/scripts/wsl-node/verify-package.py" "$ROOT/artifacts/orbit-node-$version" >/dev/null
done
node - "$ROOT/artifacts" <<'NODE'
const { createHash } = require('crypto');
const { readFileSync } = require('fs');
for (const version of ['2.163.9', '2.163.10', '2.163.11']) {
  const path = `${process.argv[2]}/orbit-node-${version}/manifest.json`;
  console.log(JSON.stringify({ version, manifestSha256: createHash('sha256').update(readFileSync(path)).digest('hex') }));
}
NODE
