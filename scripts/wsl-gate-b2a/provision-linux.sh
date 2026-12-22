#!/bin/bash
set -euo pipefail

test "$(id -u)" -eq 0
HERE="$(cd -- "$(dirname -- "$0")" && pwd)"
install -d -o root -g root -m 0755 /usr/local/lib/orbit-gate-b2a
install -o root -g root -m 0755 \
  "$HERE/broker.py" "$HERE/client.py" /usr/local/lib/orbit-gate-b2a/

getent group orbit-gate-b2a-access >/dev/null ||
  groupadd --system orbit-gate-b2a-access
getent group orbit-gate-b2a-broker >/dev/null ||
  groupadd --system orbit-gate-b2a-broker
id orbit-gate-b2a-broker >/dev/null 2>&1 ||
  useradd --system --gid orbit-gate-b2a-broker --groups orbit-gate-b2a-access \
    --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin \
    orbit-gate-b2a-broker
id orbit-gate-b2a-client >/dev/null 2>&1 ||
  useradd --system --gid orbit-gate-b2a-access --home-dir /nonexistent \
    --no-create-home --shell /usr/sbin/nologin orbit-gate-b2a-client

install -d -o root -g root -m 0700 /etc/orbit-gate-b2a
install -d -o orbit-gate-b2a-broker -g orbit-gate-b2a-broker -m 0700 \
  /var/lib/orbit-gate-b2a /var/lib/orbit-gate-b2a/records

if test ! -f /etc/orbit-gate-b2a/master.key; then
  if find /var/lib/orbit-gate-b2a/records -mindepth 1 -maxdepth 1 -print -quit |
      grep -q .; then
    echo "refusing to generate a missing key while ciphertext exists" >&2
    exit 1
  fi
  umask 077
  python3 -c 'import os,sys; sys.stdout.buffer.write(os.urandom(32))' \
    > /etc/orbit-gate-b2a/master.key
fi
chown root:root /etc/orbit-gate-b2a/master.key
chmod 0400 /etc/orbit-gate-b2a/master.key

install -o root -g root -m 0644 "$HERE/orbit-gate-b2a.service" \
  /etc/systemd/system/orbit-gate-b2a.service
systemctl daemon-reload
systemctl enable orbit-gate-b2a.service >/dev/null
systemctl start orbit-gate-b2a.service
systemctl is-active --quiet orbit-gate-b2a.service
