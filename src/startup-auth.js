// ============================================================
// Orbit — Startup Auth Gate
// ============================================================
// Shared startup JWT validation used by the Electron main process
// and by QA scripts that need to exercise the exact login-skip
// decision without booting the full app.

const DEFAULT_API_BASE = 'https://api.sivants.com';
const DEFAULT_TOKEN_NAME = 'sivants-jwt';
const STARTUP_EXPIRY_SKEW_SECONDS = 300;
const AUTH_ME_ATTEMPTS = 3;
const AUTH_ME_RETRY_DELAY_MS = 500;
const AUTH_ME_TIMEOUT_MS = 2000;

export function decodeJwtPayload(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

export function isJwtUsableForStartup(token, nowMs = Date.now()) {
  const payload = decodeJwtPayload(token);
  const exp = Number(payload?.exp);
  if (!Number.isFinite(exp)) return false;
  return exp > (nowMs / 1000) + STARTUP_EXPIRY_SKEW_SECONDS;
}

// Only these nonsecret reason codes are durable. Never persist JWT claims or values.
export function normalizeSessionReason(reason) {
  return ['expired-session', 'near-expiry-session', 'rejected-token', 'explicit-logout', 'missing-token', 'invalid-token'].includes(reason)
    ? reason : 'missing-token';
}

export function getLocalSessionReason(token, nowMs = Date.now()) {
  if (!token) return 'missing-token';
  const exp = Number(decodeJwtPayload(token)?.exp);
  if (!Number.isFinite(exp)) return 'invalid-token';
  if (exp <= nowMs / 1000) return 'expired-session';
  if (!isJwtUsableForStartup(token, nowMs)) return 'near-expiry-session';
  return null;
}

export function getSessionSignInMessage(reason) {
  switch (normalizeSessionReason(reason)) {
    case 'expired-session': return 'Your Orbit session expired. Sign in again to continue.';
    case 'near-expiry-session': return 'Your Orbit session is about to expire. Sign in again to continue.';
    case 'rejected-token': return 'Your Orbit session was no longer accepted. Sign in again to continue.';
    case 'explicit-logout': return 'You signed out. Sign in to continue.';
    case 'invalid-token': return 'Your saved Orbit session could not be used. Sign in again to continue.';
    default: return 'Sign in to continue';
  }
}

// Called within the existing vault write, so token removal and its explanation
// are saved together. Setting a new token clears any prior sign-out reason.
export function updateVaultSessionReason(vault, { service, projectId, token, removed = false, reason } = {}) {
  if (String(service).toLowerCase() !== 'sivants-jwt' || projectId) return;
  if (!removed && token) {
    delete vault.sessionSignInReason;
  } else {
    vault.sessionSignInReason = normalizeSessionReason(reason || getLocalSessionReason(token));
  }
}

async function callMaybeAsync(fn, ...args) {
  if (typeof fn !== 'function') return undefined;
  return await fn(...args);
}

function normalizeApiBase(apiBaseUrl = DEFAULT_API_BASE) {
  return String(apiBaseUrl || DEFAULT_API_BASE).replace(/\/+$/, '');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function emitStartupAuthLog(log, fields) {
  try {
    log(`[auth] startup ${JSON.stringify(fields)}`);
  } catch {
    /* logging must never affect auth gating */
  }
}

async function fetchAuthMeWithRetry(fetchImpl, url, token, log) {
  let lastError = null;
  for (let attempt = 1; attempt <= AUTH_ME_ATTEMPTS; attempt++) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => controller.abort(), AUTH_ME_TIMEOUT_MS)
      : null;
    try {
      const resp = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${token}` },
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (timer) clearTimeout(timer);
      return { resp, attempts: attempt, error: null };
    } catch (err) {
      if (timer) clearTimeout(timer);
      lastError = err;
      if (attempt >= AUTH_ME_ATTEMPTS) break;
      log(`[auth] /auth/me transient failure attempt=${attempt}/${AUTH_ME_ATTEMPTS}: ${err?.message || String(err)}`);
      await sleep(AUTH_ME_RETRY_DELAY_MS);
    }
  }
  return { resp: null, attempts: AUTH_ME_ATTEMPTS, error: lastError };
}

export async function evaluateStartupAuthState({
  apiBaseUrl = DEFAULT_API_BASE,
  tokenName = DEFAULT_TOKEN_NAME,
  isVaultInitialized = () => false,
  getSecret = () => null,
  deleteSecret = () => {},
  getSessionReason = () => null,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  cachePrimed = null,
  log = () => {},
} = {}) {
  const startedAt = Date.now();
  const nowMs = typeof now === 'function' ? now() : now;
  const vaultReady = typeof isVaultInitialized === 'function' ? !!isVaultInitialized() : true;
  const baseLog = {
    vaultInitialized: vaultReady,
    cachePrimed,
    tokenPresent: false,
    authMeStatus: null,
    elapsedMs: 0,
  };
  if (!vaultReady) {
    log('[auth] vault not initialized');
    emitStartupAuthLog(log, {
      ...baseLog,
      authReason: 'vault-not-initialized',
      elapsedMs: Date.now() - startedAt,
    });
    return { showLoginScreen: true, jwtValid: false, token: null, reason: 'vault-not-initialized' };
  }

  let token = null;
  try {
    token = typeof getSecret === 'function' ? (getSecret(tokenName) || null) : null;
  } catch (error) {
    if (error?.code !== 'VAULT_DAMAGED' && error?.vaultDamaged !== true) throw error;
    log(`[auth] vault damage detected (${error?.damageKind || 'unknown'}); preserving signed-in state and opening recovery`);
    emitStartupAuthLog(log, {
      ...baseLog,
      vaultInitialized: vaultReady,
      authReason: 'vault-damaged',
      elapsedMs: Date.now() - startedAt,
    });
    return {
      showLoginScreen: false,
      jwtValid: false,
      token: null,
      reason: 'vault-damaged',
      vaultDamaged: true,
      damageKind: error?.damageKind || 'unknown',
    };
  }
  const tokenPresent = !!token;
  if (!isJwtUsableForStartup(token, nowMs)) {
    const reason = token ? getLocalSessionReason(token, nowMs) : normalizeSessionReason(await callMaybeAsync(getSessionReason));
    if (token) await callMaybeAsync(deleteSecret, tokenName, reason);
    log(`[auth] stored JWT ${reason}`);
    emitStartupAuthLog(log, {
      ...baseLog,
      vaultInitialized: vaultReady,
      tokenPresent,
      authReason: reason,
      elapsedMs: Date.now() - startedAt,
    });
    return { showLoginScreen: true, jwtValid: false, token: null, reason };
  }

  if (typeof fetchImpl !== 'function') {
    log('[auth] fetch unavailable during startup JWT verification');
    emitStartupAuthLog(log, {
      ...baseLog,
      vaultInitialized: vaultReady,
      tokenPresent,
      authReason: 'fetch-unavailable',
      elapsedMs: Date.now() - startedAt,
    });
    return { showLoginScreen: true, jwtValid: false, token: null, reason: 'fetch-unavailable' };
  }

  const { resp, attempts, error } = await fetchAuthMeWithRetry(
    fetchImpl,
    `${normalizeApiBase(apiBaseUrl)}/auth/me`,
    token,
    log,
  );

  if (error) {
    // #auth-persist: a NETWORK error reaching /auth/me (transient abort/timeout after
    // retries) does NOT mean the token is invalid — it means we couldn't verify it.
    // The token already passed local structural/expiry validation above, so TRUST it
    // and enter the dashboard instead of logging a returning user out on a flaky boot
    // (the exact "why am I suddenly signed out?" bug). It gets re-verified on the next
    // authenticated API call. Only a definitive 401/403 (below) actually invalidates and
    // deletes the token. NOTE: do NOT null the token here — pass it through.
    log(`[auth] /auth/me unreachable after ${attempts} attempts (${error?.message || String(error)}); trusting locally-valid stored JWT, will re-verify on next API call`);
    emitStartupAuthLog(log, {
      ...baseLog,
      vaultInitialized: vaultReady,
      tokenPresent,
      authMeStatus: 'network-error',
      authReason: 'verification-deferred',
      elapsedMs: Date.now() - startedAt,
    });
    return { showLoginScreen: false, jwtValid: true, token, reason: 'verification-deferred-network-error', error: error?.message || String(error) };
  }

  try {
    if (resp?.ok) {
      log('[auth] stored JWT verified via /auth/me');
      emitStartupAuthLog(log, {
        ...baseLog,
        vaultInitialized: vaultReady,
        tokenPresent,
        authMeStatus: resp.status,
        authReason: 'verified',
        elapsedMs: Date.now() - startedAt,
      });
      return { showLoginScreen: false, jwtValid: true, token, reason: 'verified' };
    }

    // #auth-persist: a transient SERVER error (5xx) or backpressure (408/429) is NOT an
    // auth failure — the token already passed local structural/expiry validation above, so
    // TRUST it exactly like the network-error path rather than signing a returning user out
    // on a momentary server-side hiccup. Do NOT delete the token; it gets re-verified on the
    // next authenticated API call. Only a definitive 401/403 (below) invalidates + deletes.
    if (resp && (resp.status >= 500 || resp.status === 408 || resp.status === 429)) {
      log(`[auth] /auth/me returned transient status=${resp.status}; trusting locally-valid stored JWT, will re-verify on next API call`);
      emitStartupAuthLog(log, {
        ...baseLog,
        vaultInitialized: vaultReady,
        tokenPresent,
        authMeStatus: resp.status,
        authReason: 'verification-deferred-transient-error',
        elapsedMs: Date.now() - startedAt,
      });
      return { showLoginScreen: false, jwtValid: true, token, reason: 'verification-deferred-transient-error' };
    }

    log(`[auth] stored JWT rejected by /auth/me status=${resp?.status ?? 'unknown'}`);
    if (resp && [401, 403].includes(resp.status)) {
      await callMaybeAsync(deleteSecret, tokenName, 'rejected-token');
    }
    emitStartupAuthLog(log, {
      ...baseLog,
      vaultInitialized: vaultReady,
      tokenPresent,
      authMeStatus: resp?.status ?? 'unknown',
      authReason: `status-${resp?.status ?? 'unknown'}`,
      elapsedMs: Date.now() - startedAt,
    });
    return { showLoginScreen: true, jwtValid: false, token: null, reason: `status-${resp?.status ?? 'unknown'}` };
  } catch (err) {
    log(`[auth] stored JWT verification failed: ${err?.message}`);
    emitStartupAuthLog(log, {
      ...baseLog,
      vaultInitialized: vaultReady,
      tokenPresent,
      authMeStatus: resp?.status ?? 'unknown',
      authReason: 'verification-failed',
      elapsedMs: Date.now() - startedAt,
    });
    return { showLoginScreen: true, jwtValid: false, token: null, reason: 'verification-failed', error: err?.message || String(err) };
  }
}
