import './helpers/ai-access-test-gate.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { __apiUsageTokensTest, __sivantsDispatcherTest } from '../src/server.js';

const lunaProxyResponse = {
  candidates: [{ content: { parts: [{ text: 'VERDICT: READY' }] } }],
  usageMetadata: {
    promptTokenCount: 41,
    candidatesTokenCount: 17,
  },
};

const pricing = {
  'gpt-5.6-luna': { input: 0.20, output: 1.20 },
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.50 },
};
const providerFor = (model) => model.startsWith('gpt-') ? 'openai' : 'google';
const reviewBody = { contents: [{ role: 'user', parts: [{ text: 'Review this prompt.' }] }] };

function makeUsageRow(record) {
  const tokens = __apiUsageTokensTest._extractApiUsageTokens(record.provider, record.response);
  return { ...record, ...tokens };
}

test('OpenAI usage extraction accepts the documented Sivants proxy usageMetadata shape', () => {
  const tokens = __apiUsageTokensTest._extractApiUsageTokens('openai', lunaProxyResponse);

  assert.equal(tokens.promptTokens, 41);
  assert.equal(tokens.completionTokens, 17);
});

test('an Apollo Luna review dispatch creates one non-zero OpenAI usage row', async () => {
  const apiUsageRows = [];

  await __sivantsDispatcherTest.callSivantsWithDeps('apollo_review', reviewBody, {
    callType: 'apollo_review',
  }, {
    loadConfigFn: () => ({ settings: { orbit_ai: { high_tier_model: 'gpt-5.6-luna' } } }),
    deepseekEnabledFn: () => false,
    resolveProviderFn: providerFor,
    pricing,
    logFn: () => {},
    callOpenAiSivantsFn: async () => lunaProxyResponse,
    recordApiUsageFn: (record) => apiUsageRows.push(makeUsageRow(record)),
  });

  assert.deepEqual(apiUsageRows.map(({ provider, model, callType, promptTokens, completionTokens }) => (
    { provider, model, callType, promptTokens, completionTokens }
  )), [{
    provider: 'openai', model: 'gpt-5.6-luna', callType: 'apollo_review', promptTokens: 41, completionTokens: 17,
  }]);
});

test('an OpenAI fallback redispatch creates exactly one usage row for the fallback model', async () => {
  const apiUsageRows = [];

  await __sivantsDispatcherTest.callSivantsWithDeps('apollo_review', reviewBody, {
    callType: 'apollo_review',
  }, {
    loadConfigFn: () => ({ settings: { orbit_ai: {
      high_tier_model: 'gpt-5.6-luna', review_fallback_model: 'gemini-3.1-flash-lite',
    } } }),
    deepseekEnabledFn: () => false,
    resolveProviderFn: providerFor,
    pricing,
    logFn: () => {},
    callOpenAiSivantsFn: async () => { throw new Error('OpenAI proxy unavailable'); },
    // callGeminiApi owns fallback recording. Simulate that internal recorder
    // here so this dispatcher test verifies there is exactly one fallback row.
    callGeminiApiFn: async (model, _body, options) => {
      const response = {
        candidates: [{ content: { parts: [{ text: 'VERDICT: READY' }] } }],
        usageMetadata: { promptTokenCount: 29, candidatesTokenCount: 11 },
      };
      apiUsageRows.push(makeUsageRow({ provider: 'gemini', model, callType: options.callType, response }));
      return response;
    },
    recordApiUsageFn: (record) => apiUsageRows.push(makeUsageRow(record)),
  });

  assert.deepEqual(apiUsageRows.map(({ model, callType, promptTokens, completionTokens }) => (
    { model, callType, promptTokens, completionTokens }
  )), [{
    model: 'gemini-3.1-flash-lite', callType: 'apollo_review', promptTokens: 29, completionTokens: 11,
  }]);
});
