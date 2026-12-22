import { existsSync } from 'node:fs';
import { spawn, spawnSync } from './instrumented-child-process.js';
import { join as pathJoin } from 'node:path';
import { auditKill } from './pid-utils.js';
import { inspectWindowsProcess } from './windows-process-inspector-dispatch.js';
import { localServiceUrl } from './local-origin.js';
import { linuxPortOwnerPid, linuxProcessMetadata } from './linux-port-owner.js';

export const IMAGE_STUDIO_BACKEND_PORT = 4854;
export const IMAGE_STUDIO_PORTS = [IMAGE_STUDIO_BACKEND_PORT];
const HEALTH_PATHS = ['/api/health', '/health', '/status'];
const REQUEST_TIMEOUT_MS = 900;
// A PM2 restart can leave the port bound briefly before its health endpoint is ready.
// Four total probes, spaced 300/600/900ms apart, give it about 1.8s to recover.
const HEALTH_RETRY_DELAYS_MS = [300, 600, 900];

function _sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function _looksLikeImageStudioNode(commandLine, port) {
  const normalized = _normalize(commandLine);
  return normalized.includes('server.js')
    && normalized.includes(String(port))
    && normalized.includes('node');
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

// Shutdown-only primitive for an Image Studio child Orbit positively spawned.
// Launch preflight must never call this: a listener on the shared backend port
// can be PM2-owned, and its lifecycle belongs to PM2 rather than Orbit.
//
// `status === null` used to be accepted as success. That is also what
// spawnSync returns when taskkill is killed by its own timeout (with
// `error.code === 'ETIMEDOUT'`), so a taskkill that never terminated anything
// was reported as a kill — the exact "succeeded while the old process kept
// running" shape #7593 exists to remove. Measured 2026-09-17 on this machine:
// taskkill /F /T can take ~4.6s under a constrained process sandbox, so the
// bound moved to 15s and a timed-out attempt is now a reported failure.
export function killImageStudioTree(pid, { log = console.log, timeoutMs = 15_000 } = {}) {
  if (!pid) return false;
  auditKill('killImageStudioTree', pid);
  if (Number(pid) === process.pid) { auditKill('killImageStudioTree-REFUSED-SELF', pid); return false; }
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
      stdio: 'ignore',
      timeout: timeoutMs,
      windowsHide: true,
    });
    if (result.status === 0) return true;
    if (result.status === null && !result.error) return true;
    _log(log, `[image-studio] taskkill did not confirm pid=${pid} (status=${result.status}${result.error ? ` error=${result.error.message}` : ''})`);
    return false;
  }
  try { process.kill(-pid, 'SIGKILL'); return true; } catch { /* fall through */ }
  try { process.kill(pid, 'SIGKILL'); return true; } catch { /* fall through */ }
  _log(log, `[image-studio] stale process tree kill failed for pid=${pid}`);
  return false;
}

export async function checkImageStudioHealth(port, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  for (const path of HEALTH_PATHS) {
    try {
      const url = localServiceUrl(port, path);
      const res = await _fetchWithTimeout(url, timeoutMs);
      if (res.status !== 200) continue;
      let body = '';
      try { body = await res.text(); } catch { /* health may have no body */ }
      const looksLikeImageStudio = !body
        || /image-studio|storage|credits|models/i.test(body)
        || /"ok"\s*:\s*true/i.test(body)
        || /^ok$/i.test(body.trim());
      if (looksLikeImageStudio) {
        // The renderer embeds this exact canonical origin from status. Keeping
        // it alongside the successful probe prevents localhost/IPv6 drift.
        return { healthy: true, port, path, status: res.status, origin: new URL(url).origin };
      }
    } catch (err) {
      // Try the next known health endpoint.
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

function _samePath(a, b) {
  if (!a || !b) return false;
  const norm = (value) => _normalize(value).replace(/\\+$/, '');
  return norm(a) === norm(b);
}

function _listPm2ProcessesWindows() {
  const result = process.platform !== 'win32'
    ? spawnSync('pm2', ['jlist'], { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024 })
    : spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'pm2', 'jlist'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0 || !result.stdout?.trim()) return null;
  try {
    const parsed = JSON.parse(result.stdout);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// A PM2-launched listener's own command line is PM2's ProcessContainerFork.js,
// never `server.js <port>`, so the command-line identity check cannot recognize
// it. PM2's registry is the authority: the listener belongs to this checkout
// when the registration serving that pid runs <isPath>\server.js from <isPath>.
export function classifyImageStudioPm2Registration(processes, pid, isPath) {
  if (!Array.isArray(processes) || !pid || !isPath) return null;
  const entry = processes.find((row) => Number(row?.pid) === Number(pid));
  if (!entry) return null;
  const env = entry.pm2_env || {};
  const registration = {
    name: entry.name || null,
    pmId: entry.pm_id ?? null,
    execPath: env.pm_exec_path || null,
    cwd: env.pm_cwd || null,
    status: env.status || null,
  };
  registration.checkoutOwned = _samePath(registration.execPath, pathJoin(isPath, 'server.js'))
    && _samePath(registration.cwd, isPath);
  return registration;
}

export async function getImageStudioPortOwner(port, { isPath = null, listPm2Processes = _listPm2ProcessesWindows } = {}) {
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
  const pathOwned = _pathMatches(commandLine, isPath);
  const orbitParent = parentCommandLine.includes('Orbit');
  const managedByPm2 = /\bpm2\b/i.test(`${parent?.Name || ''} ${parentCommandLine}`);
  const looksLikeIs = _looksLikeImageStudioNode(commandLine, port);
  const parentAlive = _isProcessAlive(Number(owner.ParentProcessId));
  const stale = looksLikeIs && !parentAlive;
  const ownedByOrbit = looksLikeIs && (pathOwned || orbitParent);
  let pm2Registration = null;
  if (managedByPm2) {
    try { pm2Registration = classifyImageStudioPm2Registration(listPm2Processes(), pid, isPath); } catch { pm2Registration = null; }
  }

  return {
    port,
    pid,
    owner,
    parent,
    ownedByOrbit,
    managedByPm2,
    pm2Registration,
    stale,
    reason: ownedByOrbit ? 'orbit-owned' : 'unowned',
  };
}

export async function selectFreeImageStudioPort(
  ports = IMAGE_STUDIO_PORTS,
  { getPortOwner = getImageStudioPortOwner, isPath = null } = {},
) {
  for (const port of [...new Set((ports || []).filter(Boolean).map(Number))]) {
    const owner = await getPortOwner(port, { isPath });
    if (!owner?.pid) return { port, owner };
  }
  return null;
}

export function describeImageStudioLaunchFailure(launch = {}) {
  const port = Number(launch.port || IMAGE_STUDIO_BACKEND_PORT);
  const owner = launch.owner || null;
  const pid = Number(owner?.pid) || null;
  const processName = owner?.owner?.Name || owner?.owner?.ExecutablePath || null;
  const manager = owner?.managedByPm2 ? ' under PM2' : '';

  if (launch.reason === 'port-held' || pid) {
    return `Sivants Studio backend is not responding on port ${port}, which is held by PID ${pid || 'unknown'}${processName ? ` (${processName})` : ''}${manager}. Orbit left that process untouched to protect the shared backend.`;
  }
  if (launch.reason === 'server-missing') {
    return `Sivants Studio server was not found at ${launch.serverPath || launch.isPath || 'the configured path'}.`;
  }
  return launch.error || `Sivants Studio backend is unavailable on port ${port}.`;
}

export class ImageStudioLaunchError extends Error {
  constructor(message, { code = 'IMAGE_STUDIO_LAUNCH_FAILED', details = null, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ImageStudioLaunchError';
    this.code = code;
    this.details = details;
  }
}

export async function loadImageStudioWindowSafely({
  createWindow,
  url,
  isLiveWindow,
  onClosed = null,
  log = console.log,
} = {}) {
  const targetWindow = createWindow?.();
  if (!targetWindow) {
    throw new ImageStudioLaunchError('Image Studio window could not be created.', {
      code: 'IMAGE_STUDIO_WINDOW_CREATE_FAILED',
    });
  }

  let closedDuringLoad = false;
  let loadFailure = null;
  targetWindow.on('closed', () => {
    closedDuringLoad = true;
    try { onClosed?.(targetWindow); } catch { /* close handling must stay inert */ }
    _log(log, '[image-studio] window closed (Orbit remains active)');
  });
  targetWindow.webContents?.once('did-fail-load', (_event, code, description, failedUrl, isMainFrame) => {
    if (isMainFrame === false || code === -3) return;
    loadFailure = { code, description, url: failedUrl };
    _log(log, `[image-studio] window load failed code=${code} description=${description} url=${failedUrl}`);
  });

  try {
    await targetWindow.loadURL(url);
  } catch (cause) {
    const closedBeforeCleanup = closedDuringLoad;
    if (isLiveWindow?.(targetWindow)) {
      try { targetWindow.destroy(); } catch { /* already closing */ }
    }
    if (closedBeforeCleanup) {
      throw new ImageStudioLaunchError('Image Studio window was closed while it was opening. Orbit is still running.', {
        code: 'IMAGE_STUDIO_WINDOW_CLOSED_DURING_LOAD',
        cause,
      });
    }
    const description = loadFailure?.description || cause?.message || 'unknown load error';
    throw new ImageStudioLaunchError(`Image Studio window failed to load: ${description}`, {
      code: 'IMAGE_STUDIO_WINDOW_LOAD_FAILED',
      details: { url, loadFailure },
      cause,
    });
  }

  if (closedDuringLoad || !isLiveWindow?.(targetWindow)) {
    throw new ImageStudioLaunchError('Image Studio window was closed while it was opening. Orbit is still running.', {
      code: 'IMAGE_STUDIO_WINDOW_CLOSED_DURING_LOAD',
    });
  }
  return targetWindow;
}

export async function runIsolatedImageStudioLaunch({ launch, reportError = null, log = console.log } = {}) {
  try {
    return { ok: true, value: await launch() };
  } catch (error) {
    const safeError = error instanceof Error ? error : new Error(String(error));
    _log(log, `[image-studio] isolated launch failure: ${safeError.message}`);
    if (reportError) {
      try {
        await reportError(safeError);
      } catch (reportingError) {
        _log(log, `[image-studio] failed to report launch error: ${reportingError?.message || reportingError}`);
      }
    }
    return { ok: false, error: safeError };
  }
}

export async function prepareImageStudioLaunch({
  isPath,
  preferredPort = IMAGE_STUDIO_BACKEND_PORT,
  healthCheck = checkImageStudioHealth,
  getPortOwner = getImageStudioPortOwner,
  sleep = _sleep,
  log = console.log,
} = {}) {
  const requestedPort = Number(preferredPort || IMAGE_STUDIO_BACKEND_PORT);
  const port = IMAGE_STUDIO_BACKEND_PORT;
  if (requestedPort !== port) {
    _log(log, `[image-studio] Ignoring alternate backend port ${requestedPort}; shared backend port is ${port}`);
  }
  const health = await healthCheck(port);
  if (health.healthy) {
    _log(log, `[image-studio] Reusing healthy shared backend on port ${port}`);
    return { action: 'reuse', port, health };
  }

  const owner = await getPortOwner(port, { isPath });
  if (!owner?.pid) return { action: 'spawn', port, owner };

  // Only retry when a live listener owns the port. This keeps the normal free-port
  // spawn path immediate while allowing a standalone Image Studio to finish restarting.
  for (const delayMs of HEALTH_RETRY_DELAYS_MS) {
    await sleep(delayMs);
    const retryHealth = await healthCheck(port);
    if (retryHealth.healthy) {
      _log(log, `[image-studio] Reusing healthy shared backend on port ${port}`);
      return { action: 'reuse', port, health: retryHealth };
    }
  }

  const unavailable = { action: 'unavailable', reason: 'port-held', port, owner };
  unavailable.error = describeImageStudioLaunchFailure(unavailable);
  _log(log, `[image-studio] ${unavailable.error}`);
  return unavailable;
}

export function attachQuietImageStudioChildLogging(child, { log = console.log, label = '[image-studio]', onFailure = null } = {}) {
  if (!child) return;
  child.stdout?.on('data', d => {
    const text = d.toString().trim();
    if (text) _log(log, `${label} ${text}`);
  });
  child.stderr?.on('data', d => {
    const text = d.toString().trim();
    if (!text) return;
    if (/EADDRINUSE|address already in use|port \d+ is in use/i.test(text)) {
      _log(log, `${label} shared backend port collision: ${text}`);
      try { onFailure?.(text); } catch { /* failure reporting must stay local */ }
      return;
    }
    _log(log, `${label} ERR ${text}`);
  });
}

// Image Studio cuts generated images out of their background through a separate AGPL service
// (services/background-removal in the Image Studio repo). Nothing ever started it, and packaged
// builds deliberately do not ship it, so every onboarding hero image and Icon Gen piece lost its
// cutout: on 2026-09-14 two generated ghost lanterns were thrown away and the emoji stood in.
// Sivants hosts one instance, and Orbit points the Image Studio child at it unless the parent
// environment already names a service, so a developer can still run one locally with
// IMAGE_STUDIO_BG_REMOVAL_URL=http://127.0.0.1:4858. No access token is baked in here: anything
// shipped inside the app is readable by whoever installs it.
export const ORBIT_HOSTED_BG_REMOVAL_URL = 'https://sivants-image-studio-production.up.railway.app';

export function buildImageStudioChildEnv(isPath, port) {
  const backendPort = IMAGE_STUDIO_BACKEND_PORT;
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    ORBIT_IMAGE_STUDIO_CHILD: '1',
    ORBIT_IMAGE_STUDIO_PATH: isPath || '',
    ORBIT_IMAGE_STUDIO_PORT: String(backendPort),
    ORBIT_IMAGE_STUDIO_BACKEND_PORT: String(backendPort),
    // The guard exits the backend once this spawner is gone (POSIX orphan cleanup).
    ORBIT_IMAGE_STUDIO_SPAWNER_PID: String(process.pid),
  };
  // Sandbox isolation: when Orbit runs against an isolated config dir (Fresh Start
  // sandbox), keep Image Studio's storage inside it too. Image Studio otherwise
  // hardcodes ~/.orbit/image-studio, so a sandbox onboarding run writes its
  // pieces/app-icon artifacts into the REAL Image Studio data — polluting real
  // projects and letting stale artifacts satisfy onboarding step-derivation
  // across runs (e.g. appIconSet reading a leftover Qubic.png). Image Studio
  // honors ORBIT_IMAGE_STUDIO_STORAGE_DIR when set; unset → its default.
  const cfgDir = (process.env.ORBIT_CONFIG_DIR || '').trim();
  if (cfgDir) env.ORBIT_IMAGE_STUDIO_STORAGE_DIR = pathJoin(cfgDir, 'image-studio');
  if (!String(process.env.IMAGE_STUDIO_BG_REMOVAL_URL || '').trim()) {
    env.IMAGE_STUDIO_BG_REMOVAL_URL = ORBIT_HOSTED_BG_REMOVAL_URL;
  }
  return env;
}

// ── Restart support (Prompt #7593) ──────────────────────────────────────────
// Orbit spawns Image Studio's backend itself (see electron/main.js
// startImageStudio and the boot path in src/server.js), so pm2 no longer runs
// it and `npm run server:restart` in the Image Studio checkout silently
// restarted nothing. These primitives are what all three restart surfaces
// (Image Studio mode UI, POST /image-studio/restart, orbit_image_studio_restart
// MCP tool) share.
//
// Every stop is ownership-gated. There is no untargeted kill anywhere in this
// module: a port listener is only ever signalled when this process positively
// spawned it (a live ChildProcess pid handed in by the caller) or when the
// Windows port-owner inspection proves an Orbit process is its parent. A
// listener Orbit cannot claim is reported, never killed.

export const IMAGE_STUDIO_ACTIVE_WORK_PATH = '/api/orbit/active-work';

// Image Studio #870b's own wording, reused verbatim so the offer Orbit adds to
// it cannot drift from the banner the user is looking at inside the frame.
export const IMAGE_STUDIO_BACKEND_STALE_MESSAGE =
  "Sivants Studio's backend is out of date — restart it to finish loading.";

const PAGE_BUILD_TOKEN_RE = /__IS_EXPECTED_BACKEND_TOKEN\s*=\s*['"]([^'"]+)['"]/;
const PAGE_BUILD_TOKEN_PLACEHOLDER = '__IS_PAGE_BUILD_TOKEN__';

function _isPidAlive(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return false;
  try {
    process.kill(numeric, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function _normalizeJobs(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const jobs = [];
  for (const entry of list) {
    if (!entry) continue;
    if (typeof entry === 'string') { jobs.push({ kind: entry, label: entry, startedAt: null }); continue; }
    if (typeof entry !== 'object') continue;
    jobs.push({
      kind: String(entry.kind || entry.type || 'work'),
      label: String(entry.label || entry.detail || entry.name || entry.kind || 'work'),
      startedAt: Number.isFinite(Number(entry.startedAt)) ? Number(entry.startedAt) : null,
    });
  }
  return jobs;
}

// Ask the running backend whether a generation, render or batch is in
// progress. Image Studio answers on /api/orbit/active-work (its own view of
// activeGenerations, the icon-gen batch flag, world-gen batches and running
// renders). An older backend that does not implement the route answers 404 and
// is reported as `supported:false` rather than "idle" — Orbit must not claim a
// check it could not perform.
//
export async function probeImageStudioWork(port, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const checkedAt = Date.now();
  let response;
  try {
    response = await _fetchWithTimeout(localServiceUrl(port, IMAGE_STUDIO_ACTIVE_WORK_PATH), timeoutMs);
  } catch (error) {
    return {
      reachable: false,
      supported: false,
      active: false,
      jobs: [],
      checkedAt,
      error: error?.message || String(error),
    };
  }
  if (response.status === 404 || response.status === 405) {
    return { reachable: true, supported: false, active: false, jobs: [], checkedAt, status: response.status };
  }
  if (!response.ok) {
    return {
      reachable: true,
      supported: true,
      active: false,
      jobs: [],
      checkedAt,
      status: response.status,
      error: `active-work probe returned HTTP ${response.status}`,
    };
  }
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  const jobs = _normalizeJobs(body?.jobs || body?.work || body?.active);
  const active = body?.active === true || jobs.length > 0;
  return {
    reachable: true,
    supported: true,
    active,
    jobs,
    checkedAt,
    status: response.status,
    detail: typeof body?.detail === 'string' ? body.detail : null,
  };
}

// Compare the build token the RUNNING backend reports (captured at its process
// start) with the token embedded in the HTML it serves from disk right now.
// Image Studio's renderer (its #870b) does the same comparison in the page;
// Orbit does it over HTTP so the dashboard can offer a restart without
// reaching across the frame's origin.
export async function checkImageStudioBackendSkew(port, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  let runningToken = null;
  let pageToken = null;
  let reachable = false;
  try {
    const healthRes = await _fetchWithTimeout(localServiceUrl(port, '/api/health'), timeoutMs);
    reachable = true;
    if (healthRes.ok) {
      const body = await healthRes.json().catch(() => null);
      if (typeof body?.assetToken === 'string' && body.assetToken) runningToken = body.assetToken;
    }
    const pageRes = await _fetchWithTimeout(localServiceUrl(port, '/'), timeoutMs);
    if (pageRes.ok) {
      const html = await pageRes.text();
      const match = PAGE_BUILD_TOKEN_RE.exec(html || '');
      const token = match?.[1] || null;
      if (token && token !== PAGE_BUILD_TOKEN_PLACEHOLDER) pageToken = token;
    }
  } catch {
    return { reachable, supported: false, stale: false, expectedToken: null, runningToken, message: null };
  }
  const supported = Boolean(runningToken && pageToken);
  return {
    reachable,
    supported,
    stale: supported && runningToken !== pageToken,
    expectedToken: pageToken,
    runningToken,
    message: supported && runningToken !== pageToken ? IMAGE_STUDIO_BACKEND_STALE_MESSAGE : null,
  };
}

export const IMAGE_STUDIO_RESTART_REFUSALS = Object.freeze({
  NOT_CONFIGURED: 'not-configured',
  NOT_OWNED: 'not-owned',
  PM2_MANAGED: 'pm2-managed',
  OWNERSHIP_UNVERIFIED: 'ownership-unverified',
  STOP_FAILED: 'stop-failed',
  PORT_STILL_HELD: 'port-still-held',
  SPAWN_FAILED: 'spawn-failed',
  HEALTH_TIMEOUT: 'health-timeout',
  STALE_BACKEND_SURVIVED: 'stale-backend-survived',
  WORK_IN_PROGRESS: 'work-in-progress',
});

async function _resolveRestartTarget({ port, isPath, ownedPid, getPortOwner, healthCheck, log }) {
  const trackedPid = Number(ownedPid) || null;
  let owner = null;
  try {
    owner = await getPortOwner(port, { isPath });
  } catch (error) {
    _log(log, `[image-studio] port-owner inspection failed: ${error?.message || error}`);
    owner = null;
  }
  const ownerPid = Number(owner?.pid) || null;
  if (trackedPid && _isPidAlive(trackedPid) && (!ownerPid || ownerPid === trackedPid)) {
    return { ownership: 'tracked-child', previousPid: trackedPid, owner };
  }
  if (ownerPid) {
    if (owner?.managedByPm2 && (owner?.ownedByOrbit || owner?.pm2Registration?.checkoutOwned)) {
      return { refusal: IMAGE_STUDIO_RESTART_REFUSALS.PM2_MANAGED, owner, previousPid: ownerPid };
    }
    // An unrelated PM2 listener is not enough evidence to invoke Image Studio's
    // PM2 registration. Everything else must show an Orbit process as its parent;
    // the shared command line alone is not ownership evidence.
    const parentCommandLine = owner?.parent?.CommandLine || '';
    if (/orbit/i.test(parentCommandLine)) {
      return { ownership: 'orbit-parent', previousPid: ownerPid, owner };
    }
    return { refusal: IMAGE_STUDIO_RESTART_REFUSALS.NOT_OWNED, owner, previousPid: ownerPid };
  }
  // No tracked child and no inspectable listener. If something is answering on
  // the port anyway, it belongs to someone Orbit cannot name — refuse instead of
  // spawning a second backend beside it.
  const health = await healthCheck(port);
  if (health?.healthy) {
    return { refusal: IMAGE_STUDIO_RESTART_REFUSALS.OWNERSHIP_UNVERIFIED, owner, previousPid: null };
  }
  return { ownership: 'port-free', previousPid: null, owner };
}

async function _waitForPortRelease(port, { healthCheck, timeoutMs, pollIntervalMs, sleep }) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  for (;;) {
    const health = await healthCheck(port, { timeoutMs: 400 });
    if (!health?.healthy) return true;
    if (Date.now() >= deadline) return false;
    await sleep(pollIntervalMs);
  }
}

async function _waitForHealthy(port, { healthCheck, timeoutMs, pollIntervalMs, sleep }) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  for (;;) {
    const health = await healthCheck(port);
    if (health?.healthy) return health;
    if (Date.now() >= deadline) return null;
    await sleep(pollIntervalMs);
  }
}

function _runImageStudioPm2Restart({
  scriptPath,
  isPath,
  nodeExecutable,
  env,
  spawnProcess,
  timeoutMs,
}) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    let child;
    try {
      child = spawnProcess(nodeExecutable, [scriptPath, 'restart'], {
        cwd: isPath,
        env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      finish({ ok: false, error });
      return;
    }

    if (!child?.once) {
      finish({ ok: false, error: new Error('The guarded PM2 restart did not return a child process.') });
      return;
    }

    let stderr = '';
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on?.('data', (chunk) => { stderr += chunk; });

    child.once('error', (error) => finish({ ok: false, error }));
    child.once('close', (code, signal) => finish(code === 0
      ? { ok: true }
      : { ok: false, error: new Error(stderr.trim() || `PM2 restart exited with code ${code ?? 'unknown'}${signal ? ` (${signal})` : ''}.`) }));

    timer = setTimeout(() => {
      try { child.kill(); } catch { /* best effort */ }
      finish({ ok: false, error: new Error('PM2 restart did not finish before the backend health deadline.') });
    }, Math.max(0, Number(timeoutMs) || 0));
    timer.unref?.();
  });
}

/**
 * Delegate a restart to Image Studio's own guarded PM2 command. That command
 * validates the named registration against this exact checkout before it
 * touches the process; Orbit only verifies that the replacement became healthy.
 */
export async function restartImageStudioPm2Backend({
  isPath,
  port = IMAGE_STUDIO_BACKEND_PORT,
  previousPid = null,
  healthCheck = checkImageStudioHealth,
  getPortOwner = getImageStudioPortOwner,
  sleep = _sleep,
  log = console.log,
  healthTimeoutMs = 20_000,
  pollIntervalMs = 250,
  fileExists = existsSync,
  spawnProcess = spawn,
  nodeExecutable = process.execPath,
  env = process.env,
} = {}) {
  const resolvedPort = Number(port) || IMAGE_STUDIO_BACKEND_PORT;
  const startedAt = Date.now();
  const scriptPath = isPath ? pathJoin(isPath, 'scripts', 'server-pm2.mjs') : null;
  if (!scriptPath || !fileExists(scriptPath)) {
    return {
      ok: false, restarted: false, reason: IMAGE_STUDIO_RESTART_REFUSALS.SPAWN_FAILED,
      error: `Image Studio's guarded PM2 restart command was not found at ${scriptPath || 'the configured checkout'}.`,
      port: resolvedPort, previousPid, ownership: 'pm2', durationMs: Date.now() - startedAt,
    };
  }

  const command = await _runImageStudioPm2Restart({
    scriptPath, isPath, nodeExecutable, env, spawnProcess, timeoutMs: healthTimeoutMs,
  });
  if (!command.ok) {
    return {
      ok: false, restarted: false, reason: IMAGE_STUDIO_RESTART_REFUSALS.SPAWN_FAILED,
      error: `Image Studio's guarded PM2 restart failed: ${command.error?.message || command.error}`,
      port: resolvedPort, previousPid, ownership: 'pm2', durationMs: Date.now() - startedAt,
    };
  }

  const health = await _waitForHealthy(resolvedPort, {
    healthCheck, timeoutMs: healthTimeoutMs, pollIntervalMs, sleep,
  });
  if (!health?.healthy) {
    return {
      ok: false, restarted: false, reason: IMAGE_STUDIO_RESTART_REFUSALS.HEALTH_TIMEOUT,
      error: `Sivants Studio's PM2 backend did not answer its health check on port ${resolvedPort}.`,
      port: resolvedPort, previousPid, ownership: 'pm2', durationMs: Date.now() - startedAt,
    };
  }

  let pid = null;
  try {
    const owner = await getPortOwner(resolvedPort, { isPath });
    pid = Number(owner?.pid) || null;
  } catch { pid = null; }
  if (previousPid && pid && pid === Number(previousPid)) {
    return {
      ok: false, restarted: false, reason: IMAGE_STUDIO_RESTART_REFUSALS.STALE_BACKEND_SURVIVED,
      error: `The old Sivants Studio PM2 backend (pid ${previousPid}) is still serving port ${resolvedPort}.`,
      port: resolvedPort, pid, previousPid, ownership: 'pm2', health, durationMs: Date.now() - startedAt,
    };
  }

  _log(log, `[image-studio] PM2 backend restarted pid=${pid || 'unknown'} (was ${previousPid || 'unknown'}) on port ${resolvedPort}`);
  return {
    ok: true,
    restarted: true,
    action: 'restart',
    port: resolvedPort,
    pid,
    previousPid,
    portOwnerPid: pid,
    ownership: 'pm2',
    performedBy: 'image-studio-pm2',
    health,
    isPath,
    startedAt,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Stop the owned Image Studio backend (if one is running) and relaunch it on
 * the same port with the same environment and single-backend guard, then wait
 * for the health check to answer. Returns a report; never throws for an
 * ownership refusal.
 *
 * `spawnImpl({ isPath, port, serverPath, guardPath, cwd })` must return a live
 * ChildProcess. The caller keeps the handle: whoever spawns the replacement is
 * responsible for tracking it (and for cleaning it up on its own exit).
 */
export async function restartImageStudioBackend({
  isPath,
  port = IMAGE_STUDIO_BACKEND_PORT,
  serverPath = null,
  guardPath = null,
  cwd = null,
  ownedPid = null,
  spawnImpl = null,
  healthCheck = checkImageStudioHealth,
  getPortOwner = getImageStudioPortOwner,
  killTree = killImageStudioTree,
  pm2Restart = restartImageStudioPm2Backend,
  sleep = _sleep,
  log = console.log,
  healthTimeoutMs = 20_000,
  portReleaseTimeoutMs = 6_000,
  pollIntervalMs = 250,
} = {}) {
  const resolvedPort = Number(port) || IMAGE_STUDIO_BACKEND_PORT;
  const startedAt = Date.now();
  if (!isPath) {
    return { ok: false, restarted: false, port: resolvedPort, reason: IMAGE_STUDIO_RESTART_REFUSALS.NOT_CONFIGURED,
      error: 'Sivants Studio is not configured for this Orbit install.' };
  }
  if (typeof spawnImpl !== 'function') {
    throw new TypeError('restartImageStudioBackend requires a spawnImpl function.');
  }

  const target = await _resolveRestartTarget({
    port: resolvedPort, isPath, ownedPid, getPortOwner, healthCheck, log,
  });
  if (target.refusal === IMAGE_STUDIO_RESTART_REFUSALS.PM2_MANAGED && typeof pm2Restart === 'function') {
    return pm2Restart({
      isPath,
      port: resolvedPort,
      previousPid: target.previousPid,
      healthCheck,
      getPortOwner,
      sleep,
      log,
      healthTimeoutMs,
      pollIntervalMs,
    });
  }
  if (target.refusal) {
    const reason = target.refusal;
    const error = reason === IMAGE_STUDIO_RESTART_REFUSALS.PM2_MANAGED
      ? `Sivants Studio's backend on port ${resolvedPort} is managed by PM2 (pid ${target.previousPid}); Orbit will not stop it. Use the Image Studio checkout's own server commands.`
      : reason === IMAGE_STUDIO_RESTART_REFUSALS.NOT_OWNED
        ? `Port ${resolvedPort} is held by pid ${target.previousPid}, which Orbit did not start. Orbit left it untouched.`
        : `Port ${resolvedPort} is answering but Orbit cannot verify who owns it, so it was left untouched.`;
    _log(log, `[image-studio] restart refused (${reason}): ${error}`);
    return {
      ok: false, restarted: false, refused: true, reason, error,
      port: resolvedPort, previousPid: target.previousPid, owner: target.owner || null,
      ownership: null, durationMs: Date.now() - startedAt,
    };
  }

  const previousPid = target.previousPid;
  if (previousPid) {
    _log(log, `[image-studio] stopping owned backend pid=${previousPid} (${target.ownership}) on port ${resolvedPort}`);
    const killed = killTree(previousPid, { log });
    if (!killed) {
      return {
        ok: false, restarted: false, reason: IMAGE_STUDIO_RESTART_REFUSALS.STOP_FAILED,
        error: `Could not stop the owned Sivants Studio backend (pid ${previousPid}).`,
        port: resolvedPort, previousPid, ownership: target.ownership, durationMs: Date.now() - startedAt,
      };
    }
    const released = await _waitForPortRelease(resolvedPort, {
      healthCheck, timeoutMs: portReleaseTimeoutMs, pollIntervalMs, sleep,
    });
    if (!released) {
      return {
        ok: false, restarted: false, reason: IMAGE_STUDIO_RESTART_REFUSALS.PORT_STILL_HELD,
        error: `Port ${resolvedPort} still answers after stopping pid ${previousPid}.`,
        port: resolvedPort, previousPid, ownership: target.ownership, durationMs: Date.now() - startedAt,
      };
    }
  }

  let child = null;
  try {
    child = spawnImpl({
      isPath,
      port: resolvedPort,
      serverPath: serverPath || pathJoin(isPath, 'server.js'),
      guardPath,
      cwd: cwd || isPath,
    });
  } catch (error) {
    return {
      ok: false, restarted: false, reason: IMAGE_STUDIO_RESTART_REFUSALS.SPAWN_FAILED,
      error: `Sivants Studio backend could not start: ${error?.message || error}`,
      port: resolvedPort, previousPid, ownership: target.ownership, durationMs: Date.now() - startedAt,
    };
  }

  const health = await _waitForHealthy(resolvedPort, {
    healthCheck, timeoutMs: healthTimeoutMs, pollIntervalMs, sleep,
  });
  if (!health?.healthy) {
    _log(log, `[image-studio] restarted backend did not become healthy on port ${resolvedPort}`);
    return {
      ok: false, restarted: false, reason: IMAGE_STUDIO_RESTART_REFUSALS.HEALTH_TIMEOUT,
      error: `Sivants Studio's backend did not answer its health check on port ${resolvedPort}.`,
      port: resolvedPort, pid: child?.pid || null, previousPid, child,
      ownership: target.ownership, durationMs: Date.now() - startedAt,
    };
  }

  // A surviving listener on the old pid would mean two backends on one port —
  // the failure this check exists to name rather than paper over.
  let portOwnerPid = null;
  try {
    const after = await getPortOwner(resolvedPort, { isPath });
    portOwnerPid = Number(after?.pid) || null;
  } catch { portOwnerPid = null; }
  if (previousPid && portOwnerPid && portOwnerPid === previousPid) {
    return {
      ok: false, restarted: false, reason: IMAGE_STUDIO_RESTART_REFUSALS.STALE_BACKEND_SURVIVED,
      error: `The old Sivants Studio backend (pid ${previousPid}) is still serving port ${resolvedPort}.`,
      port: resolvedPort, pid: child?.pid || null, previousPid, portOwnerPid, child,
      ownership: target.ownership, health, durationMs: Date.now() - startedAt,
    };
  }

  const report = {
    ok: true,
    restarted: Boolean(previousPid),
    action: previousPid ? 'restart' : 'start',
    port: resolvedPort,
    pid: child?.pid || null,
    previousPid,
    portOwnerPid,
    ownership: target.ownership,
    health,
    isPath,
    startedAt,
    durationMs: Date.now() - startedAt,
    child,
  };
  _log(log, `[image-studio] ${report.action} complete: pid=${report.pid || 'unknown'} previous=${previousPid || 'none'} port=${resolvedPort} in ${report.durationMs}ms`);
  return report;
}

export function buildImageStudioChildArgs(serverPath, port, { guardPath } = {}) {
  if (!serverPath) {
    throw new ImageStudioLaunchError('Image Studio server path is required.', {
      code: 'IMAGE_STUDIO_SERVER_PATH_REQUIRED',
    });
  }
  if (!guardPath) {
    throw new ImageStudioLaunchError('Image Studio single-backend guard path is required.', {
      code: 'IMAGE_STUDIO_BACKEND_GUARD_REQUIRED',
    });
  }
  return [
    '--require',
    guardPath,
    serverPath,
    '--port',
    String(IMAGE_STUDIO_BACKEND_PORT),
  ];
}
