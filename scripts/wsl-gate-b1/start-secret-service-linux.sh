#!/bin/bash
set -euo pipefail

export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
BUS_PATH="$XDG_RUNTIME_DIR/orbit-gate-b1-bus"

systemctl --user stop \
  orbit-gate-b1-secret-service.service orbit-gate-b1-bus.service \
  2>/dev/null || true
rm -f "$BUS_PATH"
systemd-run --user --unit=orbit-gate-b1-bus --property=Type=simple \
  /usr/bin/dbus-daemon --session --address="unix:path=$BUS_PATH" \
  --nofork --nopidfile
for _ in 1 2 3 4 5; do
  test -S "$BUS_PATH" && break
  sleep 1
done
test -S "$BUS_PATH"
systemd-run --user --unit=orbit-gate-b1-secret-service --property=Type=simple \
  --setenv="DBUS_SESSION_BUS_ADDRESS=unix:path=$BUS_PATH" \
  /usr/bin/gnome-keyring-daemon --foreground --components=secrets
systemctl --user is-active --quiet orbit-gate-b1-bus.service
systemctl --user is-active --quiet orbit-gate-b1-secret-service.service

