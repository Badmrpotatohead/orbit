#!/usr/bin/env bash
# --- Release tests before packaging (macOS/Linux) -----------------------------
# Runs the file set CI's `npm run test:default` runs, with the existing
# known-failure baseline, and stops the release build when a failure is NOT in
# scripts/test-failure-baseline.json. Called by scripts/build-mac-release.sh
# before electron-builder runs; safe to run on its own.
#
#   bash scripts/release-tests.sh                  normal run
#   ORBIT_SKIP_RELEASE_TESTS=1 bash scripts/release-tests.sh   emergency override
#
# Exit codes: 0 = tests passed, or the override was confirmed and recorded;
#             1 = tests failed, the override was not confirmed, or the recorded
#                 skip could not be written.
#
# The confirmation is deliberately a typed phrase. The override is never
# silent: it is written into dist/RELEASE-TESTS-<version>.md as "tests skipped",
# and scripts/publish-release.mjs accepts that file only as a recorded override.
set -uo pipefail

RELEASE_TESTS_VERSION="${1:-<version>}"
cd "$(dirname "${BASH_SOURCE[0]}")/.."

if [[ "${ORBIT_SKIP_RELEASE_TESTS:-}" == "1" ]]; then
  echo "**************************************************"
  echo "  RELEASE TESTS SKIPPED - EMERGENCY OVERRIDE"
  echo "  ORBIT_SKIP_RELEASE_TESTS=1 is set: the CI test"
  echo "  set will NOT run against this build, and"
  echo "  dist/RELEASE-TESTS-${RELEASE_TESTS_VERSION}.md"
  echo "  will record \"tests skipped\" for the release record."
  echo "**************************************************"
  echo
  if ! read -r -p "Type SKIP TESTS to confirm, or Ctrl+C to abort: " release_tests_confirm; then
    echo "*** No confirmation was read - build cancelled. ***" >&2
    exit 1
  fi
  if [[ "$release_tests_confirm" != "SKIP TESTS" ]]; then
    echo "*** Confirmation did not match - build cancelled. ***" >&2
    exit 1
  fi
  if ! node scripts/release-test-gate.mjs --record-skip; then
    echo "*** The recorded skip could not be written - build cancelled. ***" >&2
    exit 1
  fi
  exit 0
fi

echo "Running release tests (the CI test:default file set)..."
if ! node scripts/release-test-gate.mjs; then
  echo
  echo "**************************************************" >&2
  echo "  RELEASE TESTS FAILED - packaging stopped." >&2
  echo "  The new failures are listed above, and in" >&2
  echo "  dist/RELEASE-TESTS-${RELEASE_TESTS_VERSION}.md" >&2
  echo >&2
  echo "  EMERGENCY OVERRIDE (recorded as \"tests skipped\"):" >&2
  echo "    ORBIT_SKIP_RELEASE_TESTS=1 bash scripts/release-tests.sh" >&2
  echo "  and type the confirmation it asks for." >&2
  echo "**************************************************" >&2
  echo >&2
  exit 1
fi
echo "Release tests passed."
exit 0
