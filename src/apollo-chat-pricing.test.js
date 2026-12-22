// Run: node --test src/apollo-chat-pricing.test.js
//
// #4691 — Apollo chat pricing fixes. Proves three properties from audit #4687:
//   (a) a cached apollo_chat call records non-zero cache_read_input_tokens and a
//       reduced cost_usd (DeepSeek/OpenAI-style prompt_tokens_details.cached_tokens
//       is now extracted instead of ignored).
//   (b) apollo_chat still increments the daily spend cap under metered ("sivants")
//       billing regardless of the selected model (billing_source unchanged).
//   (c) apollo_chat defaults to the Low tier model, but an explicit user selection
//       of DeepSeek V4 Pro is honored.

import test from 'node:test';
import assert from 'node:assert/strict';

import { __apiUsageTokensTest, __sivantsDispatcherTest } from './server.js';
import { calculateApiUsageCost } from './api-usage-cost.js';
import {
  resolveApiUsageBillingSource,
  INTERNAL_BACKGROUND_CALL_TYPES,
} from './api-usage-recorder.js';
import { SUBSCRIPTION_ESTIMATE_CALL_TYPES } from './spend-gate.js';
import {
  SIVANTS_DEEPSEEK_CALLTYPE_TIER,
  SIVANTS_DEEPSEEK_TIER_MAP,
} from './config.js';

const { _extractApiUsageTokens } = __apiUsageTokensTest;
const { resolveSivantsDispatchModel } = __sivantsDispatcherTest;

// A synthetic model id that is NOT in the real PRICING_OVERRIDES table, so the
// cost calc uses exactly the rates supplied here (cached input priced 10x below
// standard input). This isolates the cache-hit branch of calculateApiUsageCost.
const CACHE_TEST_MODEL = 'unit-test-cache-model';
const CACHE_TEST_PRICING = {
  [CACHE_TEST_MODEL]: { input: 0.28, output: 0.42, cachedInput: 0.028 },
};

// ── (a) cache-hit extraction + reduced cost ──────────────────────────────────

test('(a) DeepSeek/OpenAI prompt_tokens_details.cached_tokens is extracted', () => {
  // Shape mirrors a DeepSeek (OpenAI-compatible) chat completion response.
  const response = {
    usage: {
      prompt_tokens: 21000,
      completion_tokens: 120,
      prompt_tokens_details: { cached_tokens: 20000 },
    },
  };

  for (const provider of ['deepseek', 'openai', 'unknown']) {
    const out = _extractApiUsageTokens(provider, response);
    assert.equal(out.promptTokens, 21000, `promptTokens for ${provider}`);
    assert.equal(out.completionTokens, 120, `completionTokens for ${provider}`);
    assert.equal(
      out.cacheReadInputTokens,
      20000,
      `cached_tokens must be read for ${provider} (was ignored before #4691)`,
    );
  }
});

test('(a) DeepSeek native prompt_cache_hit_tokens is also honored', () => {
  const response = { usage: { prompt_tokens: 21000, completion_tokens: 50, prompt_cache_hit_tokens: 18500 } };
  const out = _extractApiUsageTokens('deepseek', response);
  assert.equal(out.cacheReadInputTokens, 18500);
});

test('(a) a cached apollo_chat call costs less than an uncached one', () => {
  const promptTokens = 21000;
  const completionTokens = 120;

  const uncached = calculateApiUsageCost({
    pricing: CACHE_TEST_PRICING,
    model: CACHE_TEST_MODEL,
    promptTokens,
    completionTokens,
    cacheReadInputTokens: 0,
    warn: () => {},
  });

  // Feed the extractor's output straight into the cost calc, the way _recordApiUsage does.
  const extracted = _extractApiUsageTokens('deepseek', {
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, prompt_tokens_details: { cached_tokens: 20000 } },
  });
  const cached = calculateApiUsageCost({
    pricing: CACHE_TEST_PRICING,
    model: CACHE_TEST_MODEL,
    promptTokens: extracted.promptTokens,
    completionTokens: extracted.completionTokens,
    cacheReadInputTokens: extracted.cacheReadInputTokens,
    warn: () => {},
  });

  assert.ok(cached > 0, 'cached cost should still be > 0');
  assert.ok(cached < uncached, `cached cost (${cached}) must be lower than uncached (${uncached})`);
});

// ── (b) apollo_chat stays metered and inside the daily spend cap ─────────────

test('(b) apollo_chat resolves to metered "sivants" billing regardless of model', () => {
  assert.ok(INTERNAL_BACKGROUND_CALL_TYPES.has('apollo_chat'), 'apollo_chat must stay an internal metered call type');
  for (const model of [null, 'deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro', 'gemini-3.1-flash-lite']) {
    const source = resolveApiUsageBillingSource({ callType: 'apollo_chat', model });
    assert.equal(source, 'sivants', `apollo_chat with model=${model} must bill as metered sivants`);
  }
});

test('(b) apollo_chat is NOT exempted from the daily spend cap accumulator', () => {
  // Membership in SUBSCRIPTION_ESTIMATE_CALL_TYPES is what makes a call type skip
  // the daily cap. apollo_chat must be absent so it keeps incrementing the cap.
  assert.equal(
    SUBSCRIPTION_ESTIMATE_CALL_TYPES.has('apollo_chat'),
    false,
    'apollo_chat must remain subject to the daily spend cap (out of scope to exempt in #4691)',
  );
});

// ── (c) Low-tier default, but explicit DeepSeek Pro selection is honored ─────

test('(c) apollo_chat defaults to the Low tier fast model', () => {
  assert.equal(SIVANTS_DEEPSEEK_CALLTYPE_TIER.apollo_chat, 'Low', 'default tier must be Low, not High');
  assert.equal(SIVANTS_DEEPSEEK_TIER_MAP.Low, 'deepseek-flash');

  // Pricing that only prices the two DeepSeek tier models — forces the resolver to
  // fall through the tier pickers to the SIVANTS_DEEPSEEK_TIER_MAP default.
  const pricing = {
    'deepseek-flash': { input: 0.28, output: 0.42 },
    'deepseek-v4-flash': { input: 0.28, output: 0.42 },
    'deepseek-v4-pro': { input: 0.55, output: 2.19 },
  };
  const model = resolveSivantsDispatchModel('apollo_chat', {}, { deepseekEnabled: true, pricing });
  assert.notEqual(model, 'deepseek-v4-pro', 'default apollo_chat model must not be the Pro tier');
  assert.equal(model, 'deepseek-flash', 'default apollo_chat model should be the Low-tier fast model');
});

test('(c) explicit user selection of DeepSeek V4 Pro for apollo_chat is honored', () => {
  const pricing = {
    'deepseek-flash': { input: 0.28, output: 0.42 },
    'deepseek-v4-flash': { input: 0.28, output: 0.42 },
    'deepseek-v4-pro': { input: 0.55, output: 2.19 },
  };
  // A per-call-type override (Dev Tools / Apollo model selector) must win over the default.
  const diskConfig = { sivants_models: { apollo_chat: 'deepseek-v4-pro' } };
  const model = resolveSivantsDispatchModel('apollo_chat', diskConfig, { deepseekEnabled: true, pricing });
  assert.equal(model, 'deepseek-v4-pro', 'user-selected DeepSeek V4 Pro must be honored for chat');
});
