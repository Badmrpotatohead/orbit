const DEFAULT_SPAWN_TIMEOUT_MS = 2 * 60_000;
const DEFAULT_SKIP_LOG_INTERVAL_MS = 30_000;
const DEFAULT_INVARIANT_AFTER_MS = 3 * 60_000;

export class QueueWatchdogSpawnTimeoutError extends Error {
  constructor(slug, source, timeoutMs) {
    super(`${source} spawn for ${slug} did not settle within ${timeoutMs}ms`);
    this.name = 'QueueWatchdogSpawnTimeoutError';
    this.code = 'QUEUE_WATCHDOG_SPAWN_TIMEOUT';
    this.slug = slug;
    this.source = source;
    this.timeoutMs = timeoutMs;
  }
}

function boundedPositive(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function normalizedQueueState(value) {
  return {
    pendingCount: Math.max(0, Number(value?.pendingCount) || 0),
    freeSlots: Math.max(0, Number(value?.freeSlots) || 0),
  };
}

function normalizedLiveness(value) {
  return {
    liveProcess: value?.liveProcess === true,
    activeRow: value?.activeRow === true,
  };
}

function iterableValues(value) {
  if (value instanceof Map) return value.values();
  if (value && typeof value[Symbol.iterator] === 'function') return value;
  if (value && typeof value === 'object') return Object.values(value);
  return [];
}

/**
 * Pending rows the stale-pending watchdog may re-dispatch. Age alone is not
 * staleness: a row whose durable launch attempt is still `claimed`/`settling`
 * belongs to a live launch (#8362). Such an attempt stops being active only
 * when the existing settlement authorities settle it -- its owner process or
 * boot is gone, or its stage deadline fired and settled -- so this reads the
 * attempt record and never decides liveness itself. An unreadable attempt
 * record keeps the row (fail closed); the next tick reads it again.
 */
export function selectStaleWatchdogEntries(pending, {
  now = Date.now(),
  thresholdMs,
  timestampMs = value => Date.parse(value),
  hasActiveLaunchAttempt = () => false,
} = {}) {
  return [...iterableValues(pending || [])].filter((entry) => {
    // getPending supplies the existing status-transition timestamp. updated_at
    // also changes on bookkeeping writes, so it cannot measure pending age.
    // Legacy rows without transition history retain their creation-time age.
    const pendingSince = entry?.pending_since || entry?.created_at;
    const pendingMs = pendingSince ? Number(timestampMs(pendingSince)) || 0 : 0;
    if (!pendingMs || !((now - pendingMs) > thresholdMs)) return false;
    try {
      return !hasActiveLaunchAttempt(entry.id);
    } catch {
      return false;
    }
  });
}

/**
 * Build one queue-watchdog liveness snapshot per polling pass. The watchdog
 * asks for liveness before eligibility and again while observing invariants;
 * without this scope, every project repeats the same synchronous SQLite scan
 * and active-session walk.
 */
export function createQueueWatchdogLivenessProvider({
  readSlotClaimingRows = () => [],
  getSessions = () => [],
  isProcessAlive = () => false,
} = {}) {
  if (typeof readSlotClaimingRows !== 'function') {
    throw new TypeError('queue watchdog liveness requires readSlotClaimingRows()');
  }

  let scopedSnapshot = null;

  function buildSnapshot() {
    const activeRowProjects = new Set();
    for (const row of iterableValues(readSlotClaimingRows() || [])) {
      const project = String(row?.project || '').trim();
      if (project) activeRowProjects.add(project);
    }

    const liveProcessProjects = new Set();
    for (const entry of iterableValues(getSessions() || [])) {
      const project = String(entry?.slug || '').trim();
      if (!project || entry?._slotReservation === true || entry?.exitCode != null) continue;
      if (!['queue', 'relay'].includes(String(entry?.source || '').toLowerCase())) continue;
      const pid = Number(entry?.pid);
      if (pid === -1 || (Number.isSafeInteger(pid) && pid > 0 && isProcessAlive(pid))) {
        liveProcessProjects.add(project);
      }
    }

    return { activeRowProjects, liveProcessProjects };
  }

  function read(slug) {
    const project = String(slug || '').trim();
    const snapshot = scopedSnapshot || buildSnapshot();
    return {
      liveProcess: snapshot.liveProcessProjects.has(project),
      activeRow: snapshot.activeRowProjects.has(project),
    };
  }

  function withSnapshot(fn) {
    if (typeof fn !== 'function') throw new TypeError('queue watchdog liveness snapshot requires a callback');
    if (scopedSnapshot) return fn();
    scopedSnapshot = buildSnapshot();
    try {
      return fn();
    } finally {
      scopedSnapshot = null;
    }
  }

  return Object.freeze({ read, withSnapshot });
}

/**
 * Owns queue-watchdog spawn promises and their operator-visible liveness state.
 * The timeout bounds the guard promise, even when the underlying spawn cannot
 * be aborted. A later tick retries only when durable row/process liveness does
 * not show that the timed-out operation actually launched.
 */
export function createQueueSpawnWatchdog({
  spawn,
  getHealth = () => null,
  getQueueState = () => ({}),
  getLiveness = () => ({}),
  releaseHeavyOp = () => 0,
  log = () => {},
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  spawnTimeoutMs = DEFAULT_SPAWN_TIMEOUT_MS,
  skipLogIntervalMs = DEFAULT_SKIP_LOG_INTERVAL_MS,
  invariantAfterMs = DEFAULT_INVARIANT_AFTER_MS,
  onFinally = () => {},
} = {}) {
  if (typeof spawn !== 'function') throw new TypeError('queue spawn watchdog requires spawn()');
  const timeoutMs = boundedPositive(spawnTimeoutMs, DEFAULT_SPAWN_TIMEOUT_MS);
  const skipEveryMs = boundedPositive(skipLogIntervalMs, DEFAULT_SKIP_LOG_INTERVAL_MS);
  const warnAfterMs = boundedPositive(invariantAfterMs, DEFAULT_INVARIANT_AFTER_MS);
  const flights = new Map();
  const invariantStates = new Map();
  let flightSequence = 0;

  function deferIfDegraded(label) {
    let health = null;
    try { health = getHealth(); } catch { /* unreadable health does not invent degradation */ }
    if (health?.status !== 'degraded') return false;
    log(`[${label}] skipped: event loop degraded — deferring re-spawn to next tick`);
    return true;
  }

  function liveness(slug) {
    try { return normalizedLiveness(getLiveness(slug)); } catch { return normalizedLiveness(); }
  }

  function queueState(slug) {
    try { return normalizedQueueState(getQueueState(slug)); } catch { return normalizedQueueState(); }
  }

  function observe(slug) {
    const at = now();
    const queue = queueState(slug);
    const live = liveness(slug);
    const violated = queue.pendingCount > 0
      && queue.freeSlots > 0
      && !live.liveProcess
      && !live.activeRow;
    if (!violated) {
      invariantStates.delete(slug);
      return null;
    }
    let state = invariantStates.get(slug);
    if (!state) {
      state = { since: at, pendingCount: queue.pendingCount, freeSlots: queue.freeSlots };
      invariantStates.set(slug, state);
    } else {
      state.pendingCount = queue.pendingCount;
      state.freeSlots = queue.freeSlots;
    }
    return { ...state, ageMs: Math.max(0, at - state.since) };
  }

  function getOperatorWarnings() {
    const warnings = [];
    for (const [slug, state] of invariantStates) {
      const ageMs = Math.max(0, now() - state.since);
      if (ageMs < warnAfterMs) continue;
      warnings.push({
        key: `queue-watchdog-invariant:${slug}`,
        policyKey: 'queue-watchdog-invariant',
        kind: 'queue_watchdog_invariant',
        project: slug,
        queueRowId: null,
        promptNumber: null,
        title: 'Approved queue work is not launching',
        reason: `${state.pendingCount} approved pending prompt(s) have not launched for ${Math.floor(ageMs / 1000)}s while ${state.freeSlots} dispatch slot(s) are free and no live queue process or active queue row exists.`,
        actions: [{ type: 'ask-apollo', conditionId: 'queue-watchdog-invariant' }],
        createdAt: new Date(state.since).toISOString(),
        conditionId: 'queue-watchdog-invariant',
        metadata: {
          pendingCount: state.pendingCount,
          freeSlots: state.freeSlots,
          stalledForMs: ageMs,
          thresholdMs: warnAfterMs,
        },
      });
    }
    return warnings;
  }

  function attempt({ slug, source, eligible = true, startMessage = null } = {}) {
    if (!slug || !source) throw new TypeError('queue spawn watchdog attempt requires slug and source');
    observe(slug);
    const existing = flights.get(slug);
    if (existing) {
      const ageMs = Math.max(0, now() - existing.startedAt);
      if (ageMs >= skipEveryMs && now() - existing.lastSkipLogAt >= skipEveryMs) {
        existing.lastSkipLogAt = now();
        const live = liveness(slug);
        log(`[${source}] ${slug}: skipped: watchdog spawn already in flight for ${ageMs}ms (liveProcess=${live.liveProcess}, activeQueueRow=${live.activeRow})`);
      }
      return { started: false, reason: 'in_flight', ageMs, promise: existing.promise };
    }
    if (!eligible) return { started: false, reason: 'ineligible', ageMs: 0, promise: null };

    const token = ++flightSequence;
    const startedAt = now();
    const flight = { token, slug, source, startedAt, lastSkipLogAt: startedAt, promise: null };
    flights.set(slug, flight);
    if (startMessage) log(startMessage);

    let timer = null;
    const operation = Promise.resolve().then(() => spawn(slug, source));
    const deadline = new Promise((resolve, reject) => {
      timer = setTimer(() => reject(new QueueWatchdogSpawnTimeoutError(slug, source, timeoutMs)), timeoutMs);
    });
    const bounded = Promise.race([operation, deadline]);
    const lifecycle = bounded
      .catch((error) => {
        const live = liveness(slug);
        log(`[${source}] ${slug}: re-spawn failed loudly — ${error?.message || error} (liveProcess=${live.liveProcess}, activeQueueRow=${live.activeRow})`);
        return null;
      })
      .finally(() => {
        if (timer) clearTimer(timer);
        try { releaseHeavyOp({ slug, source }); } catch (error) {
          log(`[${source}] ${slug}: heavy-op release failed — ${error?.message || error}`);
        }
        if (flights.get(slug)?.token === token) flights.delete(slug);
        try { onFinally({ slug, source }); } catch { /* diagnostics hook must not relatch the guard */ }
      });
    flight.promise = lifecycle;
    return { started: true, reason: null, ageMs: 0, promise: lifecycle };
  }

  return Object.freeze({
    attempt,
    observe,
    deferIfDegraded,
    getOperatorWarnings,
    hasInFlight: slug => flights.has(slug),
    inFlightAgeMs: slug => flights.has(slug) ? Math.max(0, now() - flights.get(slug).startedAt) : null,
  });
}
