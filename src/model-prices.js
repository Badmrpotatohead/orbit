import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { peakMultiplierForModel } from './peak-pricing.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const MODEL_PRICES_PATH = join(__dirname, 'data', 'model-prices.json');

const PER_TOKEN_INPUT_KEYS = ['input_cost_per_token', 'inputRatePerToken', 'input'];
const PER_TOKEN_CACHED_KEYS = ['cache_read_input_token_cost', 'cached_input_cost_per_token', 'cachedInputRatePerToken', 'cachedInput'];
const PER_TOKEN_CACHE_WRITE_KEYS = ['cache_write_input_token_cost', 'cache_write_input_cost_per_token', 'cacheWriteInputRatePerToken', 'cacheWriteInput'];
const PER_TOKEN_CACHE_WRITE_1H_KEYS = ['cache_write_1h_input_token_cost', 'cache_write_1h_input_cost_per_token', 'cacheWrite1hInputRatePerToken', 'cacheWrite1hInput'];
const PER_TOKEN_CACHE_WRITE_12H_KEYS = ['cache_write_12h_input_token_cost', 'cache_write_12h_input_cost_per_token', 'cacheWrite12hInputRatePerToken', 'cacheWrite12hInput'];
const PER_TOKEN_OUTPUT_KEYS = ['output_cost_per_token', 'outputRatePerToken', 'output'];
const PER_MILLION_INPUT_KEYS = ['input_cost_per_million_tokens', 'inputUsdPerMillion', 'input_per_million'];
const PER_MILLION_CACHED_KEYS = ['cache_read_input_token_cost_per_million_tokens', 'cachedInputUsdPerMillion', 'cached_input_per_million'];
const PER_MILLION_CACHE_WRITE_KEYS = ['cache_write_input_token_cost_per_million_tokens', 'cacheWriteInputUsdPerMillion', 'cache_write_input_per_million'];
const PER_MILLION_CACHE_WRITE_1H_KEYS = ['cache_write_1h_input_token_cost_per_million_tokens', 'cacheWrite1hInputUsdPerMillion', 'cache_write_1h_input_per_million'];
const PER_MILLION_OUTPUT_KEYS = ['output_cost_per_million_tokens', 'outputUsdPerMillion', 'output_per_million'];

function positiveNumberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function readRate(entry, perTokenKeys, perMillionKeys) {
  for (const key of perTokenKeys) {
    const value = positiveNumberOrNull(entry?.[key]);
    if (value != null) return value;
  }
  for (const key of perMillionKeys) {
    const value = positiveNumberOrNull(entry?.[key]);
    if (value != null) return value / 1_000_000;
  }
  return null;
}

function normalizeModelKey(value) {
  return String(value || '').trim().toLowerCase();
}

export function resolvePricingEntry(priceTable, model, overrides = PRICING_OVERRIDES) {
  const normalizedKey = normalizeModelKey(model);
  const catalogEntry = priceTable && typeof priceTable === 'object'
    ? (priceTable[normalizedKey] || priceTable[model] || null)
    : null;
  // The checked-in catalog is authoritative. These legacy values exist only
  // as a compatibility fallback while the daily catalog updater fills gaps.
  if (catalogEntry) return { entry: catalogEntry, source: 'catalog' };
  const overrideEntry = normalizedKey && Object.prototype.hasOwnProperty.call(overrides || {}, normalizedKey)
    ? overrides[normalizedKey]
    : null;
  return overrideEntry ? { entry: overrideEntry, source: 'legacy-override' } : null;
}

export function applyPricingSchedule(entry, at) {
  const schedule = entry?.pricingSchedule;
  const effectiveAt = Date.parse(schedule?.effectiveAt);
  const timestamp = at instanceof Date ? at.getTime() : typeof at === 'number' ? at : Date.parse(at);
  if (!Number.isFinite(effectiveAt) || !Number.isFinite(timestamp) || timestamp < effectiveAt) return entry;
  return { ...entry, ...schedule.rates };
}

export function hasModelPricing(priceTable, model) {
  return !!resolvePricingEntry(priceTable, model);
}

export const API_USAGE_PRICING_AUDIT_MODELS = Object.freeze([
  'claude-fable-5-2',
  'gemini-2.5-flash',
  'gemini-4-carbon',
  'gemini-helium',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'claude-sonnet-4-6',
  'claude-sonnet-4-5',
  'claude-sonnet-5',
  'claude-opus-4-8',
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-haiku-5-5',
  'claude-opus-5',
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite',
  'claude-opus-4-7',
  'claude-haiku-4-5',
  'deepseek-flash',
  'deepseek-v4-flash',
  'deepseek-v4-pro',
  'kimi-k3',
  'kimi-k2.7-code',
  'kimi-k2.6',
  'gpt-6-astra',
  'gpt-6.2-astra',
  'gpt-6.3-astra',
  'gpt-6.2-sol',
  'gpt-6.1-sol',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-5.5',
  'gpt-5.4-mini',
  'gemini-3.1-pro',
  'gemini-3.5-flash',
  'gemini-3.7-flash',
  'gemini-3.8-flash',
  'gemini-4-argon',
  'grok-4.7',
  'grok-4.6',
  'grok-build-0.1',
  // MiniMax-M3 is priced below (#7625a, PRICING_OVERRIDES). grok-4 is NOT
  // listed here: xAI's current docs no longer carry it, it lost `curated` and
  // `selectable` in model-registry.js, and auditing an intentionally-retired
  // id would just be a permanent, expected startup warning.
  'MiniMax-M3',
  'MiniMax-M4',
  'MiniMax-M4-Highspeed',
  'MiniMax-M3.1-Flash',
  'glm-5.4',
  'muse-ember-1.1',
  'glm-5.3',
  'glm-5.3-flash',
  'glm-5.3-flashx',
  'glm-4.5',
  'muse-spark-1.3',
  'muse-spark-1.3-contributor',
  'muse-wonder-1.0',
  'claude-haiku-4-5-20251001',
  'qwen2.5-coder:32b',
]);

export function auditApiUsagePricing({
  pricingTable = DEFAULT_MODEL_PRICE_TABLE,
  models = API_USAGE_PRICING_AUDIT_MODELS,
  warn = console.warn,
} = {}) {
  const unpriced = [];
  for (const model of models) {
    if (!hasModelPricing(pricingTable, model)) {
      unpriced.push(model);
      if (typeof warn === 'function') warn(`[api-usage] startup audit: model ${model} is unpriced`);
    }
  }
  return unpriced;
}

export function normalizeModelPriceTable(raw) {
  const table = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return table;

  for (const [model, entry] of Object.entries(raw)) {
    if (model === '_meta' || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const input = readRate(entry, PER_TOKEN_INPUT_KEYS, PER_MILLION_INPUT_KEYS);
    const output = readRate(entry, PER_TOKEN_OUTPUT_KEYS, PER_MILLION_OUTPUT_KEYS);
    if (input == null || output == null) continue;

    const normalized = { input, output };
    if (entry.provider) normalized.provider = String(entry.provider);
    const schedule = entry.pricing_schedule;
    if (schedule && typeof schedule === 'object' && !Array.isArray(schedule)
      && typeof schedule.effective_at === 'string'
      && schedule.rates && typeof schedule.rates === 'object' && !Array.isArray(schedule.rates)) {
      const scheduledInput = readRate(schedule.rates, PER_TOKEN_INPUT_KEYS, PER_MILLION_INPUT_KEYS);
      const scheduledOutput = readRate(schedule.rates, PER_TOKEN_OUTPUT_KEYS, PER_MILLION_OUTPUT_KEYS);
      if (scheduledInput != null && scheduledOutput != null) {
        const rates = { input: scheduledInput, output: scheduledOutput };
        const scheduledCachedInput = readRate(schedule.rates, PER_TOKEN_CACHED_KEYS, PER_MILLION_CACHED_KEYS);
        if (scheduledCachedInput != null) rates.cachedInput = scheduledCachedInput;
        normalized.pricingSchedule = { effectiveAt: schedule.effective_at, rates };
      }
    }
    const longContextThresholdTokens = Number(entry.long_context_threshold_tokens);
    if (Number.isFinite(longContextThresholdTokens) && longContextThresholdTokens > 0) {
      normalized.longContextThresholdTokens = longContextThresholdTokens;
    }
    const cachedInput = readRate(entry, PER_TOKEN_CACHED_KEYS, PER_MILLION_CACHED_KEYS);
    if (cachedInput != null) normalized.cachedInput = cachedInput;
    const cacheWriteInput = readRate(entry, PER_TOKEN_CACHE_WRITE_KEYS, PER_MILLION_CACHE_WRITE_KEYS);
    if (cacheWriteInput != null) normalized.cacheWriteInput = cacheWriteInput;
    const cacheWrite1hInput = readRate(entry, PER_TOKEN_CACHE_WRITE_1H_KEYS, PER_MILLION_CACHE_WRITE_1H_KEYS);
    if (cacheWrite1hInput != null) normalized.cacheWrite1hInput = cacheWrite1hInput;
    const cacheWrite12hInput = readRate(entry, PER_TOKEN_CACHE_WRITE_12H_KEYS, []);
    if (cacheWrite12hInput != null) normalized.cacheWrite12hInput = cacheWrite12hInput;

    // Preserve named context-sensitive tiers independently from the standard
    // rate, so callers cannot mistake a long-context price for the default.
    if (entry.pricing_tiers && typeof entry.pricing_tiers === 'object' && !Array.isArray(entry.pricing_tiers)) {
      const pricingTiers = {};
      for (const [tierName, tierEntry] of Object.entries(entry.pricing_tiers)) {
        if (!tierEntry || typeof tierEntry !== 'object' || Array.isArray(tierEntry)) continue;
        const multiplier = Number(tierEntry.multiplier);
        if (Number.isFinite(multiplier) && multiplier > 0) {
          pricingTiers[tierName] = { multiplier };
          continue;
        }
        const tierInput = readRate(tierEntry, PER_TOKEN_INPUT_KEYS, PER_MILLION_INPUT_KEYS);
        const tierOutput = readRate(tierEntry, PER_TOKEN_OUTPUT_KEYS, PER_MILLION_OUTPUT_KEYS);
        if (tierInput == null || tierOutput == null) continue;
        const tier = { input: tierInput, output: tierOutput };
        const tierCachedInput = readRate(tierEntry, PER_TOKEN_CACHED_KEYS, PER_MILLION_CACHED_KEYS);
        const tierCacheWriteInput = readRate(tierEntry, PER_TOKEN_CACHE_WRITE_KEYS, PER_MILLION_CACHE_WRITE_KEYS);
        const tierCacheWrite1hInput = readRate(tierEntry, PER_TOKEN_CACHE_WRITE_1H_KEYS, PER_MILLION_CACHE_WRITE_1H_KEYS);
        const tierCacheWrite12hInput = readRate(tierEntry, PER_TOKEN_CACHE_WRITE_12H_KEYS, []);
        if (tierCachedInput != null) tier.cachedInput = tierCachedInput;
        if (tierCacheWriteInput != null) tier.cacheWriteInput = tierCacheWriteInput;
        if (tierCacheWrite1hInput != null) tier.cacheWrite1hInput = tierCacheWrite1hInput;
        if (tierCacheWrite12hInput != null) tier.cacheWrite12hInput = tierCacheWrite12hInput;
        if (tierEntry.effective_from) tier.effectiveFrom = String(tierEntry.effective_from);
        if (tierEntry.effective_through) tier.effectiveThrough = String(tierEntry.effective_through);
        pricingTiers[tierName] = tier;
      }
      if (Object.keys(pricingTiers).length > 0) normalized.pricingTiers = pricingTiers;
    }

    const keys = [model, ...(Array.isArray(entry.aliases) ? entry.aliases : [])]
      .map(normalizeModelKey)
      .filter(Boolean);
    for (const key of keys) table[key] = normalized;
  }

  return table;
}

export function loadModelPriceTable(path = MODEL_PRICES_PATH) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return normalizeModelPriceTable(raw);
}

// ── CANONICAL PRICE SOURCE ───────────────────────────────────────────────────
// src/data/model-prices.json is the single source of truth for every model it
// lists. It is loaded HERE, above PRICING_OVERRIDES, so that the override map
// can DERIVE its catalog-backed entries instead of restating them by hand.
//
// Why this ordering matters (#6618): the two resolvers in this codebase read
// these tables in OPPOSITE order.
//   • resolvePricingEntry (below)                 catalog  -> overrides
//   • resolveApiUsageRates (src/api-usage-cost.js) overrides -> caller table
// While the same model was written out longhand in both places, a value could
// drift in one and be silently shadowed in the other. That is exactly what
// happened to gpt-5.6-luna: the catalog carried the correct $0.20/$1.20 while
// this file's hand-written override still held the $0.75/$4.50 launch estimate,
// so every recorded OpenAI cost on Luna was billed 3.75x high. Deriving the
// shared keys from the catalog makes the precedence question moot for them.
const _baseTable = loadModelPriceTable();
export const DEFAULT_MODEL_PRICE_TABLE = {};
// Pre-populate with base snapshot
for (const [k, v] of Object.entries(_baseTable)) {
  DEFAULT_MODEL_PRICE_TABLE[k] = v;
}
// Do not merge PRICING_OVERRIDES into this table. resolvePricingEntry consults
// them only after this catalog misses, keeping the JSON file the default source.

// Models that exist in BOTH the catalog and PRICING_OVERRIDES. Their override
// entries are generated from the catalog, never typed twice. To change one of
// these rates, edit src/data/model-prices.json — editing anything here is a
// no-op for them. tests/model-pricing-consistency-6618.test.mjs enforces both
// that this list stays catalog-covered and that the derived values match.
export const CATALOG_DERIVED_OVERRIDE_KEYS = Object.freeze([
  'minimax-m4',
  'minimax-m4-highspeed',
  'glm-5.4',
  'muse-ember-1.1',
  'gpt-6.3-astra',
  'gemini-4-argon',
  'gpt-6.2-astra',
  'gpt-6.2-sol',
  'gemini-4-carbon',
  'gemini-helium',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gpt-6.1-terra',
  'gpt-6.1-sol',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  // Claude Sonnet 5.5's published $2.50 / 1M cache-write rate has no field in
  // this input/output/cachedInput schema. Preserve it as a documented
  // limitation rather than flattening it into the cache-read rate below.
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-fable-5-2',
  'gpt-5.5',
  'gpt-5.4-mini',
  'claude-opus-5-5',
  'claude-haiku-5-5',
  'deepseek-flash',
  'deepseek-v4-pro',
  // Added to the catalog by the model watcher; the hand-written override for it
  // was removed so the two cannot drift.
  'claude-fable-5-1',
  'muse-spark-1.3',
  'muse-spark-1.3-contributor',
  'glm-5.3-flashx',
  'muse-wonder-1.0',
]);

// Per-token in, per-token out: the catalog and the override map use the SAME
// unit (USD per single token), so this is a straight copy with no conversion.
// The per-1M boundary lives in api-usage-cost.js and config.js, not here.
function overrideFromCatalog(key) {
  const entry = DEFAULT_MODEL_PRICE_TABLE[key];
  if (!entry) return null;
  const derived = { provider: entry.provider, input: entry.input, output: entry.output };
  if (entry.longContextThresholdTokens != null) derived.longContextThresholdTokens = entry.longContextThresholdTokens;
  if (entry.longContextInclusive != null) derived.longContextInclusive = entry.longContextInclusive;
  if (entry.cachedInput != null) derived.cachedInput = entry.cachedInput;
  if (entry.cacheWriteInput != null) derived.cacheWriteInput = entry.cacheWriteInput;
  if (entry.cacheWrite1hInput != null) derived.cacheWrite1hInput = entry.cacheWrite1hInput;
  if (entry.cacheWrite12hInput != null) derived.cacheWrite12hInput = entry.cacheWrite12hInput;
  if (entry.pricingSchedule != null) derived.pricingSchedule = entry.pricingSchedule;
  if (entry.pricingTiers != null) derived.pricingTiers = entry.pricingTiers;
  return derived;
}

const CATALOG_BACKED_OVERRIDES = {};
for (const key of CATALOG_DERIVED_OVERRIDE_KEYS) {
  const derived = overrideFromCatalog(key);
  // A catalog miss omits the entry rather than throwing at module load, so a
  // truncated catalog degrades to "price_missing" instead of failing startup.
  // The consistency test fails loudly if any key here stops being covered.
  if (derived) CATALOG_BACKED_OVERRIDES[key] = derived;
}

// LEGACY OVERRIDE MAP. Compatibility fallback for models the checked-in catalog
// (src/data/model-prices.json) does not carry yet. Values are USD PER SINGLE
// TOKEN — not per million. config.js DEFAULT_API_PRICING and model-rates.js
// MODEL_RATES both use USD per 1M; do not copy numbers between them unscaled.
//
// The GPT-5.6 / GPT-5.5 / GPT-5.4 / DeepSeek entries that used to be written out
// here by hand are now spread in from CATALOG_BACKED_OVERRIDES above. The old
// hand-written header claimed "Luna tracks the prior mini-priced fast tier until
// official billing settles" (prompt #4882 launch guidance) and nobody ever came
// back to settle it — that estimate is what caused the 3.75x Luna overcharge.
// July 2, 2026: OpenAI public per-token rates for gpt-5.5
// Source: OpenAI pricing (as of April 2026 release)
// Input: $5.00 / 1M tokens ($0.000005 per token)
// Output: $30.00 / 1M tokens ($0.000030 per token)
// Cached Input: $0.50 / 1M tokens ($0.0000005 per token)
// July 2, 2026: OpenAI public per-token rates for gpt-5.4-mini
// Source: OpenAI pricing / GPT-5.4 mini docs
// Input: $0.75 / 1M tokens ($0.00000075 per token)
// Output: $4.50 / 1M tokens ($0.0000045 per token)
// Cached Input: $0.075 / 1M tokens ($0.000000075 per token)
// July 2, 2026: Google public per-token rates for gemini-2.5-flash
// Source: Google Gemini pricing
// Input: $0.30 / 1M tokens ($0.0000003 per token)
// Output: $2.50 / 1M tokens ($0.0000025 per token)
// July 2, 2026: Anthropic public per-token rates for claude-sonnet-4-6
// Source: Anthropic Claude pricing
// Input: $3.00 / 1M tokens ($0.000003 per token)
// Output: $15.00 / 1M tokens ($0.000015 per token)
// July 2, 2026: Anthropic public per-token rates for claude-opus-4-8
// Source: Anthropic Claude pricing
// Input: $5.00 / 1M tokens ($0.000005 per token)
// Output: $25.00 / 1M tokens ($0.000025 per token)
// September 2026: Anthropic public per-token rates for claude-fable-5-1.
// Base input/output remain $10/$50 per 1M; cache reads are $0.25 per 1M.
// Source: https://platform.claude.com/docs/en/models/fable-5-1/whats-new-fable-5-1
// August 24, 2026 (#6619): Anthropic public per-token rates for claude-fable-5.
// Source: https://platform.claude.com/docs/en/about-claude/pricing, "Model
// pricing" table, row "Claude Fable 5" — $10 / MTok base input, $50 / MTok
// output. Corrects the July 2 entry, which had copied the Opus tier ($5/$25).
// Fable 5 has never been Opus-priced. Because resolveApiUsageRates reads
// PRICING_OVERRIDES first, that wrong rate — not config.js — is what imputed
// every recorded claude-fable-5 cost, at half the real rate.
// Input: $10.00 / 1M tokens ($0.00001 per token)
// Output: $50.00 / 1M tokens ($0.00005 per token)
// July 2, 2026: Google public per-token rates for gemini-3.1-flash-lite
// Source: Google Gemini pricing
// Input: $0.25 / 1M tokens ($0.00000025 per token)
// Output: $1.50 / 1M tokens ($0.0000015 per token)
// Cached input: $0.025 / 1M tokens ($0.000000025 per token)
// Source: ai.google.dev/gemini-api/docs/pricing, "Gemini 3.1 Flash-Lite" ->
// "Context caching price", Standard tier, text/image/video. Published figure,
// not extrapolated from a sibling model. (Cache *storage* is a separate
// $1.00 / 1M tokens/hour line item and is deliberately not modeled here.)
// July 2, 2026: Anthropic public per-token rates for claude-opus-4-7
// Source: Anthropic Claude pricing
// Input: $5.00 / 1M tokens ($0.000005 per token)
// Output: $25.00 / 1M tokens ($0.000025 per token)
// July 2, 2026: Anthropic public per-token rates for claude-haiku-4-5
// Source: Anthropic Claude pricing
// Input: $1.00 / 1M tokens ($0.000001 per token)
// Output: $5.00 / 1M tokens ($0.000005 per token)
// September 2026: DeepSeek V4.1 pricing, off-peak base rates. The provider's
// published peak schedule is applied by peakMultiplierForModel in UTC on
// weekdays 01:00-04:00 and 06:00-10:00, so these values are not a flattened
// all-day rate. Source: https://api-docs.deepseek.com/quick_start/pricing/
// deepseek-flash (including retired V4 Flash aliases): $0.15 input /
// $0.003 cached input / $0.60 output per 1M. The current policy continues
// deepseek-v4-pro as a distinct service at $0.66 / $0.022 / $1.98 per 1M.
// July 2, 2026: Google public per-token rates for gemini-3.1-pro
// Source: Google Gemini pricing
// Input: $2.00 / 1M tokens ($0.000002 per token)
// Output: $12.00 / 1M tokens ($0.000012 per token)
// Cached Input: $0.20 / 1M tokens ($0.0000002 per token)
// July 2, 2026: Google public per-token rates for gemini-3.5-flash
// Source: Google Gemini pricing
// Input: $1.50 / 1M tokens ($0.0000015 per token)
// Output: $9.00 / 1M tokens ($0.000009 per token)
// Cached Input: $0.15 / 1M tokens ($0.00000015 per token)
// July 2, 2026: local hardware model Qwen 2.5 Coder 32B (Free)
// Source: Local model
// Input: $0.00
// Output: $0.00
export const PRICING_OVERRIDES = {
  // gpt-5.6-sol / gpt-5.6-terra / gpt-5.6-luna / gpt-5.5 / gpt-5.4-mini /
  // deepseek-flash / deepseek-v4-pro are DERIVED from the catalog. Change
  // them in src/data/model-prices.json.
  ...CATALOG_BACKED_OVERRIDES,
  // Official Kimi API Platform rates: https://platform.kimi.ai/
  'kimi-k3.1-pro': {
    provider: 'moonshot',
    input: 0.000002,
    output: 0.000010,
    cachedInput: 0.0000002,
    cacheWriteInput: 0.000002,
    // Kimi documents a separate 1h write tier, but its current public pricing
    // table does not expose that tier's amount. Leave it unpriced rather than
    // deriving it from the 5m rate.
    cacheWrite1hInput: null,
  },
  'kimi-k3.1-pro-highspeed': {
    provider: 'moonshot',
    input: 0.000004,
    output: 0.000020,
    cachedInput: 0.0000002,
    cacheWriteInput: 0.000004,
    cacheWrite1hInput: null,
  },
  'kimi-k3': {
    provider: 'moonshot',
    input: 0.000003,
    output: 0.000015,
    cachedInput: 0.0000003,
  },
  'kimi-k2.7-code': {
    provider: 'moonshot',
    input: 0.00000095,
    output: 0.000004,
    cachedInput: 0.00000019,
  },
  'kimi-k2.6': {
    provider: 'moonshot',
    input: 0.00000095,
    output: 0.000004,
    cachedInput: 0.00000016,
  },
  // GPT-6 Astra official model page: standard short-context rate. Long-context,
  // cache-write, batch/flex, and fast-mode multipliers remain reported, not flattened.
  'gpt-6-astra': {
    provider: 'openai',
    input: 0.000010,
    output: 0.000050,
    cachedInput: 0.000001,
  },
  'gemini-2.5-flash': {
    provider: 'google',
    input: 0.0000003,
    output: 0.0000025,
  },
  'claude-sonnet-4-6': {
    provider: 'anthropic',
    input: 0.000003,
    output: 0.000015,
    cachedInput: 0.0000003,
    cacheWriteInput: 0.00000375,
    cacheWrite1hInput: 0.000006,
  },
  'claude-opus-4-8': {
    provider: 'anthropic',
    input: 0.000005,
    output: 0.000025,
    cachedInput: 0.0000005,
    cacheWriteInput: 0.00000625,
    cacheWrite1hInput: 0.00001,
  },
  'claude-sonnet-5': {
    provider: 'anthropic',
    input: 0.000002,
    output: 0.000010,
    cachedInput: 0.0000002,
    cacheWriteInput: 0.0000025,
    cacheWrite1hInput: 0.000004,
  },
  'claude-fable-5': {
    provider: 'anthropic',
    input: 0.000010,
    output: 0.000050,
    cachedInput: 0.000001,
    cacheWriteInput: 0.0000125,
    cacheWrite1hInput: 0.00002,
  },
  'claude-opus-5': {
    provider: 'anthropic',
    input: 0.000005,
    output: 0.000025,
    cachedInput: 0.0000005,
    cacheWriteInput: 0.00000625,
    cacheWrite1hInput: 0.00001,
  },
  'gemini-3.1-flash-lite': {
    provider: 'google',
    input: 0.00000025,
    output: 0.0000015,
    cachedInput: 0.000000025,
  },
  'gemini-3.5-flash-lite': {
    provider: 'google',
    input: 0.0000003,
    output: 0.0000025,
    cachedInput: 0.00000003,
  },
  'claude-opus-4-7': {
    provider: 'anthropic',
    input: 0.000005,
    output: 0.000025,
    cachedInput: 0.0000005,
    cacheWriteInput: 0.00000625,
    cacheWrite1hInput: 0.00001,
  },
  'claude-opus-4-6': {
    provider: 'anthropic',
    input: 0.000005,
    output: 0.000025,
    cachedInput: 0.0000005,
    cacheWriteInput: 0.00000625,
    cacheWrite1hInput: 0.00001,
  },
  'claude-sonnet-4-5': {
    provider: 'anthropic',
    input: 0.000003,
    output: 0.000015,
    cachedInput: 0.0000003,
    cacheWriteInput: 0.00000375,
    cacheWrite1hInput: 0.000006,
  },
  'claude-haiku-4-5': {
    provider: 'anthropic',
    input: 0.000001,
    output: 0.000005,
    cachedInput: 0.0000001,
    cacheWriteInput: 0.00000125,
    cacheWrite1hInput: 0.000002,
  },
  // Official xAI short-context rate (<200K prompt tokens). The documented
  // long-context tier is $4/$1/$12 per 1M input/cache/output and remains
  // reported rather than flattened into this single-rate table.
  'grok-4.6': {
    provider: 'xai',
    input: 0.000002,
    output: 0.000006,
    cachedInput: 0.0000005,
    longContextThresholdTokens: 200_000,
    longContextInclusive: true,
    pricingTiers: { long_context: { input: 0.000004, output: 0.000012, cachedInput: 0.000001 } },
  },
  'grok-4.7': {
    provider: 'xai',
    input: 0.000002,
    output: 0.000006,
    cachedInput: 0.0000005,
    longContextThresholdTokens: 200_000,
    longContextInclusive: true,
    pricingTiers: { long_context: { input: 0.000004, output: 0.000012, cachedInput: 0.000001 } },
  },
  'gemini-3.1-pro': {
    provider: 'google',
    input: 0.000002,
    output: 0.000012,
    cachedInput: 0.0000002,
  },
  // The benchmark registry canonicalizes gemini-3.1-pro to this provider id.
  'gemini-3.1-pro-preview': {
    provider: 'google',
    input: 0.000002,
    output: 0.000012,
    cachedInput: 0.0000002,
  },
  'gemini-3.5-flash': {
    provider: 'google',
    input: 0.0000015,
    output: 0.000009,
    cachedInput: 0.00000015,
  },
  // Introductory pricing through 2026-12-31; $1.50/$7.50 per 1M begins 2027-01-01.
  'gemini-3.7-flash': {
    provider: 'google',
    input: 0.00000075,
    output: 0.00000375,
    cachedInput: 0.000000075,
  },
  // Introductory pricing through 2026-12-31; $1.50/$7.50 per 1M begins 2027-01-01.
  'gemini-3.8-flash': {
    provider: 'google',
    input: 0.00000075,
    output: 0.00000375,
    cachedInput: 0.000000075,
    pricingSchedule: {
      effectiveAt: '2027-01-01T00:00:00.000Z',
      rates: {
        input: 0.0000015,
        output: 0.0000075,
        cachedInput: 0.00000015,
      },
    },
  },
  'claude-haiku-4-5-20251001': {
    provider: 'anthropic',
    input: 0.000001,
    output: 0.000005,
    cachedInput: 0.0000001,
  },
  'grok-build-0.1': {
    provider: 'xai',
    input: 0.000001,
    output: 0.000002,
    cachedInput: 0.0000002,
  },
  // Official MiniMax pricing: https://platform.minimax.io/subscribe/token-plan?tab=api-enterprise
  // The public table publishes standard and priority prices for <=512K and
  // 512K–1M contexts. Long-context standard rates are selected from measured
  // prompt tokens; priority rates remain named because usage rows do not retain
  // the provider service tier.
  'minimax-m3': {
    provider: 'minimax',
    input: 0.0000003,
    output: 0.0000012,
    cachedInput: 0.00000006,
    longContextThresholdTokens: 512_000,
    pricingTiers: {
      long_context: { input: 0.0000006, output: 0.0000024, cachedInput: 0.00000012 },
      priority_short_context: { input: 0.00000045, output: 0.0000018, cachedInput: 0.00000009 },
      priority_long_context: { input: 0.0000009, output: 0.0000036, cachedInput: 0.00000018 },
    },
  },
  'minimax-m3.1-flash': {
    // Standard API rates from https://platform.minimax.io/docs/pricing/overview.
    provider: 'minimax',
    input: 0.00000015,
    output: 0.0000006,
    cachedInput: 0.000000015,
  },
  'glm-5.2': {
    provider: 'zhipu',
    input: 0.0000014,
    output: 0.0000044,
    cachedInput: 0.00000026,
  },
  'glm-5.4': { provider: 'zhipu', input: 0.0000014, cachedInput: 0.00000026, output: 0.0000044 },
  'muse-ember-1.1': { provider: 'meta', input: 0.00000007, cachedInput: 0.000000002, output: 0.00000035 },
  'glm-5.3': {
    provider: 'zhipu',
    input: 0.0000014,
    output: 0.0000044,
    cachedInput: 0.00000026,
  },
  // Official Z.AI GLM-5.3-Flash standard rates: $0.15 / $0.03 / $0.50 per 1M.
  'glm-5.3-flash': {
    provider: 'zhipu',
    input: 0.00000015,
    output: 0.0000005,
    cachedInput: 0.00000003,
  },
  'glm-4.5': {
    provider: 'zhipu',
    input: 0.0000006,
    output: 0.0000022,
    cachedInput: 0.00000011,
  },
  'qwen2.5-coder:32b': {
    provider: 'ollama',
    input: 0.0,
    output: 0.0,
  },
};

// Run startup audit exactly once to report unpriced models
try {
  auditApiUsagePricing();
} catch (err) {
  // Silent catch so pricing module loading never crashes startup
}

function safeUsageNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.floor(number);
}

function appendCostFlag(existing, flag) {
  return existing ? `${existing},${flag}` : flag;
}

export function isLocalOrPrivateHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;

  const ipVersion = isIP(host);
  if (ipVersion === 4) {
    const parts = host.split('.').map(part => Number(part));
    if (parts[0] === 10 || parts[0] === 127 || (parts[0] === 169 && parts[1] === 254)) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    return false;
  }
  if (ipVersion === 6) {
    return host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:');
  }
  return false;
}

export function isLocalOrPrivateUrl(value) {
  try {
    return isLocalOrPrivateHost(new URL(String(value || '')).hostname);
  } catch {
    return false;
  }
}

export function calculateCaptureProxyUsageCost({
  priceTable = DEFAULT_MODEL_PRICE_TABLE,
  model,
  promptTokens = 0,
  completionTokens = 0,
  cacheReadInputTokens = 0,
  upstreamBaseUrl = null,
  at = Date.now(),
} = {}) {
  const pricing = resolvePricingEntry(priceTable, model);
  if (!pricing) {
    if (isLocalOrPrivateUrl(upstreamBaseUrl)) {
      return { cost_usd: 0, cost_flag: 'local_model_pricing' };
    }
    return { cost_usd: null, cost_flag: 'price_missing' };
  }
  const rates = applyPricingSchedule(pricing.entry, at);

  const prompt = safeUsageNumber(promptTokens);
  const completion = safeUsageNumber(completionTokens);
  const cached = Math.min(safeUsageNumber(cacheReadInputTokens), prompt);
  const multiplier = peakMultiplierForModel(model, at);
  // Anthropic and other catalog entries can publish a distinct price once the
  // request input exceeds 100k tokens. Select it from the measured request
  // usage rather than silently pricing every run at the short-context rate.
  const longContextThreshold = Number(rates.longContextThresholdTokens) || 100_000;
  const useLongContext = rates.longContextInclusive ? prompt >= longContextThreshold : prompt > longContextThreshold;
  const longContext = useLongContext ? rates.pricingTiers?.long_context : null;
  const inputRate = (longContext?.input ?? rates.input) * multiplier;
  const outputRate = (longContext?.output ?? rates.output) * multiplier;
  const selectedCachedInput = longContext?.cachedInput ?? rates.cachedInput;
  const cachedInputRate = Number.isFinite(Number(selectedCachedInput)) && Number(selectedCachedInput) > 0
    ? selectedCachedInput * multiplier
    : selectedCachedInput;
  let inputCost = prompt * inputRate;
  let costFlag = null;

  if (cached > 0 && Number.isFinite(Number(cachedInputRate)) && Number(cachedInputRate) > 0) {
    inputCost = (cached * cachedInputRate) + ((prompt - cached) * inputRate);
  } else if (cached > 0) {
    costFlag = 'cached_rate_missing';
  }
  if (multiplier !== 1) costFlag = appendCostFlag(costFlag, 'peak_pricing');

  return {
    cost_usd: Math.abs(inputCost + (completion * outputRate)),
    cost_flag: costFlag,
  };
}
