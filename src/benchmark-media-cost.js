// ============================================================================
// Media benchmark F — actual-charge reconciliation (#7256)
// ----------------------------------------------------------------------------
// This module intentionally has no knowledge of artifact acceptance. A provider
// may charge a generation that later times out, is cancelled, or produces a bad
// artifact, so charge reconciliation must run independently of that verdict.
// ============================================================================

import { localServiceUrl } from './local-origin.js';

const IDENTIFIER_KEYS = new Set(['requestid', 'request_id', 'generationid', 'generation_id']);
const USD_KEYS = ['actual_cost_usd', 'actualCostUsd', 'provider_cost_usd', 'providerCostUsd', 'cost_usd', 'costUsd', 'amount_usd', 'amountUsd'];

function finiteUsd(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function addIdentifier(ids, value) {
  if (value == null) return;
  const text = String(value).trim();
  if (text) ids.add(text);
}

/** Extract only explicitly-named request/generation IDs, never incidental IDs. */
export function exactGenerationIdentifiers(value, ids = new Set()) {
  if (!value || typeof value !== 'object') return ids;
  if (Array.isArray(value)) {
    for (const item of value) exactGenerationIdentifiers(item, ids);
    return ids;
  }
  for (const [key, nested] of Object.entries(value)) {
    if (IDENTIFIER_KEYS.has(key.toLowerCase())) addIdentifier(ids, nested);
    // Providers commonly nest response metadata, but no arbitrary object is
    // searched for a generic "id" because that could join unrelated records.
    if (nested && typeof nested === 'object') exactGenerationIdentifiers(nested, ids);
  }
  return ids;
}

function transactionList(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.transactions)) return payload.transactions;
  return [];
}

function transactionUsd(transaction) {
  for (const key of USD_KEYS) {
    const value = finiteUsd(transaction?.[key]);
    if (value != null) return value;
  }
  return null;
}

/**
 * Reconcile a credit-billed generation to one Image Studio transaction using
 * only an exact request/generation ID. There is deliberately no timestamp,
 * provider, model, or amount-proximity fallback.
 */
export async function reconcileMediaGenerationCharge({ identifiers, fetchImpl = fetch, baseUrl, timeoutMs = 5_000 } = {}) {
  const ids = identifiers instanceof Set
    ? [...identifiers]
    : Array.isArray(identifiers)
      ? identifiers.map((identifier) => String(identifier || '').trim()).filter(Boolean)
      : [...exactGenerationIdentifiers(identifiers)];
  if (!ids.length) {
    return { actualCostUSD: null, usageSource: 'estimate', reconciled: false, reason: 'unreconciled: no exact request or generation identifier' };
  }

  let payload;
  try {
    const url = baseUrl ? new URL('/api/credits/transactions', baseUrl) : localServiceUrl(4854, '/api/credits/transactions');
    const response = await fetchImpl(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`Image Studio transactions returned HTTP ${response.status}`);
    payload = await response.json();
  } catch (err) {
    return { actualCostUSD: null, usageSource: 'estimate', reconciled: false, reason: `unreconciled: transaction lookup failed (${err?.message || err})` };
  }

  const requested = new Set(ids);
  const matches = transactionList(payload).filter((transaction) => {
    const transactionIds = exactGenerationIdentifiers(transaction);
    return [...transactionIds].some((id) => requested.has(id));
  });
  if (matches.length !== 1) {
    return {
      actualCostUSD: null,
      usageSource: 'estimate',
      reconciled: false,
      reason: matches.length ? 'unreconciled: exact identifier matched multiple transactions' : 'unreconciled: no transaction matched an exact request or generation identifier',
    };
  }
  const actualCostUSD = transactionUsd(matches[0]);
  if (actualCostUSD == null) {
    return { actualCostUSD: null, usageSource: 'estimate', reconciled: false, reason: 'unreconciled: exact transaction has no provider-reported USD charge' };
  }
  return { actualCostUSD, usageSource: 'provider_reported', reconciled: true, reason: null };
}

export function mediaBillingSource(config = {}) {
  const explicit = String(config.billingSource ?? config.billing_source ?? '').trim().toLowerCase();
  if (['sivants', 'byok', 'subscription', 'local', 'system'].includes(explicit)) return explicit;
  // Benchmark's existing auth-mode contract calls an API-key run "api".
  // Other media runs go through Image Studio credits unless explicitly local.
  if (String(config.authMode ?? config.auth_mode ?? '').trim().toLowerCase() === 'api') return 'byok';
  if (String(config.authMode ?? config.auth_mode ?? '').trim().toLowerCase() === 'local') return 'local';
  return 'sivants';
}
