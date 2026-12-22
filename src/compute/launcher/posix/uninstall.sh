#!/bin/sh
# Orbit compute launcher - uninstall on macOS or Linux (prompt #8624).
# Stops and removes the service (which ends any running job), kills anything
# still running as the worker, deletes the worker user and every launcher file.
#
#   sudo sh uninstall.sh
set -u
[ "$(id -u)" = "0" ] || { echo "Uninstalling the compute launcher needs administrator rights (run it with sudo)." >&2; exit 1; }
case "$(uname -s)" in
  Darwin)
    WORKER=_orbitcomputeworker
    PLIST=/Library/LaunchDaemons/com.sivants.orbit.compute-launcher.plist
    launchctl bootout system "$PLIST" 2>/dev/null || true
    rm -f "$PLIST"
    pkill -KILL -u "$WORKER" 2>/dev/null || true
    dscl . -delete "/Users/$WORKER" 2>/dev/null || true
    dscl . -delete "/Groups/$WORKER" 2>/dev/null || true
    rm -rf "/Library/Application Support/Orbit Compute Launcher" "/Library/Application Support/OrbitCompute"
    rm -f /var/run/orbit-compute-launcher.sock
    ;;
  Linux)
    WORKER=orbit-compute-worker
    systemctl disable --now orbit-compute-launcher.service 2>/dev/null || true
    rm -f /etc/systemd/system/orbit-compute-launcher.service
    systemctl daemon-reload 2>/dev/null || true
    pkill -KILL -u "$WORKER" 2>/dev/null || true
    userdel "$WORKER" 2>/dev/null || true
    rm -rf /opt/orbit-compute-launcher /var/lib/orbit-compute
    rm -f /run/orbit-compute-launcher.sock
    ;;
  *) echo "unsupported platform" >&2; exit 1 ;;
esac
echo '{"uninstalled":true}'
