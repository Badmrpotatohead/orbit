import { randomUUID } from 'node:crypto';
import { spawnSync } from './managed-child-process.js';
import {
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { spawnableDirectory } from './spawnable-directory.js';
import { runScanTaskInWorker } from './scan-executor.js';

export const CANONICAL_DEPENDENCY_CANARY = '.orbit-canonical-canary';
export const CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE = 'CANONICAL_DEPENDENCY_INTEGRITY_FAILED';
export const CANONICAL_DEPENDENCY_INTEGRITY_TELEMETRY_EVENT = 'canonical-dependency-integrity-failure';
export const DEFAULT_CANONICAL_DEPENDENCY_POLL_MS = 5_000;
export const DEFAULT_CANONICAL_DEPENDENCY_READ_RETRY_ATTEMPTS = 3;
export const DEFAULT_CANONICAL_DEPENDENCY_READ_RETRY_BACKOFF_MS = 100;
export const DEFAULT_CANONICAL_DEPENDENCY_INSTALL_QUIET_MS = 30_000;

const monitors = new Map();
// Two registered projects can legitimately resolve to ONE physical node_modules — a
// Windows junction, a symlink, or Orbit's own linked dependency mirroring. The canary
// lives inside that directory, so those projects share one canary FILE while holding
// two monitors. Each monitor used to arm with its own randomUUID and write it over the
// other's, so both then read a nonce they had not minted: NONCE_MISMATCH, which is
// deliberately non-retryable, on both projects, forever. Neither could ever reach the
// "two stable clean inspections" it was waiting for, because the other monitor rewrote
// the file between every pair of reads. Measured 2026-09-03 on worldgen, whose
// node_modules is a junction to Image Studio's: 68 CRITICAL alarms each, alternating
// every 10s, with both dependency trees completely intact.
//
// So the canary nonce belongs to the DIRECTORY, not to the project. The first monitor
// to arm a physical dependency root mints and writes it; later monitors on that same
// directory adopt the nonce and leave the file alone. A genuinely gutted tree still
// removes the canary and trips every project sharing it, which is what the guard is for.
const canaryOwners = new Map();
let alarmHandler = null;
let canaryFileReader = readFileSync;

function dependencyIdentity(canaryPath) {
  const directory = dirname(canaryPath);
  let resolved = directory;
  // Before the directory exists the path itself is identity enough; the guard is
  // already reporting canary-absent in that case.
  try { resolved = realpathSync(directory); } catch { /* fall back to the literal path */ }
  const normalized = resolve(resolved).replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function releaseCanaryOwnership(state) {
  const identity = state?.canaryIdentity;
  if (!identity) return;
  const owner = canaryOwners.get(identity);
  if (owner && owner.ownerRoot === state.root) canaryOwners.delete(identity);
  state.canaryIdentity = null;
}

function normalizedRoot(projectRoot) {
  const value = String(projectRoot || '').trim();
  if (!value) throw new Error('projectRoot is required for canonical dependency integrity');
  return resolve(value);
}

function rootKey(projectRoot) {
  const root = normalizedRoot(projectRoot).replace(/\\/g, '/');
  return process.platform === 'win32' ? root.toLowerCase() : root;
}

function packageNameFromNativeEntry(entry) {
  return String(typeof entry === 'string' ? entry : entry?.name || '').trim();
}

function safePackageSegments(packageName) {
  const name = String(packageName || '').trim().replace(/\\/g, '/');
  if (!name || isAbsolute(name) || name.includes('\0')) return null;
  const segments = name.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) return null;
  if ((name.startsWith('@') && segments.length !== 2) || (!name.startsWith('@') && segments.length !== 1)) return null;
  return segments;
}

function nativePackageNames(nativeModules) {
  return (Array.isArray(nativeModules) ? nativeModules : [])
    .map(packageNameFromNativeEntry)
    .filter(Boolean);
}

function readManifest(root) {
  const manifestPath = join(root, 'package.json');
  try {
    return { manifest: JSON.parse(readFileSync(manifestPath, 'utf8')), error: null };
  } catch (error) {
    if (error?.code === 'ENOENT') return { manifest: {}, error: null };
    return { manifest: null, error: `Orbit could not read ${manifestPath}: ${error?.message || error}` };
  }
}

function declaredPackageNames(root, nativeModules) {
  const { manifest, error } = readManifest(root);
  if (error) return { requiredPackages: [], error };
  const names = new Set([
    ...Object.keys(manifest?.dependencies || {}),
    ...nativePackageNames(nativeModules),
  ]);
  if (Object.hasOwn(manifest?.devDependencies || {}, 'electron')) names.add('electron');
  const invalid = [...names].filter(name => !safePackageSegments(name));
  if (invalid.length) {
    return {
      requiredPackages: [],
      error: `Orbit cannot verify invalid dependency name${invalid.length === 1 ? '' : 's'}: ${invalid.join(', ')}`,
    };
  }
  return { requiredPackages: [...names].sort(), error: null };
}

function isDirectoryLike(path) {
  try {
    const info = lstatSync(path);
    return info.isDirectory() || info.isSymbolicLink();
  } catch {
    return false;
  }
}

function failureMessage(root, reason, { failureKind = null, transient = false, state = 'damaged' } = {}) {
  if (state === 'installing') {
    return `Orbit detected an active dependency rebuild in the canonical checkout for ${root}: ${reason}. Queue dispatch is held until the tree is complete and stable. Orbit will not run or repair the install.`;
  }
  if (transient) {
    return `Orbit could not verify the canonical dependency tree for ${root}: ${reason}. A bounded read retry is pending; operations that require the canonical dependency tree remain refused until verification succeeds.`;
  }
  if (String(failureKind || '').startsWith('canary-')) {
    return `Orbit detected a canonical dependency guard failure for ${root}: ${reason}. The guard remains tripped while Orbit waits for two stable clean inspections. After diagnosing the filesystem condition, an operator can reset this project's guard through the localhost dependency-canary endpoint or orbit_rearm_dependency_guard; Orbit will re-arm only if a fresh full declared-package verification succeeds.`;
  }
  return `Orbit detected damage in the canonical dependency tree for ${root}: ${reason}. Repair dependencies from the canonical checkout; Orbit will re-arm this project's guard after two stable clean inspections, without an app restart. Orbit will not repair dependencies while linked runs or sessions may still be reading them.`;
}

function runtimeInspection(runtimePath, {
  projectRoot,
  spawnImpl = spawnSync,
  verifiedIdentity = null,
} = {}) {
  if (!runtimePath) return { healthy: true, runtimePath: null, runtimeIdentity: null };
  const executable = resolve(String(runtimePath));
  let info;
  try { info = statSync(executable); }
  catch (error) {
    return {
      healthy: false,
      runtimePath: executable,
      runtimeIdentity: null,
      reason: `the fingerprint runtime binary ${executable} is missing or unreadable (${error?.code || error?.message || error})`,
    };
  }
  if (!info.isFile()) {
    return {
      healthy: false,
      runtimePath: executable,
      runtimeIdentity: null,
      reason: `the fingerprint runtime binary ${executable} is not a file`,
    };
  }
  const runtimeIdentity = [info.dev, info.ino, info.size, info.mode, info.mtimeMs, info.ctimeMs].join(':');
  if (verifiedIdentity && runtimeIdentity === verifiedIdentity) {
    return { healthy: true, runtimePath: executable, runtimeIdentity };
  }
  let result;
  try {
    result = spawnImpl(executable, ['-e', 'process.exit(0)'], {
      cwd: spawnableDirectory(projectRoot, dirname(executable)),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
      shell: false,
    });
  } catch (error) {
    result = { error };
  }
  if (result?.error || result?.status !== 0) {
    const detail = result?.error?.message || String(result?.stderr || '').trim() || `exit ${result?.status}`;
    return {
      healthy: false,
      runtimePath: executable,
      runtimeIdentity,
      reason: `the fingerprint runtime binary ${executable} is not spawnable (${detail})`,
    };
  }
  return { healthy: true, runtimePath: executable, runtimeIdentity };
}

function frozenStatus({
  root,
  healthy,
  applicable,
  reason = null,
  missingPackages = [],
  requiredPackages = [],
  canaryPath,
  runtimePath = null,
  runtimeIdentity = null,
  failureKind = null,
  errno = null,
  retryable = false,
  transient = false,
  retryAttempt = 0,
  retryLimit = 0,
  state = healthy ? 'healthy' : 'damaged',
} = {}) {
  return Object.freeze({
    code: healthy ? null : CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE,
    severity: healthy ? null : state === 'installing' ? 'warning' : 'critical',
    projectRoot: root,
    dependencyRoot: join(root, 'node_modules'),
    canaryPath,
    healthy,
    state,
    installing: state === 'installing',
    applicable,
    reason,
    failureKind,
    errno,
    retryable,
    transient,
    retryAttempt,
    retryLimit,
    missingPackages: Object.freeze([...missingPackages]),
    requiredPackages: Object.freeze([...requiredPackages]),
    runtimePath,
    runtimeIdentity,
    message: healthy ? null : failureMessage(root, reason, { failureKind, transient, state }),
  });
}

function canaryErrorCode(error, fallback) {
  return String(error?.code || error?.name || fallback || 'UNKNOWN').trim().toUpperCase();
}

function canaryFailureStatus({ root, canaryPath, requiredPackages, reason, failureKind, errno, retryable }) {
  return frozenStatus({
    root,
    healthy: false,
    applicable: true,
    reason,
    requiredPackages,
    canaryPath,
    failureKind,
    errno,
    retryable,
  });
}

function inspect(root, {
  nativeModules = [],
  expectedCanaryToken = null,
  requireCanary = false,
  runtimePath = null,
  runtimeSpawnImpl = spawnSync,
  verifiedRuntimeIdentity = null,
} = {}) {
  const dependencyRoot = join(root, 'node_modules');
  const canaryPath = join(dependencyRoot, CANONICAL_DEPENDENCY_CANARY);
  const declared = declaredPackageNames(root, nativeModules);
  if (declared.error) {
    return frozenStatus({ root, healthy: false, applicable: true, reason: declared.error, canaryPath });
  }
  const dependencyRootPresent = isDirectoryLike(dependencyRoot);
  const applicable = dependencyRootPresent || declared.requiredPackages.length > 0;
  if (!applicable) {
    return frozenStatus({
      root, healthy: true, applicable: false, requiredPackages: declared.requiredPackages, canaryPath,
    });
  }
  const missingPackages = declared.requiredPackages.filter(packageName => {
    const segments = safePackageSegments(packageName);
    return !segments || !isDirectoryLike(join(dependencyRoot, ...segments));
  });
  if (!dependencyRootPresent || missingPackages.length) {
    const reason = !dependencyRootPresent
      ? 'the canonical node_modules directory is missing'
      : `declared package${missingPackages.length === 1 ? '' : 's'} missing: ${missingPackages.join(', ')}`;
    return frozenStatus({
      root,
      healthy: false,
      applicable: true,
      reason,
      missingPackages,
      requiredPackages: declared.requiredPackages,
      canaryPath,
    });
  }
  if (requireCanary) {
    let rawCanary;
    try {
      rawCanary = canaryFileReader(canaryPath, 'utf8');
    } catch (error) {
      const errno = canaryErrorCode(error, 'READ_FAILED');
      if (errno === 'ENOENT') {
        return canaryFailureStatus({
          root,
          canaryPath,
          requiredPackages: declared.requiredPackages,
          reason: 'the canonical dependency canary file is absent (ENOENT)',
          failureKind: 'canary-absent',
          errno,
          retryable: false,
        });
      }
      return canaryFailureStatus({
        root,
        canaryPath,
        requiredPackages: declared.requiredPackages,
        reason: `the canonical dependency canary could not be read: ${errno} (${error?.message || 'read failed'})`,
        failureKind: 'canary-read',
        errno,
        retryable: true,
      });
    }

    let parsedCanary;
    try {
      parsedCanary = JSON.parse(rawCanary);
    } catch (error) {
      const errno = 'INVALID_JSON';
      return canaryFailureStatus({
        root,
        canaryPath,
        requiredPackages: declared.requiredPackages,
        reason: `the canonical dependency canary could not be parsed: ${errno} (${error?.message || 'invalid JSON'})`,
        failureKind: 'canary-parse',
        errno,
        retryable: true,
      });
    }

    const actualToken = parsedCanary?.nonce || null;
    if (!actualToken) {
      return canaryFailureStatus({
        root,
        canaryPath,
        requiredPackages: declared.requiredPackages,
        reason: 'the canonical dependency canary does not contain a nonce',
        failureKind: 'canary-content',
        errno: 'NONCE_MISSING',
        retryable: true,
      });
    }
    if (actualToken !== expectedCanaryToken) {
      return canaryFailureStatus({
        root,
        canaryPath,
        requiredPackages: declared.requiredPackages,
        reason: 'the canonical dependency canary nonce does not match the active monitor',
        failureKind: 'canary-content',
        errno: 'NONCE_MISMATCH',
        retryable: false,
      });
    }
  }
  const runtime = runtimeInspection(runtimePath, {
    projectRoot: root,
    spawnImpl: runtimeSpawnImpl,
    verifiedIdentity: verifiedRuntimeIdentity,
  });
  if (!runtime.healthy) {
    return frozenStatus({
      root,
      healthy: false,
      applicable: true,
      reason: runtime.reason,
      requiredPackages: declared.requiredPackages,
      canaryPath,
      runtimePath: runtime.runtimePath,
      runtimeIdentity: runtime.runtimeIdentity,
    });
  }
  return frozenStatus({
    root,
    healthy: true,
    applicable: true,
    requiredPackages: declared.requiredPackages,
    canaryPath,
    runtimePath: runtime.runtimePath,
    runtimeIdentity: runtime.runtimeIdentity,
  });
}

/**
 * Filesystem inspection for the `canonical-dependency-inspect` scan task.
 * Monitor state stays on the server thread; only plain data crosses.
 */
export function inspectCanonicalDependencyForWorker(payload = {}) {
  return inspect(normalizedRoot(payload?.root), {
    nativeModules: Array.isArray(payload?.nativeModules) ? payload.nativeModules : [],
    expectedCanaryToken: payload?.expectedCanaryToken || null,
    requireCanary: payload?.requireCanary === true,
    runtimePath: payload?.runtimePath || null,
    verifiedRuntimeIdentity: payload?.verifiedRuntimeIdentity || null,
  });
}

function stopHandles(state) {
  if (state?.watcher) {
    try { state.watcher.close(); } catch { /* best effort */ }
    state.watcher = null;
  }
  if (state?.interval) {
    clearInterval(state.interval);
    state.interval = null;
  }
  if (state?.readRetryTimer) {
    clearTimeout(state.readRetryTimer);
    state.readRetryTimer = null;
  }
  if (state) state.nextReadRetryAt = 0;
}

function observationKind(state) {
  if (state.installing) return 'installing';
  if (state.damaged) return 'damaged';
  return 'steady';
}

function productionFilesystemSeam(state) {
  return state?.runtimeSpawnImpl === spawnSync && canaryFileReader === readFileSync;
}

function workerInspectPayload(state, kind) {
  return {
    root: state.root,
    nativeModules: state.nativeModules,
    expectedCanaryToken: kind === 'steady' ? state.canaryToken : null,
    requireCanary: kind === 'steady' ? state.status?.applicable === true : false,
    runtimePath: state.runtimePath,
    verifiedRuntimeIdentity: state.verifiedRuntimeIdentity,
  };
}

function readRetryBlocksInspection(state) {
  if (!state.readRetryTimer) return false;
  if (Date.now() < state.nextReadRetryAt) return true;
  clearTimeout(state.readRetryTimer);
  state.readRetryTimer = null;
  state.nextReadRetryAt = 0;
  return false;
}

function applyInstallingObservation(root, state, observed) {
  if (observed.healthy) {
    try { armCanary(state, observed); }
    catch (error) {
      return markDamaged(state, frozenStatus({
        root,
        healthy: false,
        applicable: true,
        reason: `Orbit could not re-arm the canonical dependency canary after the install settled: ${error?.message || error}`,
        requiredPackages: observed.requiredPackages,
        canaryPath: observed.canaryPath,
        runtimePath: observed.runtimePath,
        runtimeIdentity: observed.runtimeIdentity,
      }));
    }
    state.installing = false;
    state.installSignature = null;
    state.installLastChangedAt = 0;
    state.alarmEmitted = false;
    state.alarmState = null;
    state.status = observed;
    state.verifiedRuntimeIdentity = observed.runtimeIdentity || null;
    return observed;
  }
  const signature = installFailureSignature(observed);
  if (signature !== state.installSignature) {
    state.installSignature = signature;
    state.installLastChangedAt = Date.now();
  }
  if (Date.now() - state.installLastChangedAt < state.installQuietMs) {
    state.status = installingStatus(observed);
    return state.status;
  }
  return markDamaged(state, observed);
}

function applyDamagedObservation(root, state, repaired) {
  if (!repaired.healthy) {
    clearRecoveryCandidate(state);
    state.status = repaired;
    emitAlarmOnce(state);
    return { continueSteady: false, status: state.status };
  }
  state.verifiedRuntimeIdentity = repaired.runtimeIdentity || state.verifiedRuntimeIdentity;
  const now = Date.now();
  if (state.recoveryCleanReads === 0) {
    state.recoveryCleanReads = 1;
    state.nextRecoveryCheckAt = now + state.pollIntervalMs;
    return { continueSteady: false, status: state.status };
  }
  if (now < state.nextRecoveryCheckAt) return { continueSteady: false, status: state.status };
  state.recoveryCleanReads += 1;
  if (state.recoveryCleanReads < 2) return { continueSteady: false, status: state.status };
  try { armCanary(state, repaired); }
  catch (error) {
    return {
      continueSteady: false,
      status: markDamaged(state, frozenStatus({
        root,
        healthy: false,
        applicable: true,
        reason: `Orbit could not re-arm the canonical dependency canary after repair: ${error?.message || error}`,
        requiredPackages: repaired.requiredPackages,
        canaryPath: repaired.canaryPath,
        runtimePath: repaired.runtimePath,
        runtimeIdentity: repaired.runtimeIdentity,
      })),
    };
  }
  state.damaged = false;
  state.alarmEmitted = false;
  state.alarmState = null;
  clearRecoveryCandidate(state);
  state.verifiedRuntimeIdentity = repaired.runtimeIdentity || null;
  return { continueSteady: true, status: state.status };
}

function applySteadyObservation(state, status) {
  if (!status.healthy && status.retryable) {
    state.consecutiveReadFailures += 1;
    const retryAttempt = state.consecutiveReadFailures;
    const retryLimit = state.readRetryAttempts;
    const observed = statusWithRetry(status, {
      transient: retryAttempt < retryLimit,
      retryAttempt,
      retryLimit,
    });
    if (retryAttempt < retryLimit) {
      state.status = observed;
      scheduleReadRetry(state);
      return observed;
    }
    return markDamaged(state, observed);
  }
  if (!status.healthy && canBeActiveInstall(status) && state.installQuietMs > 0) return markInstalling(state, status);
  if (!status.healthy) return markDamaged(state, status);
  clearReadRetryState(state);
  state.status = status;
  state.verifiedRuntimeIdentity = status.runtimeIdentity || state.verifiedRuntimeIdentity;
  return status;
}

async function inspectOnScanExecutor(state, kind) {
  try {
    const result = await runScanTaskInWorker('canonical-dependency-inspect', workerInspectPayload(state, kind));
    if (!result || typeof result.healthy !== 'boolean') return null;
    return result;
  } catch {
    return null;
  }
}

async function pollCanonicalDependencyIntegrityOffThread(state) {
  const key = rootKey(state.root);
  const kind = observationKind(state);
  if (kind === 'steady' && readRetryBlocksInspection(state)) return state.status;
  const observed = await inspectOnScanExecutor(state, kind);
  if (monitors.get(key) !== state || !observed || observationKind(state) !== kind) return state.status;
  if (kind === 'installing') return applyInstallingObservation(state.root, state, observed);
  if (kind === 'damaged') {
    const applied = applyDamagedObservation(state.root, state, observed);
    if (!applied.continueSteady) return applied.status;
    if (monitors.get(key) !== state || observationKind(state) !== 'steady') return state.status;
    if (readRetryBlocksInspection(state)) return state.status;
    const steady = await inspectOnScanExecutor(state, 'steady');
    if (monitors.get(key) !== state || !steady || observationKind(state) !== 'steady') {
      // The sync check always verifies the canary in this same turn. A missed
      // second read must not report healthy on the previous damaged verdict.
      // Leave a verdict that a concurrent caller already marked healthy alone.
      if (state.status?.healthy !== true) {
        state.damaged = true;
        state.recoveryCleanReads = 1;
        state.nextRecoveryCheckAt = Date.now() + state.pollIntervalMs;
      }
      return state.status;
    }
    return applySteadyObservation(state, steady);
  }
  return applySteadyObservation(state, observed);
}

function scheduleCanonicalDependencyPoll(state) {
  if (!state || monitors.get(rootKey(state.root)) !== state) return;
  if (!productionFilesystemSeam(state)) {
    checkCanonicalDependencyIntegrity(state.root);
    return;
  }
  if (state.dependencyInspectInFlight) return;
  state.dependencyInspectInFlight = true;
  pollCanonicalDependencyIntegrityOffThread(state)
    .catch(() => {})
    .finally(() => {
      state.dependencyInspectInFlight = false;
    });
}

function ensurePollInterval(state) {
  if (!state || state.interval) return;
  const key = rootKey(state.root);
  state.interval = setInterval(() => {
    if (monitors.get(key) === state) scheduleCanonicalDependencyPoll(state);
  }, state.pollIntervalMs);
  state.interval.unref?.();
}

function clearRecoveryCandidate(state) {
  state.recoveryCleanReads = 0;
  state.nextRecoveryCheckAt = 0;
}

function emitAlarmOnce(state) {
  if (state.alarmState === state.status.state || typeof alarmHandler !== 'function') return;
  state.alarmEmitted = true;
  state.alarmState = state.status.state;
  try { alarmHandler(state.status); } catch { /* an alarm sink cannot weaken the refusal */ }
}

function installFailureSignature(status) {
  return JSON.stringify({
    reason: status?.reason || null,
    missingPackages: status?.missingPackages || [],
    failureKind: status?.failureKind || null,
  });
}

function canBeActiveInstall(status) {
  return status?.healthy === false && (
    status?.missingPackages?.length > 0
    || /node_modules directory is missing/i.test(String(status?.reason || ''))
  );
}

function installingStatus(status) {
  const missing = status.missingPackages?.length
    ? `currently missing ${status.missingPackages.join(', ')}`
    : status.reason;
  return frozenStatus({
    root: status.projectRoot,
    healthy: false,
    applicable: status.applicable,
    reason: `the dependency tree changed after a healthy inspection and is still settling; ${missing}`,
    missingPackages: status.missingPackages,
    requiredPackages: status.requiredPackages,
    canaryPath: status.canaryPath,
    runtimePath: status.runtimePath,
    runtimeIdentity: status.runtimeIdentity,
    failureKind: status.failureKind,
    errno: status.errno,
    state: 'installing',
  });
}

function markInstalling(state, status) {
  const now = Date.now();
  const signature = installFailureSignature(status);
  if (!state.installing || state.installSignature !== signature) {
    state.installLastChangedAt = now;
    state.installSignature = signature;
  }
  state.installing = true;
  state.damaged = false;
  if (state.watcher) {
    try { state.watcher.close(); } catch { /* best effort */ }
    state.watcher = null;
  }
  clearRecoveryCandidate(state);
  clearReadRetryState(state);
  state.status = installingStatus(status);
  ensurePollInterval(state);
  emitAlarmOnce(state);
  return state.status;
}

function markDamaged(state, status) {
  state.installing = false;
  state.installSignature = null;
  state.installLastChangedAt = 0;
  if (!state.damaged) {
    state.damaged = true;
    if (state.watcher) {
      try { state.watcher.close(); } catch { /* best effort */ }
      state.watcher = null;
    }
  }
  clearRecoveryCandidate(state);
  clearReadRetryState(state);
  state.status = status;
  ensurePollInterval(state);
  emitAlarmOnce(state);
  return state.status;
}

function makeState(root, nativeModules, status, {
  pollIntervalMs = DEFAULT_CANONICAL_DEPENDENCY_POLL_MS,
  readRetryAttempts = DEFAULT_CANONICAL_DEPENDENCY_READ_RETRY_ATTEMPTS,
  readRetryBackoffMs = DEFAULT_CANONICAL_DEPENDENCY_READ_RETRY_BACKOFF_MS,
  runtimePath = null,
  runtimeSpawnImpl = spawnSync,
  installQuietMs = DEFAULT_CANONICAL_DEPENDENCY_INSTALL_QUIET_MS,
} = {}) {
  return {
    root,
    nativeModules: nativePackageNames(nativeModules),
    canaryToken: null,
    damaged: !status.healthy,
    installing: false,
    alarmEmitted: false,
    alarmState: null,
    watcher: null,
    interval: null,
    runtimePath: runtimePath ? resolve(String(runtimePath)) : null,
    runtimeSpawnImpl,
    verifiedRuntimeIdentity: status.runtimeIdentity || null,
    recoveryCleanReads: 0,
    nextRecoveryCheckAt: 0,
    readRetryTimer: null,
    nextReadRetryAt: 0,
    consecutiveReadFailures: 0,
    readRetryAttempts: Math.max(2, Math.min(5, Number(readRetryAttempts) || DEFAULT_CANONICAL_DEPENDENCY_READ_RETRY_ATTEMPTS)),
    readRetryBackoffMs: Math.max(1, Number(readRetryBackoffMs) || DEFAULT_CANONICAL_DEPENDENCY_READ_RETRY_BACKOFF_MS),
    pollIntervalMs: Math.max(250, Number(pollIntervalMs) || DEFAULT_CANONICAL_DEPENDENCY_POLL_MS),
    installQuietMs: Number.isFinite(Number(installQuietMs))
      ? Math.max(0, Number(installQuietMs))
      : DEFAULT_CANONICAL_DEPENDENCY_INSTALL_QUIET_MS,
    installSignature: null,
    installLastChangedAt: 0,
    dependencyInspectInFlight: false,
    status,
  };
}

function statusWithRetry(status, { transient, retryAttempt, retryLimit }) {
  return frozenStatus({
    root: status.projectRoot,
    healthy: false,
    applicable: status.applicable,
    reason: status.reason,
    missingPackages: status.missingPackages,
    requiredPackages: status.requiredPackages,
    canaryPath: status.canaryPath,
    failureKind: status.failureKind,
    errno: status.errno,
    retryable: status.retryable,
    transient,
    retryAttempt,
    retryLimit,
    runtimePath: status.runtimePath,
    runtimeIdentity: status.runtimeIdentity,
  });
}

function clearReadRetryState(state) {
  if (state.readRetryTimer) clearTimeout(state.readRetryTimer);
  state.readRetryTimer = null;
  state.nextReadRetryAt = 0;
  state.consecutiveReadFailures = 0;
}

function scheduleReadRetry(state) {
  if (state.damaged || state.readRetryTimer) return;
  const exponent = Math.max(0, state.consecutiveReadFailures - 1);
  const delayMs = Math.min(5_000, state.readRetryBackoffMs * (3 ** exponent));
  state.nextReadRetryAt = Date.now() + delayMs;
  const key = rootKey(state.root);
  state.readRetryTimer = setTimeout(() => {
    if (monitors.get(key) !== state || state.damaged) {
      state.readRetryTimer = null;
      state.nextReadRetryAt = 0;
      return;
    }
    // A poll already in flight owns the next inspection. Leave the timer id so
    // that poll, or the next one, still observes the retry instead of dropping it.
    if (state.dependencyInspectInFlight) return;
    state.readRetryTimer = null;
    state.nextReadRetryAt = 0;
    scheduleCanonicalDependencyPoll(state);
  }, delayMs);
  state.readRetryTimer.unref?.();
}

function registerDamage(root, nativeModules, status, options = {}) {
  const key = rootKey(root);
  const existing = monitors.get(key);
  if (existing) return markDamaged(existing, status);
  const state = makeState(root, nativeModules, status, options);
  monitors.set(key, state);
  ensurePollInterval(state);
  emitAlarmOnce(state);
  return state.status;
}

function armCanary(state, status) {
  const identity = dependencyIdentity(status.canaryPath);
  state.canaryIdentity = identity;
  const owner = canaryOwners.get(identity);
  if (owner && owner.ownerRoot !== state.root) {
    // Adopt the sibling's nonce only while the file still carries it. If anything else
    // rewrote or removed the canary, fall through and re-mint, so a shared root is
    // re-armed rather than adopted into a token no longer on disk.
    let onDisk = null;
    try { onDisk = JSON.parse(canaryFileReader(status.canaryPath, 'utf8'))?.nonce || null; }
    catch { onDisk = null; }
    if (onDisk && onDisk === owner.nonce) {
      state.canaryToken = owner.nonce;
      state.sharesDependencyRootWith = owner.ownerRoot;
      attachCanaryWatcher(state, status);
      return;
    }
  }
  state.canaryToken = randomUUID();
  state.sharesDependencyRootWith = null;
  canaryOwners.set(identity, { nonce: state.canaryToken, ownerRoot: state.root });
  // A re-arm mints a fresh nonce for the whole directory, so every other live monitor
  // on it must move to the new token in the same step. Without this, re-arming one of
  // two junctioned projects immediately trips the other — the original bug, one rearm
  // later.
  for (const sibling of monitors.values()) {
    if (sibling === state || sibling.canaryIdentity !== identity) continue;
    sibling.canaryToken = state.canaryToken;
    sibling.sharesDependencyRootWith = state.root;
  }
  writeFileSync(status.canaryPath, `${JSON.stringify({
    kind: 'orbit-canonical-dependency-canary',
    nonce: state.canaryToken,
    createdAt: new Date().toISOString(),
  }, null, 2)}\n`, { encoding: 'utf8', flag: 'w' });
  attachCanaryWatcher(state, status);
}

function attachCanaryWatcher(state, status) {
  try {
    state.watcher = watch(status.canaryPath, { persistent: false }, () => {
      if (!state.damaged) scheduleCanonicalDependencyPoll(state);
    });
    state.watcher.on('error', () => { /* the interval remains authoritative */ });
  } catch { /* the interval remains authoritative */ }
}

export function setCanonicalDependencyIntegrityAlarmHandler(handler) {
  alarmHandler = typeof handler === 'function' ? handler : null;
  if (alarmHandler) {
    for (const state of monitors.values()) {
      if (state.damaged) emitAlarmOnce(state);
    }
  }
}

export function setCanonicalDependencyIntegrityCanaryReaderForTests(reader) {
  canaryFileReader = typeof reader === 'function' ? reader : readFileSync;
}

export function startCanonicalDependencyIntegrityMonitor({
  projectRoot,
  nativeModules = [],
  pollIntervalMs = DEFAULT_CANONICAL_DEPENDENCY_POLL_MS,
  runtimePath = null,
  runtimeSpawnImpl = spawnSync,
  readRetryAttempts = DEFAULT_CANONICAL_DEPENDENCY_READ_RETRY_ATTEMPTS,
  readRetryBackoffMs = DEFAULT_CANONICAL_DEPENDENCY_READ_RETRY_BACKOFF_MS,
  installQuietMs = DEFAULT_CANONICAL_DEPENDENCY_INSTALL_QUIET_MS,
} = {}) {
  const root = normalizedRoot(projectRoot);
  const key = rootKey(root);
  const existing = monitors.get(key);
  if (existing) {
    existing.nativeModules = [...new Set([...existing.nativeModules, ...nativePackageNames(nativeModules)])];
    if (runtimePath) {
      existing.runtimePath = resolve(String(runtimePath));
      existing.runtimeSpawnImpl = runtimeSpawnImpl;
    }
    return checkCanonicalDependencyIntegrity(root);
  }

  const initial = inspect(root, { nativeModules, runtimePath, runtimeSpawnImpl });
  const state = makeState(root, nativeModules, initial, {
    pollIntervalMs,
    readRetryAttempts,
    readRetryBackoffMs,
    runtimePath,
    runtimeSpawnImpl,
    installQuietMs,
  });
  monitors.set(key, state);
  ensurePollInterval(state);
  if (!initial.healthy) return markDamaged(state, initial);
  if (!initial.applicable) return initial;
  try { armCanary(state, initial); }
  catch (error) {
    return markDamaged(state, frozenStatus({
      root,
      healthy: false,
      applicable: true,
      reason: `Orbit could not create the canonical dependency canary: ${error?.message || error}`,
      requiredPackages: initial.requiredPackages,
      canaryPath: initial.canaryPath,
      runtimePath: initial.runtimePath,
      runtimeIdentity: initial.runtimeIdentity,
    }));
  }
  state.status = initial;
  state.verifiedRuntimeIdentity = initial.runtimeIdentity || null;
  return checkCanonicalDependencyIntegrity(root);
}

export function checkCanonicalDependencyIntegrity(projectRoot) {
  const root = normalizedRoot(projectRoot);
  const state = monitors.get(rootKey(root));
  if (!state) return inspect(root);
  if (state.installing) {
    return applyInstallingObservation(root, state, inspect(root, {
      nativeModules: state.nativeModules,
      runtimePath: state.runtimePath,
      runtimeSpawnImpl: state.runtimeSpawnImpl,
      verifiedRuntimeIdentity: state.verifiedRuntimeIdentity,
    }));
  }
  if (state.damaged) {
    const applied = applyDamagedObservation(root, state, inspect(root, {
      nativeModules: state.nativeModules,
      runtimePath: state.runtimePath,
      runtimeSpawnImpl: state.runtimeSpawnImpl,
      verifiedRuntimeIdentity: state.verifiedRuntimeIdentity,
    }));
    if (!applied.continueSteady) return applied.status;
  }
  if (readRetryBlocksInspection(state)) return state.status;
  return applySteadyObservation(state, inspect(root, {
    nativeModules: state.nativeModules,
    expectedCanaryToken: state.canaryToken,
    requireCanary: state.status.applicable,
    runtimePath: state.runtimePath,
    runtimeSpawnImpl: state.runtimeSpawnImpl,
    verifiedRuntimeIdentity: state.verifiedRuntimeIdentity,
  }));
}

// Read-only observation for UI/health surfaces. It deliberately returns the
// monitor's last verdict instead of polling, re-arming, or writing a canary.
export function getCanonicalDependencyIntegrityStatus(projectRoot) {
  const root = normalizedRoot(projectRoot);
  const state = monitors.get(rootKey(root));
  return state?.status || inspect(root);
}

export function assertCanonicalDependencyRuntime({
  projectRoot,
  runtimePath = process.execPath,
  runtimeSpawnImpl = spawnSync,
} = {}) {
  const root = normalizedRoot(projectRoot);
  const key = rootKey(root);
  const existing = monitors.get(key);
  const runtime = runtimeInspection(runtimePath, {
    projectRoot: root,
    spawnImpl: runtimeSpawnImpl,
    verifiedIdentity: existing?.verifiedRuntimeIdentity || null,
  });
  if (runtime.healthy) {
    if (existing) {
      existing.runtimePath = runtime.runtimePath;
      existing.runtimeSpawnImpl = runtimeSpawnImpl;
      existing.verifiedRuntimeIdentity = runtime.runtimeIdentity;
    }
    return Object.freeze(runtime);
  }
  const status = frozenStatus({
    root,
    healthy: false,
    applicable: true,
    reason: runtime.reason,
    canaryPath: join(root, 'node_modules', CANONICAL_DEPENDENCY_CANARY),
    runtimePath: runtime.runtimePath,
    runtimeIdentity: runtime.runtimeIdentity,
  });
  if (existing) {
    existing.runtimePath = runtime.runtimePath;
    existing.runtimeSpawnImpl = runtimeSpawnImpl;
    markDamaged(existing, status);
  } else {
    registerDamage(root, [], status, { runtimePath: runtime.runtimePath, runtimeSpawnImpl });
  }
  const error = new Error(status.message);
  error.code = CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE;
  error.integrity = status;
  throw error;
}

export function rearmCanonicalDependencyIntegrityMonitor({
  projectRoot,
  nativeModules = [],
  pollIntervalMs = null,
} = {}) {
  const root = normalizedRoot(projectRoot);
  const key = rootKey(root);
  const existing = monitors.get(key);
  const mergedNativeModules = [...new Set([
    ...(existing?.nativeModules || []),
    ...nativePackageNames(nativeModules),
  ])];

  // This deliberately ignores the old canary and old verdict. Re-arming is
  // allowed only after the complete declared-package verification passes now.
  const verification = inspect(root, {
    nativeModules: mergedNativeModules,
    runtimePath: existing?.runtimePath || null,
    runtimeSpawnImpl: existing?.runtimeSpawnImpl || spawnSync,
    verifiedRuntimeIdentity: existing?.verifiedRuntimeIdentity || null,
  });
  if (!verification.healthy) {
    let status;
    if (existing) {
      existing.nativeModules = mergedNativeModules;
      status = markDamaged(existing, verification);
    } else {
      status = registerDamage(root, mergedNativeModules, verification);
    }
    return Object.freeze({ rearmed: false, reason: 'package-verification-failed', status });
  }
  if (existing && !existing.damaged && existing.status.healthy) {
    return Object.freeze({ rearmed: false, reason: 'already-healthy', status: existing.status });
  }

  if (existing) stopHandles(existing);
  if (existing) releaseCanaryOwnership(existing);
  monitors.delete(key);
  const status = startCanonicalDependencyIntegrityMonitor({
    projectRoot: root,
    nativeModules: mergedNativeModules,
    pollIntervalMs: pollIntervalMs ?? existing?.pollIntervalMs ?? DEFAULT_CANONICAL_DEPENDENCY_POLL_MS,
    readRetryAttempts: existing?.readRetryAttempts ?? DEFAULT_CANONICAL_DEPENDENCY_READ_RETRY_ATTEMPTS,
    readRetryBackoffMs: existing?.readRetryBackoffMs ?? DEFAULT_CANONICAL_DEPENDENCY_READ_RETRY_BACKOFF_MS,
    runtimePath: existing?.runtimePath || null,
    runtimeSpawnImpl: existing?.runtimeSpawnImpl || spawnSync,
  });
  const rearmedState = monitors.get(key);
  return Object.freeze({
    rearmed: status.healthy,
    reason: status.healthy ? 'rearmed' : 'monitor-start-failed',
    monitorActive: Boolean(rearmedState?.watcher || rearmedState?.interval),
    status,
  });
}

export function resetCanonicalDependencyIntegrityMonitor(options = {}) {
  return rearmCanonicalDependencyIntegrityMonitor(options);
}

export function assertCanonicalDependencyIntegrity({
  projectRoot,
  nativeModules = [],
  startMonitor = false,
  runtimePath = null,
  runtimeSpawnImpl = spawnSync,
} = {}) {
  const root = normalizedRoot(projectRoot);
  let status;
  if (startMonitor) {
    status = startCanonicalDependencyIntegrityMonitor({ projectRoot: root, nativeModules, runtimePath, runtimeSpawnImpl });
  } else {
    const state = monitors.get(rootKey(root));
    status = state ? checkCanonicalDependencyIntegrity(root) : inspect(root, { nativeModules, runtimePath, runtimeSpawnImpl });
    if (!status.healthy && !state) status = registerDamage(root, nativeModules, status, { runtimePath, runtimeSpawnImpl });
  }
  if (status.healthy) return status;
  const error = new Error(status.message);
  error.code = CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE;
  error.integrity = status;
  throw error;
}

export function resetCanonicalDependencyIntegrityForTests() {
  for (const state of monitors.values()) stopHandles(state);
  monitors.clear();
  canaryOwners.clear();
  alarmHandler = null;
  canaryFileReader = readFileSync;
}
