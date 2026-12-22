#!/bin/bash
set -euo pipefail

test "$(id -u)" -eq 0
systemctl disable --now orbit-gate-b2a.service >/dev/null 2>&1 || true
rm -f /etc/systemd/system/orbit-gate-b2a.service
rm -rf /etc/systemd/system/orbit-gate-b2a.service.d
rm -f /run/systemd/system/orbit-gate-b2a-missing-key.service
systemctl daemon-reload

for target in \
  /run/orbit-gate-b2a \
  /var/lib/orbit-gate-b2a \
  /etc/orbit-gate-b2a \
  /usr/local/lib/orbit-gate-b2a \
  /root/orbit-gate-b2a-staging
do
  case "$target" in
    /run/orbit-gate-b2a|/var/lib/orbit-gate-b2a|/etc/orbit-gate-b2a|\
    /usr/local/lib/orbit-gate-b2a|/root/orbit-gate-b2a-staging)
      rm -rf -- "$target"
      ;;
    *) exit 1 ;;
  esac
done

userdel orbit-gate-b2a-client >/dev/null 2>&1 || true
userdel orbit-gate-b2a-broker >/dev/null 2>&1 || true
groupdel orbit-gate-b2a-broker >/dev/null 2>&1 || true
groupdel orbit-gate-b2a-access >/dev/null 2>&1 || true
