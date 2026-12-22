import { PRESSURE_RESPONSIVENESS_BUDGETS } from './pressure-monitor.js';

const MAX_HISTORY = 64;
const MAX_SEEN_SAMPLES = 128;
const FOREGROUND_LANES = new Set(['foreground', 'interactive', 'queued-launch']);

export const BACKGROUND_WORK_PRESSURE_STATES = Object.freeze({
  OPEN: 'open',
  DEFERRING: 'deferring',
  RECOVERING: 'recovering',
});

export const BACKGROUND_WORK_GOVERNOR_DEFAULTS = Object.freeze({
  entrySamples: 2,
  recoverySamples: 3,
  maxDeferralMs: 30_000,
  maxDeferrals: 120,
  maxPendingPerProject: 64,
});

function finiteNonNegative(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : fallback;
}

function positiveInteger(value, fallback) {
  const numeric = Math.floor(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function normalizeIdentity(input = {}) {
  const lane = String(input.lane || 'background').trim().toLowerCase() || 'background';
  const project = String(input.project || 'system').trim() || 'system';
  const kind = String(input.kind || input.taskType || 'background').trim() || 'background';
  const rawWorkId = String(
    input.workId ?? input.key ?? input.queueRowId ?? input.promptNumber ?? '',
  ).trim();
  if (!rawWorkId && !FOREGROUND_LANES.has(lane)) {
    throw new TypeError('background work requires a stable workId');
  }
  const workId = rawWorkId || 'immediate';
  return {
    lane,
    project,
    kind,
    workId,
    key: `${project}\u0000${kind}\u0000${workId}`,
  };
}

function pressureObservation(snapshot = {}) {
  const responsiveness = snapshot.responsiveness || {};
  const eventLoop = snapshot.components?.eventLoop || snapshot.eventLoop || {};
  const averageMs = finiteNonNegative(responsiveness.averageMs ?? eventLoop.averageMs);
  const maxMs = finiteNonNegative(responsiveness.maxMs ?? eventLoop.maxMs);
  const averageBudgetMs = finiteNonNegative(
    responsiveness.averageBudgetMs ?? eventLoop.averageBudgetMs,
    PRESSURE_RESPONSIVENESS_BUDGETS.averageMs,
  ) || PRESSURE_RESPONSIVENESS_BUDGETS.averageMs;
  const maxBudgetMs = finiteNonNegative(
    responsiveness.maxBudgetMs ?? eventLoop.maxBudgetMs,
    PRESSURE_RESPONSIVENESS_BUDGETS.maxMs,
  ) || PRESSURE_RESPONSIVENESS_BUDGETS.maxMs;
  const explicitStatus = String(responsiveness.status || eventLoop.status || '').toLowerCase();
  const thresholdBreach = averageMs > averageBudgetMs || maxMs > maxBudgetMs;
  const breached = explicitStatus === 'breached' || explicitStatus === 'critical' || thresholdBreach;
  const status = explicitStatus === 'critical'
    ? 'critical'
    : (breached ? 'breached' : 'within-budget');
  const reason = averageMs > averageBudgetMs && maxMs > maxBudgetMs
    ? 'average-and-max-event-loop-budget'
    : averageMs > averageBudgetMs
      ? 'average-event-loop-budget'
      : maxMs > maxBudgetMs
        ? 'max-event-loop-budget'
        : status === 'critical'
          ? 'reported-critical-responsiveness'
          : status === 'breached'
            ? 'reported-responsiveness-breach'
            : 'within-responsiveness-budget';
  return {
    status,
    breached,
    reason,
    averageMs,
    maxMs,
    averageBudgetMs,
    maxBudgetMs,
    sampledAt: snapshot.sampledAt || null,
  };
}

/**
 * Admission governor for optional background work only.
 *
 * Foreground interactions and accepted queue launches always pass. Background
 * callers wake on the next pressure sample or the returned deadline. Deferral is scoped to
 * a stable project/work identity, so one noisy project cannot reset another
 * project's wait. The age/count ceiling applies even while responsiveness is
 * critical: callers must execute the escaped work incrementally, not turn a
 * deferred backlog into one synchronous recovery burst.
 */
export function createBackgroundWorkPressureGovernor({
  getPressureSnapshot = () => ({}),
  entrySamples = BACKGROUND_WORK_GOVERNOR_DEFAULTS.entrySamples,
  recoverySamples = BACKGROUND_WORK_GOVERNOR_DEFAULTS.recoverySamples,
  maxDeferralMs = BACKGROUND_WORK_GOVERNOR_DEFAULTS.maxDeferralMs,
  maxDeferrals = BACKGROUND_WORK_GOVERNOR_DEFAULTS.maxDeferrals,
  maxPendingPerProject = BACKGROUND_WORK_GOVERNOR_DEFAULTS.maxPendingPerProject,
  now = Date.now,
  log = () => {},
  onStateChange = () => {},
} = {}) {
  const requiredEntrySamples = positiveInteger(
    entrySamples,
    BACKGROUND_WORK_GOVERNOR_DEFAULTS.entrySamples,
  );
  const requiredRecoverySamples = positiveInteger(
    recoverySamples,
    BACKGROUND_WORK_GOVERNOR_DEFAULTS.recoverySamples,
  );
  const boundedMaxDeferralMs = finiteNonNegative(
    maxDeferralMs,
    BACKGROUND_WORK_GOVERNOR_DEFAULTS.maxDeferralMs,
  );
  const boundedMaxDeferrals = positiveInteger(
    maxDeferrals,
    BACKGROUND_WORK_GOVERNOR_DEFAULTS.maxDeferrals,
  );
  const boundedPendingPerProject = positiveInteger(
    maxPendingPerProject,
    BACKGROUND_WORK_GOVERNOR_DEFAULTS.maxPendingPerProject,
  );
  const pending = new Map();
  const forcedThisSample = new Map();
  const transitions = [];
  const decisions = [];
  const seenSampleKeys = new Set();
  const seenSampleOrder = [];
  let anonymousSample = null;
  let state = BACKGROUND_WORK_PRESSURE_STATES.OPEN;
  let enteredAtMs = now();
  let consecutiveBreaches = 0;
  let consecutiveHealthy = 0;
  let sampleGeneration = 0;
  let lastObservation = pressureObservation();
  let counters = {
    observedSamples: 0,
    duplicateSamples: 0,
    foregroundPasses: 0,
    backgroundPasses: 0,
    deferred: 0,
    forcedByTime: 0,
    forcedByCount: 0,
    forcedByEscapeHatch: 0,
    forcedByProjectCap: 0,
    criticalEscapesSuppressed: 0,
    criticalOverflowSuppressed: 0,
    releasedOnRecovery: 0,
  };

  const remember = (rows, row) => {
    rows.push(row);
    if (rows.length > MAX_HISTORY) rows.shift();
  };

  const projectPendingCount = project => {
    let count = 0;
    for (const entry of pending.values()) {
      if (entry.project === project) count += 1;
    }
    return count;
  };

  const transition = (nextState, reason, observation) => {
    if (state === nextState) return false;
    const previousState = state;
    const atMs = now();
    state = nextState;
    enteredAtMs = atMs;
    const event = {
      from: previousState,
      to: nextState,
      atMs,
      reason,
      observation: { ...observation },
    };
    remember(transitions, event);
    log(`[background-pressure] state=${previousState}->${nextState} reason=${reason} average_ms=${observation.averageMs} max_ms=${observation.maxMs}`);
    try {
      onStateChange({ ...event });
    } catch (error) {
      log(`[background-pressure] state listener failed: ${error?.message || error}`);
    }
    return true;
  };

  const applyObservation = observation => {
    sampleGeneration += 1;
    // A force release is valid once for one observed pressure generation. A
    // genuinely new sample may open a new bounded window; duplicate callers
    // on the cached sample cannot force the same identity again.
    forcedThisSample.clear();
    counters.observedSamples += 1;
    lastObservation = observation;
    if (observation.breached) {
      consecutiveBreaches += 1;
      consecutiveHealthy = 0;
      if (state === BACKGROUND_WORK_PRESSURE_STATES.RECOVERING) {
        transition(BACKGROUND_WORK_PRESSURE_STATES.DEFERRING, 'responsiveness-breach-reentered', observation);
      } else if (state === BACKGROUND_WORK_PRESSURE_STATES.OPEN
          && consecutiveBreaches >= requiredEntrySamples) {
        transition(BACKGROUND_WORK_PRESSURE_STATES.DEFERRING, `responsiveness-breached-${consecutiveBreaches}-samples`, observation);
      }
      return;
    }

    consecutiveBreaches = 0;
    consecutiveHealthy += 1;
    if (state === BACKGROUND_WORK_PRESSURE_STATES.DEFERRING) {
      transition(BACKGROUND_WORK_PRESSURE_STATES.RECOVERING, 'responsiveness-recovery-started', observation);
    }
    if (state === BACKGROUND_WORK_PRESSURE_STATES.RECOVERING
        && consecutiveHealthy >= requiredRecoverySamples) {
      transition(BACKGROUND_WORK_PRESSURE_STATES.OPEN, `responsiveness-stable-${consecutiveHealthy}-samples`, observation);
      counters.releasedOnRecovery += pending.size;
      pending.clear();
      forcedThisSample.clear();
    }
  };

  const markSeen = key => {
    if (!key) return;
    seenSampleKeys.add(key);
    seenSampleOrder.push(key);
    while (seenSampleOrder.length > MAX_SEEN_SAMPLES) {
      seenSampleKeys.delete(seenSampleOrder.shift());
    }
  };

  function observePressure(pressureSnapshot = getPressureSnapshot() || {}) {
    const currentSampleKey = pressureSnapshot.sampledAt == null ? null : String(pressureSnapshot.sampledAt);
    if (currentSampleKey && seenSampleKeys.has(currentSampleKey)) {
      counters.duplicateSamples += 1;
      return { applied: 0, generation: sampleGeneration, state, observation: { ...lastObservation } };
    }
    if (!currentSampleKey && pressureSnapshot === anonymousSample) {
      counters.duplicateSamples += 1;
      return { applied: 0, generation: sampleGeneration, state, observation: { ...lastObservation } };
    }
    const rows = Array.isArray(pressureSnapshot.history)
      ? [...pressureSnapshot.history, pressureSnapshot]
      : [pressureSnapshot];
    let applied = 0;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const sampleKey = row.sampledAt == null ? null : String(row.sampledAt);
      if (sampleKey && seenSampleKeys.has(sampleKey)) {
        counters.duplicateSamples += 1;
        continue;
      }
      if (!sampleKey && row === anonymousSample) {
        counters.duplicateSamples += 1;
        continue;
      }
      if (sampleKey) markSeen(sampleKey);
      else anonymousSample = row;
      applyObservation(pressureObservation(row));
      applied += 1;
    }
    return { applied, generation: sampleGeneration, state, observation: { ...lastObservation } };
  }

  const decisionBase = (identity, observation) => ({
    project: identity.project,
    workId: identity.workId,
    kind: identity.kind,
    lane: identity.lane,
    pressureState: state,
    pressureReason: observation.reason,
    responsiveness: { ...observation },
  });

  const recordDecision = decision => {
    remember(decisions, { atMs: now(), ...decision });
    return decision;
  };

  function decide(input = {}) {
    const identity = normalizeIdentity(input);
    const observed = observePressure();
    const observation = observed.observation;
    const base = decisionBase(identity, observation);
    if (FOREGROUND_LANES.has(identity.lane)) {
      pending.delete(identity.key);
      forcedThisSample.delete(identity.key);
      counters.foregroundPasses += 1;
      return recordDecision({
        ...base,
        run: true,
        deferred: false,
        forced: false,
        reason: `${identity.lane}-never-deferred`,
        waitedMs: 0,
        deferralCount: 0,
        retryAfterMs: 0,
      });
    }

    if (input.escapeHatch === true) {
      const prior = pending.get(identity.key);
      pending.delete(identity.key);
      forcedThisSample.delete(identity.key);
      counters.forcedByEscapeHatch += 1;
      return recordDecision({
        ...base,
        run: true,
        deferred: false,
        forced: true,
        reason: 'explicit-escape-hatch',
        waitedMs: prior ? Math.max(0, now() - prior.firstDeferredAtMs) : 0,
        deferralCount: prior?.deferralCount || 0,
        retryAfterMs: 0,
      });
    }

    if (state === BACKGROUND_WORK_PRESSURE_STATES.OPEN) {
      pending.delete(identity.key);
      forcedThisSample.delete(identity.key);
      counters.backgroundPasses += 1;
      return recordDecision({
        ...base,
        run: true,
        deferred: false,
        forced: false,
        reason: 'responsive',
        waitedMs: 0,
        deferralCount: 0,
        retryAfterMs: 0,
      });
    }

    const currentMs = now();
    const alreadyForced = forcedThisSample.get(identity.key);
    if (alreadyForced?.generation === observed.generation) {
      return {
        ...base,
        run: false,
        deferred: true,
        forced: false,
        coalesced: true,
        waitForPressureSample: true,
        reason: 'awaiting-next-pressure-sample',
        waitedMs: Math.max(0, currentMs - alreadyForced.firstDeferredAtMs),
        remainingMs: 0,
        deferralCount: alreadyForced.deferralCount,
        retryAtMs: null,
        retryAfterMs: null,
      };
    }
    let entry = pending.get(identity.key);
    if (!entry && projectPendingCount(identity.project) >= boundedPendingPerProject) {
      counters.forcedByProjectCap += 1;
      return recordDecision({
        ...base,
        run: true,
        deferred: false,
        forced: true,
        reason: 'project-pending-cap-escape',
        waitedMs: 0,
        deferralCount: 0,
        retryAfterMs: 0,
      });
    }
    if (!entry) {
      entry = {
        ...identity,
        firstDeferredAtMs: currentMs,
        lastDeferredAtMs: currentMs,
        deferralCount: 0,
        lastDeferredSampleGeneration: 0,
        pressureReason: observation.reason,
      };
      pending.set(identity.key, entry);
    }
    const waitedMs = Math.max(0, currentMs - entry.firstDeferredAtMs);
    const remainingMs = Math.max(0, boundedMaxDeferralMs - waitedMs);
    const deferredDecision = ({ coalesced = false, waitForPressureSample = false } = {}) => ({
      ...base,
      run: false,
      deferred: true,
      forced: false,
      coalesced,
      waitForPressureSample,
      reason: state === BACKGROUND_WORK_PRESSURE_STATES.RECOVERING
        ? 'responsiveness-recovering'
        : 'responsiveness-pressure',
      waitedMs,
      remainingMs,
      deferralCount: entry.deferralCount,
      retryAtMs: waitForPressureSample ? null : entry.firstDeferredAtMs + boundedMaxDeferralMs,
      retryAfterMs: waitForPressureSample ? null : Math.max(1, remainingMs || 1),
    });
    if (waitedMs >= boundedMaxDeferralMs) {
      pending.delete(identity.key);
      forcedThisSample.set(identity.key, { ...entry, generation: observed.generation });
      counters.forcedByTime += 1;
      log(`[background-pressure] force-run project=${identity.project} kind=${identity.kind} work=${identity.workId} reason=max-deferral waited_ms=${waitedMs} deferrals=${entry.deferralCount}`);
      return recordDecision({
        ...base,
        run: true,
        deferred: false,
        forced: true,
        reason: 'max-deferral-expired',
        waitedMs,
        deferralCount: entry.deferralCount,
        retryAfterMs: 0,
      });
    }
    if (entry.lastDeferredSampleGeneration === observed.generation) {
      return deferredDecision({ coalesced: true });
    }
    if (entry.deferralCount >= boundedMaxDeferrals) {
      pending.delete(identity.key);
      forcedThisSample.set(identity.key, { ...entry, generation: observed.generation });
      counters.forcedByCount += 1;
      log(`[background-pressure] force-run project=${identity.project} kind=${identity.kind} work=${identity.workId} reason=max-deferrals waited_ms=${waitedMs} deferrals=${entry.deferralCount}`);
      return recordDecision({
        ...base,
        run: true,
        deferred: false,
        forced: true,
        reason: 'max-deferral-count-reached',
        waitedMs,
        deferralCount: entry.deferralCount,
        retryAfterMs: 0,
      });
    }

    entry.deferralCount += 1;
    entry.lastDeferredSampleGeneration = observed.generation;
    entry.lastDeferredAtMs = currentMs;
    entry.pressureReason = observation.reason;
    counters.deferred += 1;
    return recordDecision(deferredDecision());
  }

  async function run(task, input = {}) {
    if (typeof task !== 'function') throw new TypeError('background work task must be a function');
    const decision = decide(input);
    if (!decision.run) return { executed: false, decision };
    return { executed: true, decision, value: await task(decision) };
  }

  function forget(input = {}) {
    const identity = normalizeIdentity(input);
    return pending.delete(identity.key) || forcedThisSample.delete(identity.key);
  }

  function snapshot() {
    const currentMs = now();
    const pendingRows = [...pending.values()].map(entry => ({
      project: entry.project,
      workId: entry.workId,
      kind: entry.kind,
      firstDeferredAtMs: entry.firstDeferredAtMs,
      lastDeferredAtMs: entry.lastDeferredAtMs,
      waitedMs: Math.max(0, currentMs - entry.firstDeferredAtMs),
      remainingMs: Math.max(0, boundedMaxDeferralMs - (currentMs - entry.firstDeferredAtMs)),
      deferralCount: entry.deferralCount,
      awaitingPressureSample: false,
      pressureReason: entry.pressureReason,
    }));
    const pendingByProject = {};
    for (const entry of pendingRows) {
      pendingByProject[entry.project] = (pendingByProject[entry.project] || 0) + 1;
    }
    return {
      state,
      enteredAtMs,
      consecutiveBreaches,
      consecutiveHealthy,
      lastObservation: { ...lastObservation },
      fairnessScope: 'project-work-item',
      pendingCount: pendingRows.length,
      awaitingPressureSampleCount: forcedThisSample.size,
      pendingByProject,
      pending: pendingRows,
      limits: {
        entrySamples: requiredEntrySamples,
        recoverySamples: requiredRecoverySamples,
        maxDeferralMs: boundedMaxDeferralMs,
        maxDeferrals: boundedMaxDeferrals,
        maxPendingPerProject: boundedPendingPerProject,
      },
      counters: { ...counters },
      transitions: transitions.map(row => ({ ...row })),
      recentDecisions: decisions.map(row => ({ ...row })),
    };
  }

  function reset() {
    pending.clear();
    forcedThisSample.clear();
    transitions.length = 0;
    decisions.length = 0;
    seenSampleKeys.clear();
    seenSampleOrder.length = 0;
    anonymousSample = null;
    state = BACKGROUND_WORK_PRESSURE_STATES.OPEN;
    enteredAtMs = now();
    consecutiveBreaches = 0;
    consecutiveHealthy = 0;
    lastObservation = pressureObservation();
    counters = Object.fromEntries(Object.keys(counters).map(key => [key, 0]));
  }

  return Object.freeze({ decide, forget, observePressure, reset, run, snapshot });
}
