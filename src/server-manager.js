import { assessServerRespawn, readRespawnRunSafety, SERVER_UNRESPONSIVE_RESTART_MS } from './server-respawn-safety.js';
// ============================================================
// Orbit — Server Manager (Sidecar Lifecycle)
// ============================================================
// Manages the Orbit server as an optional sidecar process.
// Used by Electron main process and wake listener.
//
// Pure Node.js — zero Electron imports.
// Exports named functions only — no class, no default export.

import { spawn, execFile } from './managed-child-process.js';
import { readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, existsSync, appendFileSync, statSync } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createNetServer, createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import { serverPid, logsDir, orbitLog, ensureOrbitDirs } from './paths.js';
import { isPidAlive } from './pid-utils.js';
import { canonicalLocalOrigin } from './local-origin.js';
import {
  DEFAULT_ORBIT_PORT,
  classifyOrbitPortOccupant,
  formatOrbitPortConflictNotice,
  normalizeOrbitPort,
  resolveOrbitPort,
} from './orbit-port.js';
import {
  requestVerifiedRunnerCleanup,
  VERIFIED_RUNNER_CLEANUP_TIMEOUT_MS,
} from './verified-runner-shutdown-protocol.js';
import {
  createServerFailureRecord,
  mergeServerFailureRecord,
  sanitizeServerFailureRecord,
  scopeServerFailureDetails,
} from './server-failure-record.js';
import { attachBlockLine, captureFreeze } from './freeze-capture.js';
import { createFreezeProfiler } from './freeze-profile.js';
import { BRIDGE_ENV, handleNativeDialogRequest } from './compute/native-dialog-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

// In a packaged Electron app, __dirname resolves inside app.asar — a file,
// not a directory — so using it as cwd causes ENOTDIR on spawn.
// When packaged, src/ is unpacked to app.asar.unpacked/ (see asarUnpack in
// package.json), so we use process.resourcesPath + 'app.asar.unpacked'.
// In dev (no resourcesPath), fall back to the repo root as before.
const projectRoot = process.resourcesPath
  ? join(process.resourcesPath, 'app.asar.unpacked')
  : join(__dirname, '..');

// ---------------------------------------------------------------------------
// Internal state
// ---------------------------------------------------------------------------

const STATES = /** @type {const} */ (['idle', 'starting', 'online', 'degraded', 'stopping', 'offline', 'error']);

let _state        = 'idle';
let _child         = null;
let _logStream     = null;
let _logBytes      = 0;
let _logRotating   = false;
let _pendingLogLines = [];
// Keep the active sidecar log under 25 MiB. Two generations are retained so a
// recent crash remains inspectable without allowing an unbounded log to OOM
// the server when it is tailed.
const DEFAULT_SERVER_LOG_MAX_BYTES = 25 * 1024 * 1024;
let _serverLogMaxBytes = Number(process.env.ORBIT_SERVER_LOG_MAX_BYTES) > 0
  ? Number(process.env.ORBIT_SERVER_LOG_MAX_BYTES)
  : DEFAULT_SERVER_LOG_MAX_BYTES;
let _pollTimer     = null;
let _startupTimer  = null;
let _startupReadinessDeadlineArmed = false;
let _pollDelay     = 1000;       // Existing health poll cadence, including outage detection
let _pollInFlight  = false;      // true while a health poll is awaiting a response
// Resolved port (may differ from default if conflict). Seeded from ORBIT_PORT so the
// value is right from the first use: adoptIfRunning() probes this BEFORE startServer()
// resolves a port, so a literal default made an instance asked to run elsewhere find the
// Orbit already on 4853 and adopt it — silently becoming a second window onto someone
// else's server instead of starting its own. Unset (every normal launch) is unchanged.
let _serverPort    = resolveOrbitPort();
let _startupError  = null;       // Human-readable error from port probe or timeout
let _portConflictNotice = null;
let _portConflict = null;
let _serverShutdownToken = null;
const DEFAULT_SERVER_INSPECT_PORT = 9230;
const SERVER_INSPECT_HOST = '127.0.0.1';

/**
 * A packaged server child is a full Electron process. On Linux the launcher
 * (scripts/linux-sandbox-launcher.cjs) adds --no-sandbox only when the system
 * can provide no Chromium sandbox (AppImage under Ubuntu's AppArmor userns
 * restriction). The child is spawned from the real binary, not the launcher,
 * so it must inherit that decision or Chromium aborts it with SIGTRAP before
 * any Orbit code runs.
 */
export function linuxSandboxChildArgs({ isPackaged = false, platform = process.platform, parentArgv = process.argv } = {}) {
  if (!isPackaged || platform !== 'linux') return [];
  return (parentArgv || []).includes('--no-sandbox') ? ['--no-sandbox'] : [];
}

export function createServerChildLaunchSpec({
  isPackaged = false,
  serverArgs = [],
  serverInspectEnabled = false,
  serverInspectHost = SERVER_INSPECT_HOST,
  serverInspectPort = DEFAULT_SERVER_INSPECT_PORT,
  safeCwd,
  reportDirectory = logsDir,
  childEnv = {},
  executable = process.execPath,
  platform = process.platform,
  parentArgv = process.argv,
} = {}) {
  const env = { ...childEnv };
  if (!isPackaged) env.ELECTRON_RUN_AS_NODE = '1';
  if (isPackaged) delete env.NODE_OPTIONS;
  const args = [
    '--max-old-space-size=4096',
    '--report-on-fatalerror',
    '--report-uncaught-exception',
    `--report-directory=${reportDirectory}`,
    ...(serverInspectEnabled ? [`--inspect=${serverInspectHost}:${serverInspectPort}`] : []),
    ...linuxSandboxChildArgs({ isPackaged, platform, parentArgv }),
    ...serverArgs,
  ];
  return {
    command: executable,
    args,
    options: {
      cwd: safeCwd,
      detached: false,
      env,
      ...(platform === 'win32' && { windowsHide: true }),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  };
}

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_STARTUP_READY_TIMEOUT_MS = 180_000;
const PACKAGED_MAC_STARTUP_TIMEOUT_MS = 180_000;
const GRACEFUL_TIMEOUT = 5_000;
// Eight-second probes exceed the measured legitimate 2.66 s (10/5) and
// 0.21 s (10/6) health stalls. Replacement uses elapsed unresponsiveness,
// not a count of misses; any HTTP response clears that window.
const HEALTH_POLL_TIMEOUT_MS = 8000;
const SERVER_LISTENER_PROBE_TIMEOUT_MS = 750;
const STARTUP_CAPTURE_MAX_CHARS = 16_384;
const SERVER_FAILURE_RECORD_FILE = 'server-exit-record.json';
const SERVER_RESTART_BASE_DELAY_MS = 1_000;
const SERVER_RESTART_MAX_DELAY_MS = 30_000;
const SERVER_RESTART_MAX_ATTEMPTS = 6;
const SERVER_RESTART_STABLE_WINDOW_MS = 60_000;
// Maintenance should be long enough for a focused dependency repair, but never
// become a forgotten permanent "do not recover" switch. Operators get 15
// minutes by default and may extend that to at most 30 minutes per disarm.
const SERVER_RESTART_DISARM_DEFAULT_MS = 15 * 60_000;
const SERVER_RESTART_DISARM_MAX_MS = 30 * 60_000;
const SERVER_RESTART_DISARM_FILE = 'server-restart-supervisor-disarm.json';
const DEPENDENCY_INSTALL_TRANSIENT_DIRS = ['.staging', '.installing'];
// Direct dependencies the sidecar imports on its own boot path (src/index.js and
// the server modules it pulls in), including every natively compiled module.
// Absence of any one of these means the spawned server cannot reach 'online'.
const SIDECAR_CRITICAL_DEPENDENCIES = [
  'better-sqlite3',
  'chokidar',
  'commander',
  'dotenv',
  'express',
  'keytar',
  'node-pty',
  'undici',
  'ws',
];
// Not every declared dependency is loaded at runtime — @electron/rebuild, for one,
// is a build-time tool mis-filed under "dependencies" (audit-1786a) and is absent
// from a normally pruned checkout that runs perfectly well. Blocking recovery on
// the full manifest turned that into a permanent refusal. A real wipe still shows
// up as a large fraction of the tree gone, so keep that as a separate signal.
const SIDECAR_MISSING_DEPENDENCY_WIPE_RATIO = 0.25;
// A ratio alone misreads a small manifest — one absent build tool out of four
// declared packages is 25%. Require an absolute count as well so the wipe signal
// only fires on a tree that has actually lost a block of packages.
const SIDECAR_MISSING_DEPENDENCY_WIPE_FLOOR = 4;
let _healthConsecutiveFailures = 0;
let _healthLastSuccessAt = null;
let _healthLastFailureAt = null;
let _freezeCaptureAttempted = false;
let _freezeCaptureOpen = false;
let _freezeCaptureInspectorEnabled = false;
let _freezeCaptureInspectorPort = DEFAULT_SERVER_INSPECT_PORT;
let _freezeCaptureInspectorUrl = null;
let _freezeCaptureInspectorSkipLogged = false;
let _freezeRecentCapture = null;
let _freezeRecentBlockLine = null;
let _degradedSince = 0;
const _freezeProfiler = createFreezeProfiler({ log: line => srvLog(line) });
// #7218 — last startup lifecycle snapshot reported by the sidecar's bind-first
// health route. Cleared when a generation reaches essential readiness so a
// crashed or replaced process can never leave a surface reading "booting".
let _lastStartupSnapshot = null;
let _coldStartServerMeasurements = null;

function retainColdStartServerMeasurements(health) {
  const measured = health?.startup?.measurements;
  if (!measured || typeof measured !== 'object' || Array.isArray(measured)) return;
  _coldStartServerMeasurements = { ...measured };
}

export function getColdStartServerMeasurements() {
  return _coldStartServerMeasurements ? { ..._coldStartServerMeasurements } : null;
}
let _serverLaunchEpochMs = null;
let _startupCapture = '';
let _serverOutputTail = '';
let _restartTimer = null;
let _restartAttempts = 0;
let _onlineSince = 0;
let _intentionalShutdown = false;

// A restart timer used to be the only indication that replacement was pending.
// It is deliberately cleared before the final, potentially slow, responsiveness
// confirmation. Keep that confirmation and the replacement it authorizes in one
// flight instead, so health polls cannot launch a second replacement in that gap.
export function createSingleFlight(start) {
  let inFlight = null;
  const singleFlight = (...args) => {
    if (inFlight) return inFlight;
    const flight = Promise.resolve().then(() => start(...args));
    inFlight = flight;
    void flight.then(
      () => { if (inFlight === flight) inFlight = null; },
      () => { if (inFlight === flight) inFlight = null; },
    );
    return flight;
  };
  Object.defineProperty(singleFlight, 'inFlight', { get: () => inFlight });
  return singleFlight;
}

const _startServerSingleFlight = createSingleFlight(async () => startServerImpl());
// A persisted exit record is only evidence for the child that created it. A
// new child may be alive while an old record remains on disk, so never let a
// prior generation explain the current one.
let _serverGeneration = null;
let _lastExitedGeneration = null;
const _bootReadinessSignals = new Map();
let _bootReadinessReplayedChild = null;

function rememberBootReadinessSignal(payload) {
  const trigger = String(payload?.trigger || '');
  if (!['navigation-start', 'did-finish-load', 'paint-signal', 'navigation-failed'].includes(trigger)) return;
  if (trigger === 'navigation-start') _bootReadinessSignals.clear();
  _bootReadinessSignals.set(trigger, { ...payload });
}

function replayBootReadinessSignalsForCurrentChild() {
  if (!_child || _bootReadinessReplayedChild === _child) return false;
  _bootReadinessReplayedChild = _child;
  let replayed = false;
  for (const trigger of ['navigation-start', 'did-finish-load', 'paint-signal', 'navigation-failed']) {
    const payload = _bootReadinessSignals.get(trigger);
    if (!payload || !_child.connected || typeof _child.send !== 'function') continue;
    try {
      _child.send({ type: 'orbit:boot-readiness', payload });
      replayed = true;
    } catch { /* replacement child may have exited between health and replay */ }
  }
  if (replayed) srvLog('[boot-readiness] replayed trusted dashboard readiness to replacement server');
  return replayed;
}

export function unexpectedServerRestartDelay(attempt, {
  baseDelayMs = SERVER_RESTART_BASE_DELAY_MS,
  maxDelayMs = SERVER_RESTART_MAX_DELAY_MS,
} = {}) {
  const normalizedAttempt = Math.max(1, Number(attempt) || 1);
  return Math.min(baseDelayMs * (2 ** Math.min(normalizedAttempt - 1, 12)), maxDelayMs);
}

export function shouldRestartForHealthFailure({ unresponsiveSince, now = Date.now() } = {}) {
  return Number.isFinite(unresponsiveSince)
    && now - unresponsiveSince >= SERVER_UNRESPONSIVE_RESTART_MS;
}

function cancelUnexpectedRestart() {
  if (_restartTimer) clearTimeout(_restartTimer);
  _restartTimer = null;
}

function restartSupervisorDisarmPath() {
  return join(logsDir, SERVER_RESTART_DISARM_FILE);
}

function normalizeDisarmDurationMs(durationMs) {
  const requested = Number(durationMs);
  if (!Number.isFinite(requested) || requested <= 0) return SERVER_RESTART_DISARM_DEFAULT_MS;
  return Math.min(Math.max(Math.floor(requested), 1_000), SERVER_RESTART_DISARM_MAX_MS);
}

/**
 * Persist a maintenance lease for automatic sidecar recovery. The file lives
 * outside the sidecar, so the Electron supervisor can still observe it after
 * the sidecar exits (or after a new Electron process starts).
 */
export function disarmServerRestartSupervisor({
  durationMs = SERVER_RESTART_DISARM_DEFAULT_MS,
  now = Date.now(),
  disarmPath = restartSupervisorDisarmPath(),
} = {}) {
  const effectiveDurationMs = normalizeDisarmDurationMs(durationMs);
  const disarm = {
    version: 1,
    disarmedAt: now,
    expiresAt: now + effectiveDurationMs,
  };
  mkdirSync(dirname(disarmPath), { recursive: true });
  const temporaryPath = `${disarmPath}.${randomUUID()}.tmp`;
  writeFileSync(temporaryPath, JSON.stringify(disarm), 'utf8');
  renameSync(temporaryPath, disarmPath);
  return { ...disarm, durationMs: effectiveDurationMs, active: true };
}

/** Remove a maintenance lease and restore normal automatic recovery. */
export function rearmServerRestartSupervisor({
  disarmPath = restartSupervisorDisarmPath(),
  unlink = unlinkSync,
} = {}) {
  try {
    unlink(disarmPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  return { active: false, rearmed: true };
}

/**
 * Read the durable maintenance lease. An expired or malformed lease fails
 * open: automatic recovery must not remain disabled because an operator
 * forgot it or because its small state file was damaged.
 */
export function getServerRestartSupervisorDisarm({
  now = Date.now(),
  disarmPath = restartSupervisorDisarmPath(),
} = {}) {
  let disarm;
  try {
    disarm = JSON.parse(readFileSync(disarmPath, 'utf8'));
  } catch {
    if (existsSync(disarmPath)) {
      try { unlinkSync(disarmPath); } catch { /* malformed lease is already inert */ }
      return { active: false, expired: false, present: true, invalid: true };
    }
    return { active: false, expired: false, present: false };
  }
  const expiresAt = Number(disarm?.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
    try { unlinkSync(disarmPath); } catch { /* malformed lease is already inert */ }
    return { active: false, expired: false, present: true, invalid: true };
  }
  if (now >= expiresAt) {
    try { unlinkSync(disarmPath); } catch { /* expiry still re-arms in memory */ }
    return { active: false, expired: true, present: true, expiresAt };
  }
  return {
    active: true,
    expired: false,
    present: true,
    expiresAt,
    remainingMs: expiresAt - now,
  };
}

/**
 * Ordered roots that may hold the sidecar's own package.json + node_modules.
 *
 * `process.resourcesPath` is truthy under Electron ALWAYS — in a dev checkout it
 * points at electron's own dist resources (node_modules/electron/dist/resources),
 * which never contains an Orbit app. Anchoring the dependency probe there made it
 * look for node_modules under .../electron/dist/resources/app.asar.unpacked and
 * refuse every crash respawn as an "unusable dependency tree", converting each
 * server crash into a manual outage.
 *
 * `__dirname` is the one anchor that is right in both modes: src/ in a dev
 * checkout, and app.asar/src inside a packaged build (Electron's asar-aware fs
 * serves package.json and node_modules from inside the archive). The resources
 * paths stay as fallbacks for builds that ship the app outside an archive.
 */
export function sidecarDependencyRootCandidates({
  resourcesPath = process.resourcesPath,
  moduleDir = __dirname,
} = {}) {
  const candidates = [join(moduleDir, '..')];
  if (resourcesPath) {
    candidates.push(join(resourcesPath, 'app.asar'));
    candidates.push(join(resourcesPath, 'app.asar.unpacked'));
  }
  return candidates;
}

/**
 * Pick the sidecar root by locating its manifest. Identity and health are
 * separate questions: a package.json survives `rm -rf node_modules`, so the
 * manifest identifies WHICH tree the sidecar runs from, and node_modules under
 * that tree decides whether it is usable.
 */
export function resolveSidecarDependencyRoot(options = {}) {
  const candidates = sidecarDependencyRootCandidates(options);
  const root = candidates.find((candidate) => {
    try {
      JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf8'));
      return true;
    } catch {
      return false;
    }
  });
  return { root: root || candidates[0], resolved: Boolean(root), candidates };
}

/**
 * Reject restarts while npm is visibly mutating node_modules, while a dependency
 * the sidecar actually loads is absent, or while the tree looks partially
 * deleted. Checking package manifests is fast, platform-neutral, and catches the
 * partial-deletion state without trying to execute native modules from a damaged
 * tree.
 */
export function inspectSidecarDependencyTree({
  root: rootOption,
  resourcesPath,
  moduleDir,
  packageJsonPath: packageJsonOverride,
  nodeModulesPath: nodeModulesOverride,
} = {}) {
  let root = rootOption;
  if (!root && !(packageJsonOverride && nodeModulesOverride)) {
    const resolved = resolveSidecarDependencyRoot({ resourcesPath, moduleDir });
    if (!resolved.resolved) {
      return {
        usable: false,
        reason: `no readable package.json at any sidecar root: ${resolved.candidates.join(', ')}`,
      };
    }
    root = resolved.root;
  }
  const packageJsonPath = packageJsonOverride || join(root, 'package.json');
  const nodeModulesPath = nodeModulesOverride || join(root, 'node_modules');
  // electron-builder leaves native packages OUT of app.asar and beside it in
  // app.asar.unpacked. Accept a dependency found in either location so an
  // asarUnpack'd package is never mistaken for a deleted one.
  const alternateModulesPath = /\.asar$/i.test(String(root || ''))
    ? `${nodeModulesPath.replace(/\.asar([\\/])/i, '.asar.unpacked$1')}`
    : null;

  if (!existsSync(nodeModulesPath)) {
    return { usable: false, reason: `node_modules is missing at ${nodeModulesPath}` };
  }
  const transientDirectory = DEPENDENCY_INSTALL_TRANSIENT_DIRS
    .find(name => existsSync(join(nodeModulesPath, name)));
  if (transientDirectory) {
    return {
      usable: false,
      reason: `dependency install appears in progress: ${join(nodeModulesPath, transientDirectory)} exists`,
    };
  }

  let packageJson;
  try {
    packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  } catch (error) {
    return { usable: false, reason: `cannot read ${packageJsonPath}: ${error?.message || error}` };
  }
  const declared = Object.keys(packageJson?.dependencies || {});
  const missing = declared
    .filter(name => !existsSync(join(nodeModulesPath, name, 'package.json'))
      && !(alternateModulesPath && existsSync(join(alternateModulesPath, name, 'package.json'))));
  const missingCritical = missing.filter(name => SIDECAR_CRITICAL_DEPENDENCIES.includes(name));
  if (missingCritical.length > 0) {
    return { usable: false, reason: `direct runtime dependencies are missing: ${missingCritical.join(', ')}` };
  }
  if (missing.length >= SIDECAR_MISSING_DEPENDENCY_WIPE_FLOOR
    && missing.length / declared.length >= SIDECAR_MISSING_DEPENDENCY_WIPE_RATIO) {
    return {
      usable: false,
      reason: `dependency tree looks partially deleted: ${missing.length} of ${declared.length} direct dependencies are missing (${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''})`,
    };
  }
  if (missing.length > 0) {
    return {
      usable: true,
      reason: `runtime-critical dependency manifests are present; declared but not installed: ${missing.join(', ')}`,
    };
  }
  return { usable: true, reason: 'direct runtime dependency manifests are present' };
}

/** Return the decision and exact supervisor log line for an automatic restart. */
export function unexpectedRestartPreflight({
  now = Date.now(),
  disarmPath = restartSupervisorDisarmPath(),
  root,
  resourcesPath,
  moduleDir,
  packageJsonPath,
  nodeModulesPath,
} = {}) {
  const disarm = getServerRestartSupervisorDisarm({ now, disarmPath });
  if (disarm.active) {
    return {
      allowed: false,
      disarm,
      logLine: `[restart-supervisor] suppressed respawn: maintenance disarm active until ${new Date(disarm.expiresAt).toISOString()}`,
    };
  }
  const dependencyTree = inspectSidecarDependencyTree({
    root,
    resourcesPath,
    moduleDir,
    packageJsonPath,
    nodeModulesPath,
  });
  if (!dependencyTree.usable) {
    return {
      allowed: false,
      disarm,
      dependencyTree,
      logLine: `[restart-supervisor] refused respawn: unusable dependency tree; evidence=${dependencyTree.reason}`,
    };
  }
  return {
    allowed: true,
    disarm,
    dependencyTree,
    logLine: disarm.expired
      ? `[restart-supervisor] maintenance disarm expired at ${new Date(disarm.expiresAt).toISOString()}; automatic recovery re-armed`
      : null,
  };
}

export function maintenanceDisarmWakeDelay(disarm) {
  if (!disarm?.active) return null;
  const remainingMs = Number(disarm.remainingMs);
  if (!Number.isFinite(remainingMs)) return 1;
  return Math.max(1, Math.ceil(remainingMs));
}

function recordedUnexpectedRestartPreflight() {
  const preflight = unexpectedRestartPreflight();
  if (preflight.logLine) srvLog(preflight.logLine);
  if (!preflight.allowed) {
    updateServerFailure({ supervisorFailure: preflight.logLine || 'The restart supervisor refused to relaunch the server.' });
  }
  return preflight;
}

function scheduleMaintenanceDisarmWake(reason, disarm) {
  const delayMs = maintenanceDisarmWakeDelay(disarm);
  if (delayMs === null) return false;
  srvLog(`[restart-supervisor] maintenance disarm defers recovery for ${delayMs}ms; expiry wake scheduled`);
  _restartTimer = setTimeout(() => {
    _restartTimer = null;
    if (_intentionalShutdown || _state === 'stopping') return;
    scheduleUnexpectedRestart(`maintenance disarm elapsed; ${reason}`);
  }, delayMs);
  _restartTimer.unref?.();
  return true;
}

function scheduleUnexpectedRestart(reason) {
  if (_intentionalShutdown || _state === 'stopping') return false;
  const activeStart = _startServerSingleFlight.inFlight;
  if (activeStart) {
    srvLog(`[restart-supervisor] joining in-progress server start; reason=${reason}`);
    // A start that failed before it created a child still needs the existing
    // supervisor retry. The continuation does not create another timer while
    // the start is healthy; it only re-enters the pre-existing retry path after
    // a terminal launch failure releases this flight.
    void activeStart.then(() => {
      if (!_child && _state === 'error' && !_restartTimer && !_intentionalShutdown) {
        scheduleUnexpectedRestart(reason);
      }
    }, () => {
      if (!_restartTimer && !_intentionalShutdown) scheduleUnexpectedRestart(reason);
    });
    return true;
  }
  if (_restartTimer) return false;
  const now = Date.now();
  if (_onlineSince > 0 && now - _onlineSince >= SERVER_RESTART_STABLE_WINDOW_MS) {
    _restartAttempts = 0;
  }
  setState('offline');
  stopPolling();
  const preflight = recordedUnexpectedRestartPreflight();
  if (!preflight.allowed) {
    if (preflight.disarm?.active) return scheduleMaintenanceDisarmWake(reason, preflight.disarm);
    return false;
  }
  if (_restartAttempts >= SERVER_RESTART_MAX_ATTEMPTS) {
    _startupError = `Orbit server crash loop: ${SERVER_RESTART_MAX_ATTEMPTS} automatic restart attempts exhausted`;
    updateServerFailure({ supervisorFailure: `${_startupError}; last reason=${reason}` });
    srvLog(`[restart-supervisor] ${_startupError}; last reason=${reason}`);
    setState('error');
    stopPolling();
    return false;
  }
  _restartAttempts += 1;
  const delayMs = unexpectedServerRestartDelay(_restartAttempts);
  srvLog(`[restart-supervisor] scheduling attempt ${_restartAttempts}/${SERVER_RESTART_MAX_ATTEMPTS} in ${delayMs}ms; reason=${reason}`);
  _restartTimer = setTimeout(() => {
    _restartTimer = null;
    if (_intentionalShutdown || _state === 'stopping') return;
    const retryPreflight = recordedUnexpectedRestartPreflight();
    if (!retryPreflight.allowed) {
      if (retryPreflight.disarm?.active) scheduleMaintenanceDisarmWake(reason, retryPreflight.disarm);
      return;
    }
    void startServer().catch(error => {
      const failure = `Restart attempt ${_restartAttempts} failed: ${error?.message || error}`;
      updateServerFailure({ supervisorFailure: failure });
      srvLog(`[restart-supervisor] ${failure}`);
      scheduleUnexpectedRestart(error?.message || 'start failed');
    });
  }, delayMs);
  _restartTimer.unref?.();
  return true;
}

/** @type {Set<(state: string) => void>} */
const _listeners = new Set();

function setState(newState) {
  if (_state === newState) return;
  if (newState !== 'degraded') _degradedSince = 0;
  if (newState === 'degraded') startFreezeProfile();
  else if (newState === 'online') void _freezeProfiler.stop('recovered');
  else _freezeProfiler.abandon(`state ${newState}`);
  _state = newState;
  for (const cb of _listeners) {
    try { cb(newState); } catch { /* listener error — swallow */ }
  }
}

function serverLogPath() {
  return join(logsDir, 'server.log');
}

function openServerLogStream() {
  const path = serverLogPath();
  try {
    _logBytes = existsSync(path) ? statSync(path).size : 0;
    _logStream = createWriteStream(path, { flags: 'a' });
    // Writes are best-effort diagnostics; an I/O error must never crash the
    // sidecar lifecycle or surface as an unhandled stream error.
    _logStream.on('error', () => {});
  } catch {
    _logStream = null;
    _logBytes = 0;
  }
}

function rotateServerLogFiles() {
  const path = serverLogPath();
  try {
    const first = `${path}.1`;
    const second = `${path}.2`;
    if (existsSync(second)) unlinkSync(second);
    if (existsSync(first)) renameSync(first, second);
    if (existsSync(path)) renameSync(path, first);
  } catch {
    // Keep writing to the active file if rotation cannot complete (for example
    // antivirus briefly holding a generation open on Windows).
  }
}

function flushPendingServerLogLines() {
  const pending = _pendingLogLines;
  _pendingLogLines = [];
  for (const line of pending) writeServerLogLine(line);
}

function rotateServerLog() {
  if (_logRotating) return;
  _logRotating = true;
  const stream = _logStream;
  _logStream = null;
  const reopen = () => {
    rotateServerLogFiles();
    openServerLogStream();
    _logRotating = false;
    flushPendingServerLogLines();
  };
  if (!stream || stream.destroyed) {
    reopen();
    return;
  }
  // end() closes the Windows handle before the rename, rather than relying on
  // POSIX rename-over-an-open-file behavior.
  try { stream.end(reopen); } catch { reopen(); }
}

function writeServerLogLine(line) {
  if (_logRotating) {
    _pendingLogLines.push(line);
    return;
  }
  if (!_logStream || _logStream.destroyed) openServerLogStream();
  const bytes = Buffer.byteLength(line, 'utf8');
  if (_logStream && _logBytes > 0 && _logBytes + bytes > _serverLogMaxBytes) {
    _pendingLogLines.push(line);
    rotateServerLog();
    return;
  }
  try {
    if (_logStream && !_logStream.destroyed) {
      _logStream.write(line);
      _logBytes += bytes;
    }
  } catch { /* diagnostics must not throw into the server write path */ }
}

function srvLog(line) {
  try {
    writeServerLogLine(`[${new Date().toISOString()}] ${line}\n`);
  } catch { /* ignore */ }
}

function observeFreezeBlockLine(output) {
  if (!String(output).includes('Event loop blocked ')) return;
  const observedAt = Date.now();
  try {
    if (_freezeRecentCapture && attachBlockLine(_freezeRecentCapture, output, observedAt, srvLog)) return;
  } catch (error) {
    srvLog(`[freeze-capture] could not attach block line: ${error?.message || error}`);
  }
  _freezeRecentBlockLine = { output, observedAt };
}

function startFreezeProfile() {
  if (!_child || !_freezeCaptureInspectorEnabled || !_freezeCaptureInspectorUrl) return;
  _freezeProfiler.start({
    port: _freezeCaptureInspectorPort,
    expectedWebSocketUrl: _freezeCaptureInspectorUrl,
    processGeneration: _serverGeneration,
  });
}

function captureFirstHealthMiss() {
  if (_freezeCaptureAttempted || _freezeCaptureOpen || !_child) return;
  _freezeCaptureAttempted = true;
  if (!_freezeCaptureInspectorEnabled || !_freezeCaptureInspectorUrl) {
    if (!_freezeCaptureInspectorSkipLogged) {
      _freezeCaptureInspectorSkipLogged = true;
      srvLog('[freeze-capture] skipped: server inspector not enabled');
    }
    return;
  }
  _freezeCaptureOpen = true;
  const child = _child;
  const healthMissAt = _healthLastFailureAt;
  captureFreeze({
    port: _freezeCaptureInspectorPort,
    expectedWebSocketUrl: _freezeCaptureInspectorUrl,
    processGeneration: _serverGeneration,
    healthMissAt,
    isHealthFailing: () => _child === child && _healthConsecutiveFailures > 0,
    log: srvLog,
  }).then(capture => {
    if (_child !== child) return;
    _freezeRecentCapture = capture;
    if (_freezeRecentBlockLine) {
      try { attachBlockLine(capture, _freezeRecentBlockLine.output, _freezeRecentBlockLine.observedAt, srvLog); }
      catch (error) { srvLog(`[freeze-capture] could not attach block line: ${error?.message || error}`); }
    }
  }).catch(error => {
    srvLog(`[freeze-capture] failed: ${error?.message || error}`);
  }).finally(() => { _freezeCaptureOpen = false; });
}

function serverFailureRecordPath() {
  return join(logsDir, SERVER_FAILURE_RECORD_FILE);
}

function readServerFailureRecord() {
  try {
    return sanitizeServerFailureRecord(JSON.parse(readFileSync(serverFailureRecordPath(), 'utf8')));
  } catch {
    return null;
  }
}

function writeServerFailureRecord(record) {
  const safeRecord = sanitizeServerFailureRecord(record);
  if (!safeRecord) return null;
  try {
    ensureOrbitDirs();
    mkdirSync(logsDir, { recursive: true });
    const path = serverFailureRecordPath();
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(safeRecord, null, 2)}\n`, 'utf8');
    renameSync(tmp, path);
    return safeRecord;
  } catch (error) {
    srvLog(`[failure-record] could not persist exit evidence: ${error?.message || error}`);
    return safeRecord;
  }
}

function recordServerFailure(details) {
  return writeServerFailureRecord(createServerFailureRecord({
    generation: _serverGeneration,
    output: _serverOutputTail,
    ...details,
  }));
}

function updateServerFailure(patch) {
  const existing = readServerFailureRecord();
  const current = existing?.generation === _serverGeneration ? existing : createServerFailureRecord({
    generation: _serverGeneration,
    reason: patch?.reason || patch?.supervisorFailure || 'Orbit server recovery failed.',
    output: _serverOutputTail,
  });
  return writeServerFailureRecord(mergeServerFailureRecord(current, { generation: _serverGeneration, ...patch }));
}

export function _setServerLogMaxBytesForTests(bytes) {
  _serverLogMaxBytes = Number.isFinite(bytes) && bytes > 0 ? bytes : DEFAULT_SERVER_LOG_MAX_BYTES;
}

function captureStartupChildOutput(stream, chunk) {
  const text = String(chunk ?? '').trimEnd();
  if (!text) return;
  _serverOutputTail = `${_serverOutputTail}[${stream}] ${text}\n`.slice(-STARTUP_CAPTURE_MAX_CHARS);
  if (_state !== 'starting') return;
  _startupCapture = `${_startupCapture}[${stream}] ${text}\n`.slice(-STARTUP_CAPTURE_MAX_CHARS);
}

function formatStartupFailure(summary) {
  const captured = _startupCapture.trim();
  if (!captured) return summary;
  return `${summary}\nCaptured child output (bounded tail):\n${captured}`;
}

function recordStartupFailure(summary) {
  _startupError = formatStartupFailure(summary);
  updateServerFailure({ reason: _startupError, supervisorFailure: _startupError });
  srvLog(`[start] ${_startupError}`);
  try {
    appendFileSync(orbitLog, `[${new Date().toISOString()}] [startup] [dev-server] ${_startupError}\n`);
  } catch { /* ignore */ }
}

function readPositiveIntEnv(name) {
  const raw = process.env[name];
  if (!raw) return null;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function getStartupTimeoutMs() {
  const override = readPositiveIntEnv('ORBIT_SERVER_START_TIMEOUT_MS');
  if (override) return override;

  // First launch of a signed macOS build may pause on a Keychain permission
  // prompt before the HTTP server can answer health checks. Give that path
  // enough room without slowing normal dev/server failures on other platforms.
  const devFromSource = process.env.ORBIT_DEV_FROM_SOURCE === '1';
  const isPackagedMac = process.platform === 'darwin' && !!process.resourcesPath && !devFromSource;
  return isPackagedMac ? PACKAGED_MAC_STARTUP_TIMEOUT_MS : DEFAULT_STARTUP_TIMEOUT_MS;
}

function getStartupReadyTimeoutMs() {
  return readPositiveIntEnv('ORBIT_SERVER_READY_TIMEOUT_MS') || DEFAULT_STARTUP_READY_TIMEOUT_MS;
}

function formatTimeout(ms) {
  return ms % 1000 === 0 ? `${ms / 1000} seconds` : `${ms}ms`;
}

export function shouldExtendStartupDeadline({ state, alreadyExtended, health } = {}) {
  return state === 'starting' && alreadyExtended !== true && isServerStartupHealth(health);
}

function armStartupDeadline(timeoutMs, phase = 'bind') {
  if (_startupTimer) clearTimeout(_startupTimer);
  _startupTimer = setTimeout(() => {
    _startupTimer = null;
    if (_state !== 'starting') return;
    if (phase === 'readiness') {
      recordStartupFailure(
        `Orbit server stayed in startup for ${formatTimeout(timeoutMs)} after its health endpoint became responsive`,
      );
    } else {
      recordStartupFailure(`Orbit server failed to start within ${formatTimeout(timeoutMs)}`);
    }
    const restartReason = phase === 'readiness'
      ? 'startup readiness deadline exceeded'
      : 'startup health deadline exceeded';
    void settleManagedServerBeforeStart().then(result => {
      if (!result.settled) {
        armStartupDeadline(timeoutMs, phase);
        return;
      }
      setState('offline');
      scheduleUnexpectedRestart(restartReason);
    });
  }, timeoutMs);
}

// ---------------------------------------------------------------------------
// Health polling (continuous failure window)
// ---------------------------------------------------------------------------

export function startPolling() {
  stopPolling();
  _pollDelay = 1000;
  schedulePoll();
}

function stopPolling() {
  if (_pollTimer) { clearTimeout(_pollTimer); _pollTimer = null; }
  if (_startupTimer) { clearTimeout(_startupTimer); _startupTimer = null; }
}

function schedulePoll() {
  if (_pollTimer) { clearTimeout(_pollTimer); _pollTimer = null; }
  _pollTimer = setTimeout(async () => {
    _pollTimer = null;
    _pollInFlight = true;
    try {
      await doPoll();
    } finally {
      _pollInFlight = false;
    }
    // Continue polling if we're in a state that warrants it
    // Also poll 'offline' so we can self-heal if the server recovers
    if (_state === 'starting' || _state === 'online' || _state === 'degraded' || _state === 'offline') {
      schedulePoll();
    }
  }, _pollDelay);
}

// #7218 — a bind-first listener now reports the startup lifecycle explicitly.
// `booting`/`startup-stalled` mean the same thing the legacy `starting` status
// meant: the port answers, but essential initialization is not finished, so a
// successful HTTP response must not be promoted to readiness.
export function isServerStartupHealth(health) {
  return health?.ready === false
    || health?.status === 'starting'
    || health?.status === 'booting'
    || health?.status === 'startup-stalled';
}

async function doPoll() {
  let health = null;
  const probeStartedAt = Date.now();
  try {
    const ctrl = new AbortController();
    const remainingMs = _healthLastFailureAt
      ? SERVER_UNRESPONSIVE_RESTART_MS - (probeStartedAt - Date.parse(_healthLastFailureAt))
      : HEALTH_POLL_TIMEOUT_MS;
    const timer = setTimeout(() => ctrl.abort(), Math.min(HEALTH_POLL_TIMEOUT_MS, Math.max(1, remainingMs)));
    let res;
    try {
      res = await fetch(`${canonicalLocalOrigin(_serverPort)}/api/health`, { cache: 'no-store', signal: ctrl.signal });
      if (res.ok) {
        try { health = await res.json(); } catch { /* HTTP headers still prove responsiveness */ }
      }
    } finally {
      clearTimeout(timer);
    }
    if (res) {
      retainColdStartServerMeasurements(health);
      _healthConsecutiveFailures = 0;
      _healthLastFailureAt = null;
      _freezeCaptureAttempted = false;
      _healthLastSuccessAt = new Date().toISOString();
      _pollDelay = 1000; // Reset backoff on success
      if (!res.ok) {
        setState('degraded');
        return;
      }
      if (isServerStartupHealth(health)) {
        if (shouldExtendStartupDeadline({
          state: _state,
          alreadyExtended: _startupReadinessDeadlineArmed,
          health,
        })) {
          _startupReadinessDeadlineArmed = true;
          const readyTimeoutMs = getStartupReadyTimeoutMs();
          srvLog(`[health] Responsive startup endpoint observed — readiness deadline is now ${formatTimeout(readyTimeoutMs)}`);
          armStartupDeadline(readyTimeoutMs, 'readiness');
        }
        const phase = String(health?.phase || 'starting');
        // Record the outstanding startup phase and its elapsed time, not just
        // "not ready". A port that opened is not a usable dashboard.
        const startup = health?.startup || null;
        const outstanding = startup?.outstandingPhase
          ? ` outstanding=${startup.outstandingPhase} elapsedMs=${startup.elapsedMs}`
          : '';
        srvLog(
          `[health] Local server is listening but startup is not ready (phase=${phase}${outstanding}`
          + `${startup?.stalled ? ' STALLED' : ''})`,
        );
        _lastStartupSnapshot = startup;
        if (_state !== 'starting') setState('starting');
        return;
      }
      // Essential readiness was reached for this generation. Drop the booting
      // snapshot so a later runtime stall shows the normal slow/critical state.
      if (_lastStartupSnapshot) {
        const reached = health?.startup?.durations?.launchToEssentialMs
          ?? _lastStartupSnapshot.elapsedMs;
        srvLog(`[startup-lifecycle] essential readiness reached after ${reached}ms; leaving booting state`);
        _lastStartupSnapshot = null;
      }
      if (_onlineSince === 0) _onlineSince = Date.now();
      if (_restartAttempts > 0 && Date.now() - _onlineSince >= SERVER_RESTART_STABLE_WINDOW_MS) {
        _restartAttempts = 0;
      }
      const nextOnlineState = ['degraded', 'critical'].includes(health?.status) ? 'degraded' : 'online';
      if (_state === 'starting') {
        if (nextOnlineState === 'degraded') {
          _degradedSince = Date.now();
          srvLog('[health] Server is online but slow');
        } else {
          _degradedSince = 0;
          srvLog('[health] Server is online');
        }
        if (_startupTimer) { clearTimeout(_startupTimer); _startupTimer = null; }
        replayBootReadinessSignalsForCurrentChild();
        setState(nextOnlineState);
      } else if (_state !== nextOnlineState) {
        if (nextOnlineState === 'degraded') {
          _degradedSince = Date.now();
          srvLog('[health] Local server reachable but degraded');
        } else if (_state === 'degraded') {
          const durationMs = _degradedSince > 0 ? Date.now() - _degradedSince : 0;
          srvLog(`[health] Local server recovered to online (degraded for ${Math.round(durationMs)}ms)`);
          _degradedSince = 0;
        }
        setState(nextOnlineState);
      }
      return;
    }
  } catch { /* not reachable */ }

  // Failure path
  _healthConsecutiveFailures++;
  // Reuse the failure marker as the first unanswered probe, replacing the
  // count gate, startup grace gate and exponential respawn deferral loop.
  _healthLastFailureAt ||= new Date(probeStartedAt).toISOString();
  const unresponsiveSince = Date.parse(_healthLastFailureAt);
  srvLog(`[health] Local server unreachable for ${Date.now() - unresponsiveSince}ms via ${canonicalLocalOrigin(_serverPort)}/api/health`);
  _pollDelay = 1000;
  if (_state === 'online' || _state === 'degraded' || _state === 'offline') {
    if (_healthConsecutiveFailures === 1) captureFirstHealthMiss();
    if (!shouldRestartForHealthFailure({ unresponsiveSince })) return;
    srvLog(`[health] Server went offline — health unanswered for ${Date.now() - unresponsiveSince}ms`);
    setState('offline');
    scheduleUnexpectedRestart('local health endpoint unreachable');
  }
  // 'starting' stays as-is — startup timer handles the 30s deadline
}

// isPidAlive imported from pid-utils.js

function writePidFile(pid, shutdownToken = _serverShutdownToken, generation = _serverGeneration) {
  const tmp = serverPid + '.tmp';
  writeFileSync(tmp, JSON.stringify({ pid, port: _serverPort, shutdownToken, generation }), 'utf8');
  renameSync(tmp, serverPid);
}

function deletePidFile() {
  try { unlinkSync(serverPid); } catch { /* ENOENT ok */ }
}

// ---------------------------------------------------------------------------
// Orphan protection
// ---------------------------------------------------------------------------

export async function settleManagedServerBeforeStart({
  readPidState = readPidStateFromFile,
  pidAlive = isPidAlive,
  killExact = killServerPidExact,
  removePidFile = deletePidFile,
  log = srvLog,
  originForPort = canonicalLocalOrigin,
  assessRespawn = assessServerRespawn,
  managedPid = Number(_child?.pid) || null,
} = {}) {
  const state = readPidState();
  if (!state.pid || !pidAlive(state.pid)) {
    removePidFile();
    return { settled: true, reason: 'no-live-managed-server' };
  }
  const decision = await assessRespawn({ origin: originForPort(state.port || _serverPort),
    ...(_healthLastFailureAt && { unresponsiveSince: Date.parse(_healthLastFailureAt) }),
  });
  if (decision.allowed && Number(state.pid) !== managedPid) {
    decision.allowed = false;
    decision.reason = 'server-pid-identity-unverified';
  }
  log(`[restart-supervisor] ${decision.allowed ? 'forced-respawn' : 'server-preserved'} ${JSON.stringify(decision)}`);
  if (!decision.allowed) {
    return { settled: false, reason: decision.reason, decision };
  }
  // The server's death does not terminate runner-owned sessions. Preserve
  // ownership state and runtime intervals for authenticated startup adoption.
  // Never invoke runner cleanup for replacement: let live owners finish.
  const stopped = await killExact(state.pid, { waitMs: 1_000 });
  if (stopped.ok) removePidFile();
  return { settled: stopped.ok, decision, stopped };
}

// ---------------------------------------------------------------------------
// Port availability probe (#662)
// ---------------------------------------------------------------------------

/**
 * Returns true if the given port is free to bind on 127.0.0.1.
 * @param {number} port
 * @returns {Promise<boolean>}
 */
function checkPortAvailable(port) {
  return new Promise((resolve) => {
    const server = createNetServer();
    server.unref();
    server.on('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve(true));
    });
  });
}

async function inspectPortOccupant(port) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 750);
  timer.unref?.();
  try {
    const response = await fetch(`${canonicalLocalOrigin(port)}/version`, {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return { version: await response.json() };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The port a new managed server tries first. An instance explicitly launched
 * with ORBIT_PORT (an isolated build gate or a second desktop) starts its probe
 * there; otherwise a live Orbit occupying 4853-4857 leaves it no port at all.
 * Normal launches without ORBIT_PORT keep the default.
 */
export function preferredOrbitServerPort(env = process.env) {
  return normalizeOrbitPort(env?.ORBIT_PORT) || DEFAULT_ORBIT_PORT;
}

/** Select a bindable port and retain enough evidence to explain a fallback. */
export async function selectAvailableOrbitPort({
  preferredPort = DEFAULT_ORBIT_PORT,
  maxAttempts = 5,
  checkAvailable = checkPortAvailable,
  inspect = inspectPortOccupant,
} = {}) {
  if (await checkAvailable(preferredPort)) return { port: preferredPort, occupant: null };
  const occupant = await inspect(preferredPort);
  for (let offset = 1; offset < maxAttempts; offset += 1) {
    const port = preferredPort + offset;
    if (await checkAvailable(port)) return { port, occupant };
  }
  const last = preferredPort + maxAttempts - 1;
  throw new Error(`Could not start sandbox — ports ${preferredPort} through ${last} are all in use`);
}

/**
 * Find the first available port in [basePort, basePort + maxAttempts).
 * Throws a descriptive error if none are free.
 * @param {number} basePort
 * @param {number} maxAttempts
 * @returns {Promise<number>}
 */
async function findAvailablePort(basePort = DEFAULT_ORBIT_PORT, maxAttempts = 5) {
  for (let i = 0; i < maxAttempts; i++) {
    const port = basePort + i;
    if (await checkPortAvailable(port)) return port;
  }
  const last = basePort + maxAttempts - 1;
  throw new Error(`Could not start sandbox — ports ${basePort} through ${last} are all in use`);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Start the Orbit server as a sidecar process.
 * Non-blocking — state transitions are tracked via onStateChange.
 */
export function startServer() {
  if (_startServerSingleFlight.inFlight) {
    srvLog('[start] Server start already in progress — joining');
  }
  return _startServerSingleFlight();
}

async function startServerImpl() {
  if (_state === 'starting' || _state === 'online' || _state === 'degraded') {
    srvLog('[start] Server already starting or reachable — ignoring');
    return;
  }

  const settlement = await settleManagedServerBeforeStart();
  if (!settlement.settled) {
    setState('offline');
    startPolling();
    return { ok: false, reason: settlement.reason };
  }

  cancelUnexpectedRestart();
  _intentionalShutdown = false;
  _onlineSince = 0;
  _healthLastFailureAt = null;
  _healthConsecutiveFailures = 0;
  _startupReadinessDeadlineArmed = false;
  _freezeProfiler.abandon('server replaced');
  _serverGeneration = randomUUID();
  _lastExitedGeneration = null;
  // #7218 — the launcher boundary for THIS server generation, stamped before
  // any spawn work so the child's startup timeline includes its own process
  // creation. A restart is measured from its own launch, not the app's.
  _serverLaunchEpochMs = Date.now();
  _lastStartupSnapshot = null;

  ensureOrbitDirs();

  // Never kill an arbitrary port holder. If a preserved prior server or an
  // external process still owns the preferred port, select an alternate.
  const preferredPort = preferredOrbitServerPort();

  // ── Port conflict detection (#662) ──────────────────────────
  // Probe the default port and up to 4 alternates before spawning.
  _startupError = null;
  _portConflictNotice = null;
  _portConflict = null;
  _startupCapture = '';
  _serverOutputTail = '';
  _freezeCaptureAttempted = false;
  _freezeCaptureInspectorSkipLogged = false;
  _freezeCaptureInspectorUrl = null;
  _freezeRecentCapture = null;
  _freezeRecentBlockLine = null;
  try {
    const selectedPort = await selectAvailableOrbitPort({ preferredPort, maxAttempts: 5 });
    _serverPort = selectedPort.port;
    if (_serverPort !== preferredPort) {
      const occupantInfo = classifyOrbitPortOccupant(selectedPort.occupant?.version);
      _portConflict = {
        preferredPort,
        actualPort: _serverPort,
        holderLabel: occupantInfo.label,
        isWslHelper: occupantInfo.isWslHelper,
      };
      _portConflictNotice = formatOrbitPortConflictNotice(_portConflict);
      srvLog(`[start] ${_portConflictNotice}`);
    }
  } catch (err) {
    _startupError = err.message;
    srvLog(`[start] ${err.message}`);
    setState('error');
    scheduleUnexpectedRestart(`port selection failed: ${err.message}`);
    return;
  }

  setState('starting');

  // Open log file
  try {
    mkdirSync(logsDir, { recursive: true });
    openServerLogStream();
  } catch { /* ignore */ }

  srvLog('--- Starting Orbit server ---');

  try {
    // Use process.execPath so native modules (better-sqlite3, node-pty)
    // are loaded by the same Node ABI that compiled them (Electron's Node
    // when running inside Electron, system Node in CLI mode).
    // In a packaged app, spawning process.execPath with no script args causes
    // Electron to load from app.asar — full Node.js + asar module resolution.
    // ORBIT_SERVER_MODE=1 tells main.js to skip UI and run the HTTP server.
    // In dev mode, spawn the script directly (no asar involved).
    // process.resourcesPath is truthy under Electron ALWAYS — in dev it points
    // at electron's dist resources, not an Orbit app — so it cannot distinguish
    // dev from packaged. main.js (which has the real app.isPackaged) sets
    // ORBIT_DEV_FROM_SOURCE=1 before calling us when it wants the dev-from-source
    // server to run as a child. Honor that as the authoritative dev signal.
    const devFromSource = process.env.ORBIT_DEV_FROM_SOURCE === '1';
    const isPackaged = !!process.resourcesPath && !devFromSource;
    const inspectPortFromEnv = Number.parseInt(process.env.ORBIT_SERVER_INSPECT_PORT || '', 10);
    const serverInspectPort = Number.isInteger(inspectPortFromEnv)
      && inspectPortFromEnv >= 1024 && inspectPortFromEnv <= 65535
      ? inspectPortFromEnv
      : DEFAULT_SERVER_INSPECT_PORT;
    // Dev-from-source keeps the inspector available by default for lockup
    // profiling. Packaged builds stay off unless explicitly opted in.
    const serverInspectEnabled = process.env.ORBIT_SERVER_INSPECT === '1'
      || (!isPackaged && process.env.ORBIT_SERVER_INSPECT !== '0');
    _freezeCaptureInspectorEnabled = serverInspectEnabled;
    _freezeCaptureInspectorPort = serverInspectPort;
    // In dev-from-source, __dirname is the real repo's src/ dir — derive the
    // repo root from it, NOT process.resourcesPath/app.asar.unpacked (which is
    // electron's own dist directory and has no Orbit app).
    const repoRoot = devFromSource ? join(__dirname, '..') : projectRoot;
    const serverArgs = isPackaged
      ? []  // Electron loads from asar; main.js detects ORBIT_SERVER_MODE
      : [join(repoRoot, 'src', 'index.js'), 'start', '--foreground', '--port', String(_serverPort)];
    // This must be a direct child-process argument, never NODE_OPTIONS:
    // workers inherit NODE_OPTIONS and would all try to bind an inspector.
    const safeCwd = isPackaged ? process.resourcesPath : repoRoot;
    const defaultsDir = isPackaged
      ? join(process.resourcesPath, 'defaults')
      : join(repoRoot, 'defaults');

    // In dev, run the spawned server as PURE NODE via electron-as-node
    // (ELECTRON_RUN_AS_NODE=1). Without it, electron.exe treats `src/index.js`
    // as an app-entry path (or, with no path, finds no app), prints its CLI
    // usage and exits code 1 — the long-standing reason the dev child-spawn
    // "didn't work on Windows" and dev fell back to in-process. index.js is a
    // plain Node CLI (no electron imports); native modules (better-sqlite3/
    // keytar/node-pty) still load against Electron's Node ABI. Packaged is
    // unchanged: it needs full Electron + asar module resolution.
    const childEnv = {
      ...process.env,
      ORBIT_SERVER_MODE: '1',
      // Authorizes queue.js startup only in the foreground server child.  Gate
      // and maintenance processes deliberately do not receive this capability.
      ORBIT_QUEUE_INITIALIZATION_AUTHORITY: '1',
      ORBIT_PORT: String(_serverPort),
      ORBIT_PORT_CONFLICT_NOTICE: _portConflictNotice || '',
      ORBIT_DEFAULTS_DIR: defaultsDir,
      ORBIT_IS_PACKAGED: isPackaged ? '1' : '0',
      ORBIT_RUNTIME_MODE: isPackaged ? 'production' : 'development',
      // A child replacing an already-running server has an existing BrowserWindow
      // but no guaranteed fresh renderer navigation. Let the child fail open on
      // its own bounded timer instead of waiting forever for an IPC signal.
      ORBIT_SERVER_RESTART_ATTEMPT: String(_restartAttempts),
      ORBIT_LAUNCH_EPOCH_MS: String(_serverLaunchEpochMs || Date.now()),
      ORBIT_SERVER_INSTANCE_ID: _serverGeneration,
      // #8636: owner-only native dialogs (compute approval, sharing confirmation)
      // are shown by this process; the child forwards them over the IPC channel.
      [BRIDGE_ENV]: '1',
    };
    _serverShutdownToken = randomUUID();
    childEnv.ORBIT_SERVER_SHUTDOWN_TOKEN = _serverShutdownToken;
    childEnv.ORBIT_BROKER_TERMINATION_EVIDENCE_PATH = join(logsDir, 'broker-termination-evidence.jsonl');
    if (serverInspectEnabled) {
      childEnv.ORBIT_SERVER_INSPECT_PORT = String(serverInspectPort);
      srvLog(`[start] server inspector listening on ${SERVER_INSPECT_HOST}:${serverInspectPort}`);
    }
    // Heap headroom for the server child. 2026-08-19: the sidecar dies at the
    // 2048MB ceiling in ~75 minutes under 3 concurrent agent PTYs — "FATAL
    // ERROR: Reached heap limit" in server.log, exit 0xC0000374 (V8's OOM
    // abort, NOT a native crash), flight recorder at heapUsed ~1856/2010MB.
    // The ramp tracks concurrent agent count, not uptime; retention suspect is
    // PTY output ingestion (monotonic per-agent chunk counters). 4096 buys the
    // headroom back; the underlying retention is a separate fix.
    // Keep Electron's packaged child environment free of NODE_OPTIONS: Electron
    // rejects most of it and prints four warnings per spawn. Heap and report
    // flags are direct child arguments in createServerChildLaunchSpec instead.

    const launch = createServerChildLaunchSpec({
      isPackaged,
      serverArgs,
      serverInspectEnabled,
      serverInspectPort,
      safeCwd,
      childEnv,
    });
    _child = spawn(launch.command, launch.args, launch.options);
  } catch (err) {
    recordStartupFailure(`Orbit server child spawn failed: ${err.message}`);
    setState('error');
    scheduleUnexpectedRestart(`child spawn failed: ${err.message}`);
    return;
  }

  // Write PID file
  if (_child.pid) {
    writePidFile(_child.pid, _serverShutdownToken);
    srvLog(`[start] Spawned server pid=${_child.pid}`);
  }

  // Keep all output and exit handlers scoped to this child generation.
  const _ownedChild = _child;
  const _isCurrentChild = () => _child === _ownedChild;

  // #8636: answer the child's native-dialog requests with main's registered dialogs.
  _ownedChild.on('message', message => { handleNativeDialogRequest(message, _ownedChild); });

  // Pipe stdout/stderr to log file
  if (_child.stdout) _child.stdout.on('data', d => {
    const text = d.toString();
    captureStartupChildOutput('stdout', d);
    srvLog(`[stdout] ${text.trimEnd()}`);
    if (_child === _ownedChild) observeFreezeBlockLine(text);
    if (_state === 'starting' && text.includes('Orbit listening on')) {
      srvLog('[listen-signal] HTTP port bound — collapsing to fast health poll');
      _pollDelay = 250;
      if (_pollInFlight) return;   // a poll is already awaiting; its own reschedule will use the 250ms delay
      schedulePoll();              // clears any pending backoff timer and arms a 250ms timer
    }
  });
  if (_child.stderr) _child.stderr.on('data', d => {
    const stderr = d.toString();
    if (_child === _ownedChild) {
      const inspectorUrl = stderr.match(/Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/)?.[1];
      if (inspectorUrl) _freezeCaptureInspectorUrl = inspectorUrl;
    }
    captureStartupChildOutput('stderr', d);
    srvLog(`[stderr] ${stderr.trimEnd()}`);
    if (_child === _ownedChild) observeFreezeBlockLine(stderr);
  });

  // Identity of the child these handlers belong to. On restart the OUTGOING
  // child's exit event can land AFTER the replacement has spawned and set
  // _state='starting'; without this guard that late event read the NEW child's
  // state, declared a startup failure, nulled _child, and stopped polling — so a
  // perfectly healthy server was orphaned while the UI showed "server failed to
  // start". Observed 2026-07-16: new server pid=57032 spawned :27.x, old child's
  // exit(code=1) arrived :27.949, UI went to error while 57032 served happily.
  // A stale child may only log; it must never mutate shared state.
  _child.on('exit', (code, signal) => {
    srvLog(`[exit] Server exited — code=${code} signal=${signal}`);
    if (!_isCurrentChild()) {
      srvLog('[exit] ignoring stale child exit — a newer server is already current');
      return;
    }
    const exitedDuringStartup = _state === 'starting';
    const unexpectedExit = _state !== 'stopping' && !_intentionalShutdown;
    _lastExitedGeneration = _serverGeneration;
    _freezeProfiler.abandon('server exited');
    if (unexpectedExit) {
      recordServerFailure({
        code,
        signal,
        reason: exitedDuringStartup
          ? `Orbit server child exited before becoming online (code=${code ?? 'null'}, signal=${signal || 'null'})`
          : `Orbit server child exited unexpectedly (code=${code ?? 'null'}, signal=${signal || 'null'})`,
      });
    }
    _child = null;
    deletePidFile();
    if (exitedDuringStartup) {
      recordStartupFailure(
        `Orbit server child exited before becoming online (code=${code ?? 'null'}, signal=${signal || 'null'})`,
      );
      scheduleUnexpectedRestart(`child exited during startup (code=${code ?? 'null'}, signal=${signal || 'null'})`);
    } else if (_state !== 'stopping') {
      // Unexpected exit
      scheduleUnexpectedRestart(`child exited (code=${code ?? 'null'}, signal=${signal || 'null'})`);
    }
    // If 'stopping', stopServer() handles the state transition
  });

  _child.on('error', (err) => {
    srvLog(`[error] Server process error: ${err.message}`);
    if (!_isCurrentChild()) {
      srvLog('[error] ignoring stale child error — a newer server is already current');
      return;
    }
    const failedDuringStartup = _state === 'starting';
    const intentional = _state === 'stopping' || _intentionalShutdown;
    _lastExitedGeneration = _serverGeneration;
    if (!intentional) {
      recordServerFailure({ reason: `Orbit server process error: ${err.message}` });
    }
    if (failedDuringStartup) {
      recordStartupFailure(`Orbit server child process error before becoming online: ${err.message}`);
    }
    _child = null;
    deletePidFile();
    if (!intentional) {
      setState('error');
      scheduleUnexpectedRestart(`child process error: ${err.message}`);
    }
  });

  // Start health polling
  startPolling();

  // Startup timeout (#662): fail fast when no server becomes reachable. A
  // responsive bind-first health endpoint promotes this to the separate,
  // one-time readiness deadline in doPoll(), so slow recovery cannot be killed
  // by the spawn/bind timer it already satisfied.
  const startupTimeoutMs = getStartupTimeoutMs();
  armStartupDeadline(startupTimeoutMs, 'bind');
}

export function sendBootReadinessSignal(payload) {
  rememberBootReadinessSignal(payload);
  if (!_child || !_child.connected || typeof _child.send !== 'function') return false;
  try {
    _child.send({ type: 'orbit:boot-readiness', payload });
    return true;
  } catch {
    return false;
  }
}

/**
 * Stop the Orbit server gracefully.
 * @returns {Promise<void>} resolves when the server is stopped
 */
export async function stopServer() {
  setState('stopping');
  srvLog('[stop] Requesting verified runner cleanup before exact server stop');
  return killServerAsync({ waitMs: GRACEFUL_TIMEOUT, label: 'server-manager-stop' });
}

/** Parse PID from the pid file — handles both plain number and JSON formats. */
function readPidStateFromFile() {
  try {
    const raw = readFileSync(serverPid, 'utf8').trim();
    if (raw.startsWith('{')) {
      const data = JSON.parse(raw);
      return {
        pid: Number(data.pid) || null,
        port: Number(data.port) || null,
        shutdownToken: String(data.shutdownToken || '') || null,
        generation: String(data.generation || '') || null,
      };
    }
    const pid = parseInt(raw, 10);
    return { pid: isNaN(pid) ? null : pid, port: null, shutdownToken: null, generation: null };
  } catch {
    return { pid: null, port: null, shutdownToken: null, generation: null };
  }
}

function readPidFromFile() {
  return readPidStateFromFile().pid;
}

/**
 * Bounded, best-effort kill of the exact server process — for app quit.
 * Descendants are deliberately excluded: coding runners may remain below the
 * server after durable ownership refuses a signal, and server termination must
 * never turn that refusal into an implicit process-tree kill.
 */
function _waitForChildExit(child, timeoutMs) {
  if (!child || timeoutMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    child.once('exit', finish);
    child.once('error', finish);
  });
}

async function killServerPid(pid, {
  waitMs = 0,
  platform = process.platform,
  spawnProcess = spawn,
  killProcess = process.kill,
  tree = false,
} = {}) {
  const numericPid = Number(pid);
  if (!Number.isSafeInteger(numericPid) || numericPid <= 0) {
    return { ok: false, pid: numericPid || null, reason: 'invalid-server-pid' };
  }
  try {
    if (platform === 'win32') {
      let spawnError = null;
      const child = spawnProcess('taskkill', tree
        ? ['/F', '/T', '/PID', String(numericPid)]
        : ['/F', '/PID', String(numericPid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
      child.once('error', error => { spawnError = error; });
      await _waitForChildExit(child, waitMs);
      if (spawnError) {
        return { ok: false, pid: numericPid, method: tree ? 'taskkill-process-tree' : 'taskkill-exact-pid', reason: spawnError.message || String(spawnError) };
      }
      return { ok: true, pid: numericPid, method: tree ? 'taskkill-process-tree' : 'taskkill-exact-pid' };
    }
    killProcess(numericPid, 'SIGKILL');
    return { ok: true, pid: numericPid, method: 'signal-exact-pid' };
  } catch (error) {
    return { ok: false, pid: numericPid, method: 'exact-pid', reason: error?.message || String(error) };
  }
}

export async function killServerPidExact(pid, options = {}) {
  return killServerPid(pid, { ...options, tree: false });
}

export async function killServerPidTree(pid, options = {}) {
  return killServerPid(pid, { ...options, tree: true });
}

export async function killServerAsync({
  waitMs = 0,
  label = 'server-manager-force-stop',
  cleanupTimeoutMs = VERIFIED_RUNNER_CLEANUP_TIMEOUT_MS,
  requestCleanup = requestVerifiedRunnerCleanup,
  killExact = killServerPidExact,
  killTree = killServerPidTree,
  forceTreeOnCleanupFailure = false,
} = {}) {
  _intentionalShutdown = true;
  cancelUnexpectedRestart();
  stopPolling();
  const pidState = readPidStateFromFile();
  const childPid = Number(_child?.pid) || null;
  // A live ChildProcess handle is manager-owned evidence. A PID-file value is
  // only a hint and must never be combined with that handle or killed after an
  // authenticated cleanup refusal; it may already belong to a reused PID.
  const targetPid = childPid || pidState.pid || null;
  let runnerCleanup = {
    ok: false,
    protocol: 'verified-runner-cleanup-v1',
    reason: targetPid ? 'cleanup-not-attempted' : 'server-already-stopped',
  };
  if (targetPid) {
    runnerCleanup = await requestCleanup({
      origin: canonicalLocalOrigin(childPid ? _serverPort : (pidState.port || _serverPort)),
      serverPid: targetPid,
      shutdownToken: childPid ? _serverShutdownToken : pidState.shutdownToken,
      label,
      timeoutMs: cleanupTimeoutMs,
    });
    srvLog(`[stop] Verified runner cleanup settled ${JSON.stringify(runnerCleanup)}`);
  }
  const exactStopAuthorized = Boolean(childPid) || runnerCleanup.ok === true;
  const forceTreeFallback = Boolean(
    forceTreeOnCleanupFailure
    && childPid
    && runnerCleanup.ok !== true,
  );
  _child = null;
  const results = !targetPid
    ? []
    : exactStopAuthorized
      ? [await (forceTreeFallback ? killTree : killExact)(targetPid, { waitMs })]
      : [{ ok: false, pid: targetPid, preserved: true, reason: 'server-pid-identity-unverified' }];
  if (!targetPid || exactStopAuthorized) deletePidFile();
  _serverShutdownToken = null;
  setState('offline');
  return {
    ok: results.every(result => result.ok),
    stopped: results.every(result => result.ok),
    alreadyStopped: !targetPid,
    runnerCleanup,
    forcedProcessTreeKill: forceTreeFallback,
    results,
  };
}

/**
 * Emergency quit fallback for a sidecar owned by this Electron process.
 * It intentionally never trusts a PID-file-only value: a stale PID may belong
 * to another process, while a live ChildProcess handle is ownership evidence.
 */
export async function forceKillManagedServerTree({
  waitMs = 0,
  label = 'server-manager-emergency-force-stop',
  killTree = killServerPidTree,
} = {}) {
  _intentionalShutdown = true;
  cancelUnexpectedRestart();
  stopPolling();
  const childPid = Number(_child?.pid) || null;
  if (!childPid) {
    return { ok: false, stopped: false, reason: 'managed-server-child-unavailable' };
  }
  _child = null;
  _serverShutdownToken = null;
  srvLog(`[stop] ${label}: force-killing managed server process tree pid=${childPid}`);
  const result = await killTree(childPid, { waitMs });
  if (result.ok) deletePidFile();
  setState('offline');
  return { ok: result.ok, stopped: result.ok, forcedProcessTreeKill: true, results: [result] };
}

/** Stop all retry machinery after the supervisor reaches its terminal verdict. */
export async function cleanupTerminalStartupFailure({
  waitMs = 1_000,
  killTree = killServerPidTree,
} = {}) {
  _intentionalShutdown = true;
  cancelUnexpectedRestart();
  stopPolling();
  const childPid = Number(_child?.pid) || null;
  let result = null;
  if (childPid) {
    srvLog(`[startup] terminal cleanup force-killing managed server process tree pid=${childPid}`);
    result = await killTree(childPid, { waitMs });
  }
  _child = null;
  _serverShutdownToken = null;
  deletePidFile();
  setState('error');
  return {
    ok: !result || result.ok === true,
    stopped: !result || result.ok === true,
    alreadyStopped: !childPid,
    forcedProcessTreeKill: Boolean(result),
    results: result ? [result] : [],
  };
}

export function runningSessionCountFromHealth(health) {
  const queueRunner = health?.queue_runner && typeof health.queue_runner === 'object'
    ? health.queue_runner
    : {};
  const counts = [queueRunner.runningSessions, queueRunner.activeSessions]
    .map(value => Number(value))
    .filter(value => Number.isFinite(value) && value > 0);
  return counts.length > 0 ? Math.max(...counts) : 0;
}

export function activeMcpToolCallCountFromHealth(health) {
  const value = Number(health?.mcp_activity?.activeToolCalls);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function recentMcpClientSessionCountFromHealth(health) {
  const value = Number(health?.mcp_activity?.recentClientSessions);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

async function getRestartBlockers() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_POLL_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetch(`${canonicalLocalOrigin(_serverPort)}/api/health`, {
      signal: controller.signal,
    });
    if (!response.ok) return { runningSessions: 0, activeMcpToolCalls: 0, recentMcpClientSessions: 0 };
    const health = await response.json();
    return {
      runningSessions: runningSessionCountFromHealth(health),
      activeMcpToolCalls: activeMcpToolCallCountFromHealth(health),
      recentMcpClientSessions: recentMcpClientSessionCountFromHealth(health),
    };
  } catch {
    // An unreachable server cannot report or own live sessions. Preserve the
    // force-restart recovery path for a genuinely dead sidecar.
    return { runningSessions: 0, activeMcpToolCalls: 0, recentMcpClientSessions: 0 };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Detach the live sidecar so an Electron-only relaunch can adopt it. The PID
 * file deliberately remains in place and the server (plus its coding-agent
 * children) is not signalled.
 */
export function releaseServerForRelaunch() {
  _intentionalShutdown = true;
  cancelUnexpectedRestart();
  stopPolling();
  if (_startupTimer) {
    clearTimeout(_startupTimer);
    _startupTimer = null;
  }
  const child = _child;
  _child = null;
  if (child) {
    child.stdout?.unref?.();
    child.stderr?.unref?.();
    if (typeof child.unref === 'function') child.unref();
  }
  setState('offline');
}

/**
 * Poll until port 4853 is no longer listening, or give up after timeoutMs.
 * Resolves true when port is free, false on timeout.
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
async function waitForPortFree(timeoutMs = 10_000) {
  const port = _serverPort;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const isFree = await new Promise((resolve) => {
      const sock = createConnection({ port, host: '127.0.0.1' });
      sock.on('connect', () => { sock.destroy(); resolve(false); }); // still in use
      sock.on('error',   () => { sock.destroy(); resolve(true);  }); // port free
      setTimeout(() => { sock.destroy(); resolve(true); }, 500);
    });
    if (isFree) return true;
    await new Promise(r => setTimeout(r, 300));
  }
  return false;
}

/**
 * Restart the Orbit server: stop, wait for port to free, then start.
 * Atomic: will not call startServer until the port is confirmed released.
 * @param {{ force?: boolean }} options
 * @returns {Promise<{ path: 'graceful'|'forceful', portFreed: boolean }>}
 */
export async function restartServer({ force = false } = {}) {
  if (force) {
    const settlement = await settleManagedServerBeforeStart();
    if (!settlement.settled) return { ok: false, error: `Restart blocked: ${settlement.reason}` };
    _child = null;
    setState('offline');
    const portFreed = await waitForPortFree(10_000);
    if (!portFreed) return { ok: false, error: 'Restart blocked: server port still occupied' };
    await startServer();
    return { ok: true, path: 'forceful', portFreed };
  }
  const { runningSessions, activeMcpToolCalls, recentMcpClientSessions } = await getRestartBlockers();
  if (runningSessions > 0) {
    const error = `Restart blocked: ${runningSessions} coding sessions are still running.`;
    srvLog(`[restart] ${error}`);
    return { ok: false, error, runningSessions };
  }
  if (activeMcpToolCalls > 0) {
    const noun = activeMcpToolCalls === 1 ? 'call is' : 'calls are';
    const error = `Restart blocked: ${activeMcpToolCalls} Orbit MCP tool ${noun} still running.`;
    srvLog(`[restart] ${error}`);
    return { ok: false, error, runningSessions: 0, activeMcpToolCalls };
  }
  if (recentMcpClientSessions > 0) {
    const noun = recentMcpClientSessions === 1 ? 'client is' : 'clients are';
    const error = `Restart blocked: ${recentMcpClientSessions} recently active Orbit MCP ${noun} connected. Use the app restart, which preserves the server, or close the Codex/ChatGPT clients first.`;
    srvLog(`[restart] ${error}`);
    return { ok: false, error, runningSessions: 0, activeMcpToolCalls: 0, recentMcpClientSessions };
  }
  const runSafety = await readRespawnRunSafety();
  if (!runSafety.safe) return { ok: false, error: 'Restart blocked: live or unknown run owners', ...runSafety };
  await stopServer();
  const portFreed = await waitForPortFree(10_000);
  if (!portFreed) {
    srvLog(`[restart] Port ${_serverPort} still in use after 10s — server may not start cleanly`);
  }
  await startServer();
  return { ok: true, path: force ? 'forceful' : 'graceful', portFreed };
}

/**
 * Get the current server state.
 * @returns {'idle' | 'starting' | 'online' | 'degraded' | 'stopping' | 'offline' | 'error'}
 */
export function getServerState() {
  return _state;
}

/**
 * Register a callback that fires whenever the server state changes.
 * @param {(newState: string) => void} callback
 */
export function onStateChange(callback) {
  _listeners.add(callback);
}

/**
 * Return the port the server was last started on (or is being polled on).
 * @returns {number}
 */
export function getServerPort() {
  return _serverPort;
}

/** Return the one-time user-facing explanation for a preferred-port fallback. */
export function getPortConflictNotice() {
  return _portConflictNotice;
}

/**
 * Return the last human-readable startup error message, or null.
 * @returns {string|null}
 */
export function getStartupError() {
  return _startupError;
}

/**
 * Return bounded output captured while the current child was starting.
 * Used by Electron when its outer online wait expires before server-manager's
 * own timeout (for example when ORBIT_SERVER_START_TIMEOUT_MS is overridden).
 * @returns {string|null}
 */
export function getStartupDiagnostics() {
  const record = readServerFailureRecord();
  if (record?.generation === _serverGeneration) {
    return [
      _startupError,
      `Child exited: code=${record.code ?? 'null'} signal=${record.signal ?? 'null'}`,
      record.output ? `Captured child output (bounded tail):\n${record.output}` : null,
    ].filter(Boolean).join('\n');
  }
  if (_startupError) return _startupError;
  const captured = _startupCapture.trim();
  return captured ? `Captured child output (bounded tail):\n${captured}` : null;
}

function isCurrentManagedChildAlive() {
  const pid = Number(_child?.pid) || null;
  if (!pid || _child?.exitCode !== null || _child?.signalCode !== null) return false;
  return isPidAlive(pid);
}

function probeServerListener(port = _serverPort, timeoutMs = SERVER_LISTENER_PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    let socket = null;
    let timer = null;
    const finish = (reachable) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket?.destroy();
      resolve(reachable);
    };
    socket = createConnection({ port, host: '127.0.0.1' });
    timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/**
 * Return current liveness separately from HTTP health. A responsive TCP
 * listener or a live supervised child means a busy event loop, not a dead
 * server, even when /health is timing out.
 */
async function getCurrentServerLiveness() {
  const processAlive = isCurrentManagedChildAlive();
  const listenerReachable = processAlive ? false : await probeServerListener();
  return {
    processAlive,
    processExited: Boolean(_serverGeneration && _lastExitedGeneration === _serverGeneration),
    listenerReachable,
    pid: processAlive ? Number(_child?.pid) || null : null,
    port: _serverPort,
    lastHealthSuccessAt: _healthLastSuccessAt,
  };
}

export async function getServerFailureDetails() {
  const record = readServerFailureRecord();
  const liveness = await getCurrentServerLiveness();
  const currentExitRecord = Boolean(record && record.generation === _serverGeneration);
  const supervisor = {
    attempts: _restartAttempts,
    scheduled: !!_restartTimer,
    maxAttempts: SERVER_RESTART_MAX_ATTEMPTS,
    maintenanceDisarm: getServerRestartSupervisorDisarm(),
  };
  return scopeServerFailureDetails({
    record,
    generation: _serverGeneration,
    liveness,
    startupError: _startupError,
    state: _state,
    supervisor: { ...supervisor, currentExitRecord },
  });
}

/**
 * Last startup lifecycle snapshot reported by a booting sidecar, or null once
 * that generation reached essential readiness (or the child died). Surfaces use
 * it for the "Server booting" label and its outstanding phase.
 */
export function getStartupLifecycleSnapshot() {
  if (_state !== 'starting') return null;
  return _lastStartupSnapshot ? { ..._lastStartupSnapshot } : null;
}

export function getHealthDiagnostics() {
  return {
    startupLifecycle: getStartupLifecycleSnapshot(),
    lastSuccessfulAt: _healthLastSuccessAt,
    lastFailedAt: _healthLastFailureAt,
    consecutiveFailures: _healthConsecutiveFailures,
    pollInFlight: _pollInFlight,
    pollDelayMs: _pollDelay,
    pollTimeoutMs: HEALTH_POLL_TIMEOUT_MS,
    port: _serverPort,
    portConflict: _portConflictNotice ? { ..._portConflict, message: _portConflictNotice } : null,
    unresponsiveRestartMs: SERVER_UNRESPONSIVE_RESTART_MS,
    localHealthAuthoritative: true,
    restartSupervisor: {
      attempts: _restartAttempts,
      scheduled: !!_restartTimer,
      intentionalShutdown: _intentionalShutdown,
      maintenanceDisarm: getServerRestartSupervisorDisarm(),
      maxAttempts: SERVER_RESTART_MAX_ATTEMPTS,
      healthRestartArmed: ['online', 'degraded', 'offline'].includes(_state),
    },
  };
}

/**
 * Check whether the Orbit server is already running on the expected port.
 * If it is, transition state to 'online' or 'degraded' and begin health polling — no new
 * process is spawned. Returns true if an existing server was adopted.
 * Call this before startServer() on app launch.
 *
 * @returns {Promise<boolean>}
 */
function adoptLog(msg) {
  try { appendFileSync(orbitLog, `[${new Date().toISOString()}] [adopt] ${msg}\n`); } catch { /* ignore */ }
}

export async function adoptIfRunning() {
  adoptLog('adoptIfRunning: start');
  try {
    const pidState = readPidStateFromFile();
    if (pidState.port) _serverPort = pidState.port;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2000);
    let res;
    try {
      res = await fetch(`${canonicalLocalOrigin(_serverPort)}/api/health`, { signal: ctrl.signal });
    } catch (fetchErr) {
      clearTimeout(timer);
      adoptLog(`adoptIfRunning: fetch threw — ${fetchErr.message}`);
      return false;
    }
    clearTimeout(timer);
    adoptLog(`adoptIfRunning: fetch ok=${res.ok} status=${res.status}`);
    if (res.ok) {
      const data = await res.json();
      adoptLog(`adoptIfRunning: data.ok=${data?.ok}`);
      if (data?.ok) {
        if (isServerStartupHealth(data)) {
          adoptLog(`adoptIfRunning: server is listening but not ready (phase=${data?.phase || 'starting'}); adopting as starting`);
          setState('starting');
          startPolling();
          adoptLog('adoptIfRunning: returning true for starting server');
          return true;
        }
        const adoptedState = ['degraded', 'critical'].includes(data.status) ? 'degraded' : 'online';
        _onlineSince = Date.now();
        adoptLog(`adoptIfRunning: calling setState(${adoptedState})`);
        setState(adoptedState);
        adoptLog('adoptIfRunning: setState done, calling startPolling');
        startPolling();
        adoptLog('adoptIfRunning: returning true');
        return true;
      }
    }
  } catch (err) {
    adoptLog(`adoptIfRunning: outer catch — ${err.message}`);
  }
  adoptLog('adoptIfRunning: returning false');
  return false;
}
