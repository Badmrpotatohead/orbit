import { mkdirSync, writeFileSync } from 'node:fs';
import { readdir, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeHeapSnapshot as writeV8HeapSnapshot } from 'node:v8';
import { internDiagnosticStrings } from './diagnostic-string-pool.js';

const MB = 1024 * 1024;
const MAX_DIAGNOSTIC_HISTORY = 8;
const MAX_DIAGNOSTIC_BYTES = 256 * 1024;
const MAX_DIAGNOSTIC_RECORD_BYTES = 24 * 1024;
export const MAX_HEAP_SNAPSHOTS = 2;

export async function pruneHeapSnapshots(snapshotDir, { keep = MAX_HEAP_SNAPSHOTS } = {}) {
  const retain = Math.max(1, Number.isFinite(Number(keep)) ? Math.floor(Number(keep)) : MAX_HEAP_SNAPSHOTS);
  let entries;
  try {
    entries = await readdir(snapshotDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return { scanned: 0, deleted: 0, retained: 0, deletedPaths: [] };
    throw error;
  }
  const snapshots = (await Promise.all(entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.heapsnapshot'))
    .map(async (entry) => {
      const path = join(snapshotDir, entry.name);
      try {
        const fileStat = await stat(path);
        return { path, mtimeMs: fileStat.mtimeMs };
      } catch {
        return null;
      }
    }))).filter(Boolean)
    .sort((left, right) => right.mtimeMs - left.mtimeMs || right.path.localeCompare(left.path));
  const deletedPaths = [];
  for (const snapshot of snapshots.slice(retain)) {
    try {
      await unlink(snapshot.path);
      deletedPaths.push(snapshot.path);
    } catch {
      // A concurrent writer or antivirus lock is safe to retry on the next pass.
    }
  }
  return {
    scanned: snapshots.length,
    deleted: deletedPaths.length,
    retained: Math.min(snapshots.length, retain),
    deletedPaths,
  };
}

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function toMb(value) {
  return Math.round(Number(value || 0) / MB);
}

function below(sample, thresholds) {
  return sample.heapUsedMb < thresholds.heapMb
    && sample.rssMb < thresholds.rssMb
    && sample.externalMb < thresholds.externalMb
    && sample.arrayBuffersMb < thresholds.arrayBuffersMb;
}

function highestPressure(sample, thresholds) {
  if (!below(sample, thresholds.critical)) return 'critical';
  if (!below(sample, thresholds.warning)) return 'elevated';
  return 'ok';
}

function safeDiagnostic(value) {
  try {
    internDiagnosticStrings(value);
    const json = JSON.stringify(value ?? null);
    if (Buffer.byteLength(json, 'utf8') <= MAX_DIAGNOSTIC_RECORD_BYTES) return value ?? null;
    return { truncated: true, originalBytes: Buffer.byteLength(json, 'utf8') };
  } catch (error) {
    return { captureError: error?.message || String(error) };
  }
}

function topRetainedCategories(attribution, limit = 5) {
  const values = [];
  const visit = (value, path) => {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0 && !/(?:^|\.)cap/i.test(path)) {
      values.push([path, value]);
      return;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    for (const [key, child] of Object.entries(value)) visit(child, path ? `${path}.${key}` : key);
  };
  visit(attribution?.owners || {}, 'owners');
  return values.sort((left, right) => right[1] - left[1]).slice(0, limit)
    .map(([name, value]) => `${name}=${value}`).join(', ') || 'inventory-empty';
}

/**
 * Total-process memory policy for the long-lived Orbit server.
 *
 * RSS is the primary ceiling because PTY buffers, worker transfers, native
 * modules, and ArrayBuffers are not represented by V8 heapUsed. The defaults
 * leave headroom above a normal busy server while intervening before the
 * historically observed multi-GB wedge range. Entry samples and lower exit
 * thresholds provide hysteresis; restart remains a final, supervised action.
 */
export function createServerMemoryGuard({
  memoryUsage = process.memoryUsage,
  writeHeapSnapshot = writeV8HeapSnapshot,
  ensureDir = dir => mkdirSync(dir, { recursive: true }),
  writeDiagnostics = (path, value) => writeFileSync(path, value, 'utf8'),
  captureDiagnostics = () => null,
  canRestart = () => ({ safe: true, reason: 'default-authority' }),
  onPressure = () => {},
  snapshotDir,
  diagnosticsPath = snapshotDir ? join(snapshotDir, 'server-memory-diagnostics.json') : null,
  log = () => {},
  intervalMs = positiveNumber(process.env.ORBIT_MEMORY_GUARD_INTERVAL_MS, 30_000),
  snapshotHeapMb = positiveNumber(process.env.ORBIT_HEAP_SNAPSHOT_MB, 1_536),
  restartHeapMb = positiveNumber(process.env.ORBIT_HEAP_RESTART_MB, 2_560),
  warningRssMb = positiveNumber(process.env.ORBIT_MEMORY_WARNING_RSS_MB, 1_536),
  criticalRssMb = positiveNumber(process.env.ORBIT_MEMORY_CRITICAL_RSS_MB, 2_304),
  warningExternalMb = positiveNumber(process.env.ORBIT_MEMORY_WARNING_EXTERNAL_MB, 512),
  criticalExternalMb = positiveNumber(process.env.ORBIT_MEMORY_CRITICAL_EXTERNAL_MB, 1_024),
  warningArrayBuffersMb = positiveNumber(process.env.ORBIT_MEMORY_WARNING_ARRAY_BUFFERS_MB, 256),
  criticalArrayBuffersMb = positiveNumber(process.env.ORBIT_MEMORY_CRITICAL_ARRAY_BUFFERS_MB, 512),
  consecutiveWarningSamples = positiveNumber(process.env.ORBIT_MEMORY_WARNING_SAMPLES, 3),
  consecutiveCriticalSamples = positiveNumber(process.env.ORBIT_MEMORY_CRITICAL_SAMPLES, 2),
  consecutiveRestartSamples = positiveNumber(
    process.env.ORBIT_MEMORY_RESTART_SAMPLES ?? process.env.ORBIT_HEAP_RESTART_SAMPLES,
    4,
  ),
  consecutiveRecoverySamples = positiveNumber(process.env.ORBIT_MEMORY_RECOVERY_SAMPLES, 4),
  // #6998: consecutive-sample escalation cannot fire on a rising-floor leak.
  // A leaking server sawtooths — allocate, GC, allocate higher — so a single
  // sub-critical sample resets the consecutive counter and the guard never
  // reaches its restart threshold no matter how high the floor climbs. The
  // observed 2.8GB incident sat at level=critical with consecutiveCritical=2
  // and restartRequested=false for hours. The rolling window below judges
  // sustained pressure instead of uninterrupted pressure, while still needing
  // a full window of evidence so a one-off spike can never escalate.
  pressureWindowSamples = positiveNumber(process.env.ORBIT_MEMORY_PRESSURE_WINDOW_SAMPLES, 12),
  windowCriticalSamples = positiveNumber(process.env.ORBIT_MEMORY_WINDOW_CRITICAL_SAMPLES, 4),
  diagnosticEverySamples = positiveNumber(process.env.ORBIT_MEMORY_DIAGNOSTIC_SAMPLES, 10),
  // V8 heap snapshots pause the process and can turn an already pressured
  // server into a visible desktop freeze. Keep them an explicit diagnostic
  // opt-in; bounded attribution remains enabled for every installation.
  heapSnapshotEnabled = process.env.ORBIT_HEAP_SNAPSHOT_ENABLED === '1',
} = {}) {
  if (!snapshotDir) throw new TypeError('snapshotDir is required');
  const thresholds = {
    warning: {
      heapMb: snapshotHeapMb,
      rssMb: warningRssMb,
      externalMb: warningExternalMb,
      arrayBuffersMb: warningArrayBuffersMb,
    },
    critical: {
      heapMb: restartHeapMb,
      rssMb: criticalRssMb,
      externalMb: criticalExternalMb,
      arrayBuffersMb: criticalArrayBuffersMb,
    },
    exit: {
      warning: {
        heapMb: Math.floor(snapshotHeapMb * 0.8),
        rssMb: Math.floor(warningRssMb * 0.8),
        externalMb: Math.floor(warningExternalMb * 0.8),
        arrayBuffersMb: Math.floor(warningArrayBuffersMb * 0.8),
      },
      critical: {
        heapMb: Math.floor(restartHeapMb * 0.8),
        rssMb: Math.floor(criticalRssMb * 0.8),
        externalMb: Math.floor(criticalExternalMb * 0.8),
        arrayBuffersMb: Math.floor(criticalArrayBuffersMb * 0.8),
      },
    },
    samples: {
      warning: Math.floor(consecutiveWarningSamples),
      critical: Math.floor(consecutiveCriticalSamples),
      restart: Math.floor(consecutiveRestartSamples),
      recovery: Math.floor(consecutiveRecoverySamples),
      diagnosticEvery: Math.floor(diagnosticEverySamples),
      pressureWindow: Math.max(2, Math.floor(pressureWindowSamples)),
      windowCritical: Math.max(2, Math.floor(windowCriticalSamples)),
    },
  };
  const state = {
    level: 'ok',
    observedLevel: 'ok',
    sampleCount: 0,
    consecutiveWarningSamples: 0,
    consecutiveCriticalSamples: 0,
    consecutiveRecoverySamples: 0,
    snapshotAttempted: false,
    heapSnapshotEnabled: heapSnapshotEnabled === true,
    snapshotPath: null,
    snapshotError: null,
    pressureIncident: 0,
    deferredIncidentSnapshotAttempted: false,
    deferredIncidentSummaryLogged: false,
    restartRequested: false,
    restartDeferred: false,
    restartDeferredReason: null,
    lastSample: null,
    lastAttribution: null,
    diagnosticHistory: [],
    diagnosticError: null,
    windowCriticalSamples: 0,
    pressureFloor: null,
    sustainedCriticalReason: null,
  };
  let timer = null;
  // Rolling window of the most recent observations. Bounded by construction.
  const pressureWindow = [];
  let snapshotPrunePromise = Promise.resolve();

  /**
   * Componentwise minimum of the window — the least-pressured moment the
   * process reached recently, i.e. its post-GC floor. If even that floor is
   * critical, pressure is not a spike: some dimension never came back down.
   */
  function windowFloorSample() {
    if (pressureWindow.length === 0) return null;
    return pressureWindow.reduce((floor, entry) => ({
      heapUsedMb: Math.min(floor.heapUsedMb, entry.sample.heapUsedMb),
      rssMb: Math.min(floor.rssMb, entry.sample.rssMb),
      externalMb: Math.min(floor.externalMb, entry.sample.externalMb),
      arrayBuffersMb: Math.min(floor.arrayBuffersMb, entry.sample.arrayBuffersMb),
    }), { ...pressureWindow[0].sample });
  }

  /**
   * Sustained-pressure escalation. Both paths require a FULL window, so a
   * single spike between healthy samples can never satisfy either one.
   *  - rising-floor: enough critical observations inside the window, however
   *    they are interleaved with sub-critical ones (the sawtooth case).
   *  - critical-floor: the window's own floor is critical (never recovered).
   */
  function sustainedCriticalReason() {
    if (pressureWindow.length < thresholds.samples.pressureWindow) return null;
    const floor = windowFloorSample();
    if (floor && !below(floor, thresholds.critical)) return 'critical-pressure-floor';
    if (state.windowCriticalSamples >= thresholds.samples.windowCritical) return 'sustained-critical-window';
    return null;
  }

  function recordPressureWindow(observed, sample_) {
    pressureWindow.push({ observed, sample: { ...sample_ } });
    while (pressureWindow.length > thresholds.samples.pressureWindow) pressureWindow.shift();
    state.windowCriticalSamples = pressureWindow.filter(entry => entry.observed === 'critical').length;
    state.pressureFloor = windowFloorSample();
  }

  function snapshot() {
    return {
      ...state,
      // Compatibility name retained for health consumers introduced with the
      // heap-only guard; the count now represents critical total pressure.
      consecutiveRestartSamples: state.consecutiveCriticalSamples,
      lastSample: state.lastSample ? { ...state.lastSample } : null,
      lastAttribution: state.lastAttribution ? { ...state.lastAttribution } : null,
      pressureFloor: state.pressureFloor ? { ...state.pressureFloor } : null,
      pressureWindowSize: pressureWindow.length,
      diagnosticHistory: state.diagnosticHistory.map(item => ({ ...item })),
      thresholds,
    };
  }

  function capture(reason) {
    try {
      const attribution = safeDiagnostic(captureDiagnostics({ reason, sample: state.lastSample, level: state.level }));
      state.lastAttribution = attribution;
      const record = safeDiagnostic({
        reason,
        level: state.level,
        sampleCount: state.sampleCount,
        sample: state.lastSample,
        attribution,
      });
      state.diagnosticHistory.push(record);
      while (state.diagnosticHistory.length > MAX_DIAGNOSTIC_HISTORY) state.diagnosticHistory.shift();
      if (diagnosticsPath) {
        ensureDir(dirname(diagnosticsPath));
        let payload = { version: 1, latest: record, history: state.diagnosticHistory };
        let serialized = JSON.stringify(payload, null, 2);
        if (Buffer.byteLength(serialized, 'utf8') > MAX_DIAGNOSTIC_BYTES) {
          payload = { version: 1, latest: record, history: [], historyTruncated: true };
          serialized = JSON.stringify(payload, null, 2);
        }
        writeDiagnostics(diagnosticsPath, serialized);
      }
      state.diagnosticError = null;
      return record;
    } catch (error) {
      state.diagnosticError = error?.message || String(error);
      log(`[memory-guard] bounded diagnostics failed: ${state.diagnosticError}`);
      return null;
    }
  }

  function transition(nextLevel, reason) {
    if (state.level === nextLevel) return false;
    const previous = state.level;
    state.level = nextLevel;
    if (nextLevel === 'critical' && previous !== 'critical') {
      state.pressureIncident += 1;
      state.deferredIncidentSnapshotAttempted = false;
      state.deferredIncidentSummaryLogged = false;
    }
    if (previous === 'critical' && nextLevel !== 'critical') {
      // A supervised recovery is the one event that clears sustained-pressure
      // evidence; otherwise stale criticals would re-escalate a healthy server.
      pressureWindow.length = 0;
      state.windowCriticalSamples = 0;
      state.sustainedCriticalReason = null;
      state.pressureFloor = null;
    }
    if (nextLevel === 'ok') {
      state.snapshotAttempted = false;
      state.deferredIncidentSnapshotAttempted = false;
      state.deferredIncidentSummaryLogged = false;
    }
    log(`[memory-guard] level ${previous}->${nextLevel} reason=${reason}`);
    if (nextLevel !== 'ok') capture(`transition:${previous}->${nextLevel}:${reason}`);
    return true;
  }

  function captureHeapSnapshot({ heapUsedMb, rssMb, externalMb, arrayBuffersMb }, reason, { force = false } = {}) {
    if ((!force && heapSnapshotEnabled !== true) || state.snapshotAttempted) return false;
    state.snapshotAttempted = true;
    try {
      ensureDir(snapshotDir);
      const target = join(snapshotDir, `orbit-server-p${process.pid}-incident-${Math.max(1, state.pressureIncident)}.heapsnapshot`);
      state.snapshotPath = writeHeapSnapshot(target);
      log(`[memory-guard] heap snapshot captured reason=${reason} path=${state.snapshotPath} (heap=${heapUsedMb}MB rss=${rssMb}MB external=${externalMb}MB buffers=${arrayBuffersMb}MB)`);
      snapshotPrunePromise = snapshotPrunePromise
        .catch(() => {})
        .then(() => pruneHeapSnapshots(snapshotDir))
        .then((result) => {
          if (result.deleted > 0) log(`[memory-guard] pruned ${result.deleted} old heap snapshot(s)`);
        })
        .catch((error) => log(`[memory-guard] heap snapshot retention failed: ${error?.message || error}`));
      return true;
    } catch (error) {
      state.snapshotError = error?.message || String(error);
      log(`[memory-guard] heap snapshot failed: ${state.snapshotError}`);
      return false;
    }
  }

  function updateLevel(observed) {
    if (observed === 'critical') {
      state.consecutiveCriticalSamples += 1;
      state.consecutiveWarningSamples += 1;
      state.consecutiveRecoverySamples = 0;
      if (state.consecutiveCriticalSamples >= thresholds.samples.critical) {
        transition('critical', 'sustained-critical-threshold');
      } else if (state.level === 'ok' && state.consecutiveWarningSamples >= thresholds.samples.warning) {
        // #6998: this branch used to run unguarded, so a CRITICAL observation
        // could demote the guard from critical back to elevated — an escalation
        // undone by more of the pressure that caused it. Recovery is the only
        // way out of critical; a critical sample may only ever raise the level.
        transition('elevated', 'sustained-warning-threshold');
      }
      return;
    }
    state.consecutiveCriticalSamples = 0;
    if (observed === 'elevated') {
      state.consecutiveWarningSamples += 1;
      if (state.level === 'critical' && below(state.lastSample, thresholds.exit.critical)) {
        state.consecutiveRecoverySamples += 1;
        if (state.consecutiveRecoverySamples >= thresholds.samples.recovery) {
          transition('elevated', 'stable-below-critical-exit-thresholds');
          state.consecutiveRecoverySamples = 0;
        }
      } else {
        state.consecutiveRecoverySamples = 0;
      }
      if (state.level === 'ok' && state.consecutiveWarningSamples >= thresholds.samples.warning) {
        transition('elevated', 'sustained-warning-threshold');
      }
      return;
    }
    state.consecutiveWarningSamples = 0;
    if (state.level !== 'ok' && below(state.lastSample, thresholds.exit.warning)) {
      state.consecutiveRecoverySamples += 1;
      if (state.consecutiveRecoverySamples >= thresholds.samples.recovery) {
        transition('ok', 'stable-below-exit-thresholds');
        state.consecutiveRecoverySamples = 0;
      }
    } else {
      state.consecutiveRecoverySamples = 0;
    }
  }

  function sample() {
    const usage = memoryUsage();
    const heapUsedMb = toMb(usage.heapUsed);
    const rssMb = toMb(usage.rss);
    const externalMb = toMb(usage.external);
    const arrayBuffersMb = toMb(usage.arrayBuffers);
    state.sampleCount += 1;
    state.lastSample = { heapUsedMb, rssMb, externalMb, arrayBuffersMb };
    state.observedLevel = highestPressure(state.lastSample, thresholds);
    recordPressureWindow(state.observedLevel, state.lastSample);
    updateLevel(state.observedLevel);
    // Sustained pressure escalates even when no two samples were consecutive.
    state.sustainedCriticalReason = sustainedCriticalReason();
    if (state.sustainedCriticalReason && state.level !== 'critical') {
      transition('critical', state.sustainedCriticalReason);
    }

    if (heapUsedMb >= snapshotHeapMb) captureHeapSnapshot(state.lastSample, 'heap-threshold');

    const periodicDiagnostic = state.level !== 'ok'
      && state.sampleCount % thresholds.samples.diagnosticEvery === 0;
    if (periodicDiagnostic) capture(`sustained-${state.level}`);

    try { onPressure({ level: state.level, observedLevel: state.observedLevel, sample: state.lastSample }); }
    catch (error) { log(`[memory-guard] pressure listener failed: ${error?.message || error}`); }

    const restartEligible = state.level === 'critical'
      && (state.consecutiveCriticalSamples >= thresholds.samples.restart || !!state.sustainedCriticalReason);
    if (restartEligible) {
      let authority;
      try { authority = canRestart({ sample: state.lastSample, attribution: state.lastAttribution }); }
      catch (error) { authority = { safe: false, reason: `authority-error:${error?.message || error}` }; }
      if (authority === true) authority = { safe: true, reason: 'approved' };
      // Pressure cannot prove a hang. The external HTTP supervisor owns
      // replacement, including the durable live-owner check.
      if (authority?.safe) authority = { safe: false, reason: 'responsiveness-required-external-supervisor' };
      if (!authority?.safe) {
        state.restartDeferred = true;
        state.restartDeferredReason = authority?.reason || 'active-work';
        if (!state.deferredIncidentSnapshotAttempted) {
          state.deferredIncidentSnapshotAttempted = true;
          if (!state.lastAttribution) capture('critical-restart-deferred');
          // Bounded attribution remains mandatory. Blocking heap snapshots
          // stay opt-in so diagnostics cannot manufacture a health timeout.
          captureHeapSnapshot(state.lastSample, 'critical-restart-deferred');
        }
        if (!state.deferredIncidentSummaryLogged) {
          state.deferredIncidentSummaryLogged = true;
          log(`[memory-guard] critical retention inventory: ${topRetainedCategories(state.lastAttribution)}`);
        }
        if (periodicDiagnostic) log(`[memory-guard] supervised restart deferred: ${state.restartDeferredReason}`);
      }
    }
    return snapshot();
  }

  function start() {
    if (timer) return;
    timer = setInterval(sample, intervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { sample, snapshot, start, stop };
}
