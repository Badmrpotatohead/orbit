import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

export const MEMTRACE_PORT = 3030;
export const MEMTRACE_ENDPOINT = 'http://127.0.0.1:3030';
export const KNOWN_MEMTRACE_PROCESS_NAMES = Object.freeze([
  'memtrace.exe',
  'memcore-server.exe',
  'memcortex-daemon.exe',
]);
export const FORBIDDEN_RECOVERY_PROCESS_NAMES = Object.freeze([
  'orbit.exe',
  'electron.exe',
  'node.exe',
  'node',
  'codex.exe',
  'codex',
  'claude.exe',
  'claude',
]);

function _normName(value) {
  return String(value || '').trim().toLowerCase();
}

function _normPath(value) {
  return String(value || '').replace(/\//g, '\\').toLowerCase();
}

function _pid(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function _fileState(path) {
  return { path, exists: existsSync(path), type: 'runtime_lock' };
}

export function isKnownMemtraceProcessName(value) {
  return KNOWN_MEMTRACE_PROCESS_NAMES.includes(_normName(value));
}

export function isForbiddenRecoveryProcessName(value) {
  return FORBIDDEN_RECOVERY_PROCESS_NAMES.includes(_normName(value));
}

export function isIndexDataPath(path) {
  const p = _normPath(path);
  if (!p) return false;
  if (p.includes('\\cortex-store\\') || p.endsWith('\\cortex-store')) return true;
  if (p.includes('\\paged-records\\') || p.endsWith('\\paged-records')) return true;
  if (p.endsWith('.wal') || p.endsWith('-wal')) return true;
  if (p.includes('\\embed-cache\\') || p.endsWith('\\embed-cache')) return true;
  if (p.includes('\\indexes\\') || p.endsWith('\\indexes')) return true;
  if (p.includes('\\.memdb\\') || p.endsWith('\\.memdb')) {
    return !(p.endsWith('\\.memdb\\daemon.pid') || p.endsWith('\\.memdb\\daemon.lock'));
  }
  return false;
}

export function isAllowedRuntimeLockPath(path, { homeDir = homedir(), orbitTmpDir = null, projectRoot = process.cwd() } = {}) {
  const target = resolve(String(path || ''));
  const allowed = [
    join(homeDir, '.memtrace', 'memtrace.pid'),
    join(homeDir, '.memtrace', 'runtime.json'),
    orbitTmpDir ? join(orbitTmpDir, 'memtrace-daemon-state.json') : null,
    join(projectRoot, '.memdb', 'daemon.pid'),
    join(projectRoot, '.memdb', 'daemon.lock'),
  ].filter(Boolean).map(p => resolve(p));
  return allowed.some(p => p.toLowerCase() === target.toLowerCase()) && !isIndexDataPath(target);
}

export function memtraceRuntimeFiles({ homeDir = homedir(), orbitTmpDir = null, projectRoot = process.cwd() } = {}) {
  const files = [
    join(homeDir, '.memtrace', 'memtrace.pid'),
    join(homeDir, '.memtrace', 'runtime.json'),
    orbitTmpDir ? join(orbitTmpDir, 'memtrace-daemon-state.json') : null,
    join(projectRoot, '.memdb', 'daemon.pid'),
  ].filter(Boolean);
  return files.map(_fileState);
}

export function readOrbitMemtraceState(statePath) {
  if (!statePath || !existsSync(statePath)) return null;
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    return null;
  }
}

export function classifyMemtraceRecoveryState({
  health = null,
  portOwner = null,
  knownChildren = [],
  orbitState = null,
  runtimeFiles = [],
} = {}) {
  const children = Array.isArray(knownChildren) ? knownChildren : [];
  const childTargets = children
    .filter(child => isKnownMemtraceProcessName(child?.processName || child?.name || basename(child?.path || '')))
    .map(child => ({ ...child, pid: _pid(child?.pid) }))
    .filter(child => child.pid);
  const ownerPid = _pid(portOwner?.pid);
  const ownerName = _normName(portOwner?.processName || portOwner?.name || basename(portOwner?.path || ''));
  const ownerMissing = !!portOwner?.stale || !!portOwner?.missing || (ownerPid && portOwner?.alive === false);
  const orbitPid = _pid(orbitState?.pid);
  const orbitOwned = !!orbitState?.ownedBySpawn && ownerPid && orbitPid === ownerPid;
  const ownerKnownMemtrace = ownerName ? isKnownMemtraceProcessName(ownerName) : false;
  const ownerForbidden = ownerName ? isForbiddenRecoveryProcessName(ownerName) : false;
  const unhealthyHealth = health?.state !== 'healthy' && health?.healthy !== true;

  const details = {
    portStatus: 'unknown',
    ownerPid,
    ownerProcessName: ownerName || null,
    stalePid: !!ownerMissing,
    knownMemtraceChildCount: childTargets.length,
    recoverable: false,
    refusalReason: null,
    killedProcessTargets: [],
    runtimeFiles,
    processDetails: {
      owner: portOwner || null,
      knownChildren: childTargets,
      orbitState: orbitState || null,
    },
  };

  if (health?.state === 'healthy' || health?.healthy === true) {
    return { ...details, portStatus: 'healthy_memtrace', refusalReason: 'already_healthy' };
  }
  if (childTargets.length > 0 && health?.state !== 'healthy' && health?.healthy !== true) {
    const ownerTarget = ownerPid && (ownerKnownMemtrace || orbitOwned) && !ownerMissing
      ? [{ pid: ownerPid, processName: ownerName || 'orbit-owned-memtrace', reason: ownerKnownMemtrace ? 'known_memtrace_owner' : 'orbit_owned_memtrace' }]
      : [];
    return {
      ...details,
      portStatus: ownerPid ? (ownerMissing ? 'stale_owner' : 'occupied_unhealthy') : 'stale_owner',
      recoverable: true,
      killedProcessTargets: [
        ...ownerTarget,
        ...childTargets.map(child => ({ pid: child.pid, processName: child.processName || child.name || null, reason: 'known_memtrace_child' }))
      ],
      refusalReason: null,
    };
  }
  if (health?.state === 'free' || portOwner?.portFree === true) {
    return { ...details, portStatus: 'free', refusalReason: 'port_free' };
  }
  if (!unhealthyHealth) {
    return { ...details, refusalReason: 'health_unknown' };
  }
  if (ownerForbidden) {
    return { ...details, portStatus: 'non_memtrace_owner', refusalReason: `port_owner_is_${ownerName}` };
  }
  if (ownerPid && (ownerKnownMemtrace || orbitOwned) && !ownerMissing) {
    return {
      ...details,
      portStatus: 'occupied_unhealthy',
      recoverable: true,
      killedProcessTargets: [{ pid: ownerPid, processName: ownerName || 'orbit-owned-memtrace', reason: ownerKnownMemtrace ? 'known_memtrace_owner' : 'orbit_owned_memtrace' }],
      refusalReason: null,
    };
  }
  if (ownerMissing && childTargets.length > 0) {
    return {
      ...details,
      portStatus: 'stale_owner',
      recoverable: true,
      killedProcessTargets: childTargets.map(child => ({ pid: child.pid, processName: child.processName || child.name || null, reason: 'known_memtrace_child' })),
      refusalReason: null,
    };
  }
  if (ownerPid && !ownerKnownMemtrace && !orbitOwned) {
    return { ...details, portStatus: 'non_memtrace_owner', refusalReason: 'port_owner_not_memtrace' };
  }
  return { ...details, portStatus: ownerMissing ? 'stale_owner' : 'unknown', refusalReason: childTargets.length ? null : 'no_safe_memtrace_process_target' };
}
