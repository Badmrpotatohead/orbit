// #8581 — the single AI access gate. Every Orbit request to a model provider asks
// this gate first. A call goes ahead only when both hold:
//   (a) the person's own saved provider key covers the call (any call type), or
//       the call type is one of the allowed Sivants-paid types below AND a
//       Sivants subscription / running trial is reported by the account;
//   (b) the per-project paidLlmVerification setting has not turned it off.
// #8627a — the allowed list limits only the Sivants-paid route.
// A refused call throws AI_ACCESS_REQUIRED. Callers must not retry it and must
// not fall back to another provider: the refusal is the answer.
//
// Access priority: own key first (calls go straight to that provider on that
// key; Orbit's account is never read), then the Sivants account's aiAccess
// field, then nothing. Signed out, offline, an unreadable response or a missing
// field all count as no access.
import { isPaidLlmVerificationDisabled } from './paid-llm-verification.js';
import { PROVIDER_KEY_ALIASES, getCanonicalProviderName } from './provider-key-aliases.js';

export const AI_ACCESS_REQUIRED = 'AI_ACCESS_REQUIRED';

export const AI_ACCESS_ALLOWED_CALL_TYPES = Object.freeze([
  'apollo_review',
  'presence_check',
  'semantic_diff',
  'security_scan',
  'benchmark_review',
  'benchmark_review_consolidation',
  // Meeting assistant only. Its Codex, Muse, Grok and own-Claude-key routes
  // are separate agents and never reach this gate.
  'apollo_chat',
  // #8614 — orbit_plan_check's optional second pass over the deterministic
  // decision match. Without access the check stays deterministic.
  'plan_check',
  // The Wiki's own subscription-only route also checks coverage at the spend gate.
  'wiki_curator',
]);
const ALLOWED = new Set(AI_ACCESS_ALLOWED_CALL_TYPES);
// apollo_chat is allowed for the meeting assistant only; its calls carry this
// surface. Any other apollo_chat caller is refused like an unlisted call type.
export const AI_ACCESS_MEETING_SURFACE = 'meeting_assistant';
export const AI_ACCESS_WIKI_CURATOR_SURFACE = 'wiki_curator';

export const AI_CHECKS_OFF_MESSAGE = 'Independent checks are off. Connect your own AI service or subscribe';

// The plan is re-read after this long, and immediately after a 402.
export const AI_ACCESS_CACHE_TTL_MS = 15 * 60 * 1000;

// Own-key providers in preference order, with the model used when the call's
// own model belongs to another provider.
export const OWN_KEY_PROVIDERS = Object.freeze(['anthropic', 'openai', 'google', 'deepseek']);
export const OWN_KEY_DEFAULT_MODELS = Object.freeze({
  anthropic: 'claude-haiku-5-5',
  openai: 'gpt-6-luna',
  google: 'gemini-3.5-flash',
  deepseek: 'deepseek-flash',
});
export const OWN_KEY_HOSTS = Object.freeze({
  anthropic: 'api.anthropic.com',
  openai: 'api.openai.com',
  google: 'generativelanguage.googleapis.com',
  deepseek: 'api.deepseek.com',
});
// Vault names Orbit itself provisions. They are Orbit's key, not the person's.
const ORBIT_HELD_KEY_NAMES = new Set(['sivants-google-api-key']);

export function normalizeAiAccess(raw) {
  const none = { plan: 'none', trialEndsAt: null };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return none;
  const plan = raw.plan === 'subscribed' || raw.plan === 'trial' ? raw.plan : 'none';
  const trialEndsAt = typeof raw.trialEndsAt === 'string' && Number.isFinite(Date.parse(raw.trialEndsAt))
    ? raw.trialEndsAt
    : null;
  return { plan, trialEndsAt };
}

// A trial counts only while its end date is readable and still ahead.
export function aiAccessIsActive(aiAccess, now = Date.now()) {
  const access = normalizeAiAccess(aiAccess);
  if (access.plan === 'subscribed') return true;
  if (access.plan !== 'trial' || !access.trialEndsAt) return false;
  return Date.parse(access.trialEndsAt) > now;
}

export function aiTrialDaysLeft(aiAccess, now = Date.now()) {
  const access = normalizeAiAccess(aiAccess);
  if (access.plan !== 'trial' || !access.trialEndsAt) return null;
  const ms = Date.parse(access.trialEndsAt) - now;
  return ms > 0 ? Math.ceil(ms / 86_400_000) : 0;
}

export function modelProvider(model) {
  const id = String(model || '').trim().toLowerCase();
  if (id.startsWith('claude-')) return 'anthropic';
  if (id.startsWith('gemini-')) return 'google';
  if (id.startsWith('deepseek')) return 'deepseek';
  if (id.startsWith('gpt-') || /^o\d/.test(id)) return 'openai';
  return null;
}

// The person's own saved provider key, if any. The provider of the call's own
// model wins when the person holds that key; otherwise the preference order.
function resolveSavedKeyFor(getSecret, provider) {
  if (typeof getSecret !== 'function') return null;
  for (const name of PROVIDER_KEY_ALIASES[provider] || []) {
    if (ORBIT_HELD_KEY_NAMES.has(name)) continue;
    try {
      const value = getSecret(name);
      if (typeof value === 'string' && value.trim()) return value.trim();
    } catch { /* a locked or missing vault means no key */ }
  }
  return null;
}

export function resolveOwnProviderKey(getSecret, preferredProvider = null) {
  if (typeof getSecret !== 'function') return null;
  const read = (provider) => resolveSavedKeyFor(getSecret, provider);
  const order = OWN_KEY_PROVIDERS.includes(preferredProvider)
    ? [preferredProvider, ...OWN_KEY_PROVIDERS.filter((p) => p !== preferredProvider)]
    : OWN_KEY_PROVIDERS;
  for (const provider of order) {
    const key = read(provider);
    if (key) return { provider, key };
  }
  return null;
}

export function ownKeyModel(provider, requestedModel) {
  return modelProvider(requestedModel) === provider ? String(requestedModel).trim() : OWN_KEY_DEFAULT_MODELS[provider];
}

export function decideAiAccess({ callType, dispatchCallType = null, project = null, surface = null, config = null, ownKey = null, aiAccess = null, ownKeyListedOnly = false, now = Date.now() } = {}) {
  const types = [...new Set([callType, dispatchCallType].map((t) => String(t || '').trim()).filter(Boolean))];
  if (!types.length) return { allowed: false, reason: 'call_type_not_allowed', callType: null };
  const paidOff = () => types.some((t) => isPaidLlmVerificationDisabled(config, project, t));
  const listRefusal = () => {
    if (types.some((t) => !ALLOWED.has(t))) {
      return { allowed: false, reason: 'call_type_not_allowed', callType: types.find((t) => !ALLOWED.has(t)) || null };
    }
    if (types.includes('apollo_chat') && surface !== AI_ACCESS_MEETING_SURFACE) {
      return { allowed: false, reason: 'call_type_not_allowed', callType: 'apollo_chat' };
    }
    if (types.includes('wiki_curator') && surface !== AI_ACCESS_WIKI_CURATOR_SURFACE) {
      return { allowed: false, reason: 'call_type_not_allowed', callType: 'wiki_curator' };
    }
    return null;
  };
  // #8627a — the person's own key works for every call type; the allowed list
  // and the meeting-only rule limit only the Sivants-paid route. The one
  // exception is `ownKeyListedOnly`, set by the callSivants dispatcher gate
  // (decide/authorize), whose internal job types stay refused as before.
  if (!types.includes('wiki_curator') && ownKey?.provider && ownKey?.key) {
    const refusal = ownKeyListedOnly ? listRefusal() : null;
    if (refusal) return refusal;
    if (paidOff()) return { allowed: false, reason: 'paid_verification_off', callType: types[0] };
    return { allowed: true, route: 'own_key', provider: ownKey.provider, key: ownKey.key, callType: types[0] };
  }
  const refusal = listRefusal();
  if (refusal) return refusal;
  if (paidOff()) return { allowed: false, reason: 'paid_verification_off', callType: types[0] };
  if (aiAccessIsActive(aiAccess, now)) return { allowed: true, route: 'sivants', callType: types[0] };
  return { allowed: false, reason: 'no_access', callType: types[0] };
}

export function createAiAccessRequiredError(decision = {}) {
  const reason = decision.reason || 'no_access';
  const message = reason === 'call_type_not_allowed'
    ? `AI call type '${decision.callType || 'unknown'}' is not an allowed paid call type.`
    : reason === 'paid_verification_off'
      ? 'Paid LLM verification is turned off for this project.'
      : reason === 'own_key_saved'
        ? 'Your own AI service key is saved, so Orbit will not use the Sivants proxy for this call.'
        : AI_CHECKS_OFF_MESSAGE;
  return Object.assign(new Error(message), {
    name: 'AiAccessRequiredError',
    code: AI_ACCESS_REQUIRED,
    reason,
    callType: decision.callType || null,
    retryable: false,
    executionPhase: 'not_dispatched',
  });
}

export function isAiAccessRequiredError(err) {
  return err?.code === AI_ACCESS_REQUIRED;
}

// Reads aiAccess from the Sivants account response (GET /auth/me) and caches it
// for at most AI_ACCESS_CACHE_TTL_MS. Only a readable 200 is cached; signed out,
// offline and non-200 answers are 'none' and are asked again on the next call.
export function createAiAccessAccount({ resolveJwt, fetchFn = (...args) => fetch(...args), now = () => Date.now(), ttlMs = AI_ACCESS_CACHE_TTL_MS, timeoutMs = 10_000 } = {}) {
  let cache = null;
  let inFlight = null;
  const none = (source) => ({ plan: 'none', trialEndsAt: null, source });
  async function load(jwt) {
    try {
      const res = await fetchFn('https://api.sivants.com/auth/me', {
        headers: { Authorization: `Bearer ${jwt}` },
        ...(typeof AbortSignal?.timeout === 'function' ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      });
      if (!res?.ok) return none('unavailable');
      const body = await res.json();
      const access = { ...normalizeAiAccess(body?.aiAccess), source: 'account' };
      cache = { jwt, at: now(), access };
      return access;
    } catch {
      return none('offline');
    }
  }
  return {
    async read({ force = false } = {}) {
      let jwt = null;
      try { jwt = resolveJwt?.() || null; } catch { jwt = null; }
      if (!jwt) { cache = null; return none('signed_out'); }
      if (!force && cache && cache.jwt === jwt && now() - cache.at < ttlMs) return cache.access;
      if (!force && inFlight) return inFlight;
      const pending = load(jwt).finally(() => { if (inFlight === pending) inFlight = null; });
      inFlight = pending;
      return pending;
    },
    invalidate() { cache = null; },
    peek() { return cache?.access || null; },
  };
}

// The gate itself. `authorize` returns the route for an allowed call and throws
// AI_ACCESS_REQUIRED for every other call, before any request leaves Orbit.
export function createAiAccessGate({ getConfig = () => null, getSecret = null, account = null, now = () => Date.now() } = {}) {
  async function decide({ callType, dispatchCallType = null, project = null, surface = null, model = null } = {}) {
    let config = null;
    try { config = getConfig?.() || null; } catch { config = null; }
    const request = { callType, dispatchCallType, project, surface, config, ownKeyListedOnly: true };
    const ownKey = [callType, dispatchCallType].includes('wiki_curator')
      ? null : resolveOwnProviderKey(getSecret, modelProvider(model));
    if (ownKey) return decideAiAccess({ ...request, ownKey, now: now() });
    // Sivants route: an unlisted call type or an off switch refuses before the account is read.
    const pre = decideAiAccess({ ...request, now: now() });
    if (pre.reason === 'call_type_not_allowed' || pre.reason === 'paid_verification_off') return pre;
    const aiAccess = account ? await account.read() : null;
    return decideAiAccess({ ...request, aiAccess, now: now() });
  }
  return {
    decide,
    async authorize(request = {}) {
      const decision = await decide(request);
      if (!decision.allowed) throw createAiAccessRequiredError(decision);
      return decision;
    },
    // A Sivants proxy transport may only be used on the 'sivants' route.
    async authorizeSivantsProxy(request = {}) {
      const decision = await decide(request);
      if (!decision.allowed) throw createAiAccessRequiredError(decision);
      if (decision.route !== 'sivants') throw createAiAccessRequiredError({ reason: 'own_key_saved', callType: decision.callType });
      return decision;
    },
    // A direct provider call on the person's own key. Any call type is allowed
    // when a key for that provider is saved; without one it is refused. The
    // project setting still applies and the account is not read.
    async authorizeOwnKey(request = {}) {
      let config = null;
      try { config = getConfig?.() || null; } catch { config = null; }
      const provider = getCanonicalProviderName(request.provider) || null;
      const saved = provider ? resolveSavedKeyFor(getSecret, provider) : null;
      const decision = decideAiAccess({ ...request, config, ownKey: saved ? { provider, key: 'held-by-caller' } : null, now: now() });
      if (decision.reason === 'call_type_not_allowed') {
        // Unlisted type, no saved key: nothing else can pay for it.
        throw createAiAccessRequiredError({ reason: 'no_access', callType: decision.callType });
      }
      if (!decision.allowed) throw createAiAccessRequiredError(decision);
      return { ...decision, key: undefined };
    },
    // Called when a provider answers 402: the plan may have ended, so the next
    // decision must not reuse the cached one.
    async onProviderFailure(err) {
      const status = Number(err?.status ?? err?.httpStatus);
      if (status === 402 && account) await account.read({ force: true }).catch(() => null);
    },
    async status() {
      const ownKey = resolveOwnProviderKey(getSecret);
      const aiAccess = ownKey ? null : (account ? await account.read() : null);
      const access = normalizeAiAccess(aiAccess);
      return {
        ownKeyProvider: ownKey?.provider || null,
        plan: access.plan,
        trialEndsAt: access.trialEndsAt,
        trialDaysLeft: aiTrialDaysLeft(access, now()),
        active: !!ownKey || aiAccessIsActive(access, now()),
        route: ownKey ? 'own_key' : (aiAccessIsActive(access, now()) ? 'sivants' : 'none'),
      };
    },
  };
}

// Process-wide gate. Orbit's server configures it at startup; until then every
// call is refused, so an unconfigured host can never reach a provider.
let configuredGate = null;
export function configureAiAccessGate(gate) { configuredGate = gate || null; return configuredGate; }
export function isAiAccessGateConfigured() { return configuredGate !== null; }
export function getAiAccessGate() {
  return configuredGate || {
    decide: async (request = {}) => ({ allowed: false, reason: 'no_access', callType: request.callType || null }),
    authorize: async (request = {}) => { throw createAiAccessRequiredError({ reason: 'no_access', callType: request.callType }); },
    authorizeSivantsProxy: async (request = {}) => { throw createAiAccessRequiredError({ reason: 'no_access', callType: request.callType }); },
    authorizeOwnKey: async (request = {}) => { throw createAiAccessRequiredError({ reason: 'no_access', callType: request.callType }); },
    onProviderFailure: async () => {},
    status: async () => ({ ownKeyProvider: null, plan: 'none', trialEndsAt: null, trialDaysLeft: null, active: false, route: 'none' }),
  };
}
