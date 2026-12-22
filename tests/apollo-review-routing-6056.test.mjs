import './helpers/ai-access-test-gate.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { __sivantsDispatcherTest } from '../src/server.js';

const pricing = {
  'gpt-5.6-luna': { input: 0.20, output: 1.20 },
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.50 },
  'deepseek-v4-flash': { input: 0.14, output: 0.28 },
};
const providerFor = (model) => model.startsWith('gpt-') ? 'openai'
  : model.startsWith('gemini-') ? 'google'
    : 'deepseek';
const reviewBody = { contents: [{ role: 'user', parts: [{ text: 'Review this prompt.' }] }] };

test('Luna review proxy payload preserves the subscription call type', () => {
  const payload = __sivantsDispatcherTest.buildOpenAiSivantsProxyPayload('gpt-5.6-luna', reviewBody, {
    callType: 'apollo_review',
  });
  assert.equal(payload.provider, 'openai');
  assert.equal(payload.model, 'gpt-5.6-luna');
  assert.equal(payload.callType, 'apollo_review');
  assert.equal(payload.reasoning_effort, 'high');
});

test('Luna review proxy payload honors the bounded low-effort override', () => {
  const payload = __sivantsDispatcherTest.buildOpenAiSivantsProxyPayload('gpt-5.6-luna', reviewBody, {
    callType: 'apollo_review',
    reasoningEffort: 'low',
  });

  assert.equal(payload.reasoning_effort, 'low');
});

test('automatic Apollo review uses Luna, then provider-correct Flash-Lite fallback and records the final model', async () => {
  const calls = [];
  const result = await __sivantsDispatcherTest.callSivantsWithDeps('apollo_review', reviewBody, {
    callType: 'apollo_review',
  }, {
    loadConfigFn: () => ({ settings: { orbit_ai: { high_tier_model: 'gpt-5.6-luna' } } }),
    deepseekEnabledFn: () => true,
    resolveProviderFn: providerFor,
    pricing,
    logFn: () => {},
    recordApiUsageFn: () => {},
    callOpenAiSivantsFn: async (model) => {
      calls.push(['openai', model]);
      throw new Error('OpenAI proxy unavailable');
    },
    callGeminiApiFn: async (model) => {
      calls.push(['google', model]);
      return { candidates: [{ content: { parts: [{ text: 'VERDICT: READY' }] } }] };
    },
  });

  assert.deepEqual(calls, [
    ['openai', 'gpt-5.6-luna'],
    ['google', 'gemini-3.1-flash-lite'],
  ]);
  assert.equal(result._sivantsFallback.model, 'gemini-3.1-flash-lite');
  assert.equal(result._sivantsFallback.fromModel, 'gpt-5.6-luna');
});

test('a DeepSeek failure with Luna as its selected fallback uses the OpenAI proxy, never Gemini', async () => {
  const calls = [];
  const result = await __sivantsDispatcherTest.callSivantsWithDeps('plain', reviewBody, {
    callType: 'plain',
    model: 'deepseek-v4-flash',
    deepseekFallbackModel: 'gpt-5.6-luna',
  }, {
    loadConfigFn: () => ({}),
    deepseekEnabledFn: () => true,
    resolveProviderFn: providerFor,
    pricing,
    logFn: () => {},
    recordApiUsageFn: () => {},
    callDeepseekApiFn: async () => {
      throw new __sivantsDispatcherTest.DeepseekUnavailableError('unavailable', { code: 'deepseek_unreachable' });
    },
    callOpenAiSivantsFn: async (model) => {
      calls.push(['openai', model]);
      return { candidates: [{ content: { parts: [{ text: 'fallback verdict' }] } }] };
    },
    callGeminiApiFn: async () => {
      calls.push(['google']);
      throw new Error('wrong proxy path');
    },
  });

  assert.deepEqual(calls, [['openai', 'gpt-5.6-luna']]);
  assert.equal(result._sivantsFallback.model, 'gpt-5.6-luna');
});
