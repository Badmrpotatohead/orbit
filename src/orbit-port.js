// Canonical local Orbit port resolution.
//
// The configured port is only the preferred port.  The managed server records
// the port it actually bound in ~/.orbit/orbit.pid, so local clients must use
// that runtime value when it is available.

import { readFileSync } from 'node:fs';
import { serverPid } from './paths.js';

export const DEFAULT_ORBIT_PORT = 4853;

// The Electron main process's local control listener (electron/main.js). The
// Orbit server reaches it with POST /restart for wake/restart handoff, and with
// POST /image-studio/restart to ask the process that owns Image Studio's
// backend to restart it (#7593). Loopback-only, and only ever reachable from
// this machine.
export const ORBIT_MAIN_WAKE_PORT = 4855;

export function normalizeOrbitPort(value) {
  const port = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

export function readOrbitPidState({ pidFile = serverPid } = {}) {
  try {
    const raw = readFileSync(pidFile, 'utf8').trim();
    if (!raw.startsWith('{')) {
      const pid = Number.parseInt(raw, 10);
      return { pid: Number.isInteger(pid) && pid > 0 ? pid : null, port: null };
    }
    const data = JSON.parse(raw);
    const pid = Number.parseInt(String(data?.pid ?? ''), 10);
    return {
      pid: Number.isInteger(pid) && pid > 0 ? pid : null,
      port: normalizeOrbitPort(data?.port),
    };
  } catch {
    return { pid: null, port: null };
  }
}

/** Resolve the currently managed port, with the pid file taking precedence. */
export function resolveOrbitPort({ configuredPort = null, env = process.env, pidFile = serverPid } = {}) {
  const pidState = readOrbitPidState({ pidFile });
  let managedServerAlive = false;
  if (pidState.pid && pidState.port) {
    try {
      process.kill(pidState.pid, 0);
      managedServerAlive = true;
    } catch (error) {
      managedServerAlive = error?.code === 'EPERM';
    }
  }
  return (managedServerAlive ? pidState.port : null)
    || normalizeOrbitPort(env?.ORBIT_PORT)
    || normalizeOrbitPort(configuredPort)
    || DEFAULT_ORBIT_PORT;
}

export function classifyOrbitPortOccupant(version) {
  const serialized = (() => {
    try { return JSON.stringify(version || {}); } catch { return ''; }
  })();
  const isWslHelper = /wsl2|wsl-node/i.test(serialized);
  const label = String(
    version?.label
      || version?.name
      || version?.process
      || (isWslHelper ? 'Orbit WSL2 helper' : '')
      || '',
  ).trim();
  return { isWslHelper, label: label || null };
}

export function formatOrbitPortConflictNotice({ preferredPort = DEFAULT_ORBIT_PORT, actualPort, holderLabel = null, isWslHelper = false } = {}) {
  const holder = holderLabel ? ` by ${holderLabel}` : '';
  const helperHint = isWslHelper ? '; change the helper\'s ORBIT_PORT setting' : '';
  return `Orbit is on port ${actualPort} because ${preferredPort} was taken${holder}${helperHint}.`;
}

/**
 * Port `orbit start` binds: --port, then ORBIT_PORT, then the port saved in the
 * Orbit config (top-level or settings), then the default. Unlike
 * resolveOrbitPort it ignores the pid file: the start command is deciding which
 * port to take, not which running server to talk to.
 */
export function resolveStartPort({ portOption = null, env = process.env, config = null } = {}) {
  const choices = [
    [portOption, 'the --port option'],
    [env?.ORBIT_PORT, 'ORBIT_PORT'],
    [config?.port, 'the saved Orbit settings'],
    [config?.settings?.port, 'the saved Orbit settings'],
  ];
  for (const [value, source] of choices) {
    const port = normalizeOrbitPort(value);
    if (port) return { port, source };
  }
  return { port: DEFAULT_ORBIT_PORT, source: 'the default' };
}
