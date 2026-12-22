import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { readFileSync } from 'node:fs';

export const WSL_NODE_MODE = 'wsl-node';
export const WSL_BROKER_SOCKET = '/run/orbit/credential-broker.sock';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function nativeWsl2Detected() {
  if (process.platform !== 'linux') return false;
  try {
    return /microsoft-standard-wsl2/i.test(readFileSync('/proc/sys/kernel/osrelease', 'utf8'));
  } catch {
    return false;
  }
}

export class RuntimeModeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RuntimeModeError';
    this.code = code;
  }
}

export function resolveOrbitRuntimeMode({
  env = process.env,
  platform = process.platform,
  wsl2 = nativeWsl2Detected(),
} = {}) {
  const requested = String(env.ORBIT_NODE_MODE || '').trim();
  if (!requested) return Object.freeze({ kind: 'desktop', explicit: false });
  if (requested !== WSL_NODE_MODE) {
    throw new RuntimeModeError('invalid_runtime_mode', `Unsupported ORBIT_NODE_MODE: ${requested}`);
  }
  if (env.ORBIT_DESKTOP_MODE === '1') {
    throw new RuntimeModeError('conflicting_runtime_mode', 'WSL-node mode conflicts with desktop mode.');
  }
  if (platform !== 'linux' || !wsl2) {
    throw new RuntimeModeError('invalid_runtime_environment', 'Explicit WSL-node mode requires native WSL2 Linux.');
  }

  const configDir = String(env.ORBIT_CONFIG_DIR || '').trim();
  const nodeId = String(env.ORBIT_NODE_ID || '').trim().toLowerCase();
  if (!configDir || !isAbsolute(configDir) || !configDir.startsWith('/')) {
    throw new RuntimeModeError('incomplete_runtime_mode', 'WSL-node mode requires an absolute Linux ORBIT_CONFIG_DIR.');
  }
  if (configDir.startsWith('/mnt/') || configDir.startsWith('//') || configDir.includes('\\')) {
    throw new RuntimeModeError('invalid_runtime_environment', 'WSL-node state must use native Linux storage.');
  }
  if (!UUID.test(nodeId)) {
    throw new RuntimeModeError('incomplete_runtime_mode', 'WSL-node mode requires a valid ORBIT_NODE_ID.');
  }

  const accountId = createHash('sha256')
    .update(`orbit-wsl-vault\0${nodeId}\0${resolve(configDir)}`)
    .digest('hex');
  return Object.freeze({
    kind: WSL_NODE_MODE,
    explicit: true,
    configDir: resolve(configDir),
    nodeId,
    credentialAccountId: accountId,
    brokerSocket: WSL_BROKER_SOCKET,
  });
}

let cached;
export function getOrbitRuntimeMode() {
  if (!cached) cached = resolveOrbitRuntimeMode();
  return cached;
}

export function isWslNodeMode() {
  return getOrbitRuntimeMode().kind === WSL_NODE_MODE;
}

export function __resetRuntimeModeForTests() {
  cached = undefined;
}

export function __setRuntimeModeForTests(mode) {
  cached = mode;
}
