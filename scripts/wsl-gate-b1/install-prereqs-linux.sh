#!/bin/bash
set -euo pipefail

test "$(id -u)" = "0"
export DEBIAN_FRONTEND=noninteractive
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

dpkg-query -W -f='${binary:Package}\t${Version}\n' | sort \
  > /var/tmp/orbit-gate-b1-packages-before.tsv
apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates xz-utils wget \
  build-essential python3 pkg-config libsecret-1-dev \
  libsecret-tools gnome-keyring dbus-user-session \
  libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
  libgtk-3-0 libgbm1 libasound2
dpkg-query -W -f='${binary:Package}\t${Version}\n' | sort \
  > /var/tmp/orbit-gate-b1-packages-after.tsv
comm -13 \
  /var/tmp/orbit-gate-b1-packages-before.tsv \
  /var/tmp/orbit-gate-b1-packages-after.tsv \
  > /var/tmp/orbit-gate-b1-packages-installed.tsv

