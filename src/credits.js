// ============================================================
// Orbit — Credits System (Sivants API Client)
// ============================================================
// Thin async client wrapping api.sivants.com/credits endpoints.
// Server-side balance, transactions, and spend are authoritative.
// Local the local credits file is no longer read or written.

import { getSecretAsync, isVaultInitialized, peekSecret } from './vault.js';
import { normalizeApiUsageCallType } from './verification-input-trim.js';
import { createHash } from 'node:crypto';

const SIVANTS_API_URL = process.env.SIVANTS_API_URL || 'https://api.sivants.com';
const SUBSCRIPTION_ESTIMATE_CALL_TYPES = new Set([
  'claude_subscription',
  'codex_subscription',
  'agy_subscription',
  'grok_subscription',
]);

// ---------------------------------------------------------------------------
// In-process balance cache (30s TTL)
// ---------------------------------------------------------------------------

let _balanceCache = null;
let _balanceCacheAt = 0;
let _balanceCacheJwt = null;
const CACHE_TTL = 30_000;

export function invalidateBalanceCache() {
  _balanceCache = null;
  _balanceCacheAt = 0;
  _balanceCacheJwt = null;
}

// This is an opaque, per-credential comparison key for renderer state only.
// Never expose or persist the JWT itself; the key prevents a cached display for
// one account from being carried into another account after a credential change.
function balanceAccountKey(jwt) {
  return createHash('sha256').update(String(jwt)).digest('hex').slice(0, 16);
}

function balanceFailure({ status, authenticated, error, code, retryable, accountKey }) {
  return {
    status,
    authenticated,
    balance: null,
    transactions: [],
    tier: null,
    is_alpha: false,
    error: error || null,
    code,
    retryable: !!retryable,
    accountKey: accountKey || null,
  };
}

// ---------------------------------------------------------------------------
// JWT helper
// ---------------------------------------------------------------------------

async function getSivantsJwt() {
  try {
    const cached = peekSecret('sivants-jwt');
    if (cached) return cached;

    // `peekSecret` deliberately avoids disk I/O and returns null before the
    // vault cache is warmed. Credits is also the first authenticated request
    // on a cold start, so resolve the initialized vault authoritatively here
    // — via getSecretAsync so a cold-cache key derivation runs on libuv's
    // threadpool (vault-cipher.js deriveKeyAsync) instead of blocking the
    // main event loop.
    return isVaultInitialized() ? ((await getSecretAsync('sivants-jwt')) || null) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Per-message estimate table (for pre-flight UI hints — no server roundtrip)
// ---------------------------------------------------------------------------

const MESSAGE_ESTIMATES = {
  'claude-fable-5-2':  40,
  'claude-haiku-4-5': 1,
  'claude-sonnet-4-6': 5,
  'claude-sonnet-5':   5,
  'claude-fable-5':    25,
  'claude-fable-5-1':  25,
  'claude-opus-5':     25,
  'claude-opus-4-6':   25,
  'claude-opus-4-8': 25,
  'claude-opus-4-7': 25,
  'gemini-3.1-flash-lite': 1,
  'deepseek-flash':        1,
  'deepseek-v4-flash':     1,
  'deepseek-v4-pro':       5,
  'gpt-4o-mini':       1,
  'gpt-4o':            5,
  'o3-mini':           25,
};

const PACKS_FALLBACK = [
  { pack_id: 'starter',  display_name: 'Starter',  price_cents: 500,   credits: 5000,   display_order: 1 },
  { pack_id: 'standard', display_name: 'Standard', price_cents: 1500,  credits: 16200,  display_order: 2 },
  { pack_id: 'pro',      display_name: 'Pro',       price_cents: 4000,  credits: 44800,  display_order: 3 },
  { pack_id: 'studio',   display_name: 'Studio',    price_cents: 10000, credits: 121000, display_order: 4 },
];

let _packsCache = null;
let _packsCacheAt = 0;
const PACKS_CACHE_TTL = 60_000;

export async function getPacks() {
  const now = Date.now();
  if (_packsCache && (now - _packsCacheAt) < PACKS_CACHE_TTL) return _packsCache;

  try {
    const res = await fetch(`${SIVANTS_API_URL}/credits/packs`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const packs = Array.isArray(data) ? data : (Array.isArray(data.packs) ? data.packs : []);
    if (packs.length === 0) throw new Error('empty packs response');
    _packsCache = packs.slice().sort((a, b) => (a.display_order || 0) - (b.display_order || 0));
    _packsCacheAt = now;
    return _packsCache;
  } catch (e) {
    console.warn('[credits] getPacks failed, using fallback:', e.message);
    return PACKS_FALLBACK;
  }
}

// ---------------------------------------------------------------------------
// Balance & Transactions
// ---------------------------------------------------------------------------

/**
 * Get balance + recent transactions from sivants-api.
 * Returns a typed balance outcome. A numeric balance is the only authoritative
 * balance; null is never a synonym for zero.
 */
export async function getBalance({ jwt: suppliedJwt = null, force = false } = {}) {
  const jwt = suppliedJwt || await getSivantsJwt();
  if (!jwt) return balanceFailure({
    status: 'not_signed_in', authenticated: false, code: 'credits_not_signed_in', retryable: false,
  });

  const now = Date.now();
  if (!force && _balanceCache && _balanceCacheJwt === jwt && (now - _balanceCacheAt) < CACHE_TTL) return _balanceCache;
  const accountKey = balanceAccountKey(jwt);

  try {
    const request = { headers: { Authorization: `Bearer ${jwt}` }, signal: AbortSignal.timeout(10_000) };
    let res = await fetch(`${SIVANTS_API_URL}/credits/balance`, request);
    const legacy = res.status === 404;
    if (legacy) res = await fetch(`${SIVANTS_API_URL}/credits`, request);
    if (!res.ok) {
      invalidateBalanceCache();
      if (res.status === 401 || res.status === 403) {
        return balanceFailure({
          status: 'auth_rejected', authenticated: false, error: `HTTP ${res.status}`,
          code: 'credits_auth_rejected', retryable: false, accountKey,
        });
      }
      return balanceFailure({
        status: 'unavailable', authenticated: null, error: `HTTP ${res.status}`,
        code: 'credits_upstream_error', retryable: true, accountKey,
      });
    }
    let data;
    try {
      data = await res.json();
    } catch (error) {
      invalidateBalanceCache();
      return balanceFailure({
        status: 'invalid_response', authenticated: true, error: error?.message || 'Invalid JSON response',
        code: 'credits_invalid_response', retryable: true, accountKey,
      });
    }
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Number.isFinite(data.balance)) {
      invalidateBalanceCache();
      return balanceFailure({
        status: 'invalid_response', authenticated: true, error: 'Missing or invalid balance in response',
        code: 'credits_invalid_response', retryable: true, accountKey,
      });
    }
    // The balance endpoint may omit the account and ledger fields served by /credits.
    if (!legacy && !Array.isArray(data.transactions)) {
      try {
        const ledger = await fetch(`${SIVANTS_API_URL}/credits`, request);
        if (ledger.ok) data = { ...await ledger.json(), ...data };
      } catch { /* The verified balance is still available without the ledger. */ }
    }
    const balance = {
      status: 'ok',
      authenticated: true,
      balance: data.balance,
      included: Number.isFinite(data.included?.granted) && Number.isFinite(data.included?.remaining) ? data.included : null,
      available: data.balance + (Number.isFinite(data.included?.remaining) ? data.included.remaining : 0),
      transactions: Array.isArray(data.transactions) ? data.transactions : [],
      tier: data.tier || null,
      is_alpha: !!data.is_alpha,
      error: null,
      code: null,
      retryable: false,
      accountKey,
      // Forward-compatible: sivants-api will eventually return a `subscription`
      // object with shape { status: 'active'|'inactive'|'trialing', tier, covers: [...] }.
      // canSendMessage() reads this to bypass the credit gate for covered providers.
      subscription: data.subscription || null,
    };
    // A forced read bypasses the old cache but becomes the new authoritative
    // value, so follow-up summary reads and ordinary refreshes cannot revive it.
    _balanceCache = balance;
    _balanceCacheAt = now;
    _balanceCacheJwt = jwt;
    return balance;
  } catch (e) {
    invalidateBalanceCache();
    return balanceFailure({
      status: 'unavailable', authenticated: null, error: e?.message || 'Network error',
      code: 'credits_unavailable', retryable: true, accountKey,
    });
  }
}

/**
 * Get recent transactions. Returns the last `count` from the server response
 * (server returns up to 20; pagination not yet implemented).
 */
export async function getTransactions(count = 20) {
  const data = await getBalance();
  const txns = data.transactions || [];
  return txns.slice(0, count);
}

// Ledger background readers only. Preserve the upstream envelope so the caller
// can reject truncated history; never use the balance or credit amount as USD.
export async function readCreditsLedgerSource(source,{jwt:suppliedJwt}={}) {
  try {
    const jwt=suppliedJwt===undefined?await getSivantsJwt():suppliedJwt;
    if(!jwt)throw new Error('Credits ledger authentication is unavailable');
    const path=source==='pixellab'?'/api/dev/admin/pixellab-ledger':source==='sivants_credits'?'/credits':null;
    if(!path)throw new Error('Unknown credits ledger source');
    const response=await fetch(`${SIVANTS_API_URL}${path}`,{method:'GET',headers:{Authorization:`Bearer ${jwt}`},signal:AbortSignal.timeout(10_000)});
    if(!response.ok)throw new Error('Credits ledger read is unavailable');
    const data=await response.json();
    let subject;
    try {subject=JSON.parse(Buffer.from(jwt.split('.')[1],'base64url').toString()).sub;} catch {}
    const account=data.account_id || data.user_id || subject;
    if(typeof account!=='string' || !account)throw new Error('Credits ledger account identity is unavailable');
    return {data,account:createHash('sha256').update(`sivants:${account}`).digest('hex')};
  } catch {
    // HTTP/parser/credential errors can contain response snippets or headers.
    // Only this fixed message may leave the read-only credential boundary.
    throw new Error('Credits ledger read is unavailable');
  }
}

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------

/**
 * Calculate actual credit cost from token usage via sivants-api /credits/estimate.
 * Falls back to local estimate table if server is unreachable.
 */
export async function calculateCost(model, usage) {
  const jwt = await getSivantsJwt();
  if (!jwt) {
    return _localEstimate(model, usage);
  }
  try {
    const res = await fetch(`${SIVANTS_API_URL}/credits/estimate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        provider: _providerFromModel(model),
        model,
        input_tokens: usage.input || 0,
        output_tokens: usage.output || 0,
      }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return _localEstimate(model, usage);
    const data = await res.json();
    return typeof data.cost === 'number' ? data.cost : _localEstimate(model, usage);
  } catch {
    return _localEstimate(model, usage);
  }
}

function _providerFromModel(model) {
  const normalized = String(model || '').trim().toLowerCase();
  if (normalized.startsWith('claude')) return 'anthropic';
  if (normalized.startsWith('gpt') || normalized.startsWith('o3')) return 'openai';
  if (normalized.startsWith('gemini')) return 'google';
  if (normalized.startsWith('deepseek')) return 'deepseek';
  return 'unknown';
}

const _FALLBACK_RATES = {
  'claude-fable-5-2':  { input: 0.60, output: 3.00 },
  'gpt-6.1-terra':    { input: 0.001, output: 0.005 },
  'claude-haiku-4-5':  { input: 0.05, output: 0.25 },
  'claude-sonnet-4-6': { input: 0.15, output: 0.75 },
  'claude-sonnet-5':   { input: 0.15, output: 0.75 },
  'claude-fable-5':    { input: 0.75, output: 3.75 },
  'claude-fable-5-1':  { input: 0.75, output: 3.75 },
  'claude-opus-5':     { input: 0.75, output: 3.75 },
  'claude-opus-4-6':   { input: 0.75, output: 3.75 },
  'claude-opus-4-8':   { input: 0.75, output: 3.75 },
  'claude-opus-4-7':   { input: 0.75, output: 3.75 },
  'gemini-3.1-flash-lite': { input: 0.02, output: 0.06 },
  'gpt-4o-mini':       { input: 0.01, output: 0.03 },
  'gpt-4o':            { input: 0.13, output: 0.38 },
  'o3-mini':           { input: 0.55, output: 2.2  },
};
const _FALLBACK_MARKUP = 1.12;

function _localEstimate(model, usage) {
  const rates = _FALLBACK_RATES[model];
  if (!rates) {
    return Math.max(1, Math.ceil(((usage.input + usage.output) / 1000) * 0.5 * _FALLBACK_MARKUP));
  }
  const inputCost = (usage.input / 1000) * rates.input;
  const outputCost = (usage.output / 1000) * rates.output;
  return Math.max(1, Math.ceil((inputCost + outputCost) * _FALLBACK_MARKUP));
}

/**
 * Get estimated cost per message for a model (sync, for UI hints).
 */
export function getEstimate(model) {
  return MESSAGE_ESTIMATES[model] || 5;
}

// ---------------------------------------------------------------------------
// BYOK Detection
// ---------------------------------------------------------------------------

export function isByok(provider, getSecretFn) {
  if (provider === 'local') return true;
  try {
    const key = getSecretFn(provider);
    return key !== null && key !== undefined;
  } catch {
    return false;
  }
}

/**
 * Check if a message can be sent (BYOK, active subscription that covers this
 * provider, or sufficient credit balance).
 * Now async because getBalance() calls sivants-api.
 */
export async function canSendMessage(provider, model, getSecretFn, opts = {}) {
  if (isByok(provider, getSecretFn)) {
    return { allowed: true, byok: true };
  }

  // #3982 — Spend-gate cap model. The pre-flight opts in by PASSING
  // subscriptionCapExceeded; legacy callers (chat.js, stripe.js) omit `opts`
  // entirely and keep the original credit-gating behaviour unchanged.
  //   • capModel + under the soft cap  → subscription-covered (free), no balance check.
  //   • capModel + over the soft cap   → skip the subscription bypass below so
  //                                       spend falls through to the credit branches.
  const capModel = Object.prototype.hasOwnProperty.call(opts || {}, 'subscriptionCapExceeded');
  const subscriptionCapExceeded = opts?.subscriptionCapExceeded === true;
  const estimate = getEstimate(model);

  if (capModel && !subscriptionCapExceeded) {
    return { allowed: true, subscription: true, covered: true, estimate };
  }

  const data = await getBalance();

  if (data.authenticated === false) {
    return {
      allowed: false,
      authenticated: false,
      status: data.status || 'not_signed_in',
      reason: data.status === 'auth_rejected'
        ? 'Your Sivants session was rejected. Sign in again to use credits, or add your own API key in the Vault.'
        : 'Sign in to your Sivants account to use credits, or add your own API key in the Vault.',
      estimate,
      balance: null,
      fetchError: data.error || null,
    };
  }

  // Sivants subscription bypass: an active subscription that covers this provider
  // (e.g. Apollo for Google) should not be gated on the credit balance. The
  // sivants-api `/credits` response is expected to populate `subscription:
  // { status: 'active', covers: ['apollo', ...] }` — until that ships this branch
  // is a no-op (forward-compatible). Skipped when over the soft cap (#3982) so
  // over-cap spend rolls to credits instead of riding the subscription free.
  const sub = data.subscription;
  if (!subscriptionCapExceeded && sub && sub.status === 'active' && Array.isArray(sub.covers)) {
    const coverageKey = provider === 'google' ? 'apollo' : provider;
    if (sub.covers.includes(coverageKey)) {
      return { allowed: true, subscription: true, tier: sub.tier || null, estimate };
    }
  }

  // Distinguish "couldn't fetch balance" from "your balance is genuinely zero".
  // getBalance() returns balance:null on HTTP/network errors — the previous
  // behaviour of falling through to balance=0 produced a misleading
  // "Insufficient credits (balance: 0)" message when the real cause was a
  // failed fetch.
  if (data.balance === null || data.balance === undefined) {
    return {
      allowed: false,
      reason: `Couldn't verify your credit balance${data.error ? ` (${data.error})` : ''}. Check your connection and try again, or add your own API key in the Vault.`,
      estimate,
      balance: null,
      fetchError: data.error || null,
      status: data.status || 'unavailable',
    };
  }

  const balance = data.balance;
  if (balance < estimate) {
    return {
      allowed: false,
      reason: `Insufficient credits (balance: ${balance}, estimated cost: ~${estimate}). Add credits or use your own API key.`,
      estimate,
      balance,
    };
  }

  return { allowed: true, byok: false, estimate, balance };
}

// ---------------------------------------------------------------------------
// Spend (over-soft-cap credit deduction) — #3982
// ---------------------------------------------------------------------------

/**
 * Record an over-soft-cap Sivants spend against the user's credit balance.
 * Called by the spend gate AFTER a successful Sivants-billed call when the
 * pre-flight routed it to credits. Computes the credit cost via calculateCost
 * (sivants-api /credits/estimate, local fallback) and POSTs /credits/spend,
 * then invalidates the balance cache so the next read reflects the deduction.
 *
 * Best-effort: never throws. Returns { ok, cost?, reason? }.
 * @param {string} model
 * @param {{input?:number, output?:number, callType?:string, call_type?:string}} usage
 */
export async function spendCredits(model, usage = {}, deps = {}) {
  const callType = usage.callType == null && usage.call_type == null
    ? null
    : normalizeApiUsageCallType(usage.callType ?? usage.call_type);
  // Subscription ingests only record API-rate estimates, never metered spend.
  // Keep this client-side guard aligned with api_usage normalization so the
  // server is not the last line of defense against a mistaken debit.
  if (callType && SUBSCRIPTION_ESTIMATE_CALL_TYPES.has(callType)) {
    return { ok: true, skipped: 'subscription_estimate' };
  }

  const getJwt = deps.getJwt || getSivantsJwt;
  const fetchFn = deps.fetchFn || fetch;
  const calculateCostFn = deps.calculateCost || calculateCost;
  const invalidateCache = deps.invalidateBalanceCache || invalidateBalanceCache;
  const jwt = await getJwt();
  if (!jwt) return { ok: false, reason: 'no_jwt' };
  const normalizedUsage = { input: Number(usage.input) || 0, output: Number(usage.output) || 0 };
  let cost = null;
  try { cost = await calculateCostFn(model, normalizedUsage); } catch { cost = null; }
  try {
    const res = await fetchFn(`${SIVANTS_API_URL}/credits/spend`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        provider: _providerFromModel(model),
        model,
        input_tokens: normalizedUsage.input,
        output_tokens: normalizedUsage.output,
        raw_cost_usd: cost,
        ...(callType ? { call_type: callType } : {}),
      }),
      signal: AbortSignal.timeout(8_000),
    });
    invalidateCache();
    if (!res.ok) {
      if (res.status >= 400 && res.status < 500) {
        console.warn(`[credits] credit spend contract error (HTTP ${res.status}) model=${model} call_type=${callType || 'none'}`);
        return { ok: false, reason: `contract_error HTTP ${res.status}`, cost };
      }
      console.warn(`[credits] credit spend server error (HTTP ${res.status}) model=${model}`);
      return { ok: false, reason: `HTTP ${res.status}`, cost };
    }
    return { ok: true, cost };
  } catch (e) {
    invalidateCache();
    console.warn(`[credits] credit spend network failure model=${model}: ${e?.message || e}`);
    return { ok: false, reason: e.message, cost };
  }
}

// ---------------------------------------------------------------------------
// Deprecated — server-side operations now handled by sivants-api
// ---------------------------------------------------------------------------

export function deductCredits(_amount, _meta = {}) {
  console.warn('[credits] deductCredits() is deprecated — spend is handled server-side via POST /credits/spend. This call is a no-op.');
  return { balance: null, deducted: 0 };
}

export function addCredits(_amount, _meta = {}) {
  console.warn('[credits] addCredits() is deprecated — balance changes are handled server-side (Stripe webhooks / admin grants). This call is a no-op.');
  return { balance: null };
}

export function grantWelcomeCredits() {
  console.warn('[credits] grantWelcomeCredits() is deprecated — welcome bonus is granted server-side on Sivants account signup. This call is a no-op.');
  return { granted: false, balance: null, reason: 'server_side' };
}

// Removed: loadCredits, saveCredits — no longer used

// ---------------------------------------------------------------------------
// Usage Analytics
// ---------------------------------------------------------------------------

/**
 * Get usage summary. Computes aggregates from the transactions array returned
 * by GET /credits (last 20 transactions — analytics are approximate for alpha).
 */
export async function getUsageSummary({ balanceData = null } = {}) {
  const data = balanceData || await getBalance();
  const txns = data.transactions || [];
  const usageTxns = txns.filter(t => t.type === 'usage' || t.type === 'spend');
  const purchaseTxns = txns.filter(t => t.type === 'purchase' || t.type === 'topup' || t.type === 'grant');

  const totalSpent = usageTxns.reduce((sum, t) => sum + Math.abs(t.amount || t.cost || 0), 0);
  const totalPurchased = purchaseTxns.reduce((sum, t) => sum + Math.abs(t.amount || t.credits || 0), 0);

  const byProvider = {};
  for (const t of usageTxns) {
    const p = t.provider || 'unknown';
    byProvider[p] = (byProvider[p] || 0) + Math.abs(t.amount || t.cost || 0);
  }

  const byModel = {};
  for (const t of usageTxns) {
    const m = t.model || 'unknown';
    byModel[m] = (byModel[m] || 0) + Math.abs(t.amount || t.cost || 0);
  }

  const byProject = {};
  for (const t of usageTxns) {
    const p = t.project || 'unknown';
    byProject[p] = (byProject[p] || 0) + Math.abs(t.amount || t.cost || 0);
  }

  const now = Date.now();
  const thirtyDays = 30 * 24 * 60 * 60 * 1000;
  const recentUsage = usageTxns.filter(t => t.date && (now - new Date(t.date).getTime() < thirtyDays));
  const dailySpend = recentUsage.reduce((sum, t) => sum + Math.abs(t.amount || t.cost || 0), 0) / 30;
  const daysRemaining = dailySpend > 0 && data.balance ? Math.round(data.balance / dailySpend) : null;

  return {
    authenticated: data.authenticated,
    status: data.status,
    balance: data.balance,
    tier: data.tier,
    is_alpha: data.is_alpha,
    totalSpent,
    totalPurchased,
    byProvider,
    byModel,
    byProject,
    dailySpend: Math.round(dailySpend * 10) / 10,
    daysRemaining,
    transactionCount: txns.length,
    limitedHistory: true,
  };
}
