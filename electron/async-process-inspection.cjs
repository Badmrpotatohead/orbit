'use strict';

const { execFile } = require('../src/managed-child-process.cjs');
let inspectorModulePromise = null;

function windowsInspector() {
  inspectorModulePromise ||= import('../src/windows-process-inspector-client.js');
  return inspectorModulePromise;
}

function execFileText(command, args, options = {}) {
  return new Promise((resolve) => {
    execFile(command, args, {
      encoding: 'utf8',
      timeout: options.timeout ?? 3000,
      windowsHide: true,
      maxBuffer: options.maxBuffer ?? 1024 * 1024,
    }, (error, stdout) => resolve({ error, stdout: String(stdout || '') }));
  });
}

function extractWorkspaceFromCommandLine(commandLine) {
  const text = typeof commandLine === 'string' ? commandLine.trim() : '';
  if (!text) return null;
  const match = text.match(/(?:^|\s)--workspace(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))/i);
  const workspace = String(match?.[1] || match?.[2] || match?.[3] || '').trim();
  return workspace && !workspace.startsWith('--') ? workspace : null;
}

function withWorkspaceEvidence(processInfo) {
  if (!processInfo || typeof processInfo !== 'object') return processInfo || null;
  const workspace = extractWorkspaceFromCommandLine(processInfo.commandLine);
  return workspace ? { ...processInfo, workspace } : processInfo;
}

// Returns the pid of the process LISTENING on `port`, or null.
//
// `-sTCP:LISTEN` is load-bearing and its absence was a real, long-lived defect. Without
// it, `lsof -ti TCP:<port>` reports every process with a socket on that port — the
// listener AND every client with an established connection — and the caller takes
// element [0], which is ordered by pid, not by role.
//
// Orbit polls the Memtrace daemon over HTTP continuously, so Orbit's own Electron process
// is always among those connections. Whenever Orbit's pid sorted below the daemon's, Orbit
// identified ITSELF as the port owner. Observed 2026-07-25: `daemon.pid` and
// `port.ownerPid` both reported Orbit's Electron pid while an orphaned daemon actually
// held the port, liveness sat at "warming" for 24 hours, and — because an Electron process
// is not an expected Memtrace executable — the ownership decision resolved to
// `blocked: non-memtrace-owner`, so Orbit would neither seize the stale daemon nor spawn
// its own. A misidentified owner disables the entire seize-and-own system.
//
// The Windows branch already filtered correctly with `-State Listen`; only the POSIX
// branch was wrong, which is why this survived so long on the Windows node.
async function findPortOwnerPid(port, platform = process.platform) {
  const result = platform === 'win32'
    ? await execFileText('powershell.exe', [
      '-NoProfile',
      '-Command',
      `(Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess)`,
    ])
    : await execFileText('lsof', ['-ti', `TCP:${Number(port)}`, '-sTCP:LISTEN']);
  const pid = Number(result.stdout.trim().split(/\s+/)[0]);
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

async function getProcessIdentity(pid, platform = process.platform) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return null;
  if (platform === 'win32') {
    try {
      const { getWindowsProcessIdentity } = await windowsInspector();
      const parsed = await getWindowsProcessIdentity(n);
      return parsed ? withWorkspaceEvidence({ ...parsed, creationDate: parsed.startedAt || '' }) : null;
    } catch { return null; }
  }
  const result = await execFileText('ps', ['-p', String(n), '-o', 'pid=', '-o', 'comm=', '-o', 'args=']);
  const line = result.stdout.trim();
  if (!line) return null;
  const match = line.match(/^(\d+)\s+(\S+)\s*(.*)$/);
  return withWorkspaceEvidence({ pid: match ? Number(match[1]) : n, executablePath: match ? match[2] : '', commandLine: match ? match[3] : line, creationDate: '' });
}

async function getProcessFacts(pid, platform = process.platform) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return null;
  if (platform === 'win32') {
    try {
      const row = await getProcessIdentity(n, platform);
      return row ? { pid: row.pid, cpuSeconds: Number(row.cpuSeconds) || 0, rssBytes: Number(row.workingSetBytes) || 0 } : null;
    } catch { return null; }
  }
  const result = await execFileText('ps', ['-p', String(n), '-o', 'pid=', '-o', 'time=', '-o', 'rss=']);
  const parts = result.stdout.trim().split(/\s+/);
  if (parts.length < 3) return null;
  const time = parts[1].split(':').reduce((total, unit) => total * 60 + Number(unit || 0), 0);
  return { pid: n, cpuSeconds: time, rssBytes: Number(parts[2]) * 1024 };
}

async function getProcessFamilyFacts(pid, platform = process.platform) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return null;
  if (platform !== 'win32') return getProcessFacts(n, platform);
  try {
    const inspector = await windowsInspector();
    const [root, descendants] = await Promise.all([
      inspector.getWindowsProcessIdentity(n),
      inspector.getWindowsProcessDescendants(n, { maxResults: 256 }),
    ]);
    const rows = [root, ...descendants].filter(Boolean);
    if (!rows.length) return null;
    return { pid: n, cpuSeconds: rows.reduce((sum, row) => sum + (Number(row.cpuSeconds) || 0), 0), rssBytes: rows.reduce((sum, row) => sum + (Number(row.workingSetBytes) || 0), 0) };
  } catch { return null; }
}

async function listWindowsProcesses() {
  try {
    const inspector = await windowsInspector();
    return (await Promise.all(['memtrace.exe', 'memcore-server.exe', 'memcortex-daemon.exe', 'conhost.exe']
      .map(name => inspector.findWindowsProcessesByName(name, { maxResults: 64 })))).flat();
  } catch { return []; }
}

module.exports = {
  extractWorkspaceFromCommandLine,
  findPortOwnerPid,
  getProcessIdentity,
  getProcessFacts,
  getProcessFamilyFacts,
  listWindowsProcesses,
  withWorkspaceEvidence,
};
