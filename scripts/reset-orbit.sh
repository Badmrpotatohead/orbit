#!/usr/bin/env bash
# Factory reset for the Linux Orbit build (parity with reset-orbit.cmd and
# reset-orbit.command). Wipes all Orbit DATA/settings for this user WITHOUT
# removing the app, so the next launch runs first-run onboarding.
set -u

APP_NAME="Orbit by Sivants"
APP_ID="com.sivants.orbit"
CONFIG_HOME="${XDG_CONFIG_HOME:-${HOME}/.config}"
CACHE_HOME="${XDG_CACHE_HOME:-${HOME}/.cache}"
CONFIG_PATH="${HOME}/.orbit/config.json"
PROJECTS_ROOT="${HOME}/Projects"

if [ -r "${CONFIG_PATH}" ]; then
  if command -v node >/dev/null 2>&1; then
    CONFIG_PROJECTS_ROOT="$(node -e 'try{const r=String(require(process.argv[1]).projectsRoot||"");if(r.startsWith("/"))process.stdout.write(r)}catch{}' "${CONFIG_PATH}" 2>/dev/null || true)"
  else
    CONFIG_PROJECTS_ROOT="$(sed -n 's/.*"projectsRoot"[[:space:]]*:[[:space:]]*"\(\/[^"]*\)".*/\1/p' "${CONFIG_PATH}" | head -n1)"
  fi
  case "${CONFIG_PROJECTS_ROOT:-}" in
    /*) PROJECTS_ROOT="${CONFIG_PROJECTS_ROOT}" ;;
  esac
fi
if [ -d "${PROJECTS_ROOT}" ]; then
  PROJECTS_ROOT="$(cd "${PROJECTS_ROOT}" && pwd -P)"
fi
QUBIC_DIR="${PROJECTS_ROOT%/}/Qubic"

echo "=================================================="
echo "   RESET ORBIT TO FACTORY STATE (Linux)"
echo "=================================================="
echo
echo "This PERMANENTLY DELETES all Orbit data for your user account:"
echo "  ~/.orbit                     (config, projects, Memtrace, vault, logs)"
echo "  ${CONFIG_HOME}/${APP_NAME}"
echo "  ${CACHE_HOME}/${APP_NAME} and the updater cache"
echo "  ${CONFIG_HOME}/autostart/orbit-by-sivants.desktop"
echo "  ${QUBIC_DIR} (the onboarding demo project only)"
echo
echo "Other project directories under ${PROJECTS_ROOT} are untouched."
echo "The Orbit app is NOT removed - only its data. Next launch = fresh onboarding."
echo
printf 'Type RESET (all caps) to confirm, anything else cancels: '
read -r CONF
if [ "${CONF}" != "RESET" ]; then
  echo
  echo "Cancelled - nothing was deleted."
  exit 0
fi

echo
echo "Quitting ${APP_NAME} if it is running..."
pkill -f "orbit-by-sivants" >/dev/null 2>&1 || true
pkill -f "Orbit-by-Sivants.*AppImage" >/dev/null 2>&1 || true
sleep 1

echo "Removing Orbit data..."
QUBIC_PARENT="${QUBIC_DIR%/Qubic}"
if [ "${QUBIC_DIR}" != "${PROJECTS_ROOT}" ] \
  && [ "${QUBIC_DIR##*/}" = "Qubic" ] \
  && [ "${QUBIC_PARENT}" = "${PROJECTS_ROOT%/}" ]; then
  rm -rf -- "${QUBIC_DIR}"
else
  echo "Safety check failed; demo Qubic directory was not removed."
fi
rm -rf -- "${HOME}/.orbit"
rm -rf -- "${CONFIG_HOME}/${APP_NAME}" "${CONFIG_HOME}/orbit"
rm -rf -- "${CACHE_HOME}/${APP_NAME}" "${CACHE_HOME}/orbit-updater" "${CACHE_HOME}/orbit-by-sivants-updater"
rm -f -- "${CONFIG_HOME}/autostart/orbit-by-sivants.desktop"

if command -v secret-tool >/dev/null 2>&1; then
  echo "Removing vault keys from the system keyring..."
  secret-tool clear service "${APP_ID}" >/dev/null 2>&1 || true
fi

echo
echo "Done - Orbit has been reset to a clean state."
echo "Launch Orbit to start fresh onboarding."
exit 0
