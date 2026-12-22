import assert from 'node:assert/strict';
import test from 'node:test';

import { MODEL_RATES, calcMsgCost } from '../src/model-rates.js';

test('calcMsgCost returns plausible non-zero costs for benchmarked newly priced models', () => {
  const cases = [
    { model: 'gpt-5.5', input: 10_401, output: 3_187, expected: 0.147615 },
    { model: 'gemini-3.5-flash-lite', input: 1_400, output: 442, expected: 0.001525 },
    { model: 'gemini-3.6-flash', input: 1_400, output: 294, expected: 0.002152 },
    { model: 'gemini-3.7-flash', input: 1_400, output: 294, expected: 0.002152 },
    { model: 'gemini-3.8-flash', input: 1_400, output: 294, expected: 0.002152 },
  ];

  for (const { model, input, output, expected } of cases) {
    const cost = calcMsgCost(model, input, output);
    assert.ok(cost > 0 && cost < 1, `${model} should cost a plausible fraction of a dollar`);
    assert.equal(Number(cost.toFixed(6)), expected);
  }
});

test('calcMsgCost retains existing model rate calculations', () => {
  assert.equal(calcMsgCost('gemini-3.5-flash', 1_400, 294), 0.004746);
  assert.deepEqual(MODEL_RATES['gemini-3.5-flash'], { input: 1.50, output: 9.00, cachedInput: 0.15 });
  assert.deepEqual(MODEL_RATES['gemini-3.6-flash'], { input: 0.75, output: 3.75, cachedInput: 0.075 });
  assert.deepEqual(MODEL_RATES['gemini-3.7-flash'], { input: 0.75, output: 3.75, cachedInput: 0.075 });
  assert.deepEqual(MODEL_RATES['gemini-3.8-flash'], { input: 0.75, output: 3.75, cachedInput: 0.075 });
  assert.deepEqual(MODEL_RATES['gemini-3.1-flash-lite'], { input: 0.25, output: 1.50, cachedInput: 0.025 });
});

test('GPT-6.2 published rates preserve context, cache, processing and dated Ultrafast tiers', () => {
  const astra = MODEL_RATES['gpt-6.2-astra'];
  const sol = MODEL_RATES['gpt-6.2-sol'];
  assert.deepEqual([astra.input, astra.cachedInput, astra.cacheWriteInput, astra.cacheWrite12hInput, astra.output], [8, 0.4, 10, 20, 40]);
  assert.deepEqual([sol.input, sol.cachedInput, sol.cacheWriteInput, sol.cacheWrite12hInput, sol.output], [2, 0.1, 2.5, 5, 10]);
  for (const model of [astra, sol]) {
    assert.equal(model.longContextThresholdTokens, 272_000);
    assert.equal(model.batch.input, model.input / 2);
    assert.equal(model.flex.input, model.input / 2);
    assert.equal(model.background2h.input, model.input * 0.7);
    assert.equal(model.background8h.input, model.input * 0.6);
    assert.equal(model.ultrafast.through, '2027-02-28');
    assert.equal(model.ultrafastAfter.from, '2027-03-01');
    assert.equal(model.ultrafastAfterMultiplier, 6);
  }
});

test('Gemini 4 Carbon, Hydrogen, and Neon use exact IDs, scheduled rates, and preserve service tiers', () => {
  assert.equal(calcMsgCost('gemini-4-carbon', 1_000_000, 1_000_000, Date.parse('2026-11-30T23:59:59Z')), 12);
  assert.equal(calcMsgCost('gemini-4-carbon', 1_000_000, 1_000_000, Date.parse('2026-12-01T00:00:00Z')), 24);
  assert.equal(calcMsgCost('gemini-4-neon', 1_000_000, 1_000_000), 18);
  assert.equal(calcMsgCost('gemini-4-hydrogen', 1_000_000, 1_000_000), 9);
  assert.deepEqual(MODEL_RATES['gemini-4-carbon'].pricingTiers, {
    batchIntroductory: { input: 1, output: 5, cachedInput: 0.05, effectiveThrough: '2026-11-30' },
    batchStandard: { input: 2, output: 10, cachedInput: 0.1, effectiveFrom: '2026-12-01' },
    flexIntroductory: { input: 1, output: 5, cachedInput: 0.05, effectiveThrough: '2026-11-30' },
    flexStandard: { input: 2, output: 10, cachedInput: 0.1, effectiveFrom: '2026-12-01' },
    priorityIntroductory: { input: 3.6, output: 18, cachedInput: 0.18, effectiveThrough: '2026-11-30' },
    priorityStandard: { input: 7.2, output: 36, cachedInput: 0.36, effectiveFrom: '2026-12-01' },
  });
  assert.deepEqual(MODEL_RATES['gemini-4-neon'].pricingTiers, {
    batch: { input: 1.5, output: 7.5, cachedInput: 0.075 },
    flex: { input: 1.5, output: 7.5, cachedInput: 0.075 },
    priority: { input: 5.4, output: 27, cachedInput: 0.27 },
  });
  assert.deepEqual(MODEL_RATES['gemini-4-hydrogen'], {
    input: 1.5, output: 7.5, cachedInput: 0.075,
    pricingTiers: {
      batch: { input: 0.75, output: 3.75, cachedInput: 0.0375 },
      flex: { input: 0.75, output: 3.75, cachedInput: 0.0375 },
      priority: { input: 2.7, output: 13.5, cachedInput: 0.135 },
    },
  });
});

// Compare the specified published fields while allowing additional pricing tiers.
function assertRateFields(actual, expected) {
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key => [key, actual[key]])), expected);
}

test('official Anthropic successor and Fable rates are represented exactly', () => {
  assertRateFields(MODEL_RATES['claude-fable-5-2'], {
    input: 8.00,
    output: 40.00,
    cachedInput: 0.20,
    cacheWriteInput: 10.00,
    cacheWrite1hInput: 16.00,
  });
  assertRateFields(MODEL_RATES['claude-opus-5-5'], { input: 4.00, output: 20.00, cachedInput: 0.20 });
  assertRateFields(MODEL_RATES['claude-opus-5'], { input: 5.00, output: 25.00, cachedInput: 0.50 });
  assertRateFields(MODEL_RATES['claude-sonnet-5'], { input: 2.00, output: 10.00, cachedInput: 0.20 });
  assertRateFields(MODEL_RATES['claude-sonnet-5-5'], { input: 2.00, output: 10.00, cachedInput: 0.10 });
  assertRateFields(MODEL_RATES['claude-fable-5'], { input: 10.00, output: 50.00, cachedInput: 1.00 });
  assertRateFields(MODEL_RATES['claude-fable-5-1'], { input: 10.00, output: 50.00, cachedInput: 0.25 });
});

test('official Claude Haiku 5.5 short, long, and batch rates are represented exactly', () => {
  assert.deepEqual(MODEL_RATES['claude-haiku-5-5'], {
    input: 0.10,
    output: 0.50,
    cachedInput: 0.01,
    cacheWriteInput: 0.125,
    cacheWrite1hInput: 0.20,
    longContext: { input: 0.50, output: 2.50, cachedInput: 0.05, cacheWriteInput: 0.625, cacheWrite1hInput: 1.00 },
    batch: {
      shortContext: { input: 0.05, output: 0.25, cachedInput: 0.005, cacheWriteInput: 0.0625, cacheWrite1hInput: 0.10 },
      longContext: { input: 0.25, output: 1.25, cachedInput: 0.025, cacheWriteInput: 0.3125, cacheWrite1hInput: 0.50 },
    },
  });
});

test('official Z.AI GLM-5.3 successor rates are represented exactly', () => {
  assert.deepEqual(MODEL_RATES['glm-5.3'], { input: 1.40, output: 4.40, cachedInput: 0.26 });
  assert.deepEqual(MODEL_RATES['glm-5.3-flash'], { input: 0.15, output: 0.50, cachedInput: 0.03 });
});

test('official OpenAI GPT-5.6 Sol pricing is represented exactly', () => {
  assert.deepEqual(MODEL_RATES['gpt-5.6-sol'], { input: 4.00, output: 20.00, cachedInput: 0.40 });
});

test('official OpenAI GPT-6 Astra pricing is represented exactly', () => {
  assert.deepEqual(MODEL_RATES['gpt-6-astra'], { input: 10.00, output: 50.00, cachedInput: 1.00 });
});

test('official Meta Muse Spark standard and Contributor rates are represented exactly', () => {
  assert.deepEqual(MODEL_RATES['muse-spark-1.3'], { input: 1.25, output: 4.25, cachedInput: 0.15 });
  assert.deepEqual(MODEL_RATES['muse-spark-1.3-contributor'], { input: 0.10, output: 0.20, cachedInput: 0.002 });
  assert.deepEqual(MODEL_RATES['glm-5.3-flashx'], { input: 0.37, output: 1.25, cachedInput: 0.075 });
});

test('official Meta Muse Ember rates keep the long-context tier and threshold', () => {
  assert.deepEqual(MODEL_RATES['muse-ember-1.0'], {
    input: 0.10, output: 0.50, cachedInput: 0.004,
    longContextThresholdTokens: 200_000,
    longContext: { input: 0.30, output: 1.50, cachedInput: 0.012 },
  });
  assert.ok(Math.abs(calcMsgCost('muse-ember-1.0', 200_000, 10_000) - 0.025) < 1e-12);
  assert.ok(Math.abs(calcMsgCost('muse-ember-1.0', 200_001, 10_000) - 0.0750003) < 1e-12);
});

test('official OpenAI GPT-6 Sol and Luna pricing is represented exactly', () => {
  assertRateFields(MODEL_RATES['gpt-6-sol'], { input: 2.00, output: 10.00, cachedInput: 0.20 });
  assertRateFields(MODEL_RATES['gpt-6-luna'], { input: 0.10, output: 0.50, cachedInput: 0.01 });
});

test('official MiniMax M3.1 Flash rates are represented exactly', () => {
  assert.deepEqual(MODEL_RATES['MiniMax-M3.1-Flash'], { input: 0.15, output: 0.60, cachedInput: 0.015 });
});

test('official OpenAI GPT-6.1 Sol short- and long-context pricing is represented exactly', () => {
  assert.deepEqual(MODEL_RATES['gpt-6.1-sol'], {
    input: 2.00,
    output: 10.00,
    cachedInput: 0.10,
    cacheWriteInput: 2.50,
    longContext: { input: 4.00, output: 15.00, cachedInput: 0.20, cacheWriteInput: 5.00 },
  });
});

test('DeepSeek V4.1 Flash uses the canonical id, preserves aliases, and applies both tiers', () => {
  const offPeak = Date.parse('2026-07-15T13:00:00Z');
  const peak = Date.parse('2026-07-15T06:30:00Z');
  assert.deepEqual(MODEL_RATES['deepseek-flash'], { input: 0.15, output: 0.60, cachedInput: 0.003 });
  assert.equal(MODEL_RATES['deepseek-v4-flash'], MODEL_RATES['deepseek-flash']);
  assert.equal(MODEL_RATES['deepseek-v4-flash-vision-exp'], MODEL_RATES['deepseek-flash']);
  assert.equal(calcMsgCost('deepseek-flash', 1_000_000, 1_000_000, offPeak), 0.75);
  assert.equal(calcMsgCost('deepseek-flash', 1_000_000, 1_000_000, peak), 1.5);
  assert.equal(calcMsgCost('deepseek-v4-flash', 1_000_000, 1_000_000, offPeak), 0.75);
  assert.equal(calcMsgCost('deepseek-v4-flash-vision-exp', 1_000_000, 1_000_000, offPeak), 0.75);
  assert.notEqual(MODEL_RATES['deepseek-v4-pro'], MODEL_RATES['deepseek-flash']);
  assert.equal(calcMsgCost('deepseek-v4-pro', 1_000_000, 1_000_000, offPeak), 2.64);
  assert.equal(calcMsgCost('deepseek-v4-pro', 1_000_000, 1_000_000, peak), 5.28);
});
