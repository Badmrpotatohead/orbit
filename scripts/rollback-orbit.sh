#!/usr/bin/env bash
# Orbit rollback shortcut for Linux (#7582 parity with rollback-orbit.cmd).
#
# Works in two places and does the same thing in both:
#   * from a checkout  - <repo>/scripts/rollback-orbit.sh
#   * from a .deb install - /opt/Orbit by Sivants/resources/rollback-orbit.sh
#
# It runs the SAME CLI `npm run rollback` runs. The CLI picks the newest
# published release older than the installed build, downloads it, verifies its
# sha512 against that release's latest-linux.yml, snapshots your data, and only
# then installs it (AppImage: replaced in place; .deb: opened in your package
# installer, which asks for your password).
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PACKAGED_ASAR="${HERE}/app.asar"

if [ -f "${PACKAGED_ASAR}" ]; then
  APP_EXE="${HERE}/../orbit-by-sivants"
  if [ ! -x "${APP_EXE}" ]; then
    echo "Could not find the Orbit executable next to ${HERE} (expected ${APP_EXE})." >&2
    exit 2
  fi
  echo "Running Orbit's rollback from the installed build..."
  ELECTRON_RUN_AS_NODE=1 "${APP_EXE}" "${PACKAGED_ASAR}/scripts/rollback-orbit.mjs" "$@"
  CODE=$?
elif [ -f "${HERE}/../src/rollback.js" ]; then
  if ! command -v node >/dev/null 2>&1; then
    echo "Node.js was not found on PATH; this checkout copy of the script needs it." >&2
    exit 2
  fi
  node "${HERE}/rollback-orbit.mjs" "$@"
  CODE=$?
else
  echo "Could not find the Orbit rollback entry point next to this script (${HERE})." >&2
  echo "Run it from a source checkout instead: npm run rollback -- --dry-run" >&2
  exit 2
fi

echo
if [ "${CODE}" = "0" ]; then
  echo "Rollback finished."
else
  echo "Rollback exited with code ${CODE}. Read the messages above for the reason."
  echo "Nothing was installed if the hash check or the snapshot failed."
fi
exit "${CODE}"
