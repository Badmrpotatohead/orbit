#!/usr/bin/env node
// kill-stale-orbit.mjs — pre-launch sweep for stale Orbit processes.
//
// Runs only when explicitly invoked through `npm run kill-stale-orbit` or a
// launcher that deliberately performs a replacement launch. The Orbit Electron app does
// not always shut down its child renderer / GPU / utility processes when
// the main window closes (Windows behavior + node-pty + cloudflared
// subprocesses). Without this sweep, a re-launch attempt fails silently
// because the queue.db is locked or port 4853 is in TIME_WAIT, and
// Windows shows a generic error chime ("ding") with no usable diagnostic.
//
// What it does:
//   1. Find every electron.exe process whose executable/app path points at
//      this Orbit checkout (so we don't touch standalone Image Studio,
//      VS Code, Slack, Codex Desktop, etc. — they're all Electron too).
//   2. Find any node.exe process whose command line references one of this
//      checkout's known Orbit entrypoints (src/server.js or src/index.js).
//   3. Terminate them before the replacement source process launches.
//
// What it does NOT do:
//   - Touch the Cloudflared Windows service (separate concern, owned by
//     `npm run tunnel:install`).
//   - Touch any other Electron app — it filters by command line path
//     match against this project's resolved path.
//   - Touch Electron or Node processes that do not resolve to this checkout.
//
// Safe to run when no Orbit instance exists — the filter just returns
// zero results and the script exits 0.

import { spawnSync } from '../src/managed-child-process.js';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
function normalizeWinCommand(value = '') {
  return String(value || '').replace(/\//g, '\\').toLowerCase();
}

function regexEscape(value = '') {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function commandText(candidate = {}) {
  return normalizeWinCommand(`${candidate.Exe || candidate.ExecutablePath || ''} ${candidate.Cmd || candidate.CommandLine || ''}`);
}

function hasOrbitElectronOwnership(candidate = {}, projectRoot = PROJECT_ROOT) {
  const text = commandText(candidate);
  const root = normalizeWinCommand(projectRoot);
  if (!text.includes(root)) return false;
  if (text.includes(`${root}\\node_modules\\electron\\dist\\electron.exe`)) return true;
  if (text.includes(`${root}\\node_modules\\electron\\dist\\electron.app\\`)) return true;
  if (text.includes(`${root}\\node_modules\\.bin\\electron`)) return true;
  if (text.includes(`--app-path=${root}`) || text.includes(`--app-path="${root}"`)) return true;
  if (text.includes(`${root}\\electron\\main.js`)) return true;
  const rootArg = new RegExp(`(^|\\s|")${regexEscape(root)}(?:"|\\s|$)`);
  return text.includes('\\electron.exe') && rootArg.test(text);
}

function hasOrbitNodeOwnership(candidate = {}, projectRoot = PROJECT_ROOT) {
  const text = commandText(candidate);
  const root = normalizeWinCommand(projectRoot);
  if (!text.includes(root)) return false;
  return [
    `${root}\\src\\index.js`,
    `${root}\\src\\server.js`,
    `${root}\\electron\\main.js`,
  ].some((needle) => text.includes(needle));
}

export function isOrbitServerSidecar(candidate = {}, projectRoot = PROJECT_ROOT) {
  const text = commandText(candidate);
  const root = normalizeWinCommand(projectRoot);
  return text.includes(`${root}\\src\\index.js`)
    && /\sstart(?:\s|$)/.test(text)
    && /--foreground(?:\s|$)/.test(text);
}

export function isStaleOrbitProcess(candidate = {}, {
  projectRoot = PROJECT_ROOT,
  myPid = process.pid,
  myParent = process.ppid,
} = {}) {
  if (!candidate || !candidate.Pid) return false;
  if (candidate.Pid === myPid || candidate.Pid === myParent) return false;
  const name = String(candidate.Name || '').toLowerCase();
  if (name === 'electron.exe') return hasOrbitElectronOwnership(candidate, projectRoot);
  if (name === 'node.exe') return hasOrbitNodeOwnership(candidate, projectRoot);
  // POSIX process names vary across Electron, Electron Helper, and the Node
  // wrapper. Ownership is proven by the checkout path, not the display name.
  return hasOrbitElectronOwnership(candidate, projectRoot)
    || hasOrbitNodeOwnership(candidate, projectRoot);
}

export function selectPrelaunchKillCandidates(candidates = [], options = {}) {
  const projectRoot = options.projectRoot || PROJECT_ROOT;
  return candidates.filter(candidate => (
    isStaleOrbitProcess(candidate, { ...options, projectRoot })
    && (options.includeServerSidecar === true || !isOrbitServerSidecar(candidate, projectRoot))
  ));
}

export function parsePosixProcessList(output = '') {
  const candidates = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    candidates.push({
      Pid: Number(match[1]),
      ParentPid: Number(match[2]),
      Name: '',
      Cmd: match[3],
    });
  }
  return candidates;
}

function posixProcessSnapshot() {
  const result = spawnSync('ps', ['-axo', 'pid=,ppid=,command='], {
    encoding: 'utf8',
    timeout: 15000,
  });
  return {
    ok: result.status === 0,
    candidates: result.status === 0 ? parsePosixProcessList(result.stdout) : [],
    error: String(result.stderr || result.error?.message || '').trim(),
  };
}

function protectedProcessIds(candidates, myPid, myParent) {
  const parents = new Map(candidates.map(candidate => [candidate.Pid, candidate.ParentPid]));
  const protectedIds = new Set([myPid, myParent]);
  let cursor = myParent;
  while (Number.isInteger(cursor) && cursor > 1) {
    cursor = parents.get(cursor);
    if (!Number.isInteger(cursor) || cursor <= 0 || protectedIds.has(cursor)) break;
    protectedIds.add(cursor);
  }
  return protectedIds;
}

// Single-quoted PowerShell scriptlet that lists candidate stale processes.
// We get ProcessId + Name + CommandLine for every electron.exe and node.exe.
// CIM is used (not Get-Process) because Get-Process doesn't expose the
// command line, which is the only reliable way to attribute the process
// to this Orbit install vs. another Electron app on the same machine.
//
// The JSON is written to stdout as pure ASCII: every non-ASCII UTF-16 unit is
// re-escaped as \\uXXXX after ConvertTo-Json. Windows PowerShell encodes its
// redirected stdout with the console code page, and best-fit mapping turns a
// smart quote (U+201C/U+201D) inside a command line into a bare ASCII '"'. One
// agent or test process whose arguments carried prompt text with smart quotes
// therefore made the whole table unparseable (#7961: "unreadable process
// table: Expected ',' or '}' after property value"). Escaping first keeps the
// table readable on every code page without dropping or rewriting any process.
//
// A failed CIM query must stay a failed read (exit 1), never an empty table, and
// its reason goes to stderr: SilentlyContinue alone used to exit 1 with no text,
// so the release gate could only say "could not be read" without saying why.
const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$cimError = $null
$procs = @(Get-CimInstance Win32_Process -Filter "Name = 'electron.exe' or Name = 'node.exe'" -ErrorVariable cimError)
if ($cimError) {
  [Console]::Error.WriteLine("process table query failed: " + ([string]$cimError[0]).Trim())
  exit 1
}
$json = $procs |
  ForEach-Object {
    $cmd = if ($_.CommandLine) { $_.CommandLine.ToLower() } else { '' }
    $exe = if ($_.ExecutablePath) { $_.ExecutablePath.ToLower() } else { '' }
    [pscustomobject]@{
      Pid  = $_.ProcessId
      Name = $_.Name
      Exe  = $exe
      Cmd  = $cmd
    }
  } |
  ConvertTo-Json -Compress -Depth 2
if ($json) {
  [Console]::Out.Write([regex]::Replace([string]$json, '[^\\x00-\\x7F]', { param($m) '\\u{0:x4}' -f [int][char]$m.Value }))
}
exit 0
`;

/**
 * Enumerate every candidate process on this machine: electron.exe and node.exe
 * on Windows (via CIM, which is the only source of a command line), PID/PPID/
 * command on POSIX.
 *
 * Read-only and shared: the pre-launch sweep kills what this returns, and the
 * release test gate only refuses to start while it returns anything.
 */
// A loaded machine makes WMI cancel CIM queries ("Call cancelled",
// HRESULT 0x80041032). That is a failed read, not an empty table, so it is
// retried a bounded number of times and then still reported as unreadable.
const WINDOWS_PROCESS_QUERY_ATTEMPTS = 3;
const WINDOWS_PROCESS_QUERY_RETRY_MS = 500;

export function listSystemProcessCandidates() {
  if (process.platform === 'win32') {
    let psResult = null;
    let detail = '';
    for (let attempt = 1; attempt <= WINDOWS_PROCESS_QUERY_ATTEMPTS; attempt++) {
      psResult = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], {
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
      });
      if (psResult.status === 0) break;
      detail = String(psResult.stderr || psResult.error?.message || '').trim().split('\n')[0]
        || (psResult.signal
          ? `process table query was terminated by ${psResult.signal}`
          : `process table query exited ${psResult.status} without output`);
      if (attempt < WINDOWS_PROCESS_QUERY_ATTEMPTS) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WINDOWS_PROCESS_QUERY_RETRY_MS);
      }
    }
    if (psResult.status !== 0) {
      return {
        enumerated: false,
        candidates: [],
        error: `${detail} (after ${WINDOWS_PROCESS_QUERY_ATTEMPTS} attempts)`,
      };
    }
    try {
      const raw = (psResult.stdout || '').trim();
      if (!raw) return { enumerated: true, candidates: [], error: '' };
      const parsed = JSON.parse(raw);
      return { enumerated: true, candidates: Array.isArray(parsed) ? parsed : [parsed], error: '' };
    } catch (error) {
      return { enumerated: false, candidates: [], error: `unreadable process table: ${error.message}` };
    }
  }
  const snapshot = posixProcessSnapshot();
  return { enumerated: snapshot.ok, candidates: snapshot.candidates, error: snapshot.error };
}

/**
 * Orbit processes running out of `projectRoot`, excluding this process and its
 * ancestors. This is the read-only counterpart of the sweep below: it answers
 * "is this checkout's Orbit still running?" without killing anything.
 *
 * `enumerated: false` means the process table could not be read, which is not
 * the same answer as "nothing is running" — callers that gate on it decide
 * which way that fails.
 */
export function listRunningOrbitProcesses({
  projectRoot = PROJECT_ROOT,
  includeServerSidecar = true,
  myPid = process.pid,
  myParent = process.ppid,
  candidates = null,
} = {}) {
  const snapshot = Array.isArray(candidates)
    ? { enumerated: true, candidates, error: '' }
    : listSystemProcessCandidates();
  if (!snapshot.enumerated) return { enumerated: false, processes: [], candidates: [], error: snapshot.error };
  const protectedIds = protectedProcessIds(snapshot.candidates, myPid, myParent);
  const processes = selectPrelaunchKillCandidates(snapshot.candidates, {
    projectRoot,
    myPid,
    myParent,
    includeServerSidecar,
  }).filter(candidate => !protectedIds.has(candidate.Pid));
  return { enumerated: true, processes, candidates: snapshot.candidates, error: '' };
}

async function main() {
  // A run/test is never an operator-authorised replacement launch. Executable
  // paths (including mirrored dependencies) provide no process-tree authority.
  if (process.env.ORBIT_TEST_PROCESS_GUARD === '1' || process.env.NODE_TEST_CONTEXT
      || /(?:^|[\\/])\.worktrees(?:[\\/]|$)/i.test(PROJECT_ROOT)) {
    console.error('[kill-stale-orbit] refused: tests and run worktrees cannot sweep foreign processes');
    process.exit(1);
  }
  const snapshot = listSystemProcessCandidates();
  if (!snapshot.enumerated) {
    if (snapshot.error) console.warn('[kill-stale-orbit] sweep failed to enumerate:', snapshot.error);
    process.exit(0);
  }
  const candidates = snapshot.candidates;

  // Filter to processes that look like THIS project's leftovers.
  const protectedIds = protectedProcessIds(candidates, process.pid, process.ppid);
  const stale = selectPrelaunchKillCandidates(candidates, {
    projectRoot: PROJECT_ROOT,
    myPid: process.pid,
    myParent: process.ppid,
    includeServerSidecar: true,
  }).filter(candidate => !protectedIds.has(candidate.Pid));

  if (stale.length === 0) {
    console.log('[kill-stale-orbit] no stale Orbit processes — clean launch');
    process.exit(0);
  }

  console.log(`[kill-stale-orbit] killing ${stale.length} stale Orbit process(es) before launch:`);
  for (const s of stale) {
    console.log(`  pid=${s.Pid} name=${s.Name}`);
  }

  if (process.platform === 'win32') {
    const ids = stale.map(s => s.Pid).join(',');
    const killScript = `Stop-Process -Id ${ids} -Force -ErrorAction SilentlyContinue`;
    spawnSync('powershell.exe', ['-NoProfile', '-Command', killScript], {
      timeout: 10000,
      windowsHide: true,
    });
  } else {
    for (const candidate of stale) {
      try { process.kill(candidate.Pid, 'SIGTERM'); } catch { /* already exited */ }
    }
    await new Promise(resolveSleep => setTimeout(resolveSleep, 500));
    for (const candidate of stale) {
      try { process.kill(candidate.Pid, 0); process.kill(candidate.Pid, 'SIGKILL'); } catch { /* exited */ }
    }
  }

  // Brief pause for the OS to fully release file locks (queue.db SHM/WAL),
  // then exit. The npm hook returns success and Electron launches normally.
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  await sleep(500);

  console.log('[kill-stale-orbit] sweep complete — launching');
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
