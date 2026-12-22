// Run: node --test src/openai-model-routing.test.js

import test from 'node:test';
import assert from 'node:assert/strict';

import { __sivantsDispatcherTest } from './server.js';
import {
  DEFAULT_PROMPT_REVIEW_SETTINGS,
  ORBIT_AI_DEFAULT_TIER_MODEL,
  ORBIT_AI_HIGH_DEFAULT_TIER_MODEL,
  ORBIT_AI_HIGH_TIER_MODELS,
  ORBIT_AI_LOW_TIER_MODELS,
  SIVANTS_MODEL_FALLBACK,
  isSivantsCoveredModel,
} from './config.js';
import { hasModelPricing, DEFAULT_MODEL_PRICE_TABLE } from './model-prices.js';
import { buildProviderRequestBody } from './provider-message-format.js';
import { MODEL_REGISTRY } from './model-registry.js';

const {
  isOpenAiPromptReviewModel,
  providerForModelStrict,
  promptReviewTierForComplexity,
  resolveFallbackTierModel,
  resolveProviderFromModel,
  resolveSivantsDispatchModel,
  resolveSivantsProviderFromModel,
} = __sivantsDispatcherTest;

const OPENAI_56_MODELS = ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'];
const OPENAI_6_MODELS = ['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna'];
const LEGACY_OPENAI_MODELS = ['gpt-5.5', 'gpt-5.4-mini'];

test('GPT-5.6 Sol/Terra/Luna are curated alongside legacy GPT-5.5/5.4 models', () => {
  for (const model of [...OPENAI_56_MODELS, ...LEGACY_OPENAI_MODELS]) {
    assert.ok(MODEL_REGISTRY.openai.some((entry) => entry.id === model && entry.curated === true), `${model} should remain in the OpenAI curated list`);
  }
});

test('GPT-5.6 Sol/Terra/Luna resolve consistently to OpenAI/Codex routing', () => {
  for (const model of OPENAI_56_MODELS) {
    assert.equal(resolveProviderFromModel(model), 'openai', `${model} should infer OpenAI provider`);
    assert.equal(providerForModelStrict(model), 'openai', `${model} should strictly infer OpenAI provider`);
    assert.equal(resolveSivantsProviderFromModel(model), 'openai', `${model} should infer OpenAI in Sivants provider resolver`);
    assert.equal(isOpenAiPromptReviewModel(model), true, `${model} should be OpenAI prompt-review capable`);
  }
});

test('GPT-6.1 Sol resolves to OpenAI routing without aliasing GPT-6 Sol', () => {
  const model = 'gpt-6.1-sol';
  assert.equal(resolveProviderFromModel(model), 'openai');
  assert.equal(providerForModelStrict(model), 'openai');
  assert.equal(resolveSivantsProviderFromModel(model), 'openai');
  assert.equal(isOpenAiPromptReviewModel(model), true);
  assert.equal(MODEL_REGISTRY.openai.find((entry) => entry.id === model)?.aliases.includes('gpt-6-sol'), false);
});

test('GPT-6.1 Terra is selectable with documented context, modalities, effort, and Responses tool routing', () => {
  const terra = MODEL_REGISTRY.openai.find((entry) => entry.id === 'gpt-6.1-terra');
  assert.equal(resolveProviderFromModel('gpt-6.1-terra'), 'openai');
  assert.equal(providerForModelStrict('gpt-6.1-terra'), 'openai');
  assert.equal(isOpenAiPromptReviewModel('gpt-6.1-terra'), true);
  assert.equal(terra.selectable, true);
  assert.equal(terra.contextWindowTokens, 1_050_000);
  assert.equal(terra.maxOutputTokens, 128_000);
  assert.deepEqual(terra.inputModalities, ['text', 'image']);
  assert.deepEqual(terra.supportedEfforts, ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(terra.openaiRouting, {
    chatCompletions: 'supported_without_tool_calling',
    toolCalling: 'responses_api_required',
  });
});

test('GPT-5.6 models are valid configured fallback and dispatch tier options', () => {
  const fallback = resolveFallbackTierModel(
    {
      content: 'complexity: high\n\nUse a flagship fallback.',
      model: 'claude-opus-4-8',
    },
    {
      modelTiers: {
        high: { fallbackModel: 'gpt-5.6-sol' },
      },
    },
  );
  assert.equal(fallback, 'gpt-5.6-sol');

  const pricing = {
    'gpt-5.6-sol': { input: 1, output: 2 },
    'deepseek-v4-flash': { input: 1, output: 2 },
    'deepseek-v4-pro': { input: 1, output: 2 },
  };
  const dispatch = resolveSivantsDispatchModel(
    'apollo_review',
    { sivants_models: { apollo_review: 'gpt-5.6-sol' } },
    { deepseekEnabled: true, pricing },
  );
  assert.equal(dispatch, 'gpt-5.6-sol');
});

test('a tier with no configured fallback never retries on another provider', () => {
  // Retrying spends on a provider; only the operator chooses that, by setting
  // the tier's fallbackModel. Being signed in to OpenAI is not consent.
  const row = { content: 'complexity: high\n\nQuota wall.', model: 'claude-opus-5-5', metadata: { resolvedProvider: 'anthropic' } };
  assert.equal(resolveFallbackTierModel(row, { modelTiers: { high: { fallbackModel: null } } }), null);
  assert.equal(resolveFallbackTierModel(row, { modelTiers: { high: {} } }), null);
});

test('prompt review tier selection remains complexity based for GPT-5.6-capable review models', () => {
  assert.equal(promptReviewTierForComplexity('low'), 'low');
  assert.equal(promptReviewTierForComplexity('medium'), 'medium');
  assert.equal(promptReviewTierForComplexity('high'), 'high');
  // Ludicrous #7235 — now its own review tier rather than folded into High.
  assert.equal(promptReviewTierForComplexity('ludicrous'), 'ludicrous');
});

test('GPT-5.6 Sol/Terra/Luna have local price metadata for usage estimates', () => {
  for (const model of OPENAI_56_MODELS) {
    assert.equal(hasModelPricing(DEFAULT_MODEL_PRICE_TABLE, model), true, `${model} should have price metadata`);
  }
});

test('GPT-6 Luna is the covered Orbit AI default across both tiers and review fallback', () => {
  assert.equal(ORBIT_AI_DEFAULT_TIER_MODEL, 'gpt-6-luna');
  assert.equal(ORBIT_AI_HIGH_DEFAULT_TIER_MODEL, 'gpt-6-luna');
  assert.equal(SIVANTS_MODEL_FALLBACK, 'gpt-6-luna');
  assert.equal(DEFAULT_PROMPT_REVIEW_SETTINGS.model, 'gpt-6-luna');
  for (const model of OPENAI_6_MODELS) assert.ok(MODEL_REGISTRY.openai.some((entry) => entry.id === model && entry.curated === true));
  assert.ok(ORBIT_AI_LOW_TIER_MODELS.includes('gpt-6-luna'));
  assert.ok(ORBIT_AI_HIGH_TIER_MODELS.includes('gpt-6-luna'));
  assert.ok(ORBIT_AI_LOW_TIER_MODELS.includes('claude-haiku-5-5'));
  assert.ok(ORBIT_AI_HIGH_TIER_MODELS.includes('claude-haiku-5-5'));
  assert.equal(ORBIT_AI_LOW_TIER_MODELS.includes('gpt-5.6-luna'), false);
  assert.equal(ORBIT_AI_HIGH_TIER_MODELS.includes('gpt-5.6-luna'), false);
  assert.equal(isSivantsCoveredModel('gpt-6-luna'), true);
  assert.equal(isSivantsCoveredModel('gpt-5.6-luna'), true);
  assert.equal(isSivantsCoveredModel('claude-haiku-5-5'), true);
});

test('GPT-6.1 Sol keeps the official transport, modality, and context metadata without replacing GPT-6 Sol', () => {
  const gpt61 = MODEL_REGISTRY.openai.find((entry) => entry.id === 'gpt-6.1-sol');
  const gpt6 = MODEL_REGISTRY.openai.find((entry) => entry.id === 'gpt-6-sol');
  assert.ok(gpt61);
  assert.ok(gpt6);
  assert.deepEqual(gpt61.inputModalities, ['text', 'image']);
  assert.deepEqual(gpt61.outputModalities, ['text']);
  assert.equal(gpt61.contextWindowTokens, 1_050_000);
  assert.equal(gpt61.maxOutputTokens, 128_000);
  assert.deepEqual(gpt61.openaiRouting, {
    chatCompletions: 'supported_without_tool_calling',
    toolCalling: 'responses_api_required',
  });
  assert.deepEqual(gpt6.aliases, []);
});

test('GPT-5.6 Luna chat-completions requests apply high reasoning effort', () => {
  const request = buildProviderRequestBody('openai', {
    model: 'gpt-5.6-luna',
    providerMessages: [{ role: 'user', content: 'Review this change.' }],
    effort: 'high',
  });
  assert.equal(request.reasoning_effort, 'high');
});
