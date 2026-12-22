import { DEFAULT_MODEL_PRICE_TABLE } from './model-prices.js';
import { isGeminiModel } from './quota-agy.js';

// A warmup is a tiny greeting. These constants are deliberately conservative
// ranking weights, not a usage or billing projection.
export const WARMUP_ESTIMATED_INPUT_TOKENS = 50;
export const WARMUP_ESTIMATED_OUTPUT_TOKENS = 20;

const MODEL_STATE_KEY_BY_PROVIDER = Object.freeze({
  claude: 'anthropic',
  anthropic: 'anthropic',
  codex: 'openai',
  openai: 'openai',
  gemini: 'antigravity',
  antigravity: 'antigravity',
});

function normalizedProvider(provider) {
  return String(provider || '').trim().toLowerCase();
}

function modelId(entry) {
  return typeof entry?.id === 'string' ? entry.id.trim() : '';
}

function isEligibleCatalogEntry(entry) {
  return entry && typeof entry === 'object'
    && entry.curated === true
    && entry.enabled !== false
    && entry.hidden !== true
    && entry.deprecated !== true
    && String(entry.category || 'chat').toLowerCase() === 'chat'
    && modelId(entry) !== '';
}

function pricedCandidate(entry) {
  const id = modelId(entry);
  const rates = DEFAULT_MODEL_PRICE_TABLE[id.toLowerCase()] || DEFAULT_MODEL_PRICE_TABLE[id];
  const inputRate = Number(rates?.input);
  const outputRate = Number(rates?.output);
  if (!Number.isFinite(inputRate) || inputRate < 0 || !Number.isFinite(outputRate) || outputRate < 0) return null;
  return {
    entry,
    id,
    estimatedCost: (inputRate * WARMUP_ESTIMATED_INPUT_TOKENS)
      + (outputRate * WARMUP_ESTIMATED_OUTPUT_TOKENS),
  };
}

function isCliCompatible(provider, candidate) {
  if (provider === 'gemini' || provider === 'antigravity') {
    return isGeminiModel({
      modelId: candidate.id,
      label: candidate.entry.displayName || candidate.entry.label || candidate.entry.name || candidate.id,
    });
  }
  // The existing Claude and Codex builders accept any non-empty model id and
  // pass it through to their respective CLI's --model option without a local
  // allowlist. Catalog provider scoping is therefore their compatibility gate.
  return provider === 'claude' || provider === 'anthropic' || provider === 'codex' || provider === 'openai';
}

function compareCandidates(left, right) {
  if (left.estimatedCost !== right.estimatedCost) return left.estimatedCost - right.estimatedCost;
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

function resolveWarmupModelDetails(provider, modelState) {
  try {
    const normalized = normalizedProvider(provider);
    const stateKey = MODEL_STATE_KEY_BY_PROVIDER[normalized];
    const providerState = stateKey && Array.isArray(modelState?.[stateKey])
      ? modelState[stateKey].flat()
      : [];
    const priced = providerState
      .filter(isEligibleCatalogEntry)
      .map(pricedCandidate)
      .filter(Boolean);

    if (priced.length === 0) {
      return { model: null, reason: 'no priced curated candidates' };
    }

    const compatible = priced.filter((candidate) => isCliCompatible(normalized, candidate));
    if (compatible.length === 0) {
      return { model: null, reason: 'no CLI-compatible candidates' };
    }

    compatible.sort(compareCandidates);
    return { model: compatible[0].id, reason: null };
  } catch {
    return { model: null, reason: 'no priced curated candidates' };
  }
}

/**
 * Select the cheapest priced, curated chat model that the provider CLI can use.
 * This resolver is intentionally pure and fail-open: null means use the CLI's
 * ambient default.
 */
export function resolveCheapestWarmupModel(provider, modelState) {
  return resolveWarmupModelDetails(provider, modelState).model;
}

export function resolveWarmupModelFallbackReason(provider, modelState) {
  return resolveWarmupModelDetails(provider, modelState).reason;
}
