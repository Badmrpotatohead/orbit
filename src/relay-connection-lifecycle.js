// A relay connection attempt is authoritative only while this owner retains it.
// The owner supplies the deadline and retry scheduler so a WebSocket implementation
// that never emits open/close/error cannot suppress reconnection indefinitely.

export const DEFAULT_RELAY_CONNECT_TIMEOUT_MS = 15_000;

export function classifyRelayHandshakeResponse(statusCode) {
  const status = Number(statusCode);
  if (status === 401 || status === 403) {
    return {
      retryable: false,
      code: 'authentication_rejected',
      message: 'Relay authentication was rejected.',
    };
  }
  if (status === 426) {
    return {
      retryable: false,
      code: 'protocol_incompatible',
      message: 'The relay WebSocket protocol is incompatible.',
    };
  }
  return {
    retryable: true,
    code: 'handshake_rejected',
    message: Number.isInteger(status)
      ? `Relay handshake was rejected with HTTP ${status}.`
      : 'Relay handshake was rejected.',
  };
}

function unrefTimer(timer) {
  if (timer && typeof timer.unref === 'function') timer.unref();
}

export class RelayConnectionLifecycle {
  constructor({
    connectTimeoutMs = DEFAULT_RELAY_CONNECT_TIMEOUT_MS,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    now = Date.now,
  } = {}) {
    if (!Number.isFinite(connectTimeoutMs) || connectTimeoutMs <= 0) {
      throw new TypeError('connectTimeoutMs must be a positive finite number');
    }
    this.connectTimeoutMs = connectTimeoutMs;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.now = now;
    this.activeAttempt = null;
    this.retry = null;
    this.nextAttemptId = 0;
    this.nextRetryId = 0;
    this.destroyed = false;
  }

  resume() {
    this.destroyed = false;
  }

  begin(socket, { onDeadline } = {}) {
    if (this.destroyed) return null;
    if (this.activeAttempt) {
      throw new Error('relay connection attempt already owned');
    }
    this.cancelRetry();
    const attempt = {
      id: ++this.nextAttemptId,
      socket,
      state: 'connecting',
      startedAt: this.now(),
      settledAt: null,
      deadlineTimer: null,
    };
    this.activeAttempt = attempt;
    attempt.deadlineTimer = this.setTimeoutFn(() => {
      if (!this.isCurrent(attempt) || attempt.state !== 'connecting') return;
      attempt.deadlineTimer = null;
      attempt.state = 'expired';
      attempt.settledAt = this.now();
      this.activeAttempt = null;
      if (typeof onDeadline === 'function') onDeadline(attempt);
    }, this.connectTimeoutMs);
    unrefTimer(attempt.deadlineTimer);
    return attempt;
  }

  isCurrent(attempt) {
    return Boolean(attempt && this.activeAttempt === attempt && !this.destroyed);
  }

  markOpen(attempt) {
    if (!this.isCurrent(attempt) || attempt.state !== 'connecting') return false;
    this.#clearAttemptDeadline(attempt);
    attempt.state = 'open';
    return true;
  }

  settle(attempt, outcome = 'settled') {
    if (!this.isCurrent(attempt)) return false;
    this.#clearAttemptDeadline(attempt);
    attempt.state = String(outcome || 'settled');
    attempt.settledAt = this.now();
    this.activeAttempt = null;
    return true;
  }

  cancelCurrent(outcome = 'cancelled', onCancel) {
    const attempt = this.activeAttempt;
    if (!attempt || !this.settle(attempt, outcome)) return false;
    if (typeof onCancel === 'function') onCancel(attempt);
    return true;
  }

  scheduleRetry(callback, delayMs) {
    if (this.destroyed || typeof callback !== 'function') return false;
    if (this.retry) return false;
    const delay = Math.max(0, Number(delayMs) || 0);
    const retry = {
      id: ++this.nextRetryId,
      delayMs: delay,
      timer: null,
    };
    retry.timer = this.setTimeoutFn(() => {
      if (this.retry !== retry || this.destroyed) return;
      this.retry = null;
      callback();
    }, delay);
    unrefTimer(retry.timer);
    this.retry = retry;
    return true;
  }

  cancelRetry() {
    if (!this.retry) return false;
    this.clearTimeoutFn(this.retry.timer);
    this.retry = null;
    return true;
  }

  shutdown(onCancel) {
    this.destroyed = true;
    this.cancelRetry();
    const attempt = this.activeAttempt;
    if (!attempt) return;
    this.#clearAttemptDeadline(attempt);
    attempt.state = 'shutdown';
    attempt.settledAt = this.now();
    this.activeAttempt = null;
    if (typeof onCancel === 'function') onCancel(attempt);
  }

  diagnostics() {
    return {
      destroyed: this.destroyed,
      activeAttemptId: this.activeAttempt?.id ?? null,
      activeAttemptState: this.activeAttempt?.state ?? null,
      deadlineOwned: Boolean(this.activeAttempt?.deadlineTimer),
      retryOwned: Boolean(this.retry?.timer),
      retryId: this.retry?.id ?? null,
    };
  }

  #clearAttemptDeadline(attempt) {
    if (!attempt?.deadlineTimer) return;
    this.clearTimeoutFn(attempt.deadlineTimer);
    attempt.deadlineTimer = null;
  }
}
