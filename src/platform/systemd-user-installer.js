// ============================================================
// Orbit — systemd --user service installer for the Wake Receiver (Linux)
// ============================================================
// Linux counterpart of launchd-installer.js (macOS) and the Windows `sc`
// service. A user unit runs at login without root, like a LaunchAgent.
// Must be explicitly called — never auto-installed.

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { posix } from 'node:path';
import { homedir } from 'node:os';
import { logsDir } from '../paths.js';

// Linux-only paths: always '/' separated, even when unit tests run on Windows.
const { join } = posix;

export const WAKE_UNIT_NAME = 'orbit-wake-receiver.service';

/** A Node runtime systemd can run (it does not inherit the login shell PATH). */
export function findLinuxNodeBin({ exists = existsSync, home = homedir() } = {}) {
  const candidates = [
    '/usr/bin/node',
    '/usr/local/bin/node',
    join(home, '.volta', 'bin', 'node'),
    join(home, '.local', 'bin', 'node'),
  ];
  for (const p of candidates) {
    try { if (exists(p)) return { command: p, electron: false }; } catch { /* skip */ }
  }
  // No system Node: run the script with Orbit's own Electron as Node.
  return { command: process.env.APPIMAGE || process.execPath, electron: true };
}

export function findWakeScript(orbitPath, { exists = existsSync } = {}) {
  if (process.resourcesPath) {
    const packed = join(process.resourcesPath, 'wake-receiver.js');
    if (exists(packed)) return packed;
  }
  return join(orbitPath, 'wake-receiver', 'index.js');
}

function quoteArg(value) {
  return /[\s"\\]/.test(value) ? `"${String(value).replace(/(["\\])/g, '\\$1')}"` : value;
}

export function getSystemdUserUnit(orbitPath, { node = findLinuxNodeBin(), wakeScript = findWakeScript(orbitPath), logPath = join(logsDir, 'wake-receiver.log') } = {}) {
  return [
    '[Unit]',
    'Description=Orbit Wake Receiver',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${quoteArg(node.command)} ${quoteArg(wakeScript)}`,
    ...(node.electron ? ['Environment=ELECTRON_RUN_AS_NODE=1'] : []),
    'Restart=always',
    'RestartSec=5',
    `StandardOutput=append:${logPath}`,
    `StandardError=append:${logPath}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export function systemdUserUnitPath(env = process.env, home = homedir()) {
  const configHome = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.startsWith('/') ? env.XDG_CONFIG_HOME : join(home, '.config');
  return join(configHome, 'systemd', 'user', WAKE_UNIT_NAME);
}

/**
 * Write the unit file. Does NOT enable it — the caller runs
 * `systemctl --user daemon-reload && systemctl --user enable --now <unit>`.
 */
export function installWakeService(orbitPath) {
  const unitPath = systemdUserUnitPath();
  mkdirSync(join(unitPath, '..'), { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(unitPath, getSystemdUserUnit(orbitPath), 'utf8');
  return unitPath;
}

export function removeWakeServiceUnit() {
  const unitPath = systemdUserUnitPath();
  rmSync(unitPath, { force: true });
  return unitPath;
}
