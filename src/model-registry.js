// Canonical model facts. Every model list exposed by Orbit is derived from this
// registry so a new model cannot silently land in only one execution path.
import { LOCAL_TIER_FALLBACK_MODELS } from './local-model-tier.js';
import { APOLLO_CHAT_INCLUDED_MODELS } from './apollo-chat-model.js';
const STANDARD_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const META_WONDER_EFFORTS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const ULTRA_EFFORTS = Object.freeze([...STANDARD_EFFORTS, 'ultra']);
const XHIGH_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh']);
const LEGACY_CLAUDE_EFFORTS = Object.freeze(['low', 'medium', 'high', 'max']);
const NO_EFFORT = Object.freeze([]);
const ULTRA_MODELS = new Set(['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra']);
function registryEfforts(id) {
  if (ULTRA_MODELS.has(id)) return ULTRA_EFFORTS;
  if (id === 'gpt-5.5') return XHIGH_EFFORTS;
  if (/^(?:gpt-|o[34])/.test(id)) return STANDARD_EFFORTS;
  if (/^claude-(?:fable-5|opus-(?:5|4-[78])|sonnet-5|haiku-5-5)/.test(id)) return STANDARD_EFFORTS;
  if (/^claude-(?:opus|sonnet)-4-6$/.test(id)) return LEGACY_CLAUDE_EFFORTS;
  if (id.startsWith('claude-')) return NO_EFFORT;
  return undefined;
}
const entry = (id, options = {}) => Object.freeze({ id, aliases: [], selectable: false, curated: false, frontier: false, benchmarkVision: false, fallbackOnly: false, supportedEfforts: registryEfforts(id), ...options });

// #7615 — the local providers are the one place the registry must not be the
// primary source. What those endpoints serve is whatever is installed on the
// operator's machine, and only the endpoint can answer that. These names are
// kept as a labelled last resort for when the endpoint does not answer, and
// `fallbackOnly: true` is what the UI reads to say so. The list itself lives in
// src/local-model-tier.js so the live-list fetch and the fallback cannot drift.
const localFallbackEntries = (provider) => Object.freeze(
  (LOCAL_TIER_FALLBACK_MODELS[provider] || []).map((id) => entry(id, { selectable: true, fallbackOnly: true })),
);

export const MODEL_REGISTRY = Object.freeze({
  // Included chat options share the chat resolver's catalog. Gemini remains
  // in the direct Google registry for saved BYOK configurations.
  'orbit-apollo': Object.freeze(APOLLO_CHAT_INCLUDED_MODELS.map(m => entry(m.id, { selectable: true }))),
  anthropic: Object.freeze([
    entry('claude-fable-5-2', {
      selectable: true,
      curated: true,
      frontier: true,
      benchmarkVision: true,
      supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 128_000,
    }),
    // Retain the retired ID for existing settings/history, but don't expose it
    // in current model pickers or curated tiers.
    entry('claude-fable-5-1', { aliases: ['claude-fable-5.1'] }),
    entry('claude-fable-5', { selectable: true, curated: true, frontier: true, benchmarkVision: true }),
    entry('claude-opus-5-6', { selectable: true, curated: true, frontier: true, benchmarkVision: true, inputModalities: ['text', 'image'], outputModalities: ['text'], contextWindowTokens: 1_000_000, maxOutputTokens: 128_000 }),
    entry('claude-opus-5-5', { selectable: true, curated: true, frontier: true, benchmarkVision: true }),
    entry('claude-opus-5', { selectable: true, curated: true, frontier: true, benchmarkVision: true }),
    entry('claude-sonnet-5-6', { selectable: true, curated: true, benchmarkVision: true, inputModalities: ['text', 'image'], outputModalities: ['text'], contextWindowTokens: 1_000_000, maxOutputTokens: 128_000 }),
    entry('claude-sonnet-5-5', { selectable: true, curated: true, benchmarkVision: true }),
    entry('claude-sonnet-5', { selectable: true, curated: true, benchmarkVision: true }),
    entry('claude-haiku-5-5', {
      selectable: true,
      curated: true,
      benchmarkVision: true,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 128_000,
    }),
    entry('claude-opus-4-8', { selectable: true, curated: true, benchmarkVision: true }),
    entry('claude-opus-4-7', { selectable: true, curated: true, benchmarkVision: true }),
    entry('claude-opus-4-6', { selectable: true, curated: true, benchmarkVision: true }),
    entry('claude-sonnet-4-6', { selectable: true, curated: true, benchmarkVision: true }),
    // Keep the retired API ID readable in saved settings and history, but do
    // not expose it in curated, selectable, or benchmark model lists.
    entry('claude-sonnet-4-5'),
    entry('claude-haiku-4-5', { aliases: ['claude-haiku-4-5-20251001'], selectable: true, curated: true, benchmarkVision: true }),
  ]),
  openai: Object.freeze([
    entry('gpt-4o', { selectable: true, benchmarkVision: true }), entry('gpt-4o-mini', { selectable: true }),
    entry('o3', { selectable: true, benchmarkVision: true }), entry('o4-mini', { selectable: true }),
    entry('gpt-6.3-astra', { selectable: true, curated: true, frontier: true, benchmarkVision: true, inputModalities: ['text', 'image'], outputModalities: ['text'], contextWindowTokens: 1_050_000, maxOutputTokens: 128_000, openaiRouting: Object.freeze({ chatCompletions: 'supported_without_tool_calling', toolCalling: 'responses_api_required' }) }),
    entry('gpt-6.2-astra', {
      selectable: true,
      curated: true,
      frontier: true,
      benchmarkVision: true,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      contextWindowTokens: 1_050_000,
      maxOutputTokens: 128_000,
      openaiRouting: Object.freeze({
        chatCompletions: 'supported_without_tool_calling',
        toolCalling: 'responses_api_required',
      }),
    }),
    entry('gpt-6.2-sol', {
      selectable: true,
      curated: true,
      frontier: true,
      benchmarkVision: true,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      contextWindowTokens: 1_050_000,
      maxOutputTokens: 128_000,
      openaiRouting: Object.freeze({
        chatCompletions: 'supported_without_tool_calling',
        toolCalling: 'responses_api_required',
      }),
    }),
    entry('gpt-6-astra', { selectable: true, curated: true, frontier: true, benchmarkVision: true }),
    entry('gpt-6.1-terra', {
      selectable: true,
      curated: true,
      frontier: true,
      benchmarkVision: true,
      supportedEfforts: Object.freeze(['none', ...STANDARD_EFFORTS]),
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      contextWindowTokens: 1_050_000,
      maxOutputTokens: 128_000,
      openaiRouting: Object.freeze({
        chatCompletions: 'supported_without_tool_calling',
        toolCalling: 'responses_api_required',
      }),
    }),
    entry('gpt-6.1-sol', {
      selectable: true,
      curated: true,
      frontier: true,
      benchmarkVision: true,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      contextWindowTokens: 1_050_000,
      maxOutputTokens: 128_000,
      openaiRouting: Object.freeze({
        chatCompletions: 'supported_without_tool_calling',
        toolCalling: 'responses_api_required',
      }),
    }),
    entry('gpt-6-sol', { selectable: true, curated: true, frontier: true, benchmarkVision: true }),
    entry('gpt-6-luna', { selectable: true, curated: true, frontier: true, benchmarkVision: true }),
    entry('gpt-5.6-sol', { aliases: ['gpt-5.6'], selectable: true, curated: true, frontier: true, benchmarkVision: true }),
    entry('gpt-5.6-terra', { curated: true, frontier: true, benchmarkVision: true }),
    entry('gpt-5.6-luna', { curated: true, frontier: true, benchmarkVision: true }),
    entry('gpt-5.5', { selectable: true, curated: true, benchmarkVision: true }), entry('gpt-5.4-mini', { selectable: true, curated: true, benchmarkVision: true }),
  ]),
  google: Object.freeze([
    entry('gemini-2.5-flash', { selectable: true, benchmarkVision: true }), entry('gemini-2.5-pro', { selectable: true, benchmarkVision: true }),
    entry('gemini-3.1-pro-preview', { aliases: ['gemini-3.1-pro'], selectable: true, frontier: true, benchmarkVision: true }),
    entry('gemini-3.5-flash', { benchmarkVision: true }), entry('gemini-3.6-flash', { benchmarkVision: true }),
    entry('gemini-3.7-flash', { selectable: true, benchmarkVision: true }),
    entry('gemini-3.8-flash', { selectable: true, curated: true, benchmarkVision: true }),
    // Preserve historical metadata without offering Argon for new runs.
    entry('gemini-4-argon', {
      inputModalities: ['text', 'image', 'video', 'audio', 'pdf'],
      outputModalities: ['text'],
      contextWindowTokens: 1_048_576,
      maxOutputTokens: 65_536,
    }),
    entry('gemini-4-carbon', {
      selectable: true,
      curated: true,
      frontier: true,
      benchmarkVision: true,
      inputModalities: ['text', 'image', 'video', 'audio', 'pdf'],
      outputModalities: ['text'],
      contextWindowTokens: 1_048_576,
      maxOutputTokens: 65_536,
    }),
    entry('gemini-helium', {
      selectable: true,
      curated: true,
      frontier: true,
      benchmarkVision: true,
      inputModalities: ['text', 'image', 'video', 'audio', 'pdf'],
      outputModalities: ['text'],
      contextWindowTokens: 1_048_576,
      maxOutputTokens: 65_536,
    }),
    entry('gemini-4-hydrogen', {
      selectable: true,
      curated: true,
      frontier: true,
      benchmarkVision: true,
      inputModalities: ['text', 'image', 'video', 'audio', 'pdf'],
      outputModalities: ['text'],
      contextWindowTokens: 1_048_576,
      maxOutputTokens: 65_536,
    }),
    entry('gemini-4-neon', {
      selectable: true,
      curated: true,
      frontier: true,
      benchmarkVision: true,
      inputModalities: ['text', 'image', 'video', 'audio', 'pdf'],
      outputModalities: ['text'],
      contextWindowTokens: 1_048_576,
      maxOutputTokens: 65_536,
    }),
  ]),
  antigravity: Object.freeze([entry('gemini-3.1-pro', { curated: true }), entry('gemini-3.7-flash', { curated: true }), entry('gemini-3.8-flash', { curated: true })]),
  // DeepSeek's current Flash contract is DeepSeek-V4.1-Flash (`deepseek-flash`).
  // The older V4 Flash, V4 Flash Vision Exp, chat, and reasoner ids remain
  // compatibility aliases so saved rows and provider-facing requests continue
  // to resolve safely. V4 Pro remains a distinct current service and price.
  // benchmarkVision: V4.1 Flash reads images natively through the
  // OpenAI-compatible image_url data-URL part (verified 2026-09-24 against
  // api.deepseek.com/chat/completions). V4 Pro stays text-only here.
  deepseek: Object.freeze([
    entry('deepseek-flash', {
      aliases: ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-chat', 'deepseek-reasoner'],
      selectable: true,
      curated: true,
      benchmarkVision: true,
    }),
    entry('deepseek-v4-pro', { selectable: true, curated: true }),
  ]),
  minimax: Object.freeze([
    entry('MiniMax-M4', { selectable: true, curated: true }),
    entry('MiniMax-M4-Highspeed', { selectable: true, curated: true }),
    entry('MiniMax-M3', { aliases: ['minimax-m3'], selectable: true, curated: true }),
    entry('MiniMax-M3.1-Flash', { selectable: true, curated: true }),
  ]),
  // Curated catalog only: Orbit does not currently provide a Moonshot/Kimi egress adapter.
  moonshot: Object.freeze([
    entry('kimi-k3.1-pro', { curated: true, contextWindowTokens: 1_048_576 }),
    entry('kimi-k3.1-pro-highspeed', { curated: true, contextWindowTokens: 1_048_576 }),
    entry('kimi-k3', { curated: true }),
    entry('kimi-k2.7-code', { curated: true }),
    entry('kimi-k2.6', { curated: true }),
  ]),
  // grok-4 (#7625a): xAI's own current models/pricing pages
  // (docs.x.ai/developers/models, docs.x.ai/developers/pricing; checked
  // September 2026) listed grok-4.7, grok-4.6, and grok-build-0.1 — grok-4 was gone
  // from both. It carried no official rate to curate and none could be safely
  // inferred, so it lost `selectable`/`curated` rather than being
  // aliased onto grok-4.6 (a different, unpriced-as-grok-4 model) or deleted
  // outright. The bare entry keeps its id in MODEL_REGISTRY so
  // canonicalModelId still resolves rows/configs saved before this change.
  // grok-4.6 gains `selectable: true` in the same change: it is xAI's current
  // priced flagship (model-rates.js, PRICING_OVERRIDES) and MODEL_TIER_MODELS
  // must keep an xai member or every existing xai tier assignment reads as
  // invalid ("Re-select model") in the tier picker (src/dashboard.html).
  xai: Object.freeze([
    entry('grok-4.7', { selectable: true, curated: true, benchmarkVision: true }),
    entry('grok-4.6', { selectable: true, curated: true, benchmarkVision: true }),
    // xAI retired this API model on November 19, 2026. Keep its legacy ID for
    // saved settings and historical cost rows, but exclude it from the catalog.
    entry('grok-build-0.1', { aliases: ['grok-code-fast-1'] }),
    entry('grok-4'),
  ]),
  meta: Object.freeze([
    entry('muse-spark-1.3-contributor', { selectable: true, curated: true }),
    entry('muse-spark-1.3', { selectable: true, curated: true }),
    entry('muse-ember-1.1', { selectable: true, curated: true, inputModalities: ['text', 'image', 'video', 'audio', 'pdf'], outputModalities: ['text'], contextWindowTokens: 1_048_576, maxOutputTokens: 524_288 }),
    entry('muse-ember-1.0', { selectable: true, curated: true }),
    entry('muse-wonder-1.0', {
      selectable: true,
      curated: true,
      supportedEfforts: META_WONDER_EFFORTS,
      inputModalities: ['text', 'image', 'video', 'audio', 'pdf'],
      outputModalities: ['text'],
      contextWindowTokens: 1_048_576,
    }),
    // Muse Wonder Full is available through eligible Muse Code subscriptions,
    // but has no Model API endpoint or token pricing.
    entry('muse-wonder-full-1.0', { selectable: true }),
  ]),
  zhipu: Object.freeze([entry('glm-5.4', { curated: true }), entry('glm-5.3', { curated: true }), // No benchmarkVision: Orbit has no zhipu image request path or adapter, so the
// vision inventory would fail closed on it however the registry is marked.
    entry('glm-5.3-flash', { curated: true }), entry('glm-5.3-flashx', { curated: true }), entry('glm-4.5', { selectable: true, curated: true })]),
  ollama: localFallbackEntries('ollama'),
  lmstudio: localFallbackEntries('lmstudio'),
  custom: localFallbackEntries('custom'),
  local: localFallbackEntries('local'),
});

// Retired models may remain in historical usage/pricing, but must never be
// offered or dispatched by a current model-selection path.
export function isRetiredModel(id) {
  const normalized = String(id || '').trim();
  return /^gemini-.*flash[-_]lite(?:[-_].*)?$/iu.test(normalized)
    || normalized === 'claude-fable-5-1'
    || normalized === 'gemini-4-argon';
}

export function retiredModelNotice(id) {
  if (String(id || '').trim() === 'gemini-4-argon') {
    return 'Gemini 4 Argon is retired. Select Gemini 4 Carbon for new runs.';
  }
  if (String(id || '').trim() === 'claude-fable-5-1') {
    return 'Claude Fable 5.1 has been replaced by Claude Fable 5.2. Select the current model.';
  }
  return 'Flash Lite has been removed. Select a supported model.';
}

export function canonicalModelId(provider, id) {
  const exact = String(id || '').trim();
  for (const model of MODEL_REGISTRY[provider] || []) if (model.id === exact || model.aliases.includes(exact)) return model.id;
  return exact;
}

// Registry-backed policy shared by tier saves and the final launch resolution.
// Unknown/custom ids deliberately cannot acquire Ultra or ultracode by prefix.
export function modelEffortOptions(provider, id) {
  const canonical = canonicalModelId(provider, id);
  const model = (MODEL_REGISTRY[provider] || []).find(row => row.id === canonical);
  if (provider === 'meta') return model?.supportedEfforts || NO_EFFORT;
  if (provider === 'anthropic') return model?.supportedEfforts || NO_EFFORT;
  if (provider === 'openai') return model?.supportedEfforts || STANDARD_EFFORTS;
  const defaults = {
    google: ['low', 'medium', 'high'], xai: XHIGH_EFFORTS, grok: XHIGH_EFFORTS,
    deepseek: ['none', 'low', 'high', 'max'], minimax: ['none', 'low', 'medium', 'high'],
    zhipu: ['none', 'low', 'medium', 'high'], ollama: ['low', 'medium', 'high'],
    lmstudio: ['low', 'medium', 'high'], commandcode: STANDARD_EFFORTS,
  };
  return defaults[provider] || NO_EFFORT;
}

export function isUltracodeCapable(provider, id) {
  return provider === 'anthropic' && modelEffortOptions(provider, id).includes('xhigh');
}

export function clampModelEffort(effort, { provider, model } = {}) {
  const requested = String(effort || 'default').trim().toLowerCase();
  if (requested === 'default') return { applied: null, clampReason: null };
  const options = modelEffortOptions(provider, model);
  if (options.includes(requested)) return { applied: requested, clampReason: null };
  const applied = options.at(-1) || null;
  return { applied, clampReason: `${model || 'Unknown model'} (${provider}) does not support effort ${requested}; using ${applied || 'default (no effort)'}.` };
}

export function correctModelTier(tier, { key, log = () => {} } = {}) {
  const corrected = { ...tier, ultracode: tier.ultracode === true };
  const model = corrected.custom || corrected.model;
  const effort = clampModelEffort(corrected.effort, { provider: corrected.provider, model });
  if (effort.clampReason) {
    corrected.effort = effort.applied || 'default';
    log(`[model-tiers] ${key || 'tier'}: ${effort.clampReason}`);
  }
  if (corrected.ultracode && (!['low', 'medium', 'high', 'ludicrous'].includes(key) || !isUltracodeCapable(corrected.provider, model))) {
    corrected.ultracode = false;
    log(`[model-tiers] ${key || 'tier'}: ultracode cleared; requires an Anthropic routing tier and a model supporting xhigh.`);
  }
  return corrected;
}

export function deriveModelViews(registry = MODEL_REGISTRY) {
  const select = (predicate) => Object.fromEntries(Object.entries(registry).map(([provider, models]) => [provider, models.filter(predicate).map((model) => model.id)]).filter(([, ids]) => ids.length));
  return Object.freeze({
    tierModels: Object.freeze(select((model) => model.selectable)),
    curatedModels: Object.freeze(select((model) => model.curated)),
    benchmarkVisionModels: Object.freeze(select((model) => model.benchmarkVision)),
    // #7615 — the subset of `tierModels` that is only a fallback: a local
    // provider's built-in names, used when its endpoint does not answer.
    localFallbackModels: Object.freeze(select((model) => model.fallbackOnly)),
    ludicrousEligibleModels: Object.freeze(Object.values(registry).flat().filter((model) => model.frontier).map((model) => model.id)),
  });
}

export const MODEL_REGISTRY_VIEWS = deriveModelViews();
export const EMERGENCY_CURATED_MODELS_FALLBACK = MODEL_REGISTRY_VIEWS.curatedModels;
export const MODEL_TIER_MODELS = MODEL_REGISTRY_VIEWS.tierModels;
export const LUDICROUS_ELIGIBLE_MODELS = MODEL_REGISTRY_VIEWS.ludicrousEligibleModels;
export const BENCHMARK_VERIFIED_VISION_MODELS = MODEL_REGISTRY_VIEWS.benchmarkVisionModels;
export const LOCAL_PROVIDER_FALLBACK_MODELS = MODEL_REGISTRY_VIEWS.localFallbackModels;

export function modelRegistryBrowserPayload() {
  return JSON.stringify(MODEL_REGISTRY).replace(/</g, '\\u003c');
}
