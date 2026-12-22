#!/bin/bash
set -euo pipefail

export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
systemctl --user stop \
  orbit-gate-b1-secret-service.service orbit-gate-b1-bus.service \
  2>/dev/null || true
rm -f "$XDG_RUNTIME_DIR/orbit-gate-b1-bus"

# The disposable distro began without a keyring. Remove only the collection
# created by this Gate B1 run so the random test credential cannot remain.
rm -f "$HOME/.local/share/keyrings/Default_keyring.keyring" \
  "$HOME/.local/share/keyrings/default"
rmdir "$HOME/.local/share/keyrings" 2>/dev/null || true
rm -rf "$HOME/.local/orbit-gate-b1/work/.gate-b1-fixture"

