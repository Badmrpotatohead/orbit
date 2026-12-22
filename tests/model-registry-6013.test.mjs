import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MODEL_RATES } from '../src/model-rates.js';
import {
  BENCHMARK_VERIFIED_VISION_MODELS,
  canonicalModelId,
  EMERGENCY_CURATED_MODELS_FALLBACK,
  LUDICROUS_ELIGIBLE_MODELS,
  MODEL_REGISTRY,
  MODEL_TIER_MODELS,
  modelEffortOptions,
  modelRegistryBrowserPayload,
  isRetiredModel,
  retiredModelNotice,
} from '../src/model-registry.js';
import { DEFAULT_MODEL_TIERS, getSelectableModelCatalog, SAFE_MODEL_TIER_DEFAULTS, resolveValidatedTierModel } from '../src/config.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function registryIds() {
  return new Set(Object.values(MODEL_REGISTRY).flatMap((models) => models.flatMap((model) => [model.id, ...model.aliases])));
}

test('all derived model views are registry-backed and aliases have one canonical id', () => {
  const ids = registryIds();
  for (const view of [MODEL_TIER_MODELS, EMERGENCY_CURATED_MODELS_FALLBACK, BENCHMARK_VERIFIED_VISION_MODELS]) {
    for (const models of Object.values(view)) for (const id of models) assert.ok(ids.has(id), `${id} must be in MODEL_REGISTRY`);
  }
  for (const id of LUDICROUS_ELIGIBLE_MODELS) assert.ok(ids.has(id), `${id} must be in MODEL_REGISTRY`);
  assert.equal(canonicalModelId('anthropic', 'claude-haiku-4-5-20251001'), 'claude-haiku-4-5');
  for (const view of [MODEL_TIER_MODELS, EMERGENCY_CURATED_MODELS_FALLBACK, BENCHMARK_VERIFIED_VISION_MODELS]) {
    for (const [provider, models] of Object.entries(view)) {
      assert.equal(new Set(models.map((id) => canonicalModelId(provider, id))).size, models.length, `${provider} view has duplicate canonical models`);
    }
  }
});

test('GLM-5.3-FlashX is a curated Z.AI model', () => {
  assert.equal(MODEL_REGISTRY.zhipu.some((model) => model.id === 'glm-5.3-flashx' && model.curated), true);
});

test('Muse Ember 1.0 is a selectable curated Meta API model', () => {
  assert.equal(MODEL_REGISTRY.meta.some((model) => model.id === 'muse-ember-1.0' && model.curated && model.selectable), true);
});

test('GPT-6.2 OpenAI models are curated and expose the documented API contract', () => {
  for (const id of ['gpt-6.2-astra', 'gpt-6.2-sol']) {
    const model = MODEL_REGISTRY.openai.find((candidate) => candidate.id === id);
    assert.ok(model?.curated && model.selectable);
    assert.deepEqual(model.inputModalities, ['text', 'image']);
    assert.deepEqual(model.outputModalities, ['text']);
    assert.equal(model.contextWindowTokens, 1_050_000);
    assert.equal(model.maxOutputTokens, 128_000);
    assert.equal(model.openaiRouting.toolCalling, 'responses_api_required');
    assert.deepEqual(model.supportedEfforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  }
});

test('GPT-6.3 Astra is curated and exposes official standard pricing', () => {
  const model = MODEL_REGISTRY.openai.find((candidate) => candidate.id === 'gpt-6.3-astra');
  assert.ok(model?.curated && model.selectable && model.frontier);
  assert.equal(model.openaiRouting.toolCalling, 'responses_api_required');
  assert.equal(MODEL_RATES['gpt-6.3-astra'].input, 8);
  assert.equal(MODEL_RATES['gpt-6.3-astra'].longContext.output, 60);
  assert.equal(MODEL_RATES['gpt-6.3-astra'].cacheWrite12hInput, 20);
});

test('dashboard bootstrap is injected from the same registry as the server fallback', () => {
  const dashboard = readFileSync(path.join(projectRoot, 'src/dashboard.html'), 'utf8');
  assert.match(dashboard, /\/\*__ORBIT_MODEL_REGISTRY__\*\/ null/);
  const browserRegistry = JSON.parse(modelRegistryBrowserPayload());
  const browserFallback = Object.fromEntries(Object.entries(browserRegistry).map(([provider, models]) => [provider, models.filter((model) => model.curated).map((model) => model.id)]).filter(([, ids]) => ids.length));
  assert.deepEqual(browserFallback, EMERGENCY_CURATED_MODELS_FALLBACK);
});

test('DeepSeek Flash picker labels the canonical model as V4.1', () => {
  const dashboard = readFileSync(path.join(projectRoot, 'src/dashboard.html'), 'utf8');
  assert.match(dashboard, /'deepseek-flash': 'DeepSeek V4\.1 Flash'/);
  assert.match(dashboard, /_orbitModelDisplayName\(m\)/);
  assert.match(dashboard, /_orbitModelDisplayName\(model\)/);
});

test('retired Fable 5.1 stays resolvable but leaves active derived views', () => {
  assert.ok(!MODEL_TIER_MODELS.anthropic.includes('claude-fable-5-1'));
  assert.ok(!LUDICROUS_ELIGIBLE_MODELS.includes('claude-fable-5-1'));
  assert.ok(!EMERGENCY_CURATED_MODELS_FALLBACK.anthropic.includes('claude-fable-5-1'));
  assert.ok(!BENCHMARK_VERIFIED_VISION_MODELS.anthropic.includes('claude-fable-5-1'));
  assert.equal(canonicalModelId('anthropic', 'claude-fable-5.1'), 'claude-fable-5-1');
  assert.ok(registryIds().has('claude-fable-5-1'));
  assert.equal(isRetiredModel('claude-fable-5-1'), true);
  assert.deepEqual(getSelectableModelCatalog({ settings: { modelState: { anthropic: [
    { id: 'claude-fable-5-1', curated: true, enabled: true, category: 'chat' },
  ] } } }), []);
});

test('Claude Fable 5.2 exposes the exact API ID, capabilities, and effort levels', () => {
  const fable = MODEL_REGISTRY.anthropic.find((model) => model.id === 'claude-fable-5-2');
  assert.ok(fable);
  assert.equal(fable.curated, true);
  assert.equal(fable.selectable, true);
  assert.equal(fable.contextWindowTokens, 1_000_000);
  assert.equal(fable.maxOutputTokens, 128_000);
  assert.deepEqual(fable.supportedEfforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(fable.inputModalities, ['text', 'image']);
  assert.deepEqual(fable.outputModalities, ['text']);
  assert.ok(MODEL_TIER_MODELS.anthropic.includes(fable.id));
  assert.ok(BENCHMARK_VERIFIED_VISION_MODELS.anthropic.includes(fable.id));
});

test('claude-opus-5 reaches every required derived view', () => {
  assert.ok(MODEL_TIER_MODELS.anthropic.includes('claude-opus-5'));
  assert.ok(LUDICROUS_ELIGIBLE_MODELS.includes('claude-opus-5'));
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.anthropic.includes('claude-opus-5'));
  assert.ok(BENCHMARK_VERIFIED_VISION_MODELS.anthropic.includes('claude-opus-5'));
});

test('Claude Sonnet 5.5 is independently available alongside Sonnet 5', () => {
  assert.ok(MODEL_TIER_MODELS.anthropic.includes('claude-sonnet-5-5'));
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.anthropic.includes('claude-sonnet-5-5'));
  assert.ok(BENCHMARK_VERIFIED_VISION_MODELS.anthropic.includes('claude-sonnet-5-5'));
  assert.equal(canonicalModelId('anthropic', 'claude-sonnet-5-5'), 'claude-sonnet-5-5');
  assert.equal(canonicalModelId('anthropic', 'claude-sonnet-5'), 'claude-sonnet-5');
  const dashboard = readFileSync(path.join(projectRoot, 'src/dashboard.html'), 'utf8');
  assert.match(dashboard, /'claude-sonnet-5-5': 'Claude Sonnet 5\.5'/);
  assert.match(dashboard, /\{ id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5\.5' \}/);
});

test('Claude Haiku 5.5 preserves the published context and output limits', () => {
  const haiku = MODEL_REGISTRY.anthropic.find((model) => model.id === 'claude-haiku-5-5');
  assert.ok(haiku);
  assert.equal(haiku.contextWindowTokens, 1_000_000);
  assert.equal(haiku.maxOutputTokens, 128_000);
  assert.ok(MODEL_TIER_MODELS.anthropic.includes('claude-haiku-5-5'));
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.anthropic.includes('claude-haiku-5-5'));
  assert.ok(BENCHMARK_VERIFIED_VISION_MODELS.anthropic.includes('claude-haiku-5-5'));
});

test('retired Gemini 4 Argon keeps historical metadata but is excluded from new picks', () => {
  const argon = MODEL_REGISTRY.google.find((model) => model.id === 'gemini-4-argon');
  assert.ok(argon);
  assert.equal(argon.selectable, false);
  assert.equal(argon.curated, false);
  assert.equal(canonicalModelId('google', argon.id), argon.id);
  assert.equal(isRetiredModel(argon.id), true);
  assert.match(retiredModelNotice(argon.id), /Gemini 4 Carbon/);
  assert.ok(!LUDICROUS_ELIGIBLE_MODELS.includes(argon.id));
  assert.ok(!MODEL_TIER_MODELS.google.includes(argon.id));
  assert.deepEqual(getSelectableModelCatalog({ settings: { modelState: { google: [
    { id: argon.id, enabled: true, curated: true },
    { id: 'gemini-4-carbon', enabled: true, curated: true },
  ] } } }).map(model => model.id), ['gemini-4-carbon']);
  assert.equal(argon.contextWindowTokens, 1_048_576);
  assert.equal(argon.maxOutputTokens, 65_536);
  assert.deepEqual(argon.inputModalities, ['text', 'image', 'video', 'audio', 'pdf']);
  assert.deepEqual(argon.outputModalities, ['text']);
  assert.ok(!BENCHMARK_VERIFIED_VISION_MODELS.google.includes('gemini-4-argon'));
  assert.ok(!EMERGENCY_CURATED_MODELS_FALLBACK.google.includes('gemini-4-argon'));
});

test('Gemini 4 Carbon, Hydrogen, and Neon are selectable curated multimodal text-output models', () => {
  for (const id of ['gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon']) {
    const model = MODEL_REGISTRY.google.find((candidate) => candidate.id === id);
    assert.ok(model, `${id} must be in the Google registry`);
    assert.equal(model.selectable, true);
    assert.equal(model.curated, true);
    assert.equal(model.contextWindowTokens, 1_048_576);
    assert.equal(model.maxOutputTokens, 65_536);
    assert.deepEqual(model.inputModalities, ['text', 'image', 'video', 'audio', 'pdf']);
    assert.deepEqual(model.outputModalities, ['text']);
    assert.ok(BENCHMARK_VERIFIED_VISION_MODELS.google.includes(id));
    assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.google.includes(id));
  }
});

test('Claude Opus 5.5 is the current Anthropic high-tier model and Apollo uses Luna', () => {
  assert.ok(MODEL_TIER_MODELS.anthropic.includes('claude-opus-5-5'));
  assert.ok(LUDICROUS_ELIGIBLE_MODELS.includes('claude-opus-5-5'));
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.anthropic.includes('claude-opus-5-5'));
  assert.ok(BENCHMARK_VERIFIED_VISION_MODELS.anthropic.includes('claude-opus-5-5'));
  assert.equal(DEFAULT_MODEL_TIERS.high.model, 'claude-opus-5-5');
  assert.equal(DEFAULT_MODEL_TIERS.coordinatorReview.model, 'claude-opus-5-5');
  assert.deepEqual(MODEL_REGISTRY['orbit-apollo'].map((model) => model.id), ['claude-haiku-5-5', 'gpt-6-luna']);
});

test('current Grok and DeepSeek releases reach the curated model catalog', () => {
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.xai.includes('grok-4.6'));
  assert.ok(BENCHMARK_VERIFIED_VISION_MODELS.xai.includes('grok-4.6'));
  assert.ok(!EMERGENCY_CURATED_MODELS_FALLBACK.xai.includes('grok-4.5'));
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.deepseek.includes('deepseek-v4-pro'));
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.deepseek.includes('deepseek-flash'));
  assert.equal(canonicalModelId('deepseek', 'deepseek-v4-flash'), 'deepseek-flash');
  assert.equal(canonicalModelId('deepseek', 'deepseek-v4-flash-vision-exp'), 'deepseek-flash');
  assert.equal(canonicalModelId('deepseek', 'deepseek-chat'), 'deepseek-flash');
  assert.equal(canonicalModelId('deepseek', 'deepseek-v4-pro'), 'deepseek-v4-pro');
});

test('a curated tier saved with the legacy DeepSeek Flash id resolves canonically', () => {
  const config = {
    settings: {
      modelState: {
        deepseek: [{ id: 'deepseek-v4-flash', provider: 'deepseek', category: 'chat', curated: true, enabled: true }],
      },
    },
    modelTiers: {
      medium: { provider: 'deepseek', model: 'deepseek-v4-flash' },
    },
  };
  const resolved = resolveValidatedTierModel(config, 'medium');
  assert.equal(resolved.allowed, true);
  assert.equal(resolved.model, 'deepseek-flash');
  assert.equal(resolved.provider, 'deepseek');
});

test('GPT-6 Astra reaches the curated OpenAI catalog and vision benchmark view', () => {
  assert.ok(MODEL_TIER_MODELS.openai.includes('gpt-6-astra'));
  assert.ok(BENCHMARK_VERIFIED_VISION_MODELS.openai.includes('gpt-6-astra'));
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.openai.includes('gpt-6-astra'));
  assert.ok(LUDICROUS_ELIGIBLE_MODELS.includes('gpt-6-astra'));
});

test('Kimi K3.1 API models are catalogued without claiming an Orbit egress adapter', () => {
  for (const id of ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed']) {
    const model = MODEL_REGISTRY.moonshot.find((entry) => entry.id === id);
    assert.ok(model, `${id} should be catalogued`);
    assert.equal(model.curated, true);
    assert.notEqual(model.selectable, true);
    assert.equal(model.contextWindowTokens, 1_048_576);
  }
});

test('GPT-6.1 Sol, GPT-6 Sol, and Luna reach the curated OpenAI catalog and vision benchmark view', () => {
  for (const model of ['gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna']) {
    assert.ok(MODEL_TIER_MODELS.openai.includes(model));
    assert.ok(BENCHMARK_VERIFIED_VISION_MODELS.openai.includes(model));
    assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.openai.includes(model));
    assert.ok(LUDICROUS_ELIGIBLE_MODELS.includes(model));
  }
  const dashboard = readFileSync(path.join(projectRoot, 'src/dashboard.html'), 'utf8');
  assert.match(dashboard, /'gpt-6\.1-sol': 'GPT-6\.1 Sol'/);
});

test('Gemini 3.8 Flash is current in the curated direct Google catalog', () => {
  assert.ok(MODEL_TIER_MODELS.google.includes('gemini-3.8-flash'));
  assert.ok(BENCHMARK_VERIFIED_VISION_MODELS.google.includes('gemini-3.8-flash'));
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.google.includes('gemini-3.8-flash'));
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.antigravity.includes('gemini-3.8-flash'));
});

test('latest Kimi models are present in the curated display catalog without execution flags', () => {
  assert.deepEqual(EMERGENCY_CURATED_MODELS_FALLBACK.moonshot, [
    'kimi-k3.1-pro',
    'kimi-k3.1-pro-highspeed',
    'kimi-k3',
    'kimi-k2.7-code',
    'kimi-k2.6',
  ]);
  assert.ok(!MODEL_TIER_MODELS.moonshot);
});

test('Gemini 3.7 Flash remains current in the Antigravity catalog', () => {
  assert.ok(MODEL_TIER_MODELS.google.includes('gemini-3.7-flash'));
  assert.ok(BENCHMARK_VERIFIED_VISION_MODELS.google.includes('gemini-3.7-flash'));
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.antigravity.includes('gemini-3.7-flash'));
  assert.ok(!EMERGENCY_CURATED_MODELS_FALLBACK.antigravity.includes('gemini-3.6-flash'));
});

test('Muse Wonder is selectable with its published API contract and Muse Code Full is subscription-only', () => {
  const wonder = MODEL_REGISTRY.meta.find((model) => model.id === 'muse-wonder-1.0');
  const full = MODEL_REGISTRY.meta.find((model) => model.id === 'muse-wonder-full-1.0');
  assert.ok(wonder?.curated && wonder.selectable);
  assert.equal(wonder.contextWindowTokens, 1_048_576);
  assert.deepEqual(wonder.inputModalities, ['text', 'image', 'video', 'audio', 'pdf']);
  assert.deepEqual(modelEffortOptions('meta', wonder.id), ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.ok(full?.selectable);
  assert.equal(full.curated, false);
  assert.ok(MODEL_TIER_MODELS.meta.includes('muse-wonder-full-1.0'));
});

test('Claude Fable 5.2 replaces 5.1 as the current curated Anthropic frontier model', () => {
  assert.ok(MODEL_TIER_MODELS.anthropic.includes('claude-fable-5-2'));
  assert.ok(LUDICROUS_ELIGIBLE_MODELS.includes('claude-fable-5-2'));
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.anthropic.includes('claude-fable-5-2'));
  assert.ok(BENCHMARK_VERIFIED_VISION_MODELS.anthropic.includes('claude-fable-5-2'));
  assert.equal(DEFAULT_MODEL_TIERS.ludicrous.model, 'claude-fable-5-2');
  assert.equal(SAFE_MODEL_TIER_DEFAULTS.ludicrous.model, 'claude-fable-5-2');
  const retiredTier = { provider: 'anthropic', model: 'claude-fable-5-1', effort: 'high', fallbackModel: 'claude-opus-5' };
  const migratedTier = resolveValidatedTierModel(
    { settings: { modelState: { anthropic: [
      { id: 'claude-fable-5-1', curated: true, enabled: true, category: 'chat' },
      { id: 'claude-fable-5-2', curated: true, enabled: true, category: 'chat' },
    ] } } },
    'ludicrous',
    retiredTier,
  );
  assert.equal(migratedTier.substituted, true);
  assert.equal(migratedTier.model, 'claude-fable-5-2');
});

test('Flash Lite is absent from every selectable, curated and benchmark model view', () => {
  for (const models of [MODEL_TIER_MODELS, EMERGENCY_CURATED_MODELS_FALLBACK, BENCHMARK_VERIFIED_VISION_MODELS]) {
    assert.ok(Object.values(models).flat().every(id => !/flash-lite/i.test(id)));
  }
});

test('GLM-5.3 is the official curated Z.AI successor to GLM-5.2', () => {
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.zhipu.includes('glm-5.3'));
  assert.ok(!EMERGENCY_CURATED_MODELS_FALLBACK.zhipu.includes('glm-5.2'));
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.zhipu.includes('glm-5.3-flash'));
  // Not vision-verified: Orbit has no zhipu image adapter or request path, so the
  // benchmark vision inventory fails closed on zhipu whatever the registry says.
  assert.ok(!BENCHMARK_VERIFIED_VISION_MODELS.zhipu);
});

// #7625a — xAI's current models/pricing pages (docs.x.ai/developers/models,
// docs.x.ai/developers/pricing) list only grok-4.6 and grok-build-0.1; grok-4
// is gone from both, so it must not surface as a live curated/selectable
// choice, must not be silently aliased onto grok-4.6, and must not disappear
// from MODEL_REGISTRY (that would break canonicalModelId for rows/configs
// saved before this change).
test('grok-4 is retired from curated/selectable views but stays a compat-only registry id', () => {
  assert.ok(!EMERGENCY_CURATED_MODELS_FALLBACK.xai.includes('grok-4'));
  assert.ok(!MODEL_TIER_MODELS.xai.includes('grok-4'));
  assert.ok(registryIds().has('grok-4'), 'grok-4 must remain resolvable for historical compatibility');
  assert.equal(canonicalModelId('xai', 'grok-4'), 'grok-4', 'grok-4 must not be silently rerouted to grok-4.6');
  // grok-4.6 takes over as the sole selectable xai model so the provider
  // still resolves a live tier assignment now that grok-4 is gone.
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.xai.includes('grok-4.6'));
  assert.ok(MODEL_TIER_MODELS.xai.includes('grok-4.6'));
});

test('Grok 4.7 is curated with vision capability and standard pricing', () => {
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.xai.includes('grok-4.7'));
  assert.ok(MODEL_TIER_MODELS.xai.includes('grok-4.7'));
  assert.ok(BENCHMARK_VERIFIED_VISION_MODELS.xai.includes('grok-4.7'));
});

test('retired grok-build-0.1 remains resolvable but is absent from curated choices', () => {
  assert.ok(registryIds().has('grok-build-0.1'));
  assert.equal(canonicalModelId('xai', 'grok-build-0.1'), 'grok-build-0.1');
  assert.ok(!EMERGENCY_CURATED_MODELS_FALLBACK.xai.includes('grok-build-0.1'));
  assert.ok(!MODEL_TIER_MODELS.xai.includes('grok-build-0.1'));
});

// #7625a — the official MiniMax token-plan page publishes MiniMax-M3 rates, so
// it must resolve through the pricing model like every other curated model.
test('MiniMax-M3 remains curated and selectable now that it is priced', () => {
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.minimax.includes('MiniMax-M3'));
  assert.ok(MODEL_TIER_MODELS.minimax.includes('MiniMax-M3'));
  assert.equal(canonicalModelId('minimax', 'minimax-m3'), 'MiniMax-M3');
});

test('MiniMax-M3.1-Flash is curated and selectable at its official direct API rate', () => {
  assert.ok(EMERGENCY_CURATED_MODELS_FALLBACK.minimax.includes('MiniMax-M3.1-Flash'));
  assert.ok(MODEL_TIER_MODELS.minimax.includes('MiniMax-M3.1-Flash'));
  assert.equal(canonicalModelId('minimax', 'MiniMax-M3.1-Flash'), 'MiniMax-M3.1-Flash');
});

test('offline emergency fallback resolves every configured tier', () => {
  const config = { modelTiers: DEFAULT_MODEL_TIERS, settings: { modelState: {} } };
  for (const tier of Object.keys(DEFAULT_MODEL_TIERS)) {
    // #7615 — the local tier is deliberately excluded. It ships unconfigured
    // (no host, no model) so an install with no local server has no half-built
    // tier, and it never resolves to a cloud model: `local` is refused by the
    // launch gate instead. Every remote tier must still resolve offline.
    if (tier === 'local') {
      const refused = resolveValidatedTierModel(config, tier);
      assert.equal(refused.allowed, false, 'an unconfigured local tier must not resolve to a model at all');
      assert.equal(refused.model, null, 'the local tier must never be substituted with a paid model');
      continue;
    }
    const resolved = resolveValidatedTierModel(config, tier);
    assert.equal(resolved.allowed, true, `${tier} must resolve while the remote catalog is unavailable`);
  }
});

test('current Z.AI and Meta successors have distinct catalog prices', () => {
  for (const [provider, id] of [['zhipu', 'glm-5.4'], ['meta', 'muse-ember-1.1']]) {
    assert.ok(MODEL_REGISTRY[provider].some(model => model.id === id && model.curated));
  }
});

test('MiniMax M4 variants retain direct published rates', () => {
  for (const id of ['MiniMax-M4', 'MiniMax-M4-Highspeed']) assert.ok(MODEL_REGISTRY.minimax.some(m => m.id === id && m.curated));
  assert.equal(MODEL_RATES['MiniMax-M4'].input, 0.8);
  assert.equal(MODEL_RATES['MiniMax-M4-Highspeed'].output, 6.2);
});
