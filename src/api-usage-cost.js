import { peakMultiplierForModel } from './peak-pricing.js';
import { applyPricingSchedule, DEFAULT_MODEL_PRICE_TABLE, resolvePricingEntry } from './model-prices.js';

function safeUsageNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

function safeRateNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// #7690 — ONE normalization for the instant a usage event happened. The recorder
// persists the returned value as the row's `ts`; row-based summaries reprice from
// that stored value. A missing, zero, negative, or non-numeric timestamp is not
// an event instant, so every derivation falls back to the same `now` value —
// otherwise a delayed event could be stored under one instant and priced at
// another (the wrong side of DeepSeek's peak-multiplier window).
export function normalizeApiUsageEventTimestamp(ts, now = Date.now()) {
  const numeric = Number(ts);
  return ts != null && Number.isFinite(numeric) && numeric > 0 ? numeric : now;
}

export function hasApiUsagePricing(pricing, model) {
  const key = String(model || '').toLowerCase().trim();
  return !!resolveApiUsageRates(pricing, key, model);
}

// USD-per-token -> USD-per-1M. This function is the ONLY place the api-usage
// path crosses that boundary. The `pricing` argument below is ALREADY per-1M
// (config.js DEFAULT_API_PRICING / config.apiPricing) and is returned untouched;
// only the two canonical per-token tables are scaled here.
function perMillionFromPerToken(entry) {
  const scaleRate = (rate) => ({
    input: rate.input * 1_000_000,
    output: rate.output * 1_000_000,
    cachedInput: rate.cachedInput ? rate.cachedInput * 1_000_000 : undefined,
    cacheWriteInput: rate.cacheWriteInput ? rate.cacheWriteInput * 1_000_000 : undefined,
    cacheWrite1hInput: rate.cacheWrite1hInput ? rate.cacheWrite1hInput * 1_000_000 : undefined,
    cacheWrite12hInput: rate.cacheWrite12hInput ? rate.cacheWrite12hInput * 1_000_000 : undefined,
  });
  const result = scaleRate(entry);
  if (entry.longContextThresholdTokens != null) result.longContextThresholdTokens = entry.longContextThresholdTokens;
  if (entry.longContextInclusive != null) result.longContextInclusive = entry.longContextInclusive;
  if (entry.pricingTiers && typeof entry.pricingTiers === 'object' && !Array.isArray(entry.pricingTiers)) {
    result.pricingTiers = Object.fromEntries(
      Object.entries(entry.pricingTiers).map(([tier, rate]) => [tier, scaleRate(rate)]),
    );
  }
  return result;
}

// #6621 — ONE precedence order, shared with resolvePricingEntry:
//
//     src/data/model-prices.json catalog  ->  PRICING_OVERRIDES  ->  caller table
//
// This function used to start at PRICING_OVERRIDES and never consult the JSON
// catalog at all, while resolvePricingEntry (src/model-prices.js) started at the
// catalog. Two resolvers reading the same two tables in opposite directions is
// what let gpt-5.6-luna hold a correct rate in three tables and a stale one in
// the fourth, billing 3.75x high for ten days (#6618). #6618 neutralised that for
// the seven catalog-overlapping models by DERIVING their override entries from
// the catalog; this collapses the orders outright so a future hand-written
// override cannot re-open the hole.
//
// Delegating the first two steps to resolvePricingEntry — rather than restating
// them — is the point: there is now exactly one implementation of the ordering.
//
// Measured blast radius at the time of the change: no model's price moves. The
// seven shared keys are byte-identical by construction (enforced by
// tests/model-pricing-consistency-6618.test.mjs), and every other override key
// is absent from the catalog so it still resolves from the override. The only
// behavior delta is that ten catalog-only models — gpt-4o, gpt-4o-mini, gpt-5,
// gpt-5-mini, gpt-5-nano, o3, o3-mini, o4-mini, deepseek-chat, deepseek-reasoner
// — stop resolving to null (recorded as $0 with a "missing pricing" warning) and
// start costing at the same catalog rate the capture proxy already uses for them.
function resolveApiUsageRates(pricing, normalizedKey, originalModel = normalizedKey, at = Date.now()) {
  const canonical = resolvePricingEntry(DEFAULT_MODEL_PRICE_TABLE, originalModel);
  if (canonical) return perMillionFromPerToken(applyPricingSchedule(canonical.entry, at));

  if (!pricing || typeof pricing !== 'object') return null;
  return pricing[normalizedKey] || pricing[originalModel] || null;
}

export function calculateApiUsageCost({
  pricing,
  model,
  promptTokens = 0,
  completionTokens = 0,
  cacheReadInputTokens = 0,
  at = Date.now(),
  warn = console.warn,
} = {}) {
  const normalizedKey = String(model || '').toLowerCase().trim();
  const rates = resolveApiUsageRates(pricing, normalizedKey, model, at) || pricing?.[model] || null;

  if (!rates || typeof rates !== 'object') {
    if (typeof warn === 'function') warn(`[api-usage] missing pricing for model ${model}; defaulting cost to 0`);
    return 0;
  }

  // Scale this call's rates by the peak multiplier without ever mutating the
  // shared pricing object. Callers that omit `at` use Date.now() and so keep the
  // pre-peak behavior for non-DeepSeek models (multiplier is always 1 for them).
  const multiplier = peakMultiplierForModel(model, at);
  const prompt = safeUsageNumber(promptTokens);
  const completion = safeUsageNumber(completionTokens);
  const cached = Math.min(safeUsageNumber(cacheReadInputTokens), prompt);
  const longContext = Number(rates.longContextThresholdTokens) > 0
    && (rates.longContextInclusive ? prompt >= Number(rates.longContextThresholdTokens) : prompt > Number(rates.longContextThresholdTokens))
    ? rates.pricingTiers?.long_context
    : null;
  const selectedRates = longContext || rates;
  const input = safeRateNumber(selectedRates.input) * multiplier;
  const output = safeRateNumber(selectedRates.output) * multiplier;
  const cachedInput = safeRateNumber(selectedRates.cachedInput) * multiplier;

  if (cached > 0 && cachedInput > 0) {
    const missed = Math.max(0, prompt - cached);
    return Math.abs(((cached * cachedInput) + (missed * input) + (completion * output)) / 1_000_000);
  }

  if (cached > 0 && typeof warn === 'function') {
    warn(`[api-usage] cache_read_input_tokens present for ${model} but cachedInput pricing is missing; using standard input rate`);
  }

  return Math.abs(((prompt * input) + (completion * output)) / 1_000_000);
}
