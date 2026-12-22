#!/usr/bin/env bash
set -euo pipefail

ENV_FILE="${ORBIT_MAC_RELEASE_ENV:-$HOME/.orbit-mac-notary.env}"

required=(
  APPLE_API_KEY
  APPLE_API_KEY_ID
  APPLE_TEAM_ID
)

using_vault=true
for name in "${required[@]}"; do
  [[ -n "${!name:-}" ]] || using_vault=false
done

if [[ "$using_vault" != true ]]; then
  if [[ ! -f "$ENV_FILE" ]]; then
    echo "[mac-release] Missing env file: $ENV_FILE" >&2
    echo "[mac-release] Configure all Apple credentials in the release vault or create ~/.orbit-mac-notary.env." >&2
    exit 1
  fi

  # shellcheck source=/dev/null
  source "$ENV_FILE"
  echo "[mac-release] Using Apple notarization credentials from $ENV_FILE."
else
  echo "[mac-release] Using vault-supplied Apple notarization credentials."
fi

for name in "${required[@]}"; do
  if [[ -z "${!name:-}" ]]; then
    echo "[mac-release] Missing required Apple notarization credential: $name" >&2
    exit 1
  fi
done

if [[ ! -f "$APPLE_API_KEY" ]]; then
  echo "[mac-release] APPLE_API_KEY file does not exist: $APPLE_API_KEY" >&2
  exit 1
fi

VERSION="$(node -p "require('./package.json').version")"
DMG_PATH="dist/Orbit-by-Sivants-${VERSION}-arm64.dmg"

# The CI test set must be green before anything is packaged. Same gate as the
# Windows installer; dist/RELEASE-TESTS-${VERSION}.md is the evidence that
# publish-release.mjs checks before it will fill a draft.
#
# The suite prints several hundred KB (tests echo queue migrations), and the
# Dispatch build log is capped at ~300 KB, so the verdict at the end was being
# cut off: 2.163.49 and 2.163.50 failed here with no record of which tests.
# Keep the full output in a file that outlives the release worktree and put
# only the verdict lines into the build log. The emergency override prompts on
# the terminal, so it runs unredirected.
if [[ "${ORBIT_SKIP_RELEASE_TESTS:-}" == "1" ]]; then
  bash scripts/release-tests.sh "$VERSION" || { echo "[mac-release] *** RELEASE TESTS FAILED - packaging stopped. Nothing was built. ***" >&2; exit 1; }
else
  RELEASE_TEST_LOG_DIR="${HOME}/.orbit/logs/builds"
  mkdir -p "$RELEASE_TEST_LOG_DIR"
  RELEASE_TEST_LOG="${RELEASE_TEST_LOG_DIR}/release-tests-${VERSION}-$(date +%Y%m%dT%H%M%S).log"
  echo "[mac-release] Running release tests; full output: $RELEASE_TEST_LOG"
  # set -e is on: capture the status instead of letting a failure exit here,
  # so the verdict lines below still reach the build log.
  RELEASE_TEST_STATUS=0
  bash scripts/release-tests.sh "$VERSION" > "$RELEASE_TEST_LOG" 2>&1 || RELEASE_TEST_STATUS=$?
  grep -E 'UNBASELINED FAILURE|Baseline check|BATCH TIMEOUT|WEDGED FILE|ISOLATION|CHILD TIMEOUT|Release tests|RELEASE TESTS|passed [0-9]+, failed [0-9]+' "$RELEASE_TEST_LOG" | tail -n 80 || true
  if [[ $RELEASE_TEST_STATUS -ne 0 ]]; then
    echo "[mac-release] *** RELEASE TESTS FAILED - packaging stopped. Nothing was built. Full output: $RELEASE_TEST_LOG ***" >&2
    exit 1
  fi
fi

echo "[mac-release] Building signed mac release."
export ORBIT_RELEASE_BUILD=1
# electron-builder 25 requires APPLE_API_ISSUER when APPLE_API_KEY is present,
# but Apple Individual API Keys must omit issuer. Build signed artifacts first,
# then notarize/staple the DMG directly with xcrun notarytool.
env -u APPLE_API_KEY -u APPLE_API_KEY_ID -u APPLE_API_ISSUER -u APPLE_TEAM_ID npm run dist:mac

if [[ ! -f "$DMG_PATH" ]]; then
  echo "[mac-release] DMG not found after build: $DMG_PATH" >&2
  exit 1
fi

echo "[mac-release] Submitting DMG for notarization..."
xcrun notarytool submit "$DMG_PATH" \
  --key "$APPLE_API_KEY" \
  --key-id "$APPLE_API_KEY_ID" \
  --wait

echo "[mac-release] Stapling notarization ticket..."
xcrun stapler staple "$DMG_PATH"
xcrun stapler validate "$DMG_PATH"

# Stapling rewrites the DMG in place, so the blockmap and latest-mac.yml that
# electron-builder produced before notarization describe the pre-staple bytes.
# Left stale, electron-updater rejects every mac update on a sha512 mismatch.
echo "[mac-release] Refreshing update metadata for the stapled DMG..."

case "$(uname -m)" in
  arm64) APP_BUILDER="node_modules/app-builder-bin/mac/app-builder_arm64" ;;
  *) APP_BUILDER="node_modules/app-builder-bin/mac/app-builder_amd64" ;;
esac

if [[ ! -x "$APP_BUILDER" ]]; then
  echo "[mac-release] app-builder not found or not executable: $APP_BUILDER" >&2
  exit 1
fi

YML_PATH="dist/latest-mac.yml"
if [[ ! -f "$YML_PATH" ]]; then
  echo "[mac-release] Update manifest not found: $YML_PATH" >&2
  exit 1
fi

# app-builder reports the size and sha512 of the file it just mapped, so the
# manifest is patched from the same measurement that regenerates the blockmap.
BLOCKMAP_JSON="$("$APP_BUILDER" blockmap --input "$DMG_PATH" --output "${DMG_PATH}.blockmap")"

node -e '
const { readFileSync, writeFileSync } = require("fs");
const [ymlPath, blockmapJson] = process.argv.slice(1);
const { size, sha512 } = JSON.parse(blockmapJson);
if (!size || !sha512) {
  console.error("[mac-release] app-builder returned no size/sha512 for the DMG.");
  process.exit(1);
}
const patched = readFileSync(ymlPath, "utf8")
  .replace(/^(\s*sha512: ).*$/gm, `$1${sha512}`)
  .replace(/^(\s*size: )\d+$/gm, `$1${size}`);
if (!patched.includes(sha512) || !patched.includes(String(size))) {
  console.error(`[mac-release] Failed to patch update metadata into ${ymlPath}.`);
  process.exit(1);
}
writeFileSync(ymlPath, patched);
console.log(`[mac-release] ${ymlPath} now points at the stapled DMG (size=${size}).`);
' "$YML_PATH" "$BLOCKMAP_JSON"

echo "[mac-release] Notarized DMG ready: $DMG_PATH"
