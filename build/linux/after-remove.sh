#!/bin/bash
# Orbit .deb postrm: electron-builder's default link cleanup plus the
# AppArmor profile after-install.sh may have added.
ORBIT_EXE='${executable}'
APPARMOR_PROFILE="/etc/apparmor.d/${ORBIT_EXE}"

if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove "${ORBIT_EXE}" "/usr/bin/${ORBIT_EXE}"
else
    rm -f "/usr/bin/${ORBIT_EXE}"
fi

if [ "$1" = "remove" ] || [ "$1" = "purge" ]; then
    if [ -f "${APPARMOR_PROFILE}" ]; then
        if command -v apparmor_parser >/dev/null 2>&1; then
            apparmor_parser --remove "${APPARMOR_PROFILE}" >/dev/null 2>&1 || true
        fi
        rm -f "${APPARMOR_PROFILE}"
    fi
fi
