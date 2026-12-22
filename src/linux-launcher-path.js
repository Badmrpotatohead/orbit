// Which file a Linux relaunch or login-session start should execute.
//
// Packaged Linux builds rename the Electron binary to `<exe>-bin` and put a
// small bash launcher at `<exe>` (scripts/linux-sandbox-launcher.cjs). The
// launcher is what decides whether Chromium's sandbox is usable and adds
// --no-sandbox when it is not. process.execPath is the `-bin`, so anything that
// re-executes Orbit through process.execPath silently skips that decision: on a
// host without usable user namespaces the autostart entry, a Recovery-menu
// restart or a fresh relaunch would die with Chromium's sandbox error.
//
// An AppImage must instead go through $APPIMAGE (its mount disappears on exit).
import { existsSync } from 'node:fs';

export const LINUX_REAL_BINARY_SUFFIX = '-bin';

export function linuxLauncherExecPath({
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  exists = existsSync,
} = {}) {
  if (platform !== 'linux') return execPath;
  if (env.APPIMAGE) return env.APPIMAGE;
  if (typeof execPath === 'string' && execPath.endsWith(LINUX_REAL_BINARY_SUFFIX)) {
    const launcher = execPath.slice(0, -LINUX_REAL_BINARY_SUFFIX.length);
    try { if (launcher && exists(launcher)) return launcher; } catch { /* fall through */ }
  }
  return execPath;
}
