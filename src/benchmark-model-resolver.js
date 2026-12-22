import { DEFAULT_MODEL_PRICE_TABLE, resolvePricingEntry } from './model-prices.js';
import { loadOpenCodeGoPriceTable, OPENCODE_GO_PROVIDER_ID } from './opencode-go-usage.js';
import {
  BENCHMARK_VERIFIED_VISION_MODELS,
  MODEL_REGISTRY,
  canonicalModelId as canonicalRegistryModelId,
} from './model-registry.js';

export const BENCHMARK_SUPPORT_VALUES = Object.freeze(['supported', 'unsupported', 'unknown']);
export const VISION_CAPABILITY_VALUES = Object.freeze(['supported', 'unsupported', 'unknown']);

const PROVIDER_ALIASES = Object.freeze({
  anthropic: 'anthropic',
  claude: 'anthropic',
  openai: 'openai',
  codex: 'openai',
  google: 'google',
  gemini: 'google',
  xai: 'xai',
  'x-ai': 'xai',
  deepseek: 'deepseek',
  ollama: 'ollama',
});

const ADAPTER_PROVIDER = Object.freeze({
  anthropic: 'anthropic',
  openai: 'openai',
  google: 'gemini',
  xai: 'xai',
  deepseek: 'deepseek',
  ollama: 'ollama',
});

const RUNNER_PRICE_PROVIDER = new Map([
  ['agy', 'google'],
  ['opencode', OPENCODE_GO_PROVIDER_ID],
]);
const OPENCODE_GO_PREFIX = `${OPENCODE_GO_PROVIDER_ID}/`;

// Canonical ids and provider endpoint aliases are owned by model-registry.js.
export { BENCHMARK_VERIFIED_VISION_MODELS };

const IMAGE_REQUEST_PATHS = new Set(['anthropic', 'openai', 'google', 'xai', 'deepseek', 'ollama']);
const OPTIONAL_SETTING_KEYS = Object.freeze([
  'effort', 'authMode', 'contextLoad', 'expectedProxied', 'baseUrl', 'tier', 'runner', 'agent',
  'systemPrompt', 'maxTokens', 'outputSchema',
]);

function text(value) {
  return String(value ?? '').trim();
}

export function canonicalProvider(provider) {
  const normalized = text(provider).toLowerCase();
  return PROVIDER_ALIASES[normalized] || normalized;
}

export function canonicalModelId(provider, model) {
  const canonical = canonicalProvider(provider);
  const exact = text(model);
  return canonicalRegistryModelId(canonical, exact);
}

function registryModel(provider, model) {
  const canonical = canonicalProvider(provider);
  const exact = text(model);
  return (MODEL_REGISTRY[canonical] || []).find((entry) => (
    entry.id === exact || entry.aliases.includes(exact)
  )) || null;
}

export function canonicalModelKey(provider, model) {
  const canonical = canonicalProvider(provider);
  const exact = canonicalModelId(canonical, model);
  return canonical && exact ? `${canonical}:${exact}` : null;
}

export function benchmarkRunnerPriceProvider({ provider, model }) {
  const canonical = canonicalProvider(provider);
  if (canonical === 'opencode' && !text(model).startsWith(OPENCODE_GO_PREFIX)) return null;
  return RUNNER_PRICE_PROVIDER.get(canonical) ?? null;
}

export function benchmarkAdapterProvider(provider) {
  return ADAPTER_PROVIDER[canonicalProvider(provider)] || canonicalProvider(provider);
}

function catalogEntries(appConfig = {}) {
  const state = appConfig?.settings?.modelState;
  if (!state || typeof state !== 'object') return [];
  return Object.entries(state).flatMap(([provider, entries]) =>
    (Array.isArray(entries) ? entries : []).filter(Boolean).map((entry) => ({
      ...entry,
      provider: canonicalProvider(entry.provider || provider),
      model: canonicalModelId(entry.provider || provider, entry.id),
    })));
}

function configuredRoles(appConfig, modelKey) {
  if (!modelKey) return [];
  return Object.entries(appConfig?.modelTiers || {})
    .filter(([, cfg]) => canonicalModelKey(cfg?.provider, cfg?.model) === modelKey)
    .map(([role]) => role);
}

function intersectCapability(...values) {
  if (values.includes('unsupported')) return 'unsupported';
  if (values.every((value) => value === 'supported')) return 'supported';
  return 'unknown';
}

export function resolveVisionCapability({ provider, model, catalogEntry = null } = {}) {
  const canonical = canonicalProvider(provider);
  const exact = canonicalModelId(canonical, model);
  const registryEntry = registryModel(canonical, exact);
  let modelCapability = registryEntry
    ? (registryEntry.benchmarkVision ? 'supported' : 'unsupported')
    : 'unknown';
  if (catalogEntry && catalogEntry.category && catalogEntry.category !== 'chat') modelCapability = 'unsupported';

  const adapterCapability = ADAPTER_PROVIDER[canonical] ? 'supported' : 'unsupported';
  const requestPathCapability = IMAGE_REQUEST_PATHS.has(canonical) ? 'supported' : 'unsupported';
  return {
    model: modelCapability,
    adapter: adapterCapability,
    requestPath: requestPathCapability,
    effective: intersectCapability(modelCapability, adapterCapability, requestPathCapability),
  };
}

export function resolveBenchmarkRate({ provider, model } = {}, {
  priceTable = DEFAULT_MODEL_PRICE_TABLE,
  overrides,
} = {}) {
  const canonical = canonicalProvider(provider);
  const priceProvider = benchmarkRunnerPriceProvider({ provider: canonical, model }) ?? canonical;
  const openCodeGo = canonical === 'opencode' && priceProvider === OPENCODE_GO_PROVIDER_ID;
  // agy reports the effort as a suffix on Gemini model IDs in its transcript.
  const priceModel = canonical === 'agy'
    ? text(model).replace(/^(gemini-.+)-(?:low|medium|high|xhigh|max)$/, '$1')
    : model;
  const exact = canonicalModelId(priceProvider, priceModel);
  // Pricing contract:
  // - model-prices' normalized `input` / `output` per-token fields are
  //   authoritative, but only when their provider matches the canonical key.
  // - finite zero is a real free rate, not missing.
  // - aliases are canonicalized before lookup.
  // - MODEL_RATES deliberately is not consulted: it remains available to its
  //   non-benchmark consumers.
  let pricing;
  if (openCodeGo) {
    const { table } = loadOpenCodeGoPriceTable();
    const entry = table[text(model).slice(OPENCODE_GO_PREFIX.length)];
    if (entry) pricing = { entry: { ...entry, provider: OPENCODE_GO_PROVIDER_ID, cachedInput: entry.cacheRead }, source: OPENCODE_GO_PROVIDER_ID };
  } else {
    pricing = resolvePricingEntry(priceTable, exact, overrides);
  }
  const rate = pricing?.entry || null;
  const rateProvider = canonicalProvider(rate?.provider || canonical);
  const input = Number(rate?.input);
  const output = Number(rate?.output);
  if (
    rate
    && rateProvider === priceProvider
    && rate.input != null && rate.output != null
    && Number.isFinite(input) && input >= 0
    && Number.isFinite(output) && output >= 0
  ) {
    const resolved = {
      inputUsdPerToken: input,
      outputUsdPerToken: output,
      source: pricing.source,
    };
    // Execution-only details stay non-enumerable so established rate-card
    // payloads remain stable while cost calculation can choose the documented
    // long-context and cached-input tier for actual usage.
    Object.defineProperties(resolved, {
      cachedInputUsdPerToken: { value: rate.cachedInput != null && Number.isFinite(Number(rate.cachedInput)) ? Number(rate.cachedInput) : null, enumerable: false },
      pricingTiers: { value: rate.pricingTiers || null, enumerable: false },
    });
    return resolved;
  }

  return { inputUsdPerToken: null, outputUsdPerToken: null, source: 'missing' };
}

export function calculateResolvedBenchmarkCost(rate, inputTokens = 0, outputTokens = 0, cachedInputTokens = 0, { useLongContextTier = true } = {}) {
  if (!rate || rate.source === 'missing') return null;
  const input = Number(inputTokens) || 0;
  const cached = Math.min(input, Math.max(0, Number(cachedInputTokens) || 0));
  const long = useLongContextTier && input > 100_000 ? rate.pricingTiers?.long_context : null;
  const inputRate = long?.input ?? rate.inputUsdPerToken;
  const outputRate = long?.output ?? rate.outputUsdPerToken;
  const cachedRate = long?.cachedInput ?? rate.cachedInputUsdPerToken ?? inputRate;
  return (input - cached) * inputRate + cached * cachedRate + (Number(outputTokens) || 0) * outputRate;
}

export function resolveBenchmarkModel(row = {}, appConfig = {}) {
  const requestedProvider = text(row.provider || row.agent).toLowerCase();
  const provider = requestedProvider || canonicalProvider(requestedProvider);
  const canonical = canonicalProvider(provider);
  const model = canonicalModelId(canonical, row.model);
  const modelKey = canonicalModelKey(canonical, model);
  const entries = catalogEntries(appConfig);
  const catalogEntry = entries.find((entry) => canonicalModelKey(entry.provider, entry.model) === modelKey) || null;
  const catalogAvailability = !!catalogEntry;
  const adapterProvider = benchmarkAdapterProvider(canonical);
  const hasAdapter = Object.prototype.hasOwnProperty.call(ADAPTER_PROVIDER, canonical);
  const benchmarkSupport = !hasAdapter
    ? 'unsupported'
    : (catalogAvailability || !entries.length ? 'supported' : 'unknown');
  const lifecycle = catalogEntry?.deprecated === true
    ? 'deprecated'
    : (model.includes('preview') ? 'preview' : 'current');
  const curatedRoles = [...new Set([
    ...(Array.isArray(row.curatedRoles) ? row.curatedRoles : []),
    ...configuredRoles(appConfig, modelKey),
  ])];
  const curatedMembership = curatedRoles.length > 0 || catalogEntry?.curated === true;
  const visionCapability = resolveVisionCapability({ provider: canonical, model, catalogEntry });
  const pricing = resolveBenchmarkRate({ provider: canonical, model });
  return {
    ...row,
    provider,
    canonicalProvider: canonical,
    adapterProvider,
    model,
    modelKey,
    curatedRoles,
    curatedMembership,
    catalogAvailability,
    benchmarkSupport,
    visionCapability,
    pricingAvailability: pricing,
    lifecycle,
  };
}

function settingsSignature(row) {
  return JSON.stringify(Object.fromEntries(OPTIONAL_SETTING_KEYS.map((key) => [key, row[key] ?? null])));
}

export function resolveBenchmarkConfigs(rows = [], appConfig = {}) {
  const resolved = (Array.isArray(rows) ? rows : []).map((row) => resolveBenchmarkModel(row, appConfig));
  const deduped = [];
  const seen = new Map();
  for (const row of resolved) {
    const dedupeKey = `${row.modelKey || `${row.provider}:${row.model}`}|${settingsSignature(row)}`;
    const existingIndex = seen.get(dedupeKey);
    if (existingIndex == null) {
      seen.set(dedupeKey, deduped.length);
      deduped.push(row);
      continue;
    }
    const existing = deduped[existingIndex];
    existing.curatedRoles = [...new Set([...existing.curatedRoles, ...row.curatedRoles])];
    existing.curatedMembership = existing.curatedMembership || row.curatedMembership;
  }
  return deduped;
}

export function resolveCuratedBenchmarkModels(appConfig = {}) {
  const tierRows = Object.entries(appConfig?.modelTiers || {}).map(([role, cfg]) => ({
    ...cfg,
    label: cfg?.label || cfg?.model,
    curatedRoles: [role],
  }));
  return resolveBenchmarkConfigs(tierRows, appConfig);
}

export function classifyBenchmarkRunReason(error, { unsupportedVision = false, unsupportedInput = false } = {}) {
  if (unsupportedVision) return 'no_vision';
  if (unsupportedInput) return 'unsupported_input';
  const message = text(error).toLowerCase();
  if (/no api key|api key.*(missing|required|available)|unauthori[sz]ed|forbidden|http 401|http 403/.test(message)) return 'auth_error';
  if (/unsupported provider|no egress path|model.*(not found|unknown)|http 404/.test(message)) return 'unknown_model';
  return 'provider_error';
}
