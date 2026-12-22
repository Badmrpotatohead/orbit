const SECOND = 1000;
const MINUTE = 60 * SECOND;

const BACKOFF_MS = [30 * SECOND, 60 * SECOND, 2 * MINUTE, 5 * MINUTE];
const OPEN_AFTER_FAILURES = 5;
const OPEN_MS = 30 * MINUTE;

function defaultNow() {
  return Date.now();
}

export function createMemtraceSpawnEnvBreaker({ now = defaultNow } = {}) {
  let state = 'closed';
  let consecutiveFailures = 0;
  let nextAttemptAt = 0;
  let openedUntil = 0;
  let lastLoggedFailureKey = '';
  let lastFailure = null;

  function snapshot() {
    const currentTime = now();
    return {
      state,
      degraded: state === 'open',
      consecutiveFailures,
      nextAttemptAt,
      openedUntil,
      retryAfterMs: Math.max(0, (state === 'open' ? openedUntil : nextAttemptAt) - currentTime),
      lastFailure,
    };
  }

  function shouldAttempt() {
    const currentTime = now();
    if (state === 'open') {
      if (currentTime < openedUntil) return { ok: false, reason: 'breaker-open', snapshot: snapshot() };
      state = 'half-open';
      nextAttemptAt = currentTime;
      return { ok: true, transition: 'half-open', snapshot: snapshot() };
    }
    if (currentTime < nextAttemptAt) return { ok: false, reason: 'backoff', snapshot: snapshot() };
    return { ok: true, snapshot: snapshot() };
  }

  function recordSuccess() {
    const previous = state;
    state = 'closed';
    consecutiveFailures = 0;
    nextAttemptAt = 0;
    openedUntil = 0;
    lastLoggedFailureKey = '';
    lastFailure = null;
    return { transition: previous !== 'closed' ? 'closed' : null, snapshot: snapshot() };
  }

  function recordFailure(failure = {}) {
    const currentTime = now();
    consecutiveFailures += 1;
    const normalized = {
      type: failure.type || 'error',
      status: Number.isFinite(Number(failure.status)) ? Number(failure.status) : null,
      code: typeof failure.code === 'string' && failure.code.trim() ? failure.code.trim() : null,
      message: typeof failure.message === 'string' && failure.message.trim() ? failure.message.trim() : null,
      at: currentTime,
    };
    lastFailure = normalized;

    let transition = null;
    if (consecutiveFailures >= OPEN_AFTER_FAILURES) {
      if (state !== 'open') transition = 'open';
      state = 'open';
      openedUntil = currentTime + OPEN_MS;
      nextAttemptAt = openedUntil;
    } else {
      const backoffIndex = Math.min(consecutiveFailures - 1, BACKOFF_MS.length - 1);
      nextAttemptAt = currentTime + BACKOFF_MS[backoffIndex];
      if (state === 'half-open') {
        transition = 'open';
        state = 'open';
        openedUntil = currentTime + OPEN_MS;
        nextAttemptAt = openedUntil;
      }
    }

    const failureKey = [normalized.type, normalized.status || '', normalized.code || '', normalized.message || ''].join(':');
    const shouldLogFailure = failureKey !== lastLoggedFailureKey;
    if (shouldLogFailure) lastLoggedFailureKey = failureKey;

    return {
      transition,
      shouldLogFailure,
      failure: normalized,
      snapshot: snapshot(),
    };
  }

  return {
    shouldAttempt,
    recordSuccess,
    recordFailure,
    snapshot,
    constants: {
      BACKOFF_MS: [...BACKOFF_MS],
      OPEN_AFTER_FAILURES,
      OPEN_MS,
    },
  };
}

export { BACKOFF_MS, OPEN_AFTER_FAILURES, OPEN_MS };
