#!/usr/bin/env bash
# Build the Linux release (AppImage + .deb, x64) on a Linux build machine.
# Mirrors scripts/build-mac-release.sh: the release test gate runs first and
# nothing is packaged unless it passes. Linux packages are not code-signed;
# electron-updater verifies AppImage updates with the sha512 in latest-linux.yml.
set -euo pipefail

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "[linux-release] Build the Linux release on Linux (native modules are compiled for the host)." >&2
  exit 1
fi

VERSION="$(node -p "require('./package.json').version")"

if [[ "${ORBIT_SKIP_RELEASE_TESTS:-}" == "1" ]]; then
  bash scripts/release-tests.sh "$VERSION" || { echo "[linux-release] *** RELEASE TESTS FAILED - packaging stopped. Nothing was built. ***" >&2; exit 1; }
else
  RELEASE_TEST_LOG_DIR="${HOME}/.orbit/logs/builds"
  mkdir -p "$RELEASE_TEST_LOG_DIR"
  RELEASE_TEST_LOG="${RELEASE_TEST_LOG_DIR}/release-tests-${VERSION}-linux-$(date +%Y%m%dT%H%M%S).log"
  echo "[linux-release] Running release tests; full output: $RELEASE_TEST_LOG"
  RELEASE_TEST_STATUS=0
  bash scripts/release-tests.sh "$VERSION" > "$RELEASE_TEST_LOG" 2>&1 || RELEASE_TEST_STATUS=$?
  grep -E 'UNBASELINED FAILURE|Baseline check|BATCH TIMEOUT|WEDGED FILE|ISOLATION|CHILD TIMEOUT|Release tests|RELEASE TESTS|passed [0-9]+, failed [0-9]+' "$RELEASE_TEST_LOG" | tail -n 80 || true
  if [[ $RELEASE_TEST_STATUS -ne 0 ]]; then
    echo "[linux-release] *** RELEASE TESTS FAILED - packaging stopped. Nothing was built. Full output: $RELEASE_TEST_LOG ***" >&2
    exit 1
  fi
fi

echo "[linux-release] Building Linux release ${VERSION}."
export ORBIT_RELEASE_BUILD=1
npm run dist:linux

for artifact in "dist/Orbit-by-Sivants-${VERSION}-x86_64.AppImage" "dist/Orbit-by-Sivants-${VERSION}-amd64.deb" "dist/latest-linux.yml"; do
  if [[ ! -f "$artifact" ]]; then
    echo "[linux-release] Expected artifact missing: $artifact" >&2
    ls -la dist >&2 || true
    exit 1
  fi
done

echo "[linux-release] Smoke-checking the packaged app..."
node scripts/verify-linux-package.mjs "dist/linux-unpacked"

echo "[linux-release] Done:"
ls -la dist/*.AppImage dist/*.deb dist/latest-linux.yml
