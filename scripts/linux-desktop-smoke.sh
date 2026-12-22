#!/usr/bin/env bash
# Launch a packaged Linux build headlessly and prove it boots end to end:
# the launcher starts Electron, the server child comes online and answers
# /api/health, and the main window loads. Uses a throwaway HOME so it never
# touches a real Orbit install.
#
# Usage: scripts/linux-desktop-smoke.sh [dist/linux-unpacked] [timeout-seconds]
# Needs: xvfb-run, dbus-run-session (Ubuntu: xvfb dbus-x11), curl.
set -euo pipefail

APP_DIR="$(cd "${1:-dist/linux-unpacked}" && pwd -P)"
TIMEOUT="${2:-120}"
EXE="$(node -p "require('./package.json').build.linux.executableName")"
SMOKE_HOME="$(mktemp -d -t orbit-linux-smoke-XXXXXX)"
PORT=4853
LOG="${SMOKE_HOME}/smoke-stdout.log"

cleanup() {
  if [[ -n "${APP_PID:-}" ]]; then
    pkill -TERM -P "${APP_PID}" 2>/dev/null || true
    kill -TERM "${APP_PID}" 2>/dev/null || true
    sleep 2
    pkill -KILL -P "${APP_PID}" 2>/dev/null || true
    kill -KILL "${APP_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT

echo "[linux-smoke] launching ${APP_DIR}/${EXE} (HOME=${SMOKE_HOME})"
# Root cannot use Chromium's sandbox at all; CI runners and containers are root.
EXTRA_ARGS=()
if [[ "$(id -u)" == "0" ]]; then EXTRA_ARGS+=(--no-sandbox); fi

HOME="${SMOKE_HOME}" XDG_CONFIG_HOME="${SMOKE_HOME}/.config" \
  xvfb-run -a -s "-screen 0 1600x1000x24" \
  dbus-run-session -- "${APP_DIR}/${EXE}" "${EXTRA_ARGS[@]}" > "${LOG}" 2>&1 &
APP_PID=$!

deadline=$((SECONDS + TIMEOUT))
health=""
while (( SECONDS < deadline )); do
  if ! kill -0 "${APP_PID}" 2>/dev/null; then
    echo "[linux-smoke] FAIL: Orbit exited during startup" >&2
    tail -n 60 "${LOG}" >&2 || true
    exit 1
  fi
  health="$(curl -s -m 3 --noproxy '*' "http://127.0.0.1:${PORT}/api/health" || true)"
  if [[ "${health}" == *'"ok":true'* && "${health}" == *'"ready":true'* ]]; then
    break
  fi
  sleep 2
done

if [[ "${health}" != *'"ok":true'* ]]; then
  echo "[linux-smoke] FAIL: /api/health did not report ready within ${TIMEOUT}s" >&2
  tail -n 60 "${SMOKE_HOME}/.orbit/logs/server.log" >&2 2>/dev/null || true
  tail -n 60 "${LOG}" >&2 || true
  exit 1
fi
echo "[linux-smoke] server online: ${health:0:120}"

if grep -q "signal=SIGTRAP\|signal=SIGSEGV" "${SMOKE_HOME}/.orbit/logs/server.log" 2>/dev/null; then
  echo "[linux-smoke] FAIL: the server child crashed at least once before coming online" >&2
  grep "signal=" "${SMOKE_HOME}/.orbit/logs/server.log" >&2
  exit 1
fi

dashboard="$( (curl -s -m 5 --noproxy '*' "http://127.0.0.1:${PORT}/" || true) | tr -d '\000')"
if [[ "${dashboard}" != *"<html"* ]]; then
  echo "[linux-smoke] FAIL: the dashboard page did not load" >&2
  exit 1
fi
echo "[linux-smoke] passed"
