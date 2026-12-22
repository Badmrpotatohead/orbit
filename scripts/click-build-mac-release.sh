#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

LOG_DIR="$HOME/Desktop"
LOG_FILE="$LOG_DIR/orbit-mac-release-$(date +%Y%m%d-%H%M%S).log"

exec > >(tee -a "$LOG_FILE") 2>&1

echo "=== Orbit Mac Release Build ==="
echo "Repo: $ROOT"
echo "Log:  $LOG_FILE"
echo

if [[ ! -f "${ORBIT_MAC_RELEASE_ENV:-$HOME/.orbit-mac-notary.env}" ]]; then
  echo "[release-click] Missing Apple notarization env: ${ORBIT_MAC_RELEASE_ENV:-$HOME/.orbit-mac-notary.env}" >&2
  exit 1
fi

export ORBIT_RELEASE_BUILD=1

echo "[release-click] Pulling latest Orbit..."
git fetch origin --prune
git pull --ff-only --autostash origin "$(git branch --show-current)"

OLD_VERSION="$(node -p "require('./package.json').version")"
echo "[release-click] Bumping patch version from ${OLD_VERSION}..."
npm version patch --no-git-tag-version
NEW_VERSION="$(node -p "require('./package.json').version")"
echo "[release-click] Version is now ${NEW_VERSION}."

echo "[release-click] Building signed/notarized mac release..."
npm run release:mac

DMG_PATH="dist/Orbit-by-Sivants-${NEW_VERSION}-arm64.dmg"
if [[ ! -f "$DMG_PATH" ]]; then
  echo "[release-click] Expected DMG not found: $DMG_PATH" >&2
  exit 1
fi

echo "[release-click] Verifying DMG/app..."
xcrun stapler validate "$DMG_PATH"
mount_point="$(hdiutil attach -nobrowse -readonly "$DMG_PATH" | awk '/\/Volumes\// {print substr($0, index($0, "/Volumes/")); exit}')"
cleanup() {
  if [[ -n "${mount_point:-}" ]]; then
    hdiutil detach "$mount_point" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT
spctl --assess --type execute --verbose=4 "$mount_point/Orbit by Sivants.app"
codesign --verify --deep --strict --verbose=2 "$mount_point/Orbit by Sivants.app"
if [[ -e "$mount_point/Orbit by Sivants.app/Contents/Resources/memtrace/memtrace-oem-key.json" ]]; then
  echo "[release-click] Forbidden baked Memtrace OEM key found in release app." >&2
  exit 1
fi
cleanup
trap - EXIT

echo
echo "[release-click] Done."
echo "[release-click] DMG: $ROOT/$DMG_PATH"
echo "[release-click] SHA-256:"
shasum -a 256 "$DMG_PATH"
