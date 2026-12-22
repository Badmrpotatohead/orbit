// Sweep viewer sidecar process helpers.
//
// Mirrors src/image-studio-process.js. Sweep's viewer is `node viewer/serve.js`
// (in the Sweep project), which binds a FIXED port 7357 and serves the Sweep
// verification UI as static files. Unlike Image Studio there is no dedicated
// health endpoint, so checkSweepHealth fetches the viewer document and verifies
// a Sweep-identifying marker before declaring the port healthy — a generic 200
// from some other server on 7357 must NOT be treated as Sweep.

import { spawnSync } from './instrumented-child-process.js';
import { auditKill } from './pid-utils.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { inspectWindowsProcess } from './windows-process-inspector-dispatch.js';
import { linuxPortOwnerPid, linuxProcessMetadata } from './linux-port-owner.js';

export const SWEEP_PORT = 7357;
// Sweep serves the viewer document at `/` and `/viewer/index.html`. We probe the
// explicit path first so a server that only special-cases `/` can't fool us.
const HEALTH_PATHS = ['/viewer/index.html', '/'];
const REQUEST_TIMEOUT_MS = 900;
// A real Sweep viewer document carries these markers (see Sweep viewer/index.html).
const SWEEP_MARKER_RE = /sweep|verification organ|data-screen-label="sweep/i;

export function resolveSweepDevCheckout({ appPath = '', cwd = '', exists = existsSync } = {}) {
  const candidates = [appPath, cwd]
    .map(root => String(root || '').trim())
    .filter(Boolean)
    .map(root => resolve(root, '..', 'Sweep'));
  for (const candidate of [...new Set(candidates)]) {
    if (exists(resolve(candidate, 'viewer', 'serve.js'))) return candidate;
  }
  return '';
}

function _log(log, message) {
  try { (log || console.log)(message); } catch { /* ignore */ }
}

function _normalize(value) {
  return String(value || '').toLowerCase().replace(/\//g, '\\');
}

function _pathMatches(commandLine, expectedPath) {
  if (!expectedPath) return false;
  const normalizedCommand = _normalize(commandLine);
  const normalizedPath = _normalize(expectedPath);
  return normalizedCommand.includes(normalizedPath)
    || normalizedCommand.includes(normalizedPath.replace(/\\/g, '\\\\'));
}

function _looksLikeSweepNode(commandLine) {
  const normalized = _normalize(commandLine);
  // Sweep's entrypoint is viewer\serve.js (distinct from Image Studio's server.js).
  return normalized.includes('serve.js') && normalized.includes('node');
}

async function _fetchWithTimeout(url, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Verify the server on `port` is actually the Sweep viewer — a 200 alone is not
// enough; the response body must carry a Sweep-identifying marker.
export async function checkSweepHealth(port = SWEEP_PORT, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  for (const path of HEALTH_PATHS) {
    try {
      const res = await _fetchWithTimeout(`http://127.0.0.1:${port}${path}`, timeoutMs);
      if (res.status !== 200) continue;
      let body = '';
      try { body = await res.text(); } catch { /* ignore */ }
      if (body && SWEEP_MARKER_RE.test(body)) {
        return { healthy: true, port, path, status: res.status };
      }
    } catch (err) {
      // Try the next known viewer path.
    }
  }
  return { healthy: false, port };
}

function _powershellJson(command, timeout = 3500) {
  if (process.platform !== 'win32') return null;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  });
  if (result.status !== 0 || !result.stdout?.trim()) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

function _getPortOwnerPidWindows(port) {
  const data = _powershellJson(
    `$c = Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $c.OwningProcess | ConvertTo-Json -Compress }`
  );
  const pid = Number(Array.isArray(data) ? data[0] : data);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

async function _getProcessMetadataWindows(pid) {
  const row = await inspectWindowsProcess(pid);
  return row ? { ProcessId: row.pid, ParentProcessId: row.parentPid, Name: row.name, ExecutablePath: row.executablePath, CommandLine: row.commandLine } : null;
}

function _isProcessAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function getSweepPortOwner(port = SWEEP_PORT, { sweepPath = null } = {}) {
  const linux = process.platform === 'linux';
  if (process.platform !== 'win32' && !linux) return { port, pid: null, owner: null, ownedByOrbit: false, stale: false, reason: 'unsupported-platform' };
  const pid = linux ? linuxPortOwnerPid(port) : _getPortOwnerPidWindows(port);
  if (!pid) return { port, pid: null, owner: null, ownedByOrbit: false, stale: false, reason: 'free' };

  const owner = linux ? linuxProcessMetadata(pid) : await _getProcessMetadataWindows(pid);
  if (!owner) return { port, pid, owner: null, ownedByOrbit: false, stale: false, reason: 'owner-metadata-unavailable' };

  const parent = linux
    ? linuxProcessMetadata(Number(owner.ParentProcessId))
    : await _getProcessMetadataWindows(Number(owner.ParentProcessId));
  const commandLine = owner.CommandLine || '';
  const parentCommandLine = parent?.CommandLine || '';
  const pathOwned = _pathMatches(commandLine, sweepPath);
  const orbitParent = parentCommandLine.includes('Orbit');
  const looksLikeSweep = _looksLikeSweepNode(commandLine);
  const parentAlive = _isProcessAlive(Number(owner.ParentProcessId));
  const stale = !parentAlive || orbitParent;
  const ownedByOrbit = looksLikeSweep && (pathOwned || orbitParent);

  return {
    port,
    pid,
    owner,
    parent,
    ownedByOrbit,
    stale,
    reason: ownedByOrbit ? 'orbit-owned' : 'unowned',
  };
}

export function killSweepTree(pid, { log = console.log } = {}) {
  if (!pid) return false;
  if (process.platform === 'win32') {
    auditKill('sweep-taskkill', pid);
    const result = spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
      stdio: 'ignore',
      timeout: 5000,
      windowsHide: true,
    });
    if (result.status === 0 || result.status === null) return true;
  } else {
    try { process.kill(-pid, 'SIGKILL'); return true; } catch { /* fall through */ }
    try { process.kill(pid, 'SIGKILL'); return true; } catch { /* fall through */ }
  }
  _log(log, `[sweep] stale process tree kill failed for pid=${pid}`);
  return false;
}

async function _waitForFreePort(port, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const owner = await getSweepPortOwner(port);
    if (!owner.pid) return true;
    await delay(100);
  }
  return false;
}

// Decide how to bring Sweep up on its FIXED port. Reuse-first: a healthy Sweep
// viewer already listening is reused as-is (and marked NOT Orbit-owned, so we
// never kill an external instance on quit). Only when nothing healthy answers do
// we consider reaping a stale Orbit-owned holder.
export async function prepareSweepLaunch({
  sweepPath,
  port = SWEEP_PORT,
  log = console.log,
} = {}) {
  const health = await checkSweepHealth(port);
  if (health.healthy) {
    _log(log, `[sweep] Reusing healthy viewer on port ${port} (not Orbit-owned)`);
    return { action: 'reuse', port, health, ownedByOrbit: false };
  }

  const owner = await getSweepPortOwner(port, { sweepPath });
  if (!owner.pid) {
    return { action: 'spawn', port, owner };
  }

  if (owner.ownedByOrbit && owner.stale) {
    _log(log, `[sweep] Reaping stale Orbit-owned process pid=${owner.pid} on port ${port}`);
    killSweepTree(owner.pid, { log });
    if (await _waitForFreePort(port)) {
      return { action: 'spawn', port, owner, reapedPid: owner.pid };
    }
  }

  _log(log, `[sweep] Port ${port} held by an unowned or live process and not healthy as Sweep; not spawning`);
  return { action: 'unavailable', port };
}

export function attachQuietSweepChildLogging(child, { log = console.log, label = '[sweep]' } = {}) {
  if (!child) return;
  child.stdout?.on('data', d => {
    const text = d.toString().trim();
    if (text) _log(log, `${label} ${text}`);
  });
  child.stderr?.on('data', d => {
    const text = d.toString().trim();
    if (!text) return;
    if (/EADDRINUSE|address already in use|port \d+ is in use/i.test(text)) {
      _log(log, `${label} port collision suppressed; will reuse or retry without notification`);
      return;
    }
    _log(log, `${label} ERR ${text}`);
  });
}

// #4707: browsersPath threads the per-user Playwright browser cache into the
// child so a spawned harness/capture process resolves the SAME chromium that
// first-run provisioning downloaded. Omit it for the viewer sidecar (viewer/serve.js
// needs no browser) — passing it is harmless but only capture children require it.
export function buildSweepChildEnv(sweepPath, port = SWEEP_PORT, { browsersPath = '' } = {}) {
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    ORBIT_SWEEP_CHILD: '1',
    ORBIT_SWEEP_PATH: sweepPath || '',
    ORBIT_SWEEP_PORT: String(port || ''),
  };
  if (browsersPath) env.PLAYWRIGHT_BROWSERS_PATH = browsersPath;
  return env;
}
