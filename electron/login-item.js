// ============================================================
// Orbit — open-at-login, per platform
// ============================================================
// Electron's app.setLoginItemSettings() only works on macOS and Windows; on
// Linux it is a silent no-op, so the tray's "Auto-start on Login" checkbox and
// the Settings toggle would claim a state the desktop never honours. Linux
// desktops (GNOME, KDE, XFCE, Cinnamon, …) follow the freedesktop.org
// Autostart spec instead: a .desktop file in $XDG_CONFIG_HOME/autostart.

import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix } from 'node:path';
import { linuxLauncherExecPath } from '../src/linux-launcher-path.js';

// Linux-only paths: always '/' separated, even when unit tests run on Windows.
const { join } = posix;

// Resolved lazily so the pure Linux helpers below load in plain Node (tests,
// CLI scripts) where `electron` is only the path to the binary.
const require = createRequire(import.meta.url);
function electronApp() {
  try {
    const electron = require('electron');
    return typeof electron === 'object' && electron ? electron.app : undefined;
  } catch { return undefined; }
}

export const LINUX_AUTOSTART_FILE = 'orbit-by-sivants.desktop';
export const LINUX_AUTOSTART_ARG = '--autostart';

export function linuxAutostartPath(env = process.env, home = homedir()) {
  const configHome = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.startsWith('/')
    ? env.XDG_CONFIG_HOME
    : join(home, '.config');
  return join(configHome, 'autostart', LINUX_AUTOSTART_FILE);
}

/**
 * The command a login session should run. An AppImage must be relaunched
 * through the .AppImage file itself ($APPIMAGE), never through the binary
 * inside its temporary squashfs mount, which disappears when Orbit exits.
 */
export function linuxLaunchCommand({ env = process.env, execPath = process.execPath, isPackaged = electronApp()?.isPackaged, appPath = null, exists } = {}) {
  const quote = (value) => `"${String(value).replace(/(["`$\\])/g, '\\$1')}"`;
  if (env.APPIMAGE) return `${quote(env.APPIMAGE)} ${LINUX_AUTOSTART_ARG}`;
  if (isPackaged === false && appPath) return `${quote(execPath)} ${quote(appPath)} ${LINUX_AUTOSTART_ARG}`;
  // Packaged: start through the sandbox launcher, never the `-bin` it wraps,
  // or a login session on a host without user namespaces cannot start Orbit.
  const launcher = linuxLauncherExecPath({ platform: 'linux', env, execPath, ...(exists ? { exists } : {}) });
  return `${quote(launcher)} ${LINUX_AUTOSTART_ARG}`;
}

export function linuxAutostartDesktopEntry(exec) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Orbit by Sivants',
    'Comment=Start Orbit in the background when you sign in',
    `Exec=${exec}`,
    'Icon=orbit-by-sivants',
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    'X-GNOME-Autostart-Delay=5',
    '',
  ].join('\n');
}

export function setOpenAtLogin(enabled, { platform = process.platform, env = process.env, home = homedir() } = {}) {
  const app = electronApp();
  if (platform !== 'linux') {
    app.setLoginItemSettings({ openAtLogin: !!enabled });
    return { ok: true, method: 'electron-login-item' };
  }
  const path = linuxAutostartPath(env, home);
  try {
    if (enabled) {
      mkdirSync(join(path, '..'), { recursive: true });
      const appPath = app?.isPackaged === false ? app.getAppPath() : null;
      writeFileSync(path, linuxAutostartDesktopEntry(linuxLaunchCommand({ env, appPath })), { mode: 0o644 });
    } else {
      rmSync(path, { force: true });
    }
    return { ok: true, method: 'xdg-autostart', path };
  } catch (error) {
    return { ok: false, method: 'xdg-autostart', path, error: String(error?.message || error) };
  }
}

export function getOpenAtLogin({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (platform !== 'linux') {
    try { return electronApp().getLoginItemSettings().openAtLogin === true; } catch { return false; }
  }
  const path = linuxAutostartPath(env, home);
  if (!existsSync(path)) return false;
  try { return !/^\s*Hidden\s*=\s*true\s*$/mi.test(readFileSync(path, 'utf8')); } catch { return false; }
}

/** True when this process was started by the login session. */
export function wasOpenedAtLogin({ platform = process.platform, argv = process.argv } = {}) {
  if (platform === 'linux') return argv.includes(LINUX_AUTOSTART_ARG);
  try { return electronApp().getLoginItemSettings?.().wasOpenedAtLogin === true; } catch { return false; }
}
