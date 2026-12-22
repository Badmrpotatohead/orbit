// Durable main-process evidence.  This intentionally has no Electron imports:
// its boot reconciliation is testable with ordinary Node and remains available
// before a BrowserWindow exists.
import { mkdirSync, openSync, closeSync, fstatSync, readSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from './managed-child-process.js';

export const MAIN_HEARTBEAT_INTERVAL_MS = 2_000;
export const MAIN_DUMP_RETENTION = 5;

export function mainProcessLivenessPaths(orbitDirectory) {
  const directory = join(orbitDirectory, 'main-process-diagnostics');
  return {
    directory,
    heartbeat: join(directory, 'main.heartbeat.json'),
    cleanExit: join(directory, 'main.clean-exit.json'),
    crashReport: join(directory, 'main.previous-run-crash.json'),
    dumps: join(directory, 'dumps'),
  };
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function atomicJson(path, value) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, 'utf8');
  renameSync(temporary, path);
}

function boundedDumpRetention(directory, keep = MAIN_DUMP_RETENTION) {
  try {
    const names = readdirSync(directory).filter((name) => /\.dmp$/i.test(name)).sort();
    for (const name of names.slice(0, Math.max(0, names.length - keep))) {
      rmSync(join(directory, name), { force: true });
    }
  } catch { /* dump evidence must not block boot */ }
}

function boundedTextTail(path, maxBytes = 64 * 1024) {
  let fd = null;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.allocUnsafe(length);
    readSync(fd, buffer, 0, length, Math.max(0, size - length));
    return buffer.toString('utf8');
  } catch { return ''; }
  finally { if (fd !== null) try { closeSync(fd); } catch {} }
}

/**
 * Records only a yes/no evidence summary.  It deliberately does not persist
 * raw command lines or event XML, either of which may contain credentials.
 */
export function inspectMainProcessTerminationEvidence({ orbitDirectory, pid, ppid, execFile = execFileSync, platform = process.platform } = {}) {
  const targetPids = [Number(pid), Number(ppid)].filter((value) => Number.isSafeInteger(value) && value > 0);
  const containsTarget = (text) => targetPids.some((target) => new RegExp(`(?:target|pid|parentPid)=${target}(?:\\D|$)|\\b${target}\\b`, 'i').test(text));
  const logs = join(orbitDirectory, 'logs');
  const killAudit = boundedTextTail(join(logs, 'kill-audit.log'));
  const brokerEvidence = boundedTextTail(join(logs, 'broker-termination-evidence.jsonl'));
  const mainLog = boundedTextTail(join(orbitDirectory, 'orbit.log'));
  let applicationError = null;
  if (platform === 'win32' && targetPids.length) {
    try {
      // EventData is queried only for the target process id and collapsed to a
      // boolean; raw event XML never reaches a crash report.
      const xml = String(execFile('wevtutil.exe', ['qe', 'Application', '/q:*[System[(EventID=1000)]]', '/f:RenderedXml', '/c:20'], { encoding: 'utf8', windowsHide: true, timeout: 5_000 }) || '');
      applicationError = containsTarget(xml);
    } catch { applicationError = null; }
  }
  return {
    targetPids,
    ownKillTargeted: containsTarget(killAudit),
    brokerTerminationTargeted: containsTarget(brokerEvidence),
    jobHolderAssignmentTargeted: /\[process-tree\].*assigned/i.test(mainLog) && containsTarget(mainLog),
    applicationError,
  };
}

/**
 * Registers WER user-local dumps.  HKCU means no elevation and no machine-wide
 * policy change; the dump directory is under Orbit's private data directory.
 */
export function registerWindowsLocalDumps({ orbitDirectory, execFile = execFileSync, platform = process.platform, log = () => {} } = {}) {
  if (platform !== 'win32') return { registered: false, reason: 'platform-unmanaged' };
  const paths = mainProcessLivenessPaths(orbitDirectory);
  try {
    mkdirSync(paths.dumps, { recursive: true });
    // Remove inherited broad permissions before granting the current account
    // and SYSTEM access. Failure is reported but never prevents diagnostics.
    try { execFile('icacls.exe', [paths.dumps, '/inheritance:r', '/grant:r', `${process.env.USERNAME || 'Users'}:(OI)(CI)F`, '/grant:r', 'SYSTEM:(OI)(CI)F'], { windowsHide: true, stdio: 'ignore' }); } catch (error) { log(`[main-liveness] dump ACL unavailable: ${error?.message || error}`); }
    const key = 'HKCU\\Software\\Microsoft\\Windows\\Windows Error Reporting\\LocalDumps\\electron.exe';
    execFile('reg.exe', ['ADD', key, '/v', 'DumpFolder', '/t', 'REG_EXPAND_SZ', '/d', paths.dumps, '/f'], { windowsHide: true, stdio: 'ignore' });
    execFile('reg.exe', ['ADD', key, '/v', 'DumpType', '/t', 'REG_DWORD', '/d', '2', '/f'], { windowsHide: true, stdio: 'ignore' });
    execFile('reg.exe', ['ADD', key, '/v', 'DumpCount', '/t', 'REG_DWORD', '/d', String(MAIN_DUMP_RETENTION), '/f'], { windowsHide: true, stdio: 'ignore' });
    boundedDumpRetention(paths.dumps);
    return { registered: true, dumpDirectory: paths.dumps };
  } catch (error) {
    log(`[main-liveness] WER LocalDumps registration failed: ${error?.message || error}`);
    return { registered: false, reason: 'registration-failed' };
  }
}

/** Reconcile the prior run before replacing its heartbeat with this one. */
export function reconcilePreviousMainProcessRun({ orbitDirectory, now = () => new Date().toISOString(), inspectTermination = () => null } = {}) {
  const paths = mainProcessLivenessPaths(orbitDirectory);
  mkdirSync(paths.directory, { recursive: true });
  const heartbeat = readJson(paths.heartbeat);
  const cleanExit = readJson(paths.cleanExit);
  let report = null;
  if (heartbeat && (!cleanExit || cleanExit.pid !== heartbeat.pid || cleanExit.runId !== heartbeat.runId)) {
    report = {
      type: 'electron:unattributed-main-process-death',
      detectedAt: now(),
      lastHeartbeat: heartbeat,
      cleanExitObserved: false,
      terminationEvidence: inspectTermination({ pid: heartbeat.pid, ppid: heartbeat.ppid }) || null,
    };
    atomicJson(paths.crashReport, report);
  }
  try { rmSync(paths.cleanExit, { force: true }); } catch { /* current run remains observable without this cleanup */ }
  return { report, paths };
}

export function startMainProcessHeartbeat({ orbitDirectory, pid = process.pid, ppid = process.ppid, runId = `${pid}-${Date.now()}`, intervalMs = MAIN_HEARTBEAT_INTERVAL_MS, now = () => new Date().toISOString() } = {}) {
  const paths = mainProcessLivenessPaths(orbitDirectory);
  mkdirSync(paths.directory, { recursive: true });
  const write = () => atomicJson(paths.heartbeat, { pid, ppid, runId, at: now() });
  write();
  const timer = setInterval(() => { try { write(); } catch { /* liveness writes never crash main */ } }, intervalMs);
  timer.unref?.();
  return { paths, runId, stop: () => clearInterval(timer) };
}

export function recordMainProcessCleanExit({ orbitDirectory, pid = process.pid, ppid = process.ppid, runId, code = 0, now = () => new Date().toISOString() } = {}) {
  const paths = mainProcessLivenessPaths(orbitDirectory);
  mkdirSync(paths.directory, { recursive: true });
  atomicJson(paths.cleanExit, { pid, ppid, runId, code, at: now() });
  return paths.cleanExit;
}
