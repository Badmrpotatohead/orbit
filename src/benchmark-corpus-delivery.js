import { randomUUID } from 'node:crypto';
import { log } from './logger.js';
import { getSecret, isVaultInitialized, setSecret } from './vault.js';
import { nodeProvisionLabel } from './multi-node.js';
import {
  claimPendingCorpusContribution,
  clearCorpusContributionRemoteRevoke,
  completeCorpusContributionClaim,
  getNextCorpusContributionAttemptAt,
  getPendingCorpusContributionRemoteRevoke,
  markCorpusContributionRemoteRevokeAttempt,
  recordCorpusContributionRemoteRevokeFailure,
  releaseCorpusContributionClaim,
} from './benchmark-corpus-outbox.js';

const DEFAULT_API_BASE_URL = 'https://api.sivants.com';
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 60 * 60_000;
const VERSION_MISMATCH_RETRY_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

function boundedReason(value, fallback = 'Request rejected') {
  const safe = String(value || fallback)
    .replace(/[^a-zA-Z0-9_.:[\] -]/g, '')
    .slice(0, 160)
    .trim();
  return safe || fallback;
}

function failure(code, status, reason) {
  return {
    code,
    status: Number.isInteger(status) ? status : null,
    reason: boundedReason(reason),
  };
}

function schemaRejectionReason(summary) {
  const raw = String(summary.message || summary.error || '');
  const match = raw.match(/(?:at )?([a-zA-Z][a-zA-Z0-9_.\[\]]{0,80}):\s*([a-zA-Z][a-zA-Z0-9 -]{0,80})/);
  return match
    ? `${match[1]}: ${match[2].trim()}`
    : 'Contribution schema was rejected';
}

function exponentialBackoff(attempts) {
  const exponent = Math.max(0, Math.min(10, Number(attempts || 1) - 1));
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * (2 ** exponent));
}

function retryAfterMs(response, nowMs, attempts) {
  const raw = response?.headers?.get?.('retry-after');
  if (raw) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const absolute = Date.parse(raw);
    if (Number.isFinite(absolute) && absolute > nowMs) return absolute - nowMs;
  }
  return exponentialBackoff(attempts);
}

async function responseSummary(response) {
  try {
    const body = await response.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
    return {
      accepted: Number.isInteger(body.accepted) ? body.accepted : null,
      error: boundedReason(body.error, ''),
      message: boundedReason(body.message, ''),
    };
  } catch {
    return {};
  }
}

function requestOptions(method, apiKey, body, timeoutMs) {
  const options = {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
  if (typeof AbortSignal?.timeout === 'function') options.signal = AbortSignal.timeout(timeoutMs);
  return options;
}

export async function resolveCorpusSivantsApiKey({
  forceRegenerate = false,
  fetchImpl = globalThis.fetch,
  apiBaseUrl = DEFAULT_API_BASE_URL,
  getSecretFn = getSecret,
  setSecretFn = setSecret,
  vaultReady = isVaultInitialized,
  provisionLabel = nodeProvisionLabel,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  let ready = false;
  let existing = null;
  try {
    ready = vaultReady();
    if (ready) existing = getSecretFn('sivants-api-key') || null;
  } catch {
    return null;
  }
  if (!ready) return null;
  if (existing && !forceRegenerate) return existing;

  // The session JWT is used only to provision the required sk_ API key. It is
  // never used as the corpus route's Bearer credential.
  let jwt = null;
  try { jwt = getSecretFn('sivants-jwt') || null; } catch { return null; }
  if (!jwt) return null;
  const postKey = () => fetchImpl(`${apiBaseUrl}/api-keys`, requestOptions(
    'POST', jwt, { label: provisionLabel() }, timeoutMs,
  ));

  try {
    let response = await postKey();
    if (response.status === 409) {
      const listResponse = await fetchImpl(`${apiBaseUrl}/api-keys`, requestOptions(
        'GET', jwt, undefined, timeoutMs,
      ));
      if (listResponse.ok) {
        const keys = await listResponse.json().catch(() => []);
        for (const key of (Array.isArray(keys) ? keys : [])) {
          if (!key?.id) continue;
          await fetchImpl(`${apiBaseUrl}/api-keys/${encodeURIComponent(key.id)}`, requestOptions(
            'DELETE', jwt, undefined, timeoutMs,
          )).catch(() => null);
        }
      }
      response = await postKey();
    }
    if (!response.ok) return null;
    const body = await response.json().catch(() => null);
    if (typeof body?.key !== 'string' || !body.key.startsWith('sk_')) return null;
    await setSecretFn('sivants-api-key', body.key, 'sivants-api-key');
    return body.key;
  } catch {
    return null;
  }
}

function defaultOutboxAdapter() {
  return {
    claimPending: claimPendingCorpusContribution,
    completeClaim: completeCorpusContributionClaim,
    releaseClaim: releaseCorpusContributionClaim,
    getPendingRemoteRevoke: getPendingCorpusContributionRemoteRevoke,
    markRemoteRevokeAttempt: markCorpusContributionRemoteRevokeAttempt,
    recordRemoteRevokeFailure: recordCorpusContributionRemoteRevokeFailure,
    clearRemoteRevoke: clearCorpusContributionRemoteRevoke,
    nextAttemptAt: getNextCorpusContributionAttemptAt,
  };
}

export function createCorpusContributionDelivery({
  outbox = defaultOutboxAdapter(),
  fetchImpl = globalThis.fetch,
  getApiKey = options => resolveCorpusSivantsApiKey({ ...options, fetchImpl }),
  apiBaseUrl = DEFAULT_API_BASE_URL,
  now = () => Date.now(),
  idFactory = randomUUID,
  logFn = log,
  timeoutMs = REQUEST_TIMEOUT_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let runPromise = null;
  let retryTimer = null;

  const isoAfter = delayMs => new Date(now() + delayMs).toISOString();

  const scheduleNext = () => {
    if (retryTimer) clearTimer(retryTimer);
    retryTimer = null;
    const nextAttemptAt = outbox.nextAttemptAt();
    if (!nextAttemptAt) return;
    const delay = Math.max(0, Date.parse(nextAttemptAt) - now());
    retryTimer = setTimer(() => {
      retryTimer = null;
      void flush();
    }, delay);
    if (typeof retryTimer?.unref === 'function') retryTimer.unref();
  };

  const recordRevokeFailure = (tombstone, code, status, reason, delayMs) => {
    outbox.recordRemoteRevokeFailure({
      nextAttemptAt: isoAfter(delayMs),
      lastError: failure(code, status, reason),
    });
  };

  const attemptRemoteRevoke = async tombstone => {
    const due = tombstone.nextAttemptAt === null || Date.parse(tombstone.nextAttemptAt) <= now();
    if (!due) return false;
    const forceRegenerate = tombstone.lastError?.code === 'auth';
    let apiKey = null;
    try { apiKey = await getApiKey({ forceRegenerate }); } catch { /* handled as unavailable below */ }
    if (!apiKey || !apiKey.startsWith('sk_')) {
      recordRevokeFailure(tombstone, 'auth', null, 'Sivants API key is unavailable', RETRY_BASE_MS);
      return false;
    }
    outbox.markRemoteRevokeAttempt(new Date(now()).toISOString());
    let response;
    try {
      response = await fetchImpl(
        `${apiBaseUrl}/api/benchmark/corpus/contributions`,
        requestOptions('DELETE', apiKey, undefined, timeoutMs),
      );
    } catch (error) {
      recordRevokeFailure(tombstone, 'network', null, error?.name || 'Network error',
        exponentialBackoff(tombstone.attempts + 1));
      return false;
    }
    if (response.ok) {
      outbox.clearRemoteRevoke();
      return true;
    }
    const summary = await responseSummary(response);
    if (response.status === 401 || response.status === 403) {
      recordRevokeFailure(tombstone, 'auth', response.status, 'Authentication must be refreshed', RETRY_BASE_MS);
    } else if (response.status === 404) {
      recordRevokeFailure(tombstone, 'deployment_mismatch', 404, 'Corpus deletion endpoint is unavailable', VERSION_MISMATCH_RETRY_MS);
    } else if (response.status === 429) {
      recordRevokeFailure(tombstone, 'rate_limited', 429, 'Corpus deletion was rate limited',
        retryAfterMs(response, now(), tombstone.attempts + 1));
    } else {
      recordRevokeFailure(tombstone, 'server', response.status, summary.error || summary.message || 'Corpus deletion failed',
        exponentialBackoff(tombstone.attempts + 1));
    }
    return false;
  };

  const releasePending = (claim, code, status, reason, delayMs, restoreAttempt = false) => {
    outbox.releaseClaim({
      contributionId: claim.contribution.id,
      attemptId: claim.attemptId,
      state: 'pending',
      nextAttemptAt: isoAfter(delayMs),
      lastError: failure(code, status, reason),
      restoreAttempt,
    });
  };

  const sendClaim = async claim => {
    const forceRegenerate = claim.lastError?.code === 'auth';
    let apiKey = null;
    try { apiKey = await getApiKey({ forceRegenerate }); } catch { /* handled as unavailable below */ }
    if (!apiKey || !apiKey.startsWith('sk_')) {
      releasePending(claim, 'auth', null, 'Sivants API key is unavailable', RETRY_BASE_MS, true);
      return 'stop';
    }
    let response;
    try {
      response = await fetchImpl(
        `${apiBaseUrl}/api/benchmark/corpus/contributions`,
        requestOptions('POST', apiKey, claim.contribution, timeoutMs),
      );
    } catch (error) {
      releasePending(claim, 'network', null, error?.name || 'Network error',
        exponentialBackoff(claim.priorAttempts + 1));
      return 'stop';
    }
    const summary = await responseSummary(response);
    if (response.ok) {
      // Phase 2 commits a request transactionally and returns { accepted: count }.
      // A single-item request is acknowledged only when that count is exactly one.
      if (summary.accepted === 1) {
        outbox.completeClaim({ contributionId: claim.contribution.id, attemptId: claim.attemptId });
        return 'continue';
      }
      releasePending(claim, 'protocol_mismatch', response.status,
        'Server did not acknowledge the contribution', VERSION_MISMATCH_RETRY_MS);
      return 'stop';
    }
    if (response.status === 401 || response.status === 403) {
      releasePending(claim, 'auth', response.status, 'Authentication must be refreshed', RETRY_BASE_MS, true);
      return 'stop';
    }
    if (response.status === 400 || response.status === 422) {
      const reason = schemaRejectionReason(summary);
      // An older server that predates schema v2 (migration 133) rejects the
      // version, not the payload. That is a deployment gap, not a bad
      // contribution: keep it and retry after the server catches up. (The v1
      // validator checks root keys first, so it reports the unknown `review`.)
      if (claim.contribution.schemaVersion > 1
          && /contribution\.schemaVersion: unsupported version|contribution\.review: unknown key/.test(reason)) {
        releasePending(claim, 'deployment_mismatch', response.status,
          'Corpus server does not accept reviewed contributions yet', VERSION_MISMATCH_RETRY_MS);
        return 'stop';
      }
      // Same gap for everyday rows (#8587): a server that predates sivants-api
      // #294 does not know `contributionType`. Keep the row and retry later.
      if (claim.contribution.contributionType === 'everyday'
          && /contribution\.contributionType: unknown key|contribution\.[a-zA-Z]+: missing key/.test(reason)) {
        releasePending(claim, 'deployment_mismatch', response.status,
          'Corpus server does not accept everyday contributions yet', VERSION_MISMATCH_RETRY_MS);
        return 'stop';
      }
      logFn(`[benchmark-corpus] schema rejection status=${response.status} reason=${boundedReason(reason)}`);
      outbox.releaseClaim({
        contributionId: claim.contribution.id,
        attemptId: claim.attemptId,
        state: 'failed',
        nextAttemptAt: null,
        lastError: failure('schema', response.status, reason),
      });
      return 'continue';
    }
    if (response.status === 404) {
      releasePending(claim, 'deployment_mismatch', 404, 'Corpus submission endpoint is unavailable', VERSION_MISMATCH_RETRY_MS);
      return 'stop';
    }
    if (response.status === 409) {
      releasePending(claim, 'conflict', 409, summary.error || summary.message || 'Corpus submission conflict',
        VERSION_MISMATCH_RETRY_MS);
      return 'stop';
    }
    if (response.status === 429) {
      releasePending(claim, 'rate_limited', 429, 'Corpus submission was rate limited',
        retryAfterMs(response, now(), claim.priorAttempts + 1));
      return 'stop';
    }
    releasePending(claim, 'server', response.status, summary.error || summary.message || 'Corpus submission failed',
      exponentialBackoff(claim.priorAttempts + 1));
    return 'stop';
  };

  const run = async () => {
    while (true) {
      const tombstone = outbox.getPendingRemoteRevoke();
      if (tombstone?.required) {
        const cleared = await attemptRemoteRevoke(tombstone);
        if (!cleared) break;
        continue;
      }
      const claim = outbox.claimPending({
        attemptId: idFactory(),
        now: new Date(now()).toISOString(),
      });
      if (!claim) break;
      const outcome = await sendClaim(claim);
      if (outcome === 'stop') break;
      // Looping back through the tombstone check prevents a revoke requested
      // during the POST from marking or sending any subsequent local entries.
    }
  };

  function flush() {
    if (runPromise) return runPromise;
    runPromise = run()
      .catch(error => logFn(`[benchmark-corpus] delivery stopped: ${boundedReason(error?.message, 'Unexpected error')}`))
      .finally(() => {
        runPromise = null;
        scheduleNext();
      });
    return runPromise;
  }

  return {
    flush,
    requestRemoteRevoke: flush,
    start() {
      void flush();
    },
    dispose() {
      if (retryTimer) clearTimer(retryTimer);
      retryTimer = null;
    },
  };
}

const defaultDelivery = createCorpusContributionDelivery();

export const flushCorpusContributions = () => defaultDelivery.flush();
export const requestCorpusContributionRemoteRevoke = () => defaultDelivery.requestRemoteRevoke();
export const startCorpusContributionDelivery = () => defaultDelivery.start();
