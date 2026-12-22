import { createEventLoopHoldProbe } from './launch-stage-deadline.js';

export const DEFAULT_PROJECT_QUEUE_INTERVAL_MS = 30_000;
export const DEFAULT_PROJECT_LAUNCH_DEADLINE_MS = 180_000;
export const DEFAULT_PROJECT_TICK_HEARTBEAT_MS = 1_000;
// 2026-09-10 q11998 observed ~35 minutes between a retry deadline and the
// next dispatch. A one-second allowance is the measured operator contract for
// the deadline timer; the normal queue poll remains at its configured cadence.
export const PROJECT_RETRY_WAKE_TOLERANCE_MS = 1_000;

export const PROJECT_LAUNCH_RETRY_CONTRACT = Object.freeze({
  deadlineMs: DEFAULT_PROJECT_LAUNCH_DEADLINE_MS,
  covers: Object.freeze(['worktree_provisioning', 'process_registration']),
  retryStatus: 'retrying',
  baseBackoffMs: 2_000,
  maxBackoffMs: 30_000,
  maxAttempts: 3,
});

const QUEUE_COUNTER_KEYS = Object.freeze([
  'pending',
  'retrying',
  'launching',
  'running',
]);

const PENDING_QUEUE_STATUSES = new Set([
  'pending',
  'queued',
  'pending_approval',
  'pending_review',
  'pending_confirmation',
  'waiting',
  'suspended',
]);

export function countProjectQueueStates(rows = []) {
  const counts = { pending: 0, retrying: 0, launching: 0, running: 0 };
  for (const row of rows || []) {
    const status = String(row?.status || '').trim().toLowerCase();
    const amount = Math.max(0, Number(row?.count ?? row?.total) || 1);
    if (PENDING_QUEUE_STATUSES.has(status)) counts.pending += amount;
    else if (status === 'retrying') counts.retrying += amount;
    else if (status === 'launching') counts.launching += amount;
    else if (['running', 'awaiting_input', 'needs_input', 'finalizing'].includes(status)) counts.running += amount;
  }
  return Object.freeze(counts);
}

function normalizedPositiveMs(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function normalizeProjectList(projects) {
  const values = Array.isArray(projects)
    ? projects
    : Object.keys(projects || {});
  return [...new Set(values.map(value => String(value || '').trim()).filter(Boolean))];
}

function normalizeCounters(counters = {}) {
  return Object.freeze(Object.fromEntries(QUEUE_COUNTER_KEYS.map((key) => [
    key,
    Math.max(0, Number(counters?.[key]) || 0),
  ])));
}

export function projectQueueMaterialSnapshot(snapshot = {}) {
  return Object.freeze({
    counts: normalizeCounters(snapshot.counts),
    currentLaunchPhase: String(snapshot.currentLaunchPhase || 'idle'),
    activeLaunchCount: Math.max(0, Number(snapshot.activeLaunchCount) || 0),
    reconcilingLaunchCount: Math.max(0, Number(snapshot.reconcilingLaunchCount) || 0),
    retryBackoffCount: Math.max(0, Number(snapshot.retryBackoffCount) || 0),
    nextRetryAt: snapshot.nextRetryAt == null ? null : String(snapshot.nextRetryAt),
    lastFailure: snapshot.lastFailure == null ? null : String(snapshot.lastFailure),
  });
}

function sameMaterialSnapshot(left, right) {
  if (!left || !right) return false;
  if (left.currentLaunchPhase !== right.currentLaunchPhase) return false;
  if (left.activeLaunchCount !== right.activeLaunchCount) return false;
  if (left.reconcilingLaunchCount !== right.reconcilingLaunchCount) return false;
  if (left.retryBackoffCount !== right.retryBackoffCount) return false;
  if (left.nextRetryAt !== right.nextRetryAt) return false;
  if (left.lastFailure !== right.lastFailure) return false;
  return QUEUE_COUNTER_KEYS.every(key => left.counts[key] === right.counts[key]);
}

function errorMessage(error) {
  return String(error?.message || error || 'Unknown project queue scheduler failure.');
}

function normalizeRetryAt(value) {
  const candidate = value && typeof value === 'object'
    ? (value.nextRetryAt ?? value.next_recheck_at)
    : value;
  if (candidate == null || candidate === '') return null;
  const parsed = Date.parse(String(candidate));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function retryDelayMs(nextRetryAt, nowMs) {
  if (!nextRetryAt) return null;
  const parsed = Date.parse(nextRetryAt);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, parsed - Number(nowMs));
}

export class ProjectLaunchDeadlineError extends Error {
  constructor(project, rowId, deadlineMs, phase, measurement = {}) {
    const elapsedMs = Math.max(0, Number(measurement.elapsedMs) || deadlineMs);
    const eventLoopHoldMs = Math.max(0, Number(measurement.eventLoopHoldMs) || 0);
    super(`Project ${project} launch q${rowId} exceeded the ${deadlineMs}ms deadline during ${phase || 'pre-registration launch'}. Elapsed ${Math.round(elapsedMs)}ms; max observed event-loop delay ${eventLoopHoldMs}ms.`);
    this.name = 'ProjectLaunchDeadlineError';
    this.code = 'PROJECT_LAUNCH_DEADLINE';
    this.project = project;
    this.rowId = rowId;
    this.deadlineMs = deadlineMs;
    this.phase = phase || 'pre-registration launch';
    this.elapsedMs = elapsedMs;
    this.eventLoopHoldMs = eventLoopHoldMs;
  }
}

/**
 * Independent recursive schedulers for every configured project. A project's
 * unresolved tick occupies only that project's single-flight guard; it never
 * owns a global poll promise or another project's timer.
 */
export function createProjectQueueScheduler({
  getProjects,
  runProjectTick,
  readAuthoritativeCounts,
  readNextRetryAt = null,
  canDispatch = null,
  onSnapshot = null,
  onLaunchTimeout = null,
  // Called when a launch that outlived its deadline finally settles. This is
  // the only moment its capacity is released, so the owner uses it to complete
  // the settlement it could not complete at the deadline.
  onLaunchSettled = null,
  intervalMs = DEFAULT_PROJECT_QUEUE_INTERVAL_MS,
  launchDeadlineMs = DEFAULT_PROJECT_LAUNCH_DEADLINE_MS,
  heartbeatMs = DEFAULT_PROJECT_TICK_HEARTBEAT_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  now = () => Date.now(),
  createLaunchHoldProbe = createEventLoopHoldProbe,
  log = () => {},
} = {}) {
  if (typeof getProjects !== 'function') throw new TypeError('getProjects callback is required.');
  if (typeof runProjectTick !== 'function') throw new TypeError('runProjectTick callback is required.');
  if (typeof readAuthoritativeCounts !== 'function') throw new TypeError('readAuthoritativeCounts callback is required.');
  if (canDispatch != null && typeof canDispatch !== 'function') throw new TypeError('canDispatch must be a function when provided.');
  if (readNextRetryAt != null && typeof readNextRetryAt !== 'function') throw new TypeError('readNextRetryAt must be a function when provided.');

  const tickIntervalMs = normalizedPositiveMs(intervalMs, DEFAULT_PROJECT_QUEUE_INTERVAL_MS);
  const boundedLaunchDeadlineMs = normalizedPositiveMs(launchDeadlineMs, DEFAULT_PROJECT_LAUNCH_DEADLINE_MS);
  const tickHeartbeatMs = normalizedPositiveMs(heartbeatMs, DEFAULT_PROJECT_TICK_HEARTBEAT_MS);
  const states = new Map();
  let stopped = false;

  const ensureState = (project) => {
    const slug = String(project || '').trim();
    if (!states.has(slug)) {
      states.set(slug, {
        project: slug,
        timer: null,
        inFlight: null,
        rerunRequested: false,
        currentLaunchPhase: 'idle',
        blockedSince: null,
        lastSuccessfulPoll: null,
        lastFailure: null,
        activeLaunchCount: 0,
        // Launches whose deadline expired while their preparation was still
        // running. They remain inside activeLaunchCount; this is the visible
        // subset of it, so a stuck attempt is never an invisible hold.
        reconcilingLaunchCount: 0,
        retryBackoffCount: 0,
        nextRetryAt: null,
        retryWakeConsumedAt: null,
        counts: normalizeCounters(),
        pollCount: 0,
        lastEmittedMaterial: projectQueueMaterialSnapshot(),
      });
    }
    return states.get(slug);
  };

  const diagnosticsFor = (state) => Object.freeze({
    currentLaunchPhase: state.currentLaunchPhase,
    blockedDurationMs: state.blockedSince == null ? 0 : Math.max(0, now() - state.blockedSince),
    lastSuccessfulPoll: state.lastSuccessfulPoll,
    lastFailure: state.lastFailure,
    activeLaunchCount: state.activeLaunchCount,
    reconcilingLaunchCount: state.reconcilingLaunchCount,
    retryBackoffCount: state.retryBackoffCount,
    nextRetryAt: state.nextRetryAt,
    retryWakeToleranceMs: PROJECT_RETRY_WAKE_TOLERANCE_MS,
    pollCount: state.pollCount,
    counts: state.counts,
  });

  const publishSnapshot = async (state) => {
    try {
      state.counts = normalizeCounters(await readAuthoritativeCounts(state.project));
      state.retryBackoffCount = state.counts.retrying;
    } catch (error) {
      state.lastFailure = `counter refresh failed: ${errorMessage(error)}`;
    }
    if (readNextRetryAt) {
      try {
        state.nextRetryAt = normalizeRetryAt(await readNextRetryAt(state.project));
        if (state.nextRetryAt !== state.retryWakeConsumedAt) state.retryWakeConsumedAt = null;
      } catch (error) {
        state.lastFailure = `retry deadline refresh failed: ${errorMessage(error)}`;
      }
    }
    const snapshot = diagnosticsFor(state);
    const material = projectQueueMaterialSnapshot(snapshot);
    if (sameMaterialSnapshot(state.lastEmittedMaterial, material)) return snapshot;
    try {
      await onSnapshot?.(state.project, snapshot);
      state.lastEmittedMaterial = material;
    } catch (error) {
      log(`[project-queue] ${state.project}: snapshot publish failed: ${errorMessage(error)}`);
    }
    return snapshot;
  };

  const setPhase = (state, phase) => {
    state.currentLaunchPhase = String(phase || 'polling');
    if (state.currentLaunchPhase === 'idle') state.blockedSince = null;
    else if (state.blockedSince == null) state.blockedSince = now();
  };

  const launchWithDeadline = async (state, rowId, launch, { phase = 'pre-registration launch' } = {}) => {
    if (typeof launch !== 'function') throw new TypeError('launch callback is required.');
    const numericRowId = Number(rowId);
    state.activeLaunchCount += 1;
    let currentPhase = String(phase || 'pre-registration launch');
    const launchStartedAt = now();
    const holdProbe = createLaunchHoldProbe();
    const reportLaunchPhase = (nextPhase) => {
      currentPhase = String(nextPhase || currentPhase).slice(0, 220);
      setPhase(state, currentPhase);
    };
    reportLaunchPhase(currentPhase);
    await publishSnapshot(state);

    let deadlineTimer = null;
    let deadlineFired = false;
    let launchSettled = false;
    let reconciling = false;
    let occupancyReleased = false;
    const releaseOccupancy = () => {
      if (occupancyReleased) return false;
      occupancyReleased = true;
      state.activeLaunchCount = Math.max(0, state.activeLaunchCount - 1);
      if (reconciling) state.reconcilingLaunchCount = Math.max(0, state.reconcilingLaunchCount - 1);
      return true;
    };
    const launchPromise = Promise.resolve().then(() => launch({ setPhase: reportLaunchPhase }));
    // A timed-out launch may still unwind its OS/Git operation. Observe that
    // promise forever so detaching it from this project tick cannot create an
    // unhandled rejection.
    //
    // #7185: it must NOT reclaim scheduling capacity here either. The deadline
    // makes the attempt ineligible to win; it does not make the worktree,
    // dependency-pool and Git lanes it is still inside available to the next
    // prompt. Capacity is released in exactly one place — releaseOccupancy —
    // and only once this promise proves the preparation finished.
    const settlement = launchPromise.then(
      (value) => { launchSettled = true; return { ok: true, value }; },
      (error) => { launchSettled = true; return { ok: false, error }; },
    );
    void settlement.then(async (outcome) => {
      if (!reconciling) return;
      if (!outcome.ok) {
        log(`[project-queue] ${state.project}: detached q${numericRowId} launch settled with error: ${errorMessage(outcome.error)}`);
      }
      releaseOccupancy();
      try {
        await onLaunchSettled?.({
          project: state.project,
          rowId: numericRowId,
          phase: currentPhase,
          ok: outcome.ok === true,
          result: outcome.ok ? outcome.value : null,
          error: outcome.ok ? null : outcome.error,
          deadlineMs: boundedLaunchDeadlineMs,
        });
      } catch (error) {
        state.lastFailure = `detached launch settlement failed: ${errorMessage(error)}`;
      }
      await publishSnapshot(state);
    });

    const timeoutPromise = new Promise((resolve) => {
      deadlineTimer = setTimer(async () => {
        deadlineFired = true;
        const elapsedMs = Math.max(0, now() - launchStartedAt);
        const hold = typeof holdProbe?.stopDetailed === 'function'
          ? holdProbe.stopDetailed()
          : { eventLoopHoldMs: holdProbe?.stop?.() ?? 0 };
        const timeoutError = new ProjectLaunchDeadlineError(
          state.project,
          numericRowId,
          boundedLaunchDeadlineMs,
          currentPhase,
          {
            elapsedMs,
            eventLoopHoldMs: hold.eventLoopHoldMs,
          },
        );
        state.lastFailure = timeoutError.message;
        let release = null;
        try {
          release = await onLaunchTimeout?.({
            project: state.project,
            rowId: numericRowId,
            deadlineMs: boundedLaunchDeadlineMs,
            phase: currentPhase,
            error: timeoutError,
          });
        } catch (error) {
          state.lastFailure = `${timeoutError.message} Claim release failed: ${errorMessage(error)}`;
          release = { released: false, error: errorMessage(error) };
        }
        await publishSnapshot(state);
        resolve({
          launched: false,
          reason: 'launch_timeout',
          timedOut: true,
          release,
          error: timeoutError,
        });
      }, boundedLaunchDeadlineMs);
      deadlineTimer?.unref?.();
    });

    try {
      const result = await Promise.race([launchPromise, timeoutPromise]);
      return result;
    } finally {
      if (deadlineTimer != null && !deadlineFired) clearTimer(deadlineTimer);
      if (!deadlineFired) {
        if (typeof holdProbe?.stopDetailed === 'function') holdProbe.stopDetailed();
        else holdProbe?.stop?.();
      }
      if (launchSettled) {
        releaseOccupancy();
      } else {
        // The tick is done waiting, the launch is not done working. Keep its
        // capacity and make the hold countable rather than losing track of it.
        reconciling = true;
        state.reconcilingLaunchCount += 1;
        log(`[project-queue] ${state.project}: q${numericRowId} preparation outlived its ${boundedLaunchDeadlineMs}ms deadline; capacity retained until it settles`);
      }
      setPhase(state, 'polling');
      await publishSnapshot(state);
    }
  };

  const schedule = (project, delayMs = tickIntervalMs, reason = 'scheduled') => {
    if (stopped) return;
    const state = ensureState(project);
    if (state.inFlight) {
      state.rerunRequested = true;
      return;
    }
    if (state.timer != null) clearTimer(state.timer);
    state.timer = setTimer(() => {
      state.timer = null;
      void tick(state.project, reason);
    }, Math.max(0, Number(delayMs) || 0));
    state.timer?.unref?.();
  };

  const nextProjectScheduleDelay = (state, fallbackMs) => {
    const retryDelay = retryDelayMs(state.nextRetryAt, now());
    if (retryDelay == null) return fallbackMs;
    if (retryDelay > 0) return Math.min(fallbackMs, retryDelay);
    // A due retry may still be blocked by a held slot or an admission gate.
    // Give it one immediate deadline wake, then return to the normal cadence
    // until a state change (such as detached settlement) explicitly wakes it.
    if (state.retryWakeConsumedAt !== state.nextRetryAt) {
      state.retryWakeConsumedAt = state.nextRetryAt;
      return 0;
    }
    return fallbackMs;
  };

  function tick(project, reason = 'manual') {
    const state = ensureState(project);
    if (state.inFlight) {
      state.rerunRequested = true;
      return state.inFlight;
    }
    if (state.timer != null) {
      clearTimer(state.timer);
      state.timer = null;
    }

    state.pollCount += 1;
    setPhase(state, `polling:${reason}`);
    let heartbeatTimer = null;
    let settled = false;
    const scheduleHeartbeat = () => {
      if (stopped || settled) return;
      heartbeatTimer = setTimer(async () => {
        await publishSnapshot(state);
        scheduleHeartbeat();
      }, tickHeartbeatMs);
      heartbeatTimer?.unref?.();
    };
    scheduleHeartbeat();

    const operation = Promise.resolve()
      .then(() => publishSnapshot(state))
      .then(() => {
        const runTick = () => runProjectTick(state.project, {
          setPhase: (phase) => setPhase(state, phase),
          launch: (rowId, launch, options) => launchWithDeadline(state, rowId, launch, options),
          refresh: () => publishSnapshot(state),
          diagnostics: () => diagnosticsFor(state),
        });
        if (!canDispatch) return runTick();
        return Promise.resolve(canDispatch(state.project)).then((decision) => {
          if (decision === true || decision?.allowed === true) return runTick();
          const gateReason = String(decision?.reason || 'dispatch_gate');
          setPhase(state, `dispatch-paused:${gateReason}`);
          return { skipped: gateReason, dispatchPaused: true };
        });
      })
      .then(async (result) => {
        state.lastFailure = null;
        state.lastSuccessfulPoll = now();
        return result;
      })
      .catch((error) => {
        state.lastFailure = errorMessage(error);
        log(`[project-queue] ${state.project}: tick failed: ${state.lastFailure}`);
        return { ok: false, error: state.lastFailure };
      })
      .finally(async () => {
        settled = true;
        if (heartbeatTimer != null) clearTimer(heartbeatTimer);
        setPhase(state, 'idle');
        await publishSnapshot(state);
        state.inFlight = null;
        const rerun = state.rerunRequested;
        state.rerunRequested = false;
        const fallbackDelay = rerun ? 0 : tickIntervalMs;
        const delay = rerun ? fallbackDelay : nextProjectScheduleDelay(state, fallbackDelay);
        schedule(state.project, delay, rerun ? 'coalesced' : (delay < tickIntervalMs ? 'retry-deadline' : 'scheduled'));
      });
    state.inFlight = operation;
    return operation;
  }

  const tickAll = (reason = 'manual') => {
    const projects = normalizeProjectList(getProjects());
    for (const project of projects) schedule(project, 0, reason);
    return projects;
  };

  const start = () => {
    stopped = false;
    return tickAll('startup');
  };

  const stop = () => {
    stopped = true;
    for (const state of states.values()) {
      if (state.timer != null) clearTimer(state.timer);
      state.timer = null;
    }
  };

  const diagnostics = () => Object.freeze(Object.fromEntries(
    [...states.entries()].map(([project, state]) => [project, diagnosticsFor(state)]),
  ));

  return Object.freeze({
    start,
    stop,
    tick,
    tickAll,
    diagnostics,
    launchDeadlineMs: boundedLaunchDeadlineMs,
    intervalMs: tickIntervalMs,
  });
}
