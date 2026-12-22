#!/usr/bin/env bash
set -euo pipefail

APP_NAME="Orbit by Sivants"
APP_PATH="/Applications/${APP_NAME}.app"
APP_ID="com.sivants.orbit"
WAKE_LABEL="com.sivants.orbit-wake"
TUNNEL_LABEL="com.sivants.orbit.tunnel"
PURGE=0

usage() {
  cat <<'USAGE'
Usage: scripts/uninstall-mac-orbit.sh [--purge]

Removes the installed macOS Orbit app and Orbit launch agents.

Options:
  --purge   Also delete local Orbit state, logs, preferences, and the Orbit
            vault master password from Keychain. Use this for first-run QA.
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --purge) PURGE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

echo "[orbit-uninstall] Quitting ${APP_NAME} if it is running..."
osascript -e "quit app \"${APP_NAME}\"" >/dev/null 2>&1 || true
sleep 1
pkill -f "${APP_NAME}" >/dev/null 2>&1 || true

unload_agent() {
  local label="$1"
  local plist="${HOME}/Library/LaunchAgents/${label}.plist"
  if [[ -f "$plist" ]]; then
    echo "[orbit-uninstall] Unloading ${label}..."
    launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true
    rm -f "$plist"
  fi
}

unload_agent "$TUNNEL_LABEL"
unload_agent "$WAKE_LABEL"

if [[ -d "$APP_PATH" ]]; then
  echo "[orbit-uninstall] Removing ${APP_PATH}..."
  rm -rf "$APP_PATH"
fi

if [[ "$PURGE" -eq 1 ]]; then
  echo "[orbit-uninstall] Purging local Orbit state..."
  rm -rf "${HOME}/.orbit"
  rm -rf "${HOME}/Library/Application Support/orbit"
  rm -rf "${HOME}/Library/Preferences/${APP_ID}.plist"
  rm -rf "${HOME}/Library/Saved Application State/${APP_ID}.savedState"
  rm -rf "${HOME}/Library/Caches/${APP_ID}"
  security delete-generic-password \
    -s "$APP_ID" \
    -a "vault-master-password" >/dev/null 2>&1 || true
fi

echo "[orbit-uninstall] Done."
if [[ "$PURGE" -ne 1 ]]; then
  echo "[orbit-uninstall] Local Orbit state was preserved. Re-run with --purge for first-run QA."
fi
