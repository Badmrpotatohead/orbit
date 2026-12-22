#!/bin/bash
# Orbit .deb postinst: electron-builder's default steps, plus an AppArmor
# profile so Chromium's sandbox keeps working on Ubuntu 23.10+.
#
# Ubuntu 23.10+ (kernel.apparmor_restrict_unprivileged_userns=1) lets any
# process create a user namespace but strips its capabilities, so the
# default "unshare --user true" probe passes while Chromium's namespace
# sandbox still fails. Chrome, VS Code and Slack ship the same profile: it
# grants user namespaces to this one binary and confines nothing else.

APP_DIR='/opt/${sanitizedProductName}'
ORBIT_EXE='${executable}'
APPARMOR_PROFILE="/etc/apparmor.d/${ORBIT_EXE}"

if type update-alternatives 2>/dev/null >&1; then
    # Remove previous link if it doesn't use update-alternatives
    if [ -L "/usr/bin/${ORBIT_EXE}" -a -e "/usr/bin/${ORBIT_EXE}" -a "$(readlink "/usr/bin/${ORBIT_EXE}")" != "/etc/alternatives/${ORBIT_EXE}" ]; then
        rm -f "/usr/bin/${ORBIT_EXE}"
    fi
    update-alternatives --install "/usr/bin/${ORBIT_EXE}" "${ORBIT_EXE}" "${APP_DIR}/${ORBIT_EXE}" 100 || ln -sf "${APP_DIR}/${ORBIT_EXE}" "/usr/bin/${ORBIT_EXE}"
else
    ln -sf "${APP_DIR}/${ORBIT_EXE}" "/usr/bin/${ORBIT_EXE}"
fi

userns_restricted=0
if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = "1" ]; then
    userns_restricted=1
fi

if [ "${userns_restricted}" = "1" ] && [ -d /etc/apparmor.d ] && command -v apparmor_parser >/dev/null 2>&1; then
    cat > "${APPARMOR_PROFILE}" <<PROFILE
# Installed by the Orbit by Sivants package. Allows Chromium's user-namespace
# sandbox for Orbit only; the binary is otherwise unconfined, as without AppArmor.
abi <abi/4.0>,
include <tunables/global>

profile ${ORBIT_EXE} "${APP_DIR}/${ORBIT_EXE}-bin" flags=(unconfined) {
  userns,

  include if exists <local/${ORBIT_EXE}>
}
PROFILE
    if apparmor_parser --replace --write-cache --skip-read-cache "${APPARMOR_PROFILE}" >/dev/null 2>&1; then
        chmod 0755 "${APP_DIR}/chrome-sandbox" || true
    else
        # The profile could not be loaded (older AppArmor without the userns
        # rule): fall back to the setuid helper.
        rm -f "${APPARMOR_PROFILE}"
        chmod 4755 "${APP_DIR}/chrome-sandbox" || true
    fi
elif ! { [[ -L /proc/self/ns/user ]] && unshare --user true; }; then
    # Use SUID chrome-sandbox only on systems without user namespaces:
    chmod 4755 "${APP_DIR}/chrome-sandbox" || true
else
    chmod 0755 "${APP_DIR}/chrome-sandbox" || true
fi

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi
