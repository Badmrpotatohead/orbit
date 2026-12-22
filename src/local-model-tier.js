// Prompt #7615 — the `local` routing tier.
//
// One GPU serves one run, a locally installed model list is whatever the
// operator's server actually serves, and a local run must never become a paid
// run. Those three facts live here as pure functions so the launch path, the
// Model Tiers UI, the cost estimator and the dispatch-lane accounting all read
// the same answer.
//
// What this module is NOT: a scheduler, a health poller, or a second source of
// model truth. Endpoint requests happen only when the operator opens the model
// dropdown, when the configured host changes, or immediately before a launch.

export const LOCAL_TIER_KEY = 'local';

// Providers that mean "a server the operator runs on their own machine".
// Collected here so `local`, `ollama`, `lmstudio` and `custom` cannot drift
// apart in one caller and stay in sync in another.
export const LOCAL_TIER_PROVIDERS = Object.freeze(['local', 'ollama', 'lmstudio', 'custom']);

const LOCAL_TIER_PROVIDER_SET = new Set(LOCAL_TIER_PROVIDERS);

// The five routing tiers in escalation order. `local` sits first because it is
// the cheapest possible run, not because it is the weakest — it is never
// reached by classification, only by an explicit `complexity: local` tag.
export const ROUTING_COMPLEXITIES = Object.freeze(['local', 'low', 'medium', 'high', 'ludicrous']);

// Endpoints match src/api-executor.js PROVIDERS so a tier with no configured
// host resolves to the address the executor would already have used.
export const LOCAL_TIER_DEFAULT_BASE_URLS = Object.freeze({
  local: 'http://localhost:11434',
  ollama: 'http://localhost:11434',
  lmstudio: 'http://localhost:1234',
  custom: null,
});

// The probe budget for one launch-time reachability request. A local server
// answers in single-digit milliseconds when it is up; a refusal must not delay
// the dispatch tick, so the deadline is short and deliberately not retried.
export const LOCAL_TIER_REQUEST_TIMEOUT_MS = 1500;

// A parked local row is re-offered to the dispatcher on this cadence. It is not
// a poll of the local server: nothing requests the endpoint until a launch is
// actually attempted, at which point exactly one request is made.
export const LOCAL_TIER_RETRY_BACKOFF_MS = 60_000;

export const LOCAL_TIER_UNAVAILABLE_HOLD_REASON = 'local_tier_unreachable';

// #8579 — a queued task whose coding agent is not installed or not signed in
// WAITS. Orbit's own model never builds it and the row is never failed for the
// lack of an agent. The hold rides the same pre-launch waiting lifecycle as the
// local-tier hold above, and is re-offered on the same bounded lifecycle recheck.
export const NO_AGENT_AVAILABLE_HOLD_REASON = 'no_agent_available';
export const NO_AGENT_RETRY_BACKOFF_MS = LOCAL_TIER_RETRY_BACKOFF_MS;

export function noAgentAvailableMessage(agentLabel) {
  const agent = String(agentLabel || '').trim() || 'a coding agent';
  return `Waiting for a coding agent. Install or sign in to ${agent} and this task starts.`;
}

/**
 * The built-in model names are a LAST RESORT. Anything reachable overrides
 * them, and the UI must label them as undetected. They are deliberately not
 * used to answer "what can this endpoint serve".
 */
export const LOCAL_TIER_FALLBACK_MODELS = Object.freeze({
  local: Object.freeze(['qwen2.5-coder:7b', 'qwen2.5-coder:32b', 'llama3.1:8b', 'deepseek-coder-v2:16b']),
  ollama: Object.freeze(['qwen2.5-coder:7b', 'qwen2.5-coder:32b', 'llama3.1:8b', 'deepseek-coder-v2:16b']),
  lmstudio: Object.freeze(['qwen2.5-coder-7b-instruct', 'llama-3.1-8b-instruct', 'deepseek-coder-v2-lite-instruct']),
  custom: Object.freeze(['custom-model']),
});

export const LOCAL_TIER_FALLBACK_LABEL = 'built-in defaults — endpoint not detected';

export function isLocalTierProvider(provider) {
  return LOCAL_TIER_PROVIDER_SET.has(String(provider || '').trim().toLowerCase());
}

export function isLocalTierComplexity(complexity) {
  return String(complexity || '').trim().toLowerCase() === LOCAL_TIER_KEY;
}

/**
 * Read the tier name a queue row asks for. Only an explicit tag or an explicit
 * stamped complexity counts; a row that says nothing is not local.
 */
export function rowRequestsLocalTier(row = {}) {
  const stamped = String(row?.complexity || '').trim().toLowerCase();
  if (stamped) return stamped === LOCAL_TIER_KEY;
  let metadata = row?.metadata;
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch { metadata = null; }
  }
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    if (String(metadata.complexity || '').trim().toLowerCase() === LOCAL_TIER_KEY) return true;
    if (String(metadata.tier || '').trim().toLowerCase() === LOCAL_TIER_KEY) return true;
  }
  return /^\s*complexity\s*:\s*local\b/im.test(String(row?.content || ''));
}

/**
 * Resolve the address a local tier will talk to. An explicitly configured host
 * wins; the provider's executor default is the fallback, never a discovery.
 */
export function resolveLocalTierEndpoint({ complexity = null, tierConfig = null, provider = null } = {}) {
  const tier = tierConfig && typeof tierConfig === 'object' ? tierConfig : {};
  const resolvedProvider = String(tier.provider || provider || '').trim().toLowerCase() || null;
  const configured = String(tier.host || tier.customBaseUrl || '').trim();
  const fallback = resolvedProvider ? (LOCAL_TIER_DEFAULT_BASE_URLS[resolvedProvider] || null) : null;
  const baseUrl = configured || fallback || null;
  return Object.freeze({
    complexity: complexity || null,
    provider: resolvedProvider,
    configured: !!configured,
    baseUrl,
    // A bare host name with no scheme is what an operator types; normalize it
    // here so every caller (executor, UI, probe) reaches the same origin.
    address: baseUrl || null,
    path: resolvedProvider === 'ollama' ? '/api/tags' : '/v1/models',
  });
}

function trimTrailingSlash(value) {
  return String(value || '').replace(/\/+$/, '');
}

export function localModelListUrl(endpoint) {
  const base = trimTrailingSlash(endpoint?.baseUrl);
  if (!base) return null;
  return `${base}${endpoint.path || '/v1/models'}`;
}

/** Ollama `/api/tags` names live in `models[].name` (and `model`). */
export function parseOllamaModelList(payload) {
  const models = Array.isArray(payload?.models) ? payload.models : [];
  return models
    .map((model) => String(model?.name || model?.model || '').trim())
    .filter(Boolean);
}

/** OpenAI-compatible `/v1/models` names live in `data[].id`. */
export function parseOpenAiModelList(payload) {
  const models = Array.isArray(payload?.data) ? payload.data : [];
  return models
    .map((model) => String(model?.id || '').trim())
    .filter(Boolean);
}

export function parseLocalModelList(payload, { provider = null, path = null } = {}) {
  const resolvedPath = path || (String(provider || '').trim().toLowerCase() === 'ollama' ? '/api/tags' : '/v1/models');
  return resolvedPath === '/api/tags' ? parseOllamaModelList(payload) : parseOpenAiModelList(payload);
}

function uniqueSorted(ids) {
  return [...new Set(ids.map((id) => String(id || '').trim()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Read one request from the configured endpoint and report what it serves.
 *
 * `source: 'live'` means the endpoint answered and these are its models.
 * `source: 'fallback'` means it did not, and the caller must tell the operator
 * that these are built-in names rather than installed ones.
 */
export async function fetchLocalModelList({
  baseUrl = null,
  provider = 'ollama',
  fetchImpl = globalThis.fetch,
  timeoutMs = LOCAL_TIER_REQUEST_TIMEOUT_MS,
  signal = null,
} = {}) {
  const endpoint = Object.freeze({
    provider: String(provider || '').trim().toLowerCase(),
    baseUrl: trimTrailingSlash(baseUrl) || null,
    path: String(provider || '').trim().toLowerCase() === 'ollama' ? '/api/tags' : '/v1/models',
  });
  const url = localModelListUrl(endpoint);
  const fallbackModels = LOCAL_TIER_FALLBACK_MODELS[endpoint.provider] || [];
  const fallback = Object.freeze({
    ok: false,
    source: 'fallback',
    label: LOCAL_TIER_FALLBACK_LABEL,
    models: Object.freeze([...fallbackModels]),
    endpoint,
    url,
    error: null,
  });
  if (!url || typeof fetchImpl !== 'function') {
    return Object.freeze({ ...fallback, error: url ? 'no-fetch' : 'no-endpoint' });
  }

  let timer = null;
  const controller = new AbortController();
  if (typeof signal?.addEventListener === 'function') signal.addEventListener('abort', () => controller.abort(), { once: true });
  try {
    if (Number(timeoutMs) > 0) {
      timer = setTimeout(() => controller.abort(), Number(timeoutMs));
      timer.unref?.();
    }
    const response = await fetchImpl(url, { method: 'GET', signal: controller.signal, headers: { accept: 'application/json' } });
    if (!response || response.ok === false) {
      return Object.freeze({ ...fallback, error: `http-${response?.status ?? 'error'}` });
    }
    const payload = typeof response.json === 'function' ? await response.json() : null;
    const models = uniqueSorted(parseLocalModelList(payload, { provider: endpoint.provider, path: endpoint.path }));
    if (models.length === 0) {
      // An endpoint that answers with an empty list is a live endpoint with
      // nothing installed — not a down endpoint, so it must not be masked by
      // the built-in names.
      return Object.freeze({
        ok: true, source: 'live', label: 'installed on this endpoint', models: Object.freeze([]), endpoint, url, error: null,
      });
    }
    return Object.freeze({
      ok: true, source: 'live', label: 'installed on this endpoint', models: Object.freeze(models), endpoint, url, error: null,
    });
  } catch (err) {
    return Object.freeze({ ...fallback, error: String(err?.name === 'AbortError' ? 'timeout' : (err?.message || err || 'unreachable')) });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * One request, no retry, no poller. Reachability is exactly "did the model
 * list request answer".
 */
export async function probeLocalEndpoint({
  baseUrl = null,
  provider = 'ollama',
  fetchImpl = globalThis.fetch,
  timeoutMs = LOCAL_TIER_REQUEST_TIMEOUT_MS,
} = {}) {
  const result = await fetchLocalModelList({ baseUrl, provider, fetchImpl, timeoutMs });
  return Object.freeze({
    reachable: result.ok === true,
    address: result.endpoint?.baseUrl || trimTrailingSlash(baseUrl) || null,
    url: result.url,
    error: result.ok === true ? null : result.error,
    models: result.models,
  });
}

/**
 * The operator-facing refusal. It names the address so the operator knows which
 * server to start, and — when no local tier was ever configured — names the
 * toggle that reveals the card instead of blaming a missing server.
 */
export function localTierUnreachableMessage({ address = null, configured = true, reason = null } = {}) {
  const where = address ? ` at ${address}` : '';
  const noFallback = 'No paid model was used, and Orbit will not fall back to one.';
  if (!configured) {
    return `Refused: this prompt is tagged "complexity: local" but no local model tier is configured. Turn on "Show local model tier" in Settings → Model Tiers, point it at your local server, pick one of its models, then approve again. ${noFallback}`;
  }
  const detail = reason ? ` (${reason})` : '';
  return `Refused: this prompt is tagged "complexity: local" but no local model server answered${where}${detail}. Start your local server and re-approve. ${noFallback}`;
}

export function localTierUnreachableTerminalReason({ address, configured, reason }) {
  return Object.freeze({
    state: 'LOCAL_TIER_UNREACHABLE',
    headline: localTierUnreachableMessage({ address, configured, reason }),
    retryable: true,
    evidence: {
      tier: LOCAL_TIER_KEY,
      address: address || null,
      configured: !!configured,
      probeError: reason || null,
      paidFallbackUsed: false,
    },
  });
}

/**
 * A local run costs nothing and never consumes subscription or metered API
 * quota. There is no price chip for it — the UI shows a "local" chip instead.
 */
export const LOCAL_TIER_RUN_COST = Object.freeze({
  usd: 0,
  chip: 'local',
  countsAgainstSubscriptionQuota: false,
  countsAgainstApiQuota: false,
  label: 'Free — runs on your machine',
});

export function localTierCostEstimate() {
  return LOCAL_TIER_RUN_COST;
}

/** Local tiers carry no fallback by construction, whatever config says. */
export function localTierFallbackRefusal({ complexity = null, provider = null, failedProvider = null } = {}) {
  if (isLocalTierComplexity(complexity) || isLocalTierProvider(provider) || isLocalTierProvider(failedProvider)) {
    return 'No fallback — local only. A local run never becomes a paid run.';
  }
  return null;
}

/**
 * One GPU serves one local run. This is a *lane reservation inside the existing
 * project dispatch cap* (src/queue-live-slot-accounting.js), not a second
 * scheduler: the dispatcher already counts lanes and declines a dispatch when
 * none is free, and this only makes a local row wait while another local row
 * holds a lane.
 */
export const LOCAL_TIER_MAX_CONCURRENT = 1;

export function localTierLaneAvailable(localOccupied = 0) {
  return Math.max(0, Number(localOccupied) || 0) < LOCAL_TIER_MAX_CONCURRENT;
}

export function countLocalTierLanes(entries = [], { isLocalRow = null } = {}) {
  if (typeof isLocalRow !== 'function') return 0;
  let count = 0;
  for (const entry of entries) {
    if (isLocalRow(entry)) count += 1;
  }
  return count;
}

export function localTierLaneRefusalMessage() {
  return 'Waiting: a local-model run is already holding the lane. One GPU serves one local run at a time.';
}
