import { execFile } from './managed-child-process.js';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { normalize, resolve, sep } from 'node:path';

const execFileAsync = promisify(execFile);
const METHOD = 'windows-native-peb-current-directory-v1';

export const WINDOWS_CWD_DECISIONS = Object.freeze({
  EXCLUDED: 'excluded',
  OCCUPIED: 'occupied',
  INCOMPLETE: 'incomplete',
  UNSUPPORTED_PLATFORM: 'unsupported_platform',
});

const stableValue = value => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value ?? null;
};

function comparablePath(value) {
  return normalize(resolve(String(value || ''))).replaceAll(sep, '/').replace(/\/$/, '').toLowerCase();
}

function insidePath(candidate, root) {
  if (!candidate || !root) return false;
  const observed = comparablePath(candidate);
  const expected = comparablePath(root);
  return observed === expected || observed.startsWith(`${expected}/`);
}

function sameStartedAt(left, right) {
  const leftMs = Date.parse(String(left || ''));
  const rightMs = Date.parse(String(right || ''));
  return Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs === rightMs;
}

function blocker(code, detail = {}) {
  return stableValue({ code, ...detail });
}

export function evaluateWindowsCwdObservation({
  platform = process.platform,
  workspacePath,
  snapshot = null,
  registeredProcesses = [],
  registryEnumerationComplete = snapshot?.registryEnumerationComplete === true,
} = {}) {
  const workspace = String(workspacePath || '').trim();
  if (platform !== 'win32') {
    return stableValue({
      schemaVersion: 1,
      platform,
      platformContract: 'non-windows-separate-contract-required',
      method: null,
      workspacePath: workspace || null,
      complete: false,
      decision: WINDOWS_CWD_DECISIONS.UNSUPPORTED_PLATFORM,
      blockers: [blocker('non-windows-contract-required', { platform })],
      processes: [],
      rootedProcesses: [],
      inaccessibleProcesses: [],
      processRaces: [],
      registeredProcessCrossCheck: [],
    });
  }

  const observed = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const processes = Array.isArray(observed.processes) ? observed.processes.map(stableValue) : [];
  const inaccessibleProcesses = Array.isArray(observed.inaccessibleProcesses) ? observed.inaccessibleProcesses.map(stableValue) : [];
  const processRaces = Array.isArray(observed.processRaces) ? observed.processRaces.map(stableValue) : [];
  const blockers = [];
  if (!workspace) blockers.push(blocker('workspace-path-missing'));
  if (observed.method !== METHOD) blockers.push(blocker('unsupported-observation-method', { method: observed.method || null }));
  if (String(observed.architecture || '').toLowerCase() !== 'x64') {
    blockers.push(blocker('unsupported-architecture', { architecture: observed.architecture || null }));
  }
  if (observed.enumerationComplete !== true) blockers.push(blocker('incomplete-process-enumeration'));
  if (observed.stableEnumeration !== true) blockers.push(blocker('process-enumeration-race'));
  if (registryEnumerationComplete !== true) blockers.push(blocker('orbit-process-registry-enumeration-incomplete'));
  if (inaccessibleProcesses.length > 0) blockers.push(blocker('inaccessible-processes', { processes: inaccessibleProcesses }));
  if (processRaces.length > 0) blockers.push(blocker('process-races', { processes: processRaces }));

  for (const row of processes) {
    if (!Number.isSafeInteger(Number(row.pid)) || Number(row.pid) <= 0 || !row.startedAt) {
      blockers.push(blocker('unreadable-process-identity', { pid: row.pid || null }));
    }
    if (row.status !== 'observed' || !row.cwd) {
      blockers.push(blocker('unreadable-process-cwd', { pid: row.pid || null, status: row.status || null }));
    }
  }

  const byPid = new Map(processes.map(row => [Number(row.pid), row]));
  const registeredProcessCrossCheck = [];
  for (const registration of Array.isArray(registeredProcesses) ? registeredProcesses : []) {
    const pid = Number(registration?.pid);
    const row = byPid.get(pid);
    if (!row) {
      const result = { pid, kind: registration?.kind || null, result: 'registered-process-not-enumerated' };
      registeredProcessCrossCheck.push(result);
      blockers.push(blocker('registered-process-not-enumerated', result));
      continue;
    }
    const expectedStartedAt = registration?.startedAt || registration?.processStartedAt;
    if (!sameStartedAt(expectedStartedAt, row.startedAt)) {
      const result = { pid, kind: registration?.kind || null, result: 'pid-reused', expectedStartedAt, observedStartedAt: row.startedAt };
      registeredProcessCrossCheck.push(result);
      blockers.push(blocker('registered-process-identity-reused', result));
      continue;
    }
    registeredProcessCrossCheck.push({ pid, kind: registration?.kind || null, result: 'identity-matched' });
  }

  const rootedProcesses = processes.filter(row => row.status === 'observed' && insidePath(row.cwd, workspace));
  const uniqueBlockers = [...new Map(blockers.map(item => [JSON.stringify(item), item])).values()];
  const complete = uniqueBlockers.length === 0;
  return stableValue({
    schemaVersion: 1,
    platform: 'win32',
    platformContract: METHOD,
    method: observed.method || null,
    architecture: observed.architecture || null,
    workspacePath: workspace || null,
    enumerationComplete: observed.enumerationComplete === true,
    stableEnumeration: observed.stableEnumeration === true,
    observedProcessCount: processes.length,
    processes,
    observedCwds: processes.filter(row => row.cwd).map(row => ({ pid: row.pid, startedAt: row.startedAt, cwd: row.cwd })),
    rootedProcesses,
    inaccessibleProcesses,
    processRaces,
    registeredProcessCrossCheck,
    registryEnumerationComplete: registryEnumerationComplete === true,
    complete,
    decision: complete
      ? rootedProcesses.length > 0 ? WINDOWS_CWD_DECISIONS.OCCUPIED : WINDOWS_CWD_DECISIONS.EXCLUDED
      : WINDOWS_CWD_DECISIONS.INCOMPLETE,
    blockers: uniqueBlockers,
  });
}

export async function enumerateWindowsProcessCwdsNative({
  scriptPath = fileURLToPath(new URL('./windows-publication-cwd-observer.ps1', import.meta.url)),
  timeoutMs = 60_000,
  execFileImpl = execFileAsync,
  processNames = [],
} = {}) {
  const names = [...new Set((processNames || []).map(value => String(value || '').trim()).filter(Boolean))];
  const filterArgs = names.length ? ['-ProcessNames', names.join(',')] : [];
  const { stdout } = await execFileImpl('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath,
    ...filterArgs,
  ], {
    windowsHide: true,
    timeout: Math.max(1, Number(timeoutMs) || 60_000),
    maxBuffer: 16 * 1024 * 1024,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(String(stdout || '').trim());
  if (!parsed || typeof parsed !== 'object') throw new Error('Windows CWD observer returned no evidence');
  return parsed;
}

export async function observeWindowsProcessCwds({
  platform = process.platform,
  workspacePath,
  registeredProcesses = [],
  enumerateProcesses = enumerateWindowsProcessCwdsNative,
} = {}) {
  if (platform !== 'win32') return evaluateWindowsCwdObservation({ platform, workspacePath, registeredProcesses });
  try {
    const snapshot = await enumerateProcesses();
    return evaluateWindowsCwdObservation({ platform, workspacePath, snapshot, registeredProcesses });
  } catch (error) {
    return stableValue({
      schemaVersion: 1,
      platform: 'win32',
      platformContract: METHOD,
      method: METHOD,
      workspacePath: String(workspacePath || '').trim() || null,
      complete: false,
      decision: WINDOWS_CWD_DECISIONS.INCOMPLETE,
      blockers: [blocker('observer-failure', { reason: error?.code || error?.message || String(error) })],
      processes: [],
      rootedProcesses: [],
      inaccessibleProcesses: [],
      processRaces: [],
      registeredProcessCrossCheck: [],
    });
  }
}

export const _windowsPublicationCwdInternals = Object.freeze({ comparablePath, insidePath, sameStartedAt });
