import { execFile } from './managed-child-process.js';
import { auditKill } from './pid-utils.js';
import { posix, win32 } from 'node:path';

// Enumerating every process with its command line via Get-CimInstance Win32_Process.
// Measured 2026-08-18 on an idle machine: 1,932ms and 404KB of JSON. A 5,000ms
// budget is under 3x the idle cost, and this probe runs precisely when the machine
// is NOT idle -- during worktree provisioning, when several runs contend for disk.
// When it misses, Orbit cannot prove the tree process-free and fails CLOSED, so the
// dependency-pool slot is never returned and the launch is held:
//   "Dependency pool slot 3 NOT returned: Orbit could not prove the worktree
//    process-free (Command failed: powershell.exe ... Get-CimInstance ...)"
// That held launch retries, adding the load that makes the next probe slower. The
// failure is self-reinforcing, so the budget must clear the loaded cost, not the
// idle one. Failing closed remains correct; timing out this early was not.
const PROCESS_SCAN_TIMEOUT_MS = 20_000;
const PROCESS_SCAN_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
// Measured 2026-08-21: a cold PowerShell start racing several provisioning
// runs returns truncated or garbled JSON, and every such miss quarantined a
// dependency-pool slot and blocked a launch (q10828, q10827, hfi S1–S3). The
// scan is READ-ONLY, so transient misses retry with a short backoff; the
// inspection still fails CLOSED after the attempts are exhausted.
const PROCESS_SCAN_ATTEMPTS = 3;
const PROCESS_SCAN_RETRY_BACKOFF_MS = Object.freeze([400, 1200]);

function processScanBackoffMs(attempt) {
  return PROCESS_SCAN_RETRY_BACKOFF_MS[Math.min(attempt - 2, PROCESS_SCAN_RETRY_BACKOFF_MS.length - 1)];
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function canonicalPath(value, platform = process.platform) {
  const pathApi = platform === 'win32' ? win32 : posix;
  const normalized = pathApi.resolve(String(value || '')).replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isPathInside(rootPath, candidatePath, platform = process.platform) {
  if (!rootPath || !candidatePath) return false;
  const root = canonicalPath(rootPath, platform);
  const candidate = canonicalPath(candidatePath, platform);
  return candidate === root || candidate.startsWith(`${root}/`);
}

function commandLineReferencesPath(worktreePath, commandLine, platform = process.platform) {
  if (!worktreePath || !commandLine) return false;
  const root = canonicalPath(worktreePath, platform);
  const command = String(commandLine).replace(/\\/g, '/');
  const haystack = platform === 'win32' ? command.toLowerCase() : command;
  let offset = haystack.indexOf(root);
  while (offset >= 0) {
    const suffix = haystack[offset + root.length] || '';
    if (!suffix || suffix === '/' || /[\s"']/.test(suffix)) return true;
    offset = haystack.indexOf(root, offset + 1);
  }
  return false;
}

function runExecFile(execFileImpl, command, args, options) {
  return new Promise(resolveResult => {
    try {
      execFileImpl(command, args, options, (error, stdout, stderr) => {
        resolveResult({ error: error || null, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    } catch (error) {
      resolveResult({ error, stdout: '', stderr: '' });
    }
  });
}

function parseLsofCwds(output, worktreePath, platform = process.platform) {
  const processes = [];
  let current = null;
  for (const line of String(output || '').split(/\r?\n/)) {
    const field = line[0];
    const value = line.slice(1);
    if (field === 'p') {
      current = { pid: Number(value), command: null, cwd: null, source: 'lsof-cwd' };
    } else if (current && field === 'c') {
      current.command = value;
    } else if (current && field === 'n' && isPathInside(worktreePath, value, platform)) {
      current.cwd = value;
      if (Number.isInteger(current.pid) && current.pid > 0) processes.push(current);
    }
  }
  return processes;
}

function parseWindowsProcesses(output, worktreePath, includeCommandLine = false) {
  let rows;
  try { rows = JSON.parse(String(output || '').trim() || '[]'); } catch { return null; }
  if (!Array.isArray(rows)) rows = rows ? [rows] : [];
  return rows.flatMap(row => {
    const root = canonicalPath(worktreePath, 'win32');
    const executable = row.ExecutablePath && canonicalPath(row.ExecutablePath, 'win32');
    const rootedPath = executable && isPathInside(root, executable, 'win32')
      ? row.ExecutablePath
      : null;
    const commandLine = row.CommandLine || null;
    const argvRooted = includeCommandLine && commandLineReferencesPath(root, commandLine, 'win32');
    const pid = Number(row.ProcessId);
    return (rootedPath || argvRooted) && Number.isInteger(pid) && pid > 0
      ? [{
        pid,
        command: row.Name || null,
        commandLine,
        startedAt: row.CreationDate || null,
        cwd: rootedPath,
        source: rootedPath ? 'windows-process-path' : 'windows-process-argv',
      }]
      : [];
  });
}

function parsePsCommands(output, worktreePath, platform = process.platform) {
  const processes = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+([\s\S]+)$/);
    if (!match || !commandLineReferencesPath(worktreePath, match[3], platform)) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    processes.push({
      pid,
      parentPid: Number(match[2]),
      command: null,
      commandLine: match[3],
      cwd: null,
      source: 'ps-argv',
    });
  }
  return processes;
}

function mergeProcessEvidence(...groups) {
  const byPid = new Map();
  for (const processRow of groups.flat()) {
    const existing = byPid.get(processRow.pid);
    byPid.set(processRow.pid, existing
      ? {
          ...existing,
          ...processRow,
          cwd: existing.cwd || processRow.cwd,
          command: existing.command || processRow.command,
          commandLine: existing.commandLine || processRow.commandLine,
          source: [...new Set(`${existing.source},${processRow.source}`.split(','))].join(','),
        }
      : processRow);
  }
  return [...byPid.values()].sort((a, b) => a.pid - b.pid);
}

/**
 * One OS scan for every displayed slot. A projection must not infer that a
 * worktree is empty from its owner PID: child processes can outlive that owner.
 */
export async function detectLiveProcessesRootedInWorktrees({
  worktreePaths = [],
  platform = process.platform,
  execFileImpl = execFile,
  includeCommandLine = false,
} = {}) {
  const paths = [...new Set((worktreePaths || []).filter(Boolean).map(String))];
  const empty = () => Object.fromEntries(paths.map(path => [path, []]));
  if (!paths.length) return { processesByWorktree: {}, diagnostics: [] };
  const options = {
    encoding: 'utf8', timeout: PROCESS_SCAN_TIMEOUT_MS,
    maxBuffer: PROCESS_SCAN_MAX_BUFFER_BYTES, windowsHide: true,
  };
  if (platform === 'win32') {
    const script = '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); '
      + 'Get-CimInstance Win32_Process | Select-Object ProcessId,Name,ExecutablePath,CommandLine,CreationDate | ConvertTo-Json -Compress';
    let lastError = 'invalid JSON output';
    for (let attempt = 1; attempt <= PROCESS_SCAN_ATTEMPTS; attempt += 1) {
      if (attempt > 1) await delay(processScanBackoffMs(attempt));
      const result = await runExecFile(execFileImpl, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], options);
      if (result.error) {
        lastError = result.error.message || String(result.error);
        continue;
      }
      let rows;
      try { rows = JSON.parse(String(result.stdout || '').trim() || '[]'); } catch { rows = null; }
      if (rows == null) {
        lastError = 'invalid JSON output';
        continue;
      }
      if (!Array.isArray(rows)) rows = rows ? [rows] : [];
      const processesByWorktree = Object.fromEntries(paths.map(path => [path, parseWindowsProcesses(JSON.stringify(rows), path, includeCommandLine)]));
      return { processesByWorktree, diagnostics: [] };
    }
    return {
      processesByWorktree: empty(),
      diagnostics: [{ source: 'windows-process-scan', error: `${lastError} (after ${PROCESS_SCAN_ATTEMPTS} attempts)` }],
    };
  }
  const cwdResult = await runExecFile(execFileImpl, 'lsof', ['-a', '-d', 'cwd', '-Fpcn'], options);
  const argvResult = includeCommandLine
    ? await runExecFile(execFileImpl, 'ps', ['-axo', 'pid=,ppid=,command='], options)
    : { error: null, stdout: '' };
  const diagnostics = [];
  if (cwdResult.error) diagnostics.push({ source: 'lsof-cwd', error: cwdResult.error.message || String(cwdResult.error) });
  if (argvResult.error) diagnostics.push({ source: 'ps-argv', error: argvResult.error.message || String(argvResult.error) });
  if (diagnostics.length) return {
    processesByWorktree: empty(),
    diagnostics,
  };
  return {
    processesByWorktree: Object.fromEntries(paths.map(path => [path, mergeProcessEvidence(
      parseLsofCwds(cwdResult.stdout, path, platform),
      parsePsCommands(argvResult.stdout, path, platform),
    )])),
    diagnostics: [],
  };
}

/**
 * Fail-closed OS inspection used before releasing a dependency-pool slot.
 * POSIX exposes process cwd through lsof. Windows does not expose cwd, so its
 * best OS authority is an executable rooted below the worktree.
 */
export async function detectLiveProcessesRootedInWorktree({
  worktreePath,
  platform = process.platform,
  execFileImpl = execFile,
  includeCommandLine = false,
} = {}) {
  // Pin stdout to BOM-less UTF-8 BEFORE writing. Windows PowerShell otherwise
    // emits the console code page while this client reads utf8, and any process
    // whose CommandLine carries a non-ASCII character (every Orbit agent's
    // em-dash preamble, most prompt titles) corrupts the JSON STRUCTURE, not
    // just a glyph — deterministically, so the retry loop cannot help and the
    // scan fails closed on every attempt ("invalid JSON output (after 3
    // attempts)"), stranding dependency-pool slots. Same root as b3496d1ac's
    // identity-inspector fix (#21 layer 4); this scan was the unfixed sibling.
    // Do NOT "verify" with a round-trip test — echoed values are byte-
    // transparent under the wrong code page; only PowerShell-originated content
    // (a real CommandLine) exposes the bug.
  const result = await detectLiveProcessesRootedInWorktrees({ worktreePaths: [worktreePath], platform, execFileImpl, includeCommandLine });
  return { processes: result.processesByWorktree[String(worktreePath)] || [], diagnostics: result.diagnostics };
}

export async function terminateLiveProcessesRootedInWorktree({
  worktreePath,
  expectedPids = [],
  platform = process.platform,
  execFileImpl = execFile,
  includeCommandLine = false,
} = {}) {
  const before = await detectLiveProcessesRootedInWorktree({ worktreePath, platform, execFileImpl, includeCommandLine });
  if (before.diagnostics.length) return { ok: false, reason: 'inspection-uncertain', ...before };
  const actualPids = before.processes.map(process => Number(process.pid)).filter(Number.isSafeInteger).sort((a, b) => a - b);
  const expected = [...new Set((expectedPids || []).map(Number).filter(Number.isSafeInteger))].sort((a, b) => a - b);
  if (!actualPids.length) return { ok: true, terminated: [], processes: [] };
  if (actualPids.join(',') !== expected.join(',')) {
    return { ok: false, reason: 'holder-set-changed', processes: before.processes };
  }
  const terminations = [];
  for (const pid of actualPids) {
    if (platform === 'win32') auditKill('live-worktree-taskkill', pid);
    const result = platform === 'win32'
      ? await runExecFile(execFileImpl, 'taskkill.exe', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true })
      : await runExecFile(execFileImpl, 'kill', ['-TERM', String(pid)], { encoding: 'utf8' });
    if (result.error) return { ok: false, reason: 'termination-failed', pid, processes: before.processes, error: result.error.message || String(result.error) };
    terminations.push(pid);
  }
  if (platform !== 'win32') await delay(PROCESS_SCAN_RETRY_BACKOFF_MS[0]);
  let after = await detectLiveProcessesRootedInWorktree({ worktreePath, platform, execFileImpl, includeCommandLine });
  if (platform !== 'win32' && !after.diagnostics.length && after.processes.length) {
    for (const processRow of after.processes) {
      const pid = Number(processRow.pid);
      if (!expected.includes(pid)) return { ok: false, reason: 'holder-set-changed', terminated: terminations, ...after };
      const result = await runExecFile(execFileImpl, 'kill', ['-KILL', String(pid)], { encoding: 'utf8' });
      if (result.error) return { ok: false, reason: 'termination-failed', pid, terminated: terminations, processes: after.processes, error: result.error.message || String(result.error) };
    }
    await delay(PROCESS_SCAN_RETRY_BACKOFF_MS[0]);
    after = await detectLiveProcessesRootedInWorktree({ worktreePath, platform, execFileImpl, includeCommandLine });
  }
  if (after.diagnostics.length || after.processes.length) return { ok: false, reason: after.diagnostics.length ? 'inspection-uncertain' : 'holders-remain', terminated: terminations, ...after };
  return { ok: true, terminated: terminations, processes: [] };
}

export const _liveWorktreeProcessInternals = Object.freeze({
  commandLineReferencesPath,
  isPathInside,
  parseLsofCwds,
  parsePsCommands,
  parseWindowsProcesses,
});
