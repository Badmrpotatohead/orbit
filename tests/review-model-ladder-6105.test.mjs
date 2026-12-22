import './helpers/ai-access-test-gate.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeOrbitAiSettings } from '../src/config.js';

import { __sivantsDispatcherTest } from '../src/server.js';

const pricing = {
  'claude-haiku-5-5': { input: 1, output: 5 },
  'gpt-6-luna': { input: 0.10, output: 0.50 },
  'gpt-5.6-luna': { input: 0.20, output: 1.20 },
};
const providerFor = model => model.startsWith('gpt-') ? 'openai' : 'anthropic';
const body = { contents: [{ role: 'user', parts: [{ text: 'Review this.' }] }] };

test('configured high-tier model is authoritative for reviews without a BYOK key', () => {
  const config = { settings: { orbit_ai: { high_tier_model: 'claude-haiku-5-5' } } };
  const model = __sivantsDispatcherTest.resolvePromptReviewModel({}, {
    getSecretFn: () => null,
    loadConfigFn: () => config,
  });
  assert.equal(model, 'claude-haiku-5-5');
});

test('the retired built-in Luna review alias advances to GPT-6 even with a BYOK key', () => {
  const model = __sivantsDispatcherTest.resolvePromptReviewModel({ model: 'gpt-5.6-luna' }, {
    getSecretFn: () => 'byok-key',
    loadConfigFn: () => ({ settings: { orbit_ai: { high_tier_model: 'claude-haiku-5-5' } } }),
  });
  assert.equal(model, 'gpt-6-luna');
});

test('review and integrity triage read their primary models from their configured tiers', () => {
  const config = { settings: { orbit_ai: {
    high_tier_model: 'gpt-5.6-luna',
    low_tier_model: 'claude-haiku-5-5',
    review_fallback_model: 'gpt-5.6-luna',
  } } };
  assert.deepEqual(__sivantsDispatcherTest.resolveSivantsReviewLadder(config, 'apollo_review'), {
    primary: 'gpt-6-luna', fallback: 'claude-haiku-5-5', tier: 'high',
  });
  assert.deepEqual(__sivantsDispatcherTest.resolveSivantsReviewLadder(config, 'integrity_triage'), {
    primary: 'claude-haiku-5-5', fallback: 'gpt-6-luna', tier: 'low',
  });
});

test('configured review fallback dispatches through its own provider and records fallback provenance', async () => {
  const calls = [];
  const result = await __sivantsDispatcherTest.callSivantsWithDeps('apollo_review', body, {
    callType: 'apollo_review',
  }, {
    loadConfigFn: () => ({ settings: { orbit_ai: {
      high_tier_model: 'gpt-5.6-luna', review_fallback_model: 'claude-haiku-5-5',
    } } }),
    deepseekEnabledFn: () => false,
    resolveProviderFn: providerFor,
    pricing,
    logFn: () => {},
    recordApiUsageFn: () => {},
    callOpenAiSivantsFn: async (model) => {
      calls.push(['openai', model]);
      throw new Error('primary unavailable');
    },
    callAnthropicSivantsFn: async (model) => {
      calls.push(['anthropic', model]);
      return { candidates: [{ content: { parts: [{ text: 'VERDICT: READY' }] } }] };
    },
  });

  assert.deepEqual(calls, [['openai', 'gpt-6-luna'], ['anthropic', 'claude-haiku-5-5']]);
  assert.equal(result._sivantsFallback.model, 'claude-haiku-5-5');
  assert.equal(result._sivantsFallback.fromModel, 'gpt-6-luna');
});

test('a model/provider mismatch is rejected at the fallback dispatch boundary', async () => {
  await assert.rejects(
    __sivantsDispatcherTest.callSivantsWithDeps('apollo_review', body, {}, {
      loadConfigFn: () => ({ settings: { orbit_ai: {
        high_tier_model: 'gpt-5.6-luna', review_fallback_model: 'claude-haiku-5-5',
      } } }),
      deepseekEnabledFn: () => false,
      resolveProviderFn: (model) => model === 'claude-haiku-5-5' ? 'openai' : 'openai',
      pricing,
      logFn: () => {},
      recordApiUsageFn: () => {},
      callOpenAiSivantsFn: async () => { throw new Error('primary unavailable'); },
    }),
    /model\/provider mismatch.*claude-haiku-5-5.*anthropic/i,
  );
});

test('a configured unusable review model fails rather than substituting a default', async () => {
  await assert.rejects(
    __sivantsDispatcherTest.callSivantsWithDeps('apollo_review', body, {}, {
      loadConfigFn: () => ({ settings: { orbit_ai: { high_tier_model: 'retired-review-model' } } }),
      deepseekEnabledFn: () => false,
      resolveProviderFn: providerFor,
      pricing,
      logFn: () => {},
      recordApiUsageFn: () => {},
    }),
    /retired-review-model.*not present in DEFAULT_API_PRICING/i,
  );
});


test('review fallback defaults to covered Haiku and preserves an explicit Haiku choice', () => {
  assert.equal(normalizeOrbitAiSettings({}).review_fallback_model, 'claude-haiku-5-5');
  assert.equal(normalizeOrbitAiSettings({ review_fallback_model: 'claude-haiku-5-5' }).review_fallback_model, 'claude-haiku-5-5');
  assert.deepEqual(__sivantsDispatcherTest.resolveSivantsReviewLadder({}), {
    primary: 'gpt-6-luna', fallback: 'claude-haiku-5-5', tier: 'high',
  });
  assert.equal(__sivantsDispatcherTest.resolveSivantsReviewLadder({ settings: { orbit_ai: {
    review_fallback_model: 'claude-haiku-5-5',
  } } }).fallback, 'claude-haiku-5-5');
});

test('OpenAI and DeepSeek advisor fallback both dispatch Haiku through the existing covered Anthropic transport', async () => {
  for (const primary of ['gpt-6-luna', 'deepseek-v4-pro']) {
    const seen = [];
    const result = await __sivantsDispatcherTest.callSivantsWithDeps('advisor', body, {
      model: primary, openaiFallbackModel: 'claude-haiku-5-5', deepseekFallbackModel: 'claude-haiku-5-5',
    }, {
      loadConfigFn: () => ({}), deepseekEnabledFn: () => false,
      recordApiUsageFn: () => {}, logFn: () => {},
      callOpenAiSivantsFn: async () => { throw new Error('OpenAI unavailable'); },
      callDeepseekApiFn: async () => { throw new __sivantsDispatcherTest.DeepseekUnavailableError('unavailable'); },
      callAnthropicSivantsFn: async (model) => { seen.push(model); return { candidates: [{ content: { parts: [{ text: 'ok' }] } }] }; },
      callGeminiApiFn: async () => assert.fail('Haiku must never go through Gemini'),
    });
    assert.deepEqual(seen, ['claude-haiku-5-5']);
    assert.equal(result._sivantsFallback.model, 'claude-haiku-5-5');
  }
});


test('selecting Haiku as the primary never retries Haiku as its own default fallback', () => {
  assert.deepEqual(__sivantsDispatcherTest.resolveSivantsReviewLadder({ settings: { orbit_ai: {
    high_tier_model: 'claude-haiku-5-5',
  } } }), { primary: 'claude-haiku-5-5', fallback: 'gpt-6-luna', tier: 'high' });
});


test('a model override cannot create a duplicate fallback rung', async () => {
  const seen = [];
  const result = await __sivantsDispatcherTest.callSivantsWithDeps('advisor', body, { model: 'claude-haiku-5-5' }, {
    loadConfigFn: () => ({}), deepseekEnabledFn: () => false, logFn: () => {}, recordApiUsageFn: () => {},
    callAnthropicSivantsFn: async () => { throw new Error('Haiku unavailable'); },
    callOpenAiSivantsFn: async model => { seen.push(model); return { candidates: [{ content: { parts: [{ text: 'ok' }] } }] }; },
  });
  assert.deepEqual(seen, ['gpt-6-luna']);
  assert.equal(result._sivantsFallback.model, 'gpt-6-luna');
});
