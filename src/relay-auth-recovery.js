// Relay AUTH_FAILED recovery and reconnect backoff.
//
// Incident 2026-11-24: the relay server closed every connection ~100ms after
// open with 4001 AUTH_FAILED. The client retried every 1-2s with the same
// in-memory API key for four hours (~1,750 disconnects/hour, journey.log
// showing attemptN=1 forever) because:
//   1. AUTH_FAILED went through the generic reconnect path, which reuses the
//      apiKey captured when the socket loop started, and
//   2. the reconnect counter reset on every successful 'open', so a
//      connect-then-reject loop never backed off.
// POST /relay/restart fixed it at once because startRelay re-reads the vault
// and re-verifies the key. This module gives the close handler that same
// credential path, a terminal state when the sign-in itself is rejected, and
// a backoff that only resets after a connection has stayed up.
//
// Note: sivants-api's relay maps ANY exception during the master handshake to
// 4001 AUTH_FAILED (relay.js connection catch-all), so AUTH_FAILED does not
// prove the key is bad. Recovery therefore only regenerates a key when the
// account's key list positively lacks it; otherwise it reconnects with the
// freshly read key and backs off.

export const RELAY_AUTH_FAILED_CODE = 4001;
export const RELAY_AUTH_FAILED_REASON = 'AUTH_FAILED';
export const RELAY_SIGN_IN_NEEDED = 'Sign-in needed';
export const RELAY_AUTH_FAILED_STATE = 'auth_failed';

/** True when a relay close means the server rejected our credentials. */
export function isRelayAuthFailedClose(code, reason) {
  const reasonStr = (Buffer.isBuffer(reason) ? reason.toString() : String(reason || '')).trim();
  return Number(code) === RELAY_AUTH_FAILED_CODE || reasonStr.toUpperCase() === RELAY_AUTH_FAILED_REASON;
}

/**
 * Exponential reconnect backoff whose counter survives connect-then-reject
 * loops. `opened()` does NOT reset the counter; only a connection that stays
 * up for `stableMs` does (via the timer `opened()` arms, cancelled by `closed()`).
 */
export class RelayReconnectBackoff {
  constructor({
    baseDelayMs = 1_000,
    maxDelayMs = 60_000,
    stableMs = 30_000,
    jitterMs = 1_000,
    random = Math.random,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = {}) {
    this.baseDelayMs = baseDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.stableMs = stableMs;
    this.jitterMs = jitterMs;
    this.random = random;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.attempt = 0;
    this._stableTimer = null;
    this._onStable = null;
  }

  /**
   * Plan the next retry without committing it: { attempt, delayMs }.
   * `minDelayMs` raises the floor (AUTH_FAILED waits longer than a blip).
   * Call record(plan.attempt) once the retry is actually scheduled.
   */
  plan({ minDelayMs = 0 } = {}) {
    const attempt = this.attempt + 1;
    const exp = Math.min(this.baseDelayMs * Math.pow(2, attempt - 1), this.maxDelayMs);
    const delayMs = Math.min(Math.max(exp, minDelayMs), Math.max(this.maxDelayMs, minDelayMs)) + this.random() * this.jitterMs;
    return { attempt, delayMs };
  }

  record(attempt) {
    this.cancelStable();
    this.attempt = attempt;
  }

  /** Plan and record in one step; returns the delay. */
  next(options) {
    const p = this.plan(options);
    this.record(p.attempt);
    return p.delayMs;
  }

  /** Socket opened: start the stability window instead of resetting. */
  opened(onStable) {
    this.cancelStable();
    this._onStable = onStable || null;
    const timer = this.setTimeoutFn(() => {
      this._stableTimer = null;
      this.attempt = 0;
      const cb = this._onStable;
      this._onStable = null;
      if (cb) { try { cb(); } catch { /* ignore */ } }
    }, this.stableMs);
    timer?.unref?.();
    this._stableTimer = timer;
  }

  /** Socket closed before (or after) becoming stable: keep the counter. */
  closed() {
    this.cancelStable();
  }

  cancelStable() {
    if (this._stableTimer) {
      this.clearTimeoutFn(this._stableTimer);
      this._stableTimer = null;
    }
    this._onStable = null;
  }

  isStabilizing() {
    return this._stableTimer !== null;
  }

  reset() {
    this.cancelStable();
    this.attempt = 0;
  }
}

/**
 * Classify a GET /api-keys check of `apiKey` under `jwt`.
 * Returns { status: 'valid' | 'missing' | 'jwt_rejected' | 'unknown' }.
 *  - jwt_rejected: the account API refused the sign-in token (401/403).
 *  - missing: the list loaded and positively lacks this key's prefix.
 *  - unknown: network error / 5xx / odd body — do not regenerate on this.
 */
export async function checkRelayApiKey({ fetchImpl, apiBase, jwt, apiKey, retryDelayMs = 500, sleep = defaultSleep }) {
  const prefix = String(apiKey || '').substring(0, 8);
  const once = async () => {
    let res;
    try {
      res = await fetchImpl(`${apiBase}/api-keys`, {
        headers: { Authorization: `Bearer ${jwt}` },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      return 'unknown';
    }
    if (res.status === 401 || res.status === 403) return 'jwt_rejected';
    if (!res.ok) return 'unknown';
    let keys;
    try { keys = await res.json(); } catch { return 'unknown'; }
    if (!Array.isArray(keys)) return 'unknown';
    return keys.some(k => k && k.key_prefix === prefix) ? 'valid' : 'missing';
  };
  const first = await once();
  if (first !== 'missing') return { status: first };
  // Absorb server-side reflection lag after a fresh POST (audit #1216).
  await sleep(retryDelayMs);
  return { status: await once() };
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Re-run startRelay's credential path after an AUTH_FAILED close.
 *
 * deps:
 *   readJwt()        → string|null   (fresh vault read)
 *   readApiKey()     → string|null   (fresh vault read)
 *   checkKey(jwt, apiKey) → { status }   (see checkRelayApiKey)
 *   regenerateKey(jwt)    → { key?: string, jwtRejected?: boolean }
 *
 * Returns one of:
 *   { action: 'terminal', lastError, relayState, reason }
 *   { action: 'reconnect', apiKey, keyChanged, regenerated, verification }
 */
export async function revalidateRelayCredentials(deps, { previousApiKey = null } = {}) {
  const terminal = (reason) => ({
    action: 'terminal',
    lastError: RELAY_SIGN_IN_NEEDED,
    relayState: RELAY_AUTH_FAILED_STATE,
    reason,
  });

  let jwt = null;
  try { jwt = (await deps.readJwt()) || null; } catch { jwt = null; }
  if (!jwt) return terminal('jwt_missing');

  let apiKey = null;
  try { apiKey = (await deps.readApiKey()) || null; } catch { apiKey = null; }

  let verification = 'missing';
  if (apiKey) {
    const check = await deps.checkKey(jwt, apiKey);
    verification = check?.status || 'unknown';
    if (verification === 'jwt_rejected') return terminal('jwt_rejected');
  }

  let regenerated = false;
  if (!apiKey || verification === 'missing') {
    const result = (await deps.regenerateKey(jwt)) || {};
    if (result.jwtRejected) return terminal('jwt_rejected');
    if (result.key) {
      apiKey = result.key;
      regenerated = true;
    } else if (!apiKey) {
      // No usable key and none could be minted; retry later with backoff.
      return { action: 'reconnect', apiKey: previousApiKey, keyChanged: false, regenerated: false, verification: 'regeneration_failed' };
    }
  }

  return {
    action: 'reconnect',
    apiKey,
    keyChanged: apiKey !== previousApiKey,
    regenerated,
    verification,
  };
}

/**
 * Keys a 409 KEY_EXISTS cleanup may delete: only rows carrying this machine's
 * provisioning label. Never the whole account list — that revokes every other
 * machine's relay key.
 */
export function selectOwnApiKeysForCleanup(keys, ownLabel) {
  const label = String(ownLabel || '').trim();
  if (!label || !Array.isArray(keys)) return [];
  return keys.filter(k => k && k.id && String(k.label || '').trim() === label);
}
