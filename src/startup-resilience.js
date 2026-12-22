import { performance } from 'node:perf_hooks';

export function createBindFirstApp(express, {
  startedAt = Date.now(),
  getPhase = () => 'starting',
  getReady = () => false,
  getStartupSnapshot = () => null,
  onServed = () => {},
} = {}) {
  const app = express();
  app.disable('x-powered-by');
  const health = (req, res, next) => {
    if (getReady()) return next();
    // #7218 — the port is open but the dashboard is not usable yet. Report the
    // startup lifecycle so every operator surface can say "Server booting" (or
    // "Startup stalled" past the bounded deadline) instead of guessing from the
    // fact that this response arrived at all.
    let startup = null;
    try {
      startup = getStartupSnapshot() || null;
    } catch {
      startup = null;
    }
    res.status(200).json({
      ok: true,
      status: startup?.stalled === true ? 'startup-stalled' : 'booting',
      // Retained for older supervisors and probes that key on 'starting'.
      lifecycle: 'starting',
      phase: getPhase(),
      startup,
      listening: true,
      ready: false,
      uptimeMs: Math.max(0, Date.now() - startedAt),
    });
    // The first successful API response of this process generation. Recorded as
    // its own boundary precisely so it is never mistaken for readiness.
    try {
      onServed({ path: req.path });
    } catch {
      // Instrumentation must never break the liveness route.
    }
  };
  app.get('/health', health);
  app.get('/api/health', health);
  return app;
}
export async function runAttributedStartupPhase(label, task, {
  log = () => {},
  setHeavyOp = () => null,
  clearHeavyOp = () => {},
  slowMs = 100,
} = {}) {
  const started = performance.now();
  const breadcrumb = setHeavyOp(`startup:${label}`);
  log(`[startup-phase] ${label} started`);
  try {
    return await task();
  } finally {
    const elapsedMs = Math.round(performance.now() - started);
    clearHeavyOp(breadcrumb);
    log(`[startup-phase] ${label} ${elapsedMs >= slowMs ? 'SLOW ' : ''}completed in ${elapsedMs}ms`);
  }
}

export function runDeferredStartupTask({
  label,
  task,
  getHealth = () => ({ status: 'healthy' }),
  log = () => {},
  retryDelayMs = 1_000,
  maxAttempts = 6,
  maxWaitMs = 30_000,
  setTimer = setTimeout,
  now = Date.now,
} = {}) {
  const startedAt = now();
  let attempts = 0;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      attempts += 1;
      const health = getHealth() || {};
      const waitedMs = Math.max(0, now() - startedAt);
      const force = health.status === 'degraded'
        && (attempts > maxAttempts || waitedMs >= maxWaitMs);
      if (health.status === 'degraded' && !force) {
        log(`[startup-phase] ${label} deferred; retry ${attempts}/${maxAttempts} waited=${waitedMs}ms`);
        const timer = setTimer(attempt, retryDelayMs);
        timer?.unref?.();
        return;
      }
      if (force) {
        log(`[startup-phase] ${label} max defer reached after ${waitedMs}ms; forcing bounded execution`);
      }
      Promise.resolve()
        .then(task)
        .then(resolve, reject);
    };
    attempt();
  });
}

export const DEFAULT_REPAIR_TASK_MAX_DELAY_MS = 15 * 60 * 1000;

export function createBoundedRepairTaskScheduler({
  getHealth = () => ({ status: 'healthy' }),
  log = () => {},
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  runTask = task => task(),
} = {}) {
  const tasks = new Map();

  const timestamp = () => new Date(now()).toISOString();
  const record = (name, event, reason = null) => {
    const state = tasks.get(name);
    const at = timestamp();
    if (state) {
      state.lastEvent = event;
      state.lastEventAt = at;
      state.lastReason = reason;
    }
    const payload = { task: name, event, timestamp: at };
    if (reason) payload.reason = reason;
    log(`[repair-task] ${JSON.stringify(payload)}`);
  };

  const snapshot = () => Object.fromEntries(
    [...tasks.entries()].map(([name, state]) => [name, {
      scheduledAt: state.scheduledAt,
      maxDelayMs: state.maxDelayMs,
      lastEvent: state.lastEvent,
      lastEventAt: state.lastEventAt,
      lastReason: state.lastReason,
      lastStartedAt: state.lastStartedAt,
      lastCompletedAt: state.lastCompletedAt,
      lastOutcome: state.lastOutcome,
    }]),
  );

  const schedule = (name, task, {
    initialDelayMs = 30_000,
    retryDelayMs = 1_000,
    maxDelayMs = DEFAULT_REPAIR_TASK_MAX_DELAY_MS,
  } = {}) => {
    if (!name || typeof name !== 'string') return Promise.reject(new Error('repair task name is required'));
    if (typeof task !== 'function') return Promise.reject(new Error(`repair task '${name}' requires a function`));

    const existing = tasks.get(name);
    if (existing?.pending === true) {
      record(name, 'skipped', 'coalesced-with-pending-run');
      return existing.promise;
    }

    const scheduledAtMs = now();
    const boundedMaxDelayMs = Math.max(0, Number(maxDelayMs) || 0);
    const boundedInitialDelayMs = Math.min(
      boundedMaxDelayMs,
      Math.max(0, Number(initialDelayMs) || 0),
    );
    const boundedRetryDelayMs = Math.max(1, Number(retryDelayMs) || 1);
    const state = {
      pending: true,
      scheduledAt: new Date(scheduledAtMs).toISOString(),
      maxDelayMs: boundedMaxDelayMs,
      lastEvent: null,
      lastEventAt: null,
      lastReason: null,
      lastStartedAt: null,
      lastCompletedAt: null,
      lastOutcome: null,
      timer: null,
      promise: null,
    };
    tasks.set(name, state);

    state.promise = new Promise((resolve, reject) => {
      const finish = (outcome, reason, settle, value) => {
        if (state.timer) clearTimer(state.timer);
        state.timer = null;
        state.pending = false;
        state.lastCompletedAt = timestamp();
        state.lastOutcome = outcome;
        record(name, outcome === 'completed' ? 'ran' : 'skipped', reason);
        settle(value);
      };

      let attempt;
      const arm = (delayMs) => {
        state.timer = setTimer(attempt, Math.max(0, delayMs));
        state.timer?.unref?.();
      };

      attempt = () => {
        state.timer = null;
        const waitedMs = Math.max(0, now() - scheduledAtMs);
        const health = getHealth() || {};
        const degraded = health.status === 'degraded';
        if (degraded && waitedMs < boundedMaxDelayMs) {
          const remainingMs = boundedMaxDelayMs - waitedMs;
          record(name, 'deferred', `event-loop-degraded; waited=${waitedMs}ms remaining=${remainingMs}ms`);
          arm(Math.min(boundedRetryDelayMs, remainingMs));
          return;
        }

        state.lastStartedAt = timestamp();
        const runReason = degraded
          ? `maximum-delay-reached; waited=${waitedMs}ms`
          : `quiet-window; waited=${waitedMs}ms`;
        Promise.resolve()
          .then(() => runTask(task))
          .then(
            value => finish('completed', runReason, resolve, value),
            error => finish('failed', `failed: ${error?.message || error}`, reject, error),
          );
      };

      record(name, 'deferred', `initial-delay; maximum=${boundedMaxDelayMs}ms`);
      arm(boundedInitialDelayMs);
    });

    return state.promise;
  };

  return { schedule, snapshot };
}

export function createBoundedDegradedLoopGate({
  maxDeferMs = 15 * 60 * 1000,
  now = Date.now,
} = {}) {
  const boundedMaxDeferMs = Math.max(0, Number(maxDeferMs) || 0);
  let deferredSince = null;

  return {
    decide(health = {}) {
      const degraded = health?.status === 'degraded';
      const current = now();
      if (!degraded) {
        deferredSince = null;
        return { run: true, forced: false, waitedMs: 0 };
      }

      if (deferredSince == null) deferredSince = current;
      const waitedMs = Math.max(0, current - deferredSince);
      if (waitedMs >= boundedMaxDeferMs) {
        deferredSince = null;
        return { run: true, forced: true, waitedMs };
      }

      return {
        run: false,
        forced: false,
        waitedMs,
        remainingMs: Math.max(0, boundedMaxDeferMs - waitedMs),
      };
    },
    reset() {
      deferredSince = null;
    },
  };
}

export function createVaultReadBackoff({
  baseDelayMs = 1_000,
  maxDelayMs = 30_000,
  now = Date.now,
} = {}) {
  const state = new Map();
  return {
    canAttempt(key) {
      return now() >= (state.get(String(key))?.nextAttemptAt || 0);
    },
    recordFailure(key) {
      const normalized = String(key);
      const previous = state.get(normalized) || { failures: 0 };
      const failures = previous.failures + 1;
      const delayMs = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.min(failures - 1, 10)));
      const next = { failures, delayMs, nextAttemptAt: now() + delayMs };
      state.set(normalized, next);
      return next;
    },
    recordSuccess(key) {
      state.delete(String(key));
    },
    snapshot(key) {
      return state.get(String(key)) || null;
    },
  };
}

export function createVaultApprovalBridgeRetry({
  baseDelayMs = 1_000,
  maxDelayMs = 30_000,
  jitterRatio = 0.25,
  now = Date.now,
  random = Math.random,
  log = () => {},
} = {}) {
  const boundedBaseDelayMs = Math.max(0, Number(baseDelayMs) || 0);
  const boundedMaxDelayMs = Math.max(boundedBaseDelayMs, Number(maxDelayMs) || 0);
  const boundedJitterRatio = Math.min(1, Math.max(0, Number(jitterRatio) || 0));
  let consecutiveFailures = 0;
  let outageStartedAt = null;
  let attempts = 0;
  let lastError = null;

  const getDelayMs = () => {
    const exponentialDelayMs = consecutiveFailures === 0
      ? boundedBaseDelayMs
      : Math.min(boundedMaxDelayMs, boundedBaseDelayMs * (2 ** Math.min(consecutiveFailures - 1, 30)));
    const randomValue = Math.min(1, Math.max(0, Number(random()) || 0));
    const jitterMs = exponentialDelayMs * boundedJitterRatio * ((randomValue * 2) - 1);
    return Math.min(boundedMaxDelayMs, Math.max(0, Math.round(exponentialDelayMs + jitterMs)));
  };

  return {
    recordFailure(error) {
      const message = error?.message || String(error);
      if (outageStartedAt == null) outageStartedAt = now();
      consecutiveFailures += 1;
      attempts += 1;
      if (message !== lastError) {
        log(`[vault] approval event bridge reconnecting: ${message}`);
        lastError = message;
      }
      return {
        delayMs: getDelayMs(),
        consecutiveFailures,
        attempts,
      };
    },
    recordSuccess() {
      const recovery = outageStartedAt == null
        ? null
        : {
          outageDurationMs: Math.max(0, now() - outageStartedAt),
          attempts: attempts + 1,
        };
      if (recovery) {
        log(`[vault] approval event bridge recovered after ${recovery.outageDurationMs}ms (${recovery.attempts} attempts)`);
      }
      consecutiveFailures = 0;
      outageStartedAt = null;
      attempts = 0;
      lastError = null;
      return recovery;
    },
    nextDelayMs() {
      return getDelayMs();
    },
  };
}
