#!/usr/bin/env bash
# Double-clickable factory reset for the macOS Orbit build.
# Wipes all Orbit DATA/settings on this Mac WITHOUT removing the app itself,
# so the next launch runs first-run onboarding from a clean slate.
# (The Orbit.app in /Applications is left in place — this is a reset, not an uninstall.)
set -u

APP_NAME="Orbit by Sivants"
APP_ID="com.sivants.orbit"
CONFIG_PATH="${HOME}/.orbit/config.json"
PROJECTS_ROOT="${HOME}/Projects"

if [ -r "${CONFIG_PATH}" ]; then
  CONFIG_PROJECTS_ROOT="$(/usr/bin/plutil -extract projectsRoot raw -o - "${CONFIG_PATH}" 2>/dev/null || true)"
  case "${CONFIG_PROJECTS_ROOT}" in
    /*) PROJECTS_ROOT="${CONFIG_PROJECTS_ROOT}" ;;
  esac
fi

if [ -d "${PROJECTS_ROOT}" ]; then
  PROJECTS_ROOT="$(cd "${PROJECTS_ROOT}" && pwd -P)"
fi
QUBIC_DIR="${PROJECTS_ROOT%/}/Qubic"

echo "=================================================="
echo "   RESET ORBIT TO FACTORY STATE (macOS)"
echo "=================================================="
echo
echo "This PERMANENTLY DELETES all Orbit data for your user account:"
echo "  ~/.orbit                                        (config, projects, Memtrace, vault, logs)"
echo "  ~/Library/Application Support/${APP_NAME}"
echo "  ~/Library/Caches, Logs, Preferences, Saved State for Orbit"
echo "  ${QUBIC_DIR} (the onboarding demo project only)"
echo
echo "Other project directories under ${PROJECTS_ROOT} are untouched."
echo "The Orbit app is NOT removed — only its data. Next launch = fresh onboarding."
echo
printf 'Type RESET (all caps) to confirm, anything else cancels: '
read -r CONF
if [ "${CONF}" != "RESET" ]; then
  echo
  echo "Cancelled — nothing was deleted."
  echo
  read -r -p "Press Return to close." _
  exit 0
fi

echo
echo "Quitting ${APP_NAME} if it is running..."
osascript -e "quit app \"${APP_NAME}\"" >/dev/null 2>&1 || true
sleep 1
pkill -f "${APP_NAME}" >/dev/null 2>&1 || true

echo "Removing Orbit data..."
QUBIC_PARENT="${QUBIC_DIR%/Qubic}"
if [ "${QUBIC_DIR}" != "${PROJECTS_ROOT}" ] \
  && [ "${QUBIC_DIR##*/}" = "Qubic" ] \
  && [ "${QUBIC_PARENT}" = "${PROJECTS_ROOT%/}" ]; then
  rm -rf -- "${QUBIC_DIR}"
else
  echo "Safety check failed; demo Qubic directory was not removed."
fi
rm -rf "${HOME}/.orbit"
rm -rf "${HOME}/Library/Application Support/${APP_NAME}"
rm -rf "${HOME}/Library/Application Support/orbit"
rm -rf "${HOME}/Library/Caches/${APP_NAME}"
rm -rf "${HOME}/Library/Caches/${APP_ID}"
rm -rf "${HOME}/Library/Caches/${APP_ID}.ShipIt"
rm -rf "${HOME}/Library/Application Support/Caches/${APP_ID}.ShipIt"
rm -rf "${HOME}/Library/Logs/${APP_NAME}"
rm -rf "${HOME}/Library/Preferences/${APP_ID}.plist"
rm -rf "${HOME}/Library/Saved Application State/${APP_ID}.savedState"

echo "Removing vault master key from Keychain..."
security delete-generic-password -s "${APP_ID}" -a "vault-master-password" >/dev/null 2>&1 || true

echo
echo "Done — Orbit has been reset to a clean state."
echo "Launch Orbit to start fresh onboarding."
echo
read -r -p "Press Return to close." _
exit 0
