const DEFAULT_EVENT_LOOP_ENTRY_MS = 200;
const DEFAULT_EVENT_LOOP_EXIT_MS = 40;
const DEFAULT_PRESSURE_OBSERVATION_WINDOW_MS = 2_000;
const DEFAULT_RECOVERY_STABLE_MS = 5_000;
const DEFAULT_RETRY_AFTER_MS = 1_000;
const MAX_PRESSURE_HISTORY = 32;

export const LAUNCH_PRESSURE_STATES = Object.freeze({
  HEALTHY: 'healthy',
  DEGRADED: 'degraded',
  RECOVERING: 'recovering',
});

function finiteNonNegative(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : fallback;
}

function compactCapacitySnapshot(raw = {}) {
  const eventLoop = raw.eventLoop || raw.pressure || {};
  const git = raw.gitExecutor || raw.git || {};
  const deferredIo = raw.deferredIo || raw.ioGovernor || {};
  const pty = raw.ptyBroker || raw.pty || {};
  const memory = raw.memoryGuard || raw.memory || {};
  const projectionProjects = raw.projection?.projects || {};
  const projectionRows = Object.values(projectionProjects);
  return {
    eventLoop: {
      status: String(eventLoop.status || 'ok'),
      delayMs: finiteNonNegative(eventLoop.delayMs),
      lastStallMs: finiteNonNegative(eventLoop.lastStall?.durationMs),
      lastStallAtMs: finiteNonNegative(eventLoop.lastStall?.atMs),
      lastBudgetBreachMs: finiteNonNegative(eventLoop.lastBudgetBreach?.durationMs),
      lastBudgetBreachAtMs: finiteNonNegative(eventLoop.lastBudgetBreach?.atMs),
      activeRequest: eventLoop.activeRequest?.route || eventLoop.activeRequest?.path || null,
      synchronousSegment: eventLoop.currentHeavyOp?.label || eventLoop.lastStall?.culprit || null,
    },
    gitExecutor: {
      poolSize: finiteNonNegative(git.poolSize),
      pending: finiteNonNegative(git.pending),
      queued: finiteNonNegative(git.queued),
      oldestPendingAgeMs: finiteNonNegative(git.oldestPendingAgeMs),
      activeByLabel: git.activeByLabel && typeof git.activeByLabel === 'object'
        ? { ...git.activeByLabel }
        : {},
    },
    deferredIo: {
      queuedCount: finiteNonNegative(deferredIo.queuedCount ?? deferredIo.depth),
      deferredCount: finiteNonNegative(deferredIo.deferredCount),
      oldestDeferredMs: finiteNonNegative(deferredIo.oldestDeferredMs ?? deferredIo.oldestAgeMs),
      running: deferredIo.running || null,
    },
    projection: {
      inFlightProject: raw.projection?.inFlightProject || null,
      pendingInvalidations: projectionRows.reduce(
        (total, row) => total + finiteNonNegative(row?.pendingInvalidations),
        0,
      ),
      pendingWhileInFlight: projectionRows.filter(row => row?.pendingWhileInFlight === true).length,
      projectCount: projectionRows.length,
    },
    ptyBroker: {
      workerPresent: Number.isInteger(Number(pty.workerPid)) && Number(pty.workerPid) > 0,
      connected: pty.connected === true,
      activeSessions: finiteNonNegative(pty.activeSessions),
      pendingControlRequests: finiteNonNegative(pty.pendingControlRequests),
    },
    memoryGuard: {
      level: String(memory.level || 'ok'),
      observedLevel: String(memory.observedLevel || memory.level || 'ok'),
      rssMb: finiteNonNegative(memory.lastSample?.rssMb),
      heapUsedMb: finiteNonNegative(memory.lastSample?.heapUsedMb),
      externalMb: finiteNonNegative(memory.lastSample?.externalMb),
      arrayBuffersMb: finiteNonNegative(memory.lastSample?.arrayBuffersMb),
      restartDeferred: memory.restartDeferred === true,
    },
    allowParallelLaunches: raw.allowParallelLaunches === true,
  };
}

function observeEventLoopPressure(capacity, observedAtMs, observationWindowMs) {
  const eventLoop = capacity.eventLoop || {};
  const observations = [{
    source: 'current-delay',
    durationMs: finiteNonNegative(eventLoop.delayMs),
    atMs: observedAtMs,
  }];
  for (const [source, durationKey, atKey] of [
    ['stall', 'lastStallMs', 'lastStallAtMs'],
    ['budget-breach', 'lastBudgetBreachMs', 'lastBudgetBreachAtMs'],
  ]) {
    const durationMs = finiteNonNegative(eventLoop[durationKey]);
    const atMs = finiteNonNegative(eventLoop[atKey]);
    if (durationMs <= 0) continue;
    if (atMs <= 0 || (observedAtMs - atMs >= 0 && observedAtMs - atMs <= observationWindowMs)) {
      observations.push({ source, durationMs, atMs: atMs || observedAtMs });
    }
  }
  return observations.reduce((worst, candidate) => (
    candidate.durationMs > worst.durationMs ? candidate : worst
  ), observations[0]);
}

export class LaunchAdmissionError extends Error {
  constructor(reason, detail = {}) {
    super(`Launch admission refused: ${reason}`);
    this.name = 'LaunchAdmissionError';
    this.code = 'ORBIT_LAUNCH_ADMISSION_REFUSED';
    this.reason = reason;
    Object.assign(this, detail);
  }
}

export function isTransientLaunchAdmissionReason(reason) {
  return /^infrastructure-pressure(?::|$)/i.test(String(reason || ''));
}

export function isTransientLaunchAdmissionError(error) {
  return error instanceof LaunchAdmissionError
    && isTransientLaunchAdmissionReason(error.reason || error.message);
}

export function createLaunchAdmissionController({
  getCapacitySnapshot = () => ({}),
  eventLoopEntryMs = DEFAULT_EVENT_LOOP_ENTRY_MS,
  eventLoopExitMs = DEFAULT_EVENT_LOOP_EXIT_MS,
  pressureObservationWindowMs = DEFAULT_PRESSURE_OBSERVATION_WINDOW_MS,
  recoveryStableMs = DEFAULT_RECOVERY_STABLE_MS,
  retryAfterMs = DEFAULT_RETRY_AFTER_MS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onStateChange = () => {},
  log = () => {},
} = {}) {
  const entryMs = Math.max(1, finiteNonNegative(eventLoopEntryMs, DEFAULT_EVENT_LOOP_ENTRY_MS));
  const exitMs = Math.min(entryMs - 1, finiteNonNegative(eventLoopExitMs, DEFAULT_EVENT_LOOP_EXIT_MS));
  const observationWindowMs = Math.max(1, finiteNonNegative(
    pressureObservationWindowMs,
    DEFAULT_PRESSURE_OBSERVATION_WINDOW_MS,
  ));
  const stableIntervalMs = Math.max(1, finiteNonNegative(recoveryStableMs, DEFAULT_RECOVERY_STABLE_MS));
  const retryDelayMs = Math.max(1, finiteNonNegative(retryAfterMs, DEFAULT_RETRY_AFTER_MS));
  const owners = new Map();
  const transitionHistory = [];
  const deferralHistory = [];
  let sequence = 0;
  let recoveryTimer = null;
  let pressure = {
    state: LAUNCH_PRESSURE_STATES.HEALTHY,
    enteredAtMs: now(),
    stableSinceMs: null,
    reason: 'initial',
    observedMs: 0,
    source: 'current-delay',
  };

  const readCapacity = () => {
    try {
      return compactCapacitySnapshot(getCapacitySnapshot() || {});
    } catch (error) {
      log(`[launch-pressure] capacity snapshot failed: ${error?.message || error}`);
      return compactCapacitySnapshot();
    }
  };

  const clearRecoveryTimer = () => {
    if (recoveryTimer === null) return;
    clearTimer(recoveryTimer);
    recoveryTimer = null;
  };

  const ownerRows = () => [...owners.values()].map(owner => ({
    leaseId: owner.leaseId,
    project: owner.project,
    queueRowId: owner.queueRowId,
    source: owner.source,
    stage: owner.stage,
    admittedAtMs: owner.admittedAtMs,
    stageStartedAtMs: owner.stageStartedAtMs,
    pressureContinuation: 'already-admitted',
  }));

  const pressureSnapshot = () => ({
    ...pressure,
    entryThresholdMs: entryMs,
    exitThresholdMs: exitMs,
    observationWindowMs,
    minimumStableIntervalMs: stableIntervalMs,
    retryAfterMs: retryDelayMs,
    transitions: transitionHistory.map(row => ({ ...row })),
    recentDeferrals: deferralHistory.map(row => ({ ...row })),
  });

  function transition(nextState, reason, observation, transitionAtMs) {
    if (pressure.state === nextState) return false;
    const previousState = pressure.state;
    pressure = {
      state: nextState,
      enteredAtMs: transitionAtMs,
      stableSinceMs: nextState === LAUNCH_PRESSURE_STATES.RECOVERING ? transitionAtMs : null,
      reason,
      observedMs: observation.durationMs,
      source: observation.source,
    };
    const event = {
      from: previousState,
      to: nextState,
      atMs: transitionAtMs,
      reason,
      observedMs: observation.durationMs,
      source: observation.source,
    };
    transitionHistory.push(event);
    if (transitionHistory.length > MAX_PRESSURE_HISTORY) transitionHistory.shift();
    log(`[launch-pressure] state=${previousState}->${nextState} reason=${reason} observed_ms=${observation.durationMs} source=${observation.source}`);
    try {
      onStateChange({ ...event, pressure: pressureSnapshot() });
    } catch (error) {
      log(`[launch-pressure] state listener failed: ${error?.message || error}`);
    }
    return true;
  }

  function scheduleRefresh(delayMs) {
    if (recoveryTimer !== null) return;
    recoveryTimer = setTimer(() => {
      recoveryTimer = null;
      refresh();
    }, Math.max(1, delayMs));
    recoveryTimer?.unref?.();
  }

  function refresh() {
    const observedAtMs = now();
    const capacity = readCapacity();
    const eventLoopObservation = observeEventLoopPressure(capacity, observedAtMs, observationWindowMs);
    const memoryLevel = capacity.memoryGuard?.level || 'ok';
    const memoryPressure = memoryLevel === 'elevated' || memoryLevel === 'critical';
    const observation = memoryPressure
      ? { source: `memory-${memoryLevel}`, durationMs: eventLoopObservation.durationMs, atMs: observedAtMs }
      : eventLoopObservation;
    const aboveEntry = eventLoopObservation.durationMs > entryMs || memoryPressure;
    const atOrBelowExit = eventLoopObservation.durationMs <= exitMs && !memoryPressure;

    if (pressure.state === LAUNCH_PRESSURE_STATES.HEALTHY && aboveEntry) {
      transition(LAUNCH_PRESSURE_STATES.DEGRADED, `${observation.source}-above-entry`, observation, observedAtMs);
    } else if (pressure.state === LAUNCH_PRESSURE_STATES.DEGRADED && !aboveEntry) {
      transition(LAUNCH_PRESSURE_STATES.RECOVERING, `${observation.source}-below-entry`, observation, observedAtMs);
    } else if (pressure.state === LAUNCH_PRESSURE_STATES.RECOVERING) {
      if (aboveEntry) {
        transition(LAUNCH_PRESSURE_STATES.DEGRADED, `${observation.source}-reentered`, observation, observedAtMs);
      } else if (!atOrBelowExit) {
        pressure = {
          ...pressure,
          stableSinceMs: null,
          reason: `${observation.source}-above-exit`,
          observedMs: observation.durationMs,
          source: observation.source,
        };
      } else {
        const stableSinceMs = pressure.stableSinceMs ?? observedAtMs;
        pressure = {
          ...pressure,
          stableSinceMs,
          reason: `${observation.source}-stable`,
          observedMs: observation.durationMs,
          source: observation.source,
        };
        if (observedAtMs - stableSinceMs >= stableIntervalMs) {
          transition(
            LAUNCH_PRESSURE_STATES.HEALTHY,
            `${observation.source}-stable-for-${stableIntervalMs}ms`,
            observation,
            observedAtMs,
          );
        }
      }
    }

    clearRecoveryTimer();
    if (pressure.state === LAUNCH_PRESSURE_STATES.DEGRADED) {
      scheduleRefresh(Math.min(observationWindowMs, retryDelayMs));
    } else if (pressure.state === LAUNCH_PRESSURE_STATES.RECOVERING) {
      const stableRemainingMs = pressure.stableSinceMs === null
        ? retryDelayMs
        : Math.max(1, stableIntervalMs - (observedAtMs - pressure.stableSinceMs));
      scheduleRefresh(Math.min(retryDelayMs, stableRemainingMs));
    }
    return { capacity, observation, pressure: pressureSnapshot() };
  }

  function snapshot() {
    const capacity = readCapacity();
    const activeOwners = ownerRows();
    return {
      // 1.4: this controller observes and reports; it does not refuse launches.
      monitoringOnly: true,
      boundedPressureDeferral: false,
      limit: null,
      configuredLimit: null,
      activeOwnerCount: activeOwners.length,
      inFlightProvisioningCount: activeOwners.filter(owner => (
        /preflight|worktree|dependenc|prompt_preparation|session_bootstrap|process_spawn/i.test(owner.stage)
      )).length,
      activeOwners,
      capacity,
      pressure: pressureSnapshot(),
    };
  }

  function recordDeferral(input, admission) {
    deferralHistory.push({
      atMs: now(),
      project: input.project ? String(input.project) : null,
      queueRowId: Number.isSafeInteger(Number(input.queueRowId)) ? Number(input.queueRowId) : null,
      source: String(input.source || 'unknown'),
      pressureState: admission.pressure.state,
      reason: admission.pressure.reason,
    });
    if (deferralHistory.length > MAX_PRESSURE_HISTORY) deferralHistory.shift();
  }

  function tryAcquire({ project = null, queueRowId = null, source = 'unknown' } = {}) {
    const input = { project, queueRowId, source };
    const admission = refresh();
    // Constitution 1.4: LAUNCHES ARE UNGATEABLE. "No node-global capacity gate
    // may refuse a launch; cross-project independence is absolute."
    //
    // 2026-08-29, live: this refusal blocked all nineteen queued prompts across
    // six unrelated projects at once, on an event-loop reading of ~270ms. The
    // wait had no seconds-scale exit either -- the state flapped
    // recovering->degraded every few seconds while nothing drained, so the
    // pressure it was waiting on could never clear. That is the third run of
    // the same churn cycle: #6728 added these gates and starved cadenze
    // overnight, #6781 removed them ("Make launches project-independent"), and
    // #6801 restored them (+235 lines).
    //
    // The pressure state machine is KEPT: measuring and logging is observation,
    // which 1.4 permits and the record asks for. Only the refusal is removed --
    // the same disposition #6781 made. A deferral is still recorded so the
    // telemetry shows what the old gate WOULD have blocked.
    if (admission.pressure.state !== LAUNCH_PRESSURE_STATES.HEALTHY) {
      recordDeferral(input, admission);
    }

    const leaseId = `launch-admission-${process.pid}-${++sequence}`;
    const admittedAtMs = now();
    const owner = {
      leaseId,
      project: project ? String(project) : null,
      queueRowId: Number.isSafeInteger(Number(queueRowId)) ? Number(queueRowId) : null,
      source: String(source || 'unknown'),
      stage: 'preflight',
      admittedAtMs,
      stageStartedAtMs: admittedAtMs,
    };
    owners.set(leaseId, owner);
    let released = false;

    const lease = Object.freeze({
      leaseId,
      get released() { return released; },
      recheck(stage = owner.stage) {
        if (released || owners.get(leaseId) !== owner) {
          throw new LaunchAdmissionError('lease-lost', { leaseId, stage });
        }
        owner.stage = String(stage || 'unknown');
        owner.stageStartedAtMs = now();
        const current = refresh();
        return {
          allowed: true,
          continuation: 'already-admitted',
          stage: owner.stage,
          capacity: current.capacity,
          pressure: current.pressure,
        };
      },
      updateOwner({ project: nextProject, queueRowId: nextRowId } = {}) {
        if (released || owners.get(leaseId) !== owner) return false;
        if (nextProject) owner.project = String(nextProject);
        if (Number.isSafeInteger(Number(nextRowId))) owner.queueRowId = Number(nextRowId);
        return true;
      },
      release(reason = 'complete') {
        if (released) return false;
        released = true;
        if (owners.get(leaseId) === owner) owners.delete(leaseId);
        log(`[launch-admission] released lease=${leaseId} project=${owner.project || 'unknown'} row=${owner.queueRowId || 'pending'} stage=${owner.stage} reason=${String(reason || 'complete')}`);
        return true;
      },
    });
    return { granted: true, lease, snapshot: snapshot() };
  }

  function reset() {
    clearRecoveryTimer();
    owners.clear();
    transitionHistory.length = 0;
    deferralHistory.length = 0;
    sequence = 0;
    pressure = {
      state: LAUNCH_PRESSURE_STATES.HEALTHY,
      enteredAtMs: now(),
      stableSinceMs: null,
      reason: 'reset',
      observedMs: 0,
      source: 'current-delay',
    };
  }

  return Object.freeze({ tryAcquire, snapshot, refresh, reset });
}

let defaultController = createLaunchAdmissionController();

export function configureLaunchAdmissionController(options = {}) {
  if (defaultController.snapshot().activeOwnerCount > 0) {
    throw new LaunchAdmissionError('controller-reconfigure-with-active-owner');
  }
  defaultController.reset();
  defaultController = createLaunchAdmissionController(options);
  return defaultController;
}

export function acquireLaunchAdmission(input = {}) {
  return defaultController.tryAcquire(input);
}

export function launchAdmissionSnapshot() {
  return defaultController.snapshot();
}

export function refreshLaunchAdmissionPressure() {
  return defaultController.refresh();
}

export function resetLaunchAdmissionControllerForTests() {
  defaultController.reset();
  defaultController = createLaunchAdmissionController();
}

export const LAUNCH_ADMISSION_DEFAULTS = Object.freeze({
  monitoringOnly: true,
  boundedPressureDeferral: false,
  eventLoopEntryMs: DEFAULT_EVENT_LOOP_ENTRY_MS,
  eventLoopExitMs: DEFAULT_EVENT_LOOP_EXIT_MS,
  pressureObservationWindowMs: DEFAULT_PRESSURE_OBSERVATION_WINDOW_MS,
  recoveryStableMs: DEFAULT_RECOVERY_STABLE_MS,
  retryAfterMs: DEFAULT_RETRY_AFTER_MS,
});
