"use strict";

/**
 * Linux launch wrapper for packaged Orbit (electron-builder afterPack step).
 *
 * Chromium sandboxes renderers on Linux with either unprivileged user
 * namespaces or the setuid `chrome-sandbox` helper. Ubuntu 23.10+ blocks
 * unprivileged user namespaces through AppArmor
 * (kernel.apparmor_restrict_unprivileged_userns=1), and an AppImage cannot
 * carry a setuid helper, so an unwrapped Electron AppImage aborts on launch
 * with "The SUID sandbox helper binary was found, but is not configured
 * correctly". The .deb is unaffected: its postinst makes chrome-sandbox
 * setuid root.
 *
 * The wrapper keeps the sandbox wherever the system can provide one and passes
 * --no-sandbox only when neither mechanism is available.
 *
 * Layout after this step:
 *   <exe>       the wrapper (what .desktop files, /usr/bin and AppRun call)
 *   <exe>-bin   the real Electron binary
 */

const fs = require("node:fs");
const path = require("node:path");

const REAL_SUFFIX = "-bin";
// Where the .deb installs Orbit, and the AppArmor profile its postinst writes
// for `${DEB_INSTALL_DIR}/<exe>-bin` (build/linux/after-install.sh).
const DEB_INSTALL_DIR = "/opt/Orbit by Sivants";

function launcherScript(realName, { profileName = realName.replace(/-bin$/, "") } = {}) {
  const APPARMOR_PROFILE_NAME = profileName;
  return `#!/bin/bash
# Orbit launcher: see scripts/linux-sandbox-launcher.cjs in the Orbit repo.
HERE="$(dirname "$(readlink -f "\${BASH_SOURCE[0]}")")"
REAL="\${HERE}/${realName}"
SANDBOX_HELPER="\${HERE}/chrome-sandbox"

orbit_sandbox_available() {
  # A setuid-root helper (.deb on kernels without user namespaces) always works.
  if [ -u "\${SANDBOX_HELPER}" ] && [ "$(stat -c %u "\${SANDBOX_HELPER}" 2>/dev/null)" = "0" ]; then
    return 0
  fi
  # Otherwise Chromium needs unprivileged user namespaces. Ubuntu 23.10+
  # restricts them through AppArmor unless a profile grants them to this
  # binary, which the .deb installs (build/linux/after-install.sh).
  if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = "1" ]; then
    [ -f "/etc/apparmor.d/${APPARMOR_PROFILE_NAME}" ] && [ "\${HERE}" = "${DEB_INSTALL_DIR}" ] && return 0
    return 1
  fi
  if [ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null)" = "0" ]; then
    return 1
  fi
  if [ "$(cat /proc/sys/user/max_user_namespaces 2>/dev/null)" = "0" ]; then
    return 1
  fi
  return 0
}

EXTRA=()
if [ "\${ORBIT_FORCE_SANDBOX:-0}" != "1" ] && ! orbit_sandbox_available; then
  EXTRA+=(--no-sandbox)
fi

exec "\${REAL}" "\${EXTRA[@]}" "$@"
`;
}

/**
 * Move the Electron binary aside and put the wrapper in its place. Idempotent:
 * a second run (electron-builder can call afterPack once per target) sees the
 * real binary already moved and only rewrites the wrapper.
 */
function installLinuxLauncher(appOutDir, executableName) {
  const exe = path.join(appOutDir, executableName);
  const realName = `${executableName}${REAL_SUFFIX}`;
  const real = path.join(appOutDir, realName);
  if (!fs.existsSync(real)) {
    if (!fs.existsSync(exe)) throw new Error(`[linux-launcher] ${exe} does not exist`);
    fs.renameSync(exe, real);
  }
  fs.writeFileSync(exe, launcherScript(realName), { mode: 0o755 });
  fs.chmodSync(exe, 0o755);
  fs.chmodSync(real, 0o755);
  return { wrapper: exe, real };
}

exports.launcherScript = launcherScript;
exports.installLinuxLauncher = installLinuxLauncher;
exports.REAL_SUFFIX = REAL_SUFFIX;
