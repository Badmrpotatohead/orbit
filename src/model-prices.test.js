import test from 'node:test';
import assert from 'node:assert/strict';

import { calculateCaptureProxyUsageCost, DEFAULT_MODEL_PRICE_TABLE, hasModelPricing, resolvePricingEntry } from './model-prices.js';

test('the catalog supplies the corrected GPT-5.6 Luna rate before legacy overrides', () => {
  assert.deepEqual(DEFAULT_MODEL_PRICE_TABLE['gpt-5.6-luna'], {
    provider: 'openai', input: 2e-7, cachedInput: 2e-8, output: 1.2e-6,
  });
});

test('the catalog supplies the official GPT-6 Sol and Luna rates', () => {
  const sol = DEFAULT_MODEL_PRICE_TABLE['gpt-6-sol'];
  assert.equal(sol.provider, 'openai');
  assert.equal(sol.input, 2e-6);
  assert.equal(sol.cachedInput, 2e-7);
  assert.equal(sol.output, 1e-5);

  const luna = DEFAULT_MODEL_PRICE_TABLE['gpt-6-luna'];
  assert.equal(luna.provider, 'openai');
  assert.equal(luna.input, 1e-7);
  assert.equal(luna.cachedInput, 1e-8);
  assert.equal(luna.cacheWriteInput, 1.25e-7);
  assert.equal(luna.cacheWrite12hInput, 2.5e-7);
  assert.equal(luna.output, 5e-7);
});

test('the catalog keeps GPT-6.1 Sol short- and long-context rates distinct', () => {
  assert.deepEqual(DEFAULT_MODEL_PRICE_TABLE['gpt-6.1-sol'], {
    provider: 'openai',
    input: 2e-6,
    cachedInput: 1e-7,
    cacheWriteInput: 2.5e-6,
    output: 1e-5,
    pricingTiers: {
      standard_short_context: { input: 2e-6, cachedInput: 1e-7, cacheWriteInput: 2.5e-6, output: 1e-5 },
      long_context: { input: 4e-6, cachedInput: 2e-7, cacheWriteInput: 5e-6, output: 1.5e-5 },
    },
  });
});

test('the catalog keeps GPT-6.1 Terra rates and published service tiers distinct', () => {
  assert.deepEqual(DEFAULT_MODEL_PRICE_TABLE['gpt-6.1-terra'], {
    provider: 'openai',
    input: 1e-6,
    cachedInput: 5e-8,
    cacheWriteInput: 1.25e-6,
    cacheWrite12hInput: 2.5e-6,
    output: 5e-6,
    longContextThresholdTokens: 272_000,
    pricingTiers: {
      standard_short_context: { input: 1e-6, cachedInput: 5e-8, cacheWriteInput: 1.25e-6, cacheWrite12hInput: 2.5e-6, output: 5e-6 },
      long_context: { input: 2e-6, cachedInput: 1e-7, cacheWriteInput: 2.5e-6, cacheWrite12hInput: 5e-6, output: 7.5e-6 },
      batch_short_context: { input: 5e-7, cachedInput: 2.5e-8, cacheWriteInput: 6.25e-7, cacheWrite12hInput: 1.25e-6, output: 2.5e-6 },
      batch_long_context: { input: 1e-6, cachedInput: 5e-8, cacheWriteInput: 1.25e-6, cacheWrite12hInput: 2.5e-6, output: 3.75e-6 },
      flex_short_context: { input: 5e-7, cachedInput: 2.5e-8, cacheWriteInput: 6.25e-7, cacheWrite12hInput: 1.25e-6, output: 2.5e-6 },
      flex_long_context: { input: 1e-6, cachedInput: 5e-8, cacheWriteInput: 1.25e-6, cacheWrite12hInput: 2.5e-6, output: 3.75e-6 },
      fast_short_context: { input: 2e-6, cachedInput: 1e-7, cacheWriteInput: 2.5e-6, cacheWrite12hInput: 5e-6, output: 1e-5 },
      fast_long_context: { input: 4e-6, cachedInput: 2e-7, cacheWriteInput: 5e-6, cacheWrite12hInput: 1e-5, output: 1.5e-5 },
      regional_short_context: { input: 1.1e-6, cachedInput: 5.5e-8, cacheWriteInput: 1.375e-6, cacheWrite12hInput: 2.75e-6, output: 5.5e-6 },
      regional_long_context: { input: 2.2e-6, cachedInput: 1.1e-7, cacheWriteInput: 2.75e-6, cacheWrite12hInput: 5.5e-6, output: 8.25e-6 },
      background_2h: { multiplier: 0.7 },
      background_8h: { multiplier: 0.6 },
    },
  });
});

test('GPT-6 Luna retains its published background completion discounts', () => {
  const tiers = DEFAULT_MODEL_PRICE_TABLE['gpt-6-luna'].pricingTiers;
  assert.deepEqual(tiers.background_2h, {
    input: 7e-8, cachedInput: 7e-9, cacheWriteInput: 8.75e-8, cacheWrite12hInput: 1.75e-7, output: 3.5e-7,
  });
  assert.deepEqual(tiers.background_8h, {
    input: 6e-8, cachedInput: 6e-9, cacheWriteInput: 7.5e-8, cacheWrite12hInput: 1.5e-7, output: 3e-7,
  });
});

test('the catalog supplies the official Claude Sonnet 5.5 input, output, and cache-read rates', () => {
  assert.deepEqual(DEFAULT_MODEL_PRICE_TABLE['claude-sonnet-5-5'], {
    provider: 'anthropic', input: 2e-6, cachedInput: 1e-7, output: 1e-5,
    cacheWriteInput: 2.5e-6, cacheWrite1hInput: 4e-6,
  });
});

test('Meta Muse Spark standard and Contributor prices resolve from the canonical catalog', () => {
  assert.deepEqual(DEFAULT_MODEL_PRICE_TABLE['muse-spark-1.3'], {
    provider: 'meta', input: 1.25e-6, cachedInput: 1.5e-7, output: 4.25e-6,
  });
  assert.deepEqual(DEFAULT_MODEL_PRICE_TABLE['muse-spark-1.3-contributor'], {
    provider: 'meta', input: 1e-7, cachedInput: 2e-9, output: 2e-7,
  });
});

test('Meta Muse Ember preserves published short- and long-context prices', () => {
  assert.deepEqual(DEFAULT_MODEL_PRICE_TABLE['muse-ember-1.0'], {
    provider: 'meta', input: 1e-7, cachedInput: 4e-9, output: 5e-7,
    longContextThresholdTokens: 200000,
    pricingTiers: { long_context: { input: 3e-7, cachedInput: 1.2e-8, output: 1.5e-6 } },
  });
});

test('Z.AI GLM-5.3-FlashX has its published canonical API rate', () => {
  assert.deepEqual(DEFAULT_MODEL_PRICE_TABLE['glm-5.3-flashx'], {
    provider: 'zhipu', input: 3.7e-7, cachedInput: 7.5e-8, output: 1.25e-6,
  });
});

test('Kimi K3.1 rates preserve the published base and 5m write without inventing 1h pricing', () => {
  const pro = resolvePricingEntry(DEFAULT_MODEL_PRICE_TABLE, 'kimi-k3.1-pro')?.entry;
  const fast = resolvePricingEntry(DEFAULT_MODEL_PRICE_TABLE, 'kimi-k3.1-pro-highspeed')?.entry;
  assert.deepEqual(pro, {
    provider: 'moonshot',
    input: 0.000002,
    output: 0.000010,
    cachedInput: 0.0000002,
    cacheWriteInput: 0.000002,
    cacheWrite1hInput: null,
  });
  assert.deepEqual(fast, {
    provider: 'moonshot',
    input: 0.000004,
    output: 0.000020,
    cachedInput: 0.0000002,
    cacheWriteInput: 0.000004,
    cacheWrite1hInput: null,
  });
});

test('Gemini 3.8 Flash applies its announced standard rates on the effective date', () => {
  const before = calculateCaptureProxyUsageCost({
    model: 'gemini-3.8-flash', promptTokens: 1_000_000, completionTokens: 1_000_000,
    at: '2026-12-31T23:59:59Z',
  }).cost_usd;
  const after = calculateCaptureProxyUsageCost({
    model: 'gemini-3.8-flash', promptTokens: 1_000_000, completionTokens: 1_000_000,
    at: '2027-01-01T00:00:00Z',
  }).cost_usd;
  assert.ok(Math.abs(after - before * 2) < 1e-10);
});

test('an unknown model is not treated as a free model', () => {
  assert.equal(hasModelPricing({}, 'gemini-3-flash-preview'), false);
});

test('GLM 5.4 and Muse Ember 1.1 use published flat standard rates', () => {
  assert.deepEqual(DEFAULT_MODEL_PRICE_TABLE['glm-5.4'], { provider: 'zhipu', input: 1.4e-6, cachedInput: 2.6e-7, output: 4.4e-6 });
  assert.deepEqual(DEFAULT_MODEL_PRICE_TABLE['muse-ember-1.1'], { provider: 'meta', input: 7e-8, cachedInput: 2e-9, output: 3.5e-7 });
});

test('GPT 6.3 Astra retains cache writes and context pricing', () => {
  const p = DEFAULT_MODEL_PRICE_TABLE['gpt-6.3-astra'];
  assert.equal(p.cacheWriteInput, 0.00001);
  assert.equal(p.cacheWrite12hInput, 0.00002);
  assert.equal(p.pricingTiers.standard_long_context.output, 0.00006);
  assert.equal(p.pricingTiers.background_2h.multiplier, 0.7);
  assert.equal(p.pricingTiers.flex_short_context, undefined);
});
