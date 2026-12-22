// Run: node scripts/run-electron-node-test.mjs src/api-usage-recorder.test.js
//
// #7690 — every cost derived from a usage event is priced at the normalized
// event timestamp, never at the moment the record reaches SQLite. 2026-07-20 is
// a Monday: 01:30Z is inside DeepSeek's 01:00–04:00 UTC peak window, 04:30Z is
// between windows (off-peak). A delayed event must keep the event-side
// multiplier even when the recorder's clock is on the other side of the window.

import test from 'node:test';
import assert from 'node:assert/strict';

import { recordApiUsageRowWithCostGuard } from './api-usage-recorder.js';
import { calculateApiUsageCost, normalizeApiUsageEventTimestamp } from './api-usage-cost.js';
import { DEFAULT_API_PRICING } from './config.js';

const PEAK_EVENT_TS = Date.parse('2026-07-20T01:30:00.000Z');
const OFFPEAK_EVENT_TS = Date.parse('2026-07-20T04:30:00.000Z');

const MODEL = 'deepseek-v4-pro';
const PROMPT_TOKENS = 1_000;
const COMPLETION_TOKENS = 100;

function costAt(at) {
  return calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING,
    model: MODEL,
    promptTokens: PROMPT_TOKENS,
    completionTokens: COMPLETION_TOKENS,
    at,
    warn: () => {},
  });
}

test('normalizeApiUsageEventTimestamp keeps valid instants and falls back for missing or invalid ones', () => {
  const fallback = OFFPEAK_EVENT_TS;
  assert.equal(normalizeApiUsageEventTimestamp(PEAK_EVENT_TS, fallback), PEAK_EVENT_TS);
  assert.equal(normalizeApiUsageEventTimestamp(String(PEAK_EVENT_TS), fallback), PEAK_EVENT_TS);
  for (const invalid of [null, undefined, 0, -1, '', 'not-a-date', NaN, Infinity]) {
    assert.equal(normalizeApiUsageEventTimestamp(invalid, fallback), fallback, `fallback for ${String(invalid)}`);
  }
});

test('delayed DeepSeek recording prices at the event timestamp and stores that same timestamp', () => {
  const rows = [];
  const costInstants = [];

  recordApiUsageRowWithCostGuard({
    provider: 'deepseek',
    model: MODEL,
    callType: 'apollo_review',
    promptTokens: PROMPT_TOKENS,
    completionTokens: COMPLETION_TOKENS,
    billingSource: 'sivants',
    ts: PEAK_EVENT_TS,
  }, {
    pricing: DEFAULT_API_PRICING,
    calculateCost: (args) => {
      costInstants.push(args.at);
      return calculateApiUsageCost(args);
    },
    recordApiUsage: (row) => rows.push(row),
    now: () => OFFPEAK_EVENT_TS,
  });

  const atPeak = costAt(PEAK_EVENT_TS);
  const atInsertion = costAt(OFFPEAK_EVENT_TS);
  assert.ok(atPeak > atInsertion, 'fixture must straddle the peak boundary');

  assert.equal(rows.length, 1);
  assert.equal(rows[0].ts, PEAK_EVENT_TS, 'the stored row timestamp is the event instant');
  assert.deepEqual(costInstants, [PEAK_EVENT_TS], 'the cost call receives the event instant, not the recorder clock');
  assert.equal(rows[0].cost_usd, atPeak);
  assert.notEqual(rows[0].cost_usd, atInsertion, 'delayed rows must not be repriced at insertion time');
});

test('missing and invalid event timestamps use one now value for both stored ts and cost', () => {
  for (const invalidTs of [null, undefined, 0, -1, '', 'not-a-date']) {
    const rows = [];
    const costInstants = [];

    recordApiUsageRowWithCostGuard({
      provider: 'deepseek',
      model: MODEL,
      callType: 'apollo_review',
      promptTokens: PROMPT_TOKENS,
      completionTokens: COMPLETION_TOKENS,
      billingSource: 'sivants',
      ts: invalidTs,
    }, {
      pricing: DEFAULT_API_PRICING,
      calculateCost: (args) => {
        costInstants.push(args.at);
        return calculateApiUsageCost(args);
      },
      recordApiUsage: (row) => rows.push(row),
      now: () => OFFPEAK_EVENT_TS,
    });

    assert.equal(rows[0].ts, OFFPEAK_EVENT_TS, `stored ts for ${String(invalidTs)}`);
    assert.deepEqual(costInstants, [OFFPEAK_EVENT_TS], `cost instant for ${String(invalidTs)}`);
    assert.equal(rows[0].cost_usd, costAt(OFFPEAK_EVENT_TS));
  }
});

test('delayed subscription recording imputes the event-time cost and keeps marginal cost at zero', () => {
  const rows = [];

  recordApiUsageRowWithCostGuard({
    provider: 'deepseek',
    model: MODEL,
    callType: 'apollo_review',
    promptTokens: PROMPT_TOKENS,
    completionTokens: COMPLETION_TOKENS,
    billingSource: 'subscription',
    ts: PEAK_EVENT_TS,
  }, {
    pricing: DEFAULT_API_PRICING,
    calculateCost: calculateApiUsageCost,
    recordApiUsage: (row) => rows.push(row),
    now: () => OFFPEAK_EVENT_TS,
  });

  assert.equal(rows[0].cost_usd, 0, 'subscription marginal cost stays zero');
  assert.equal(rows[0].imputed_usd, costAt(PEAK_EVENT_TS));
  assert.notEqual(rows[0].imputed_usd, costAt(OFFPEAK_EVENT_TS));
});

test('delayed recording keeps cache-hit math at the event timestamp', () => {
  const cacheModel = 'unit-test/deepseek-cache-model';
  const cachePricing = { [cacheModel]: { input: 0.28, output: 0.42, cachedInput: 0.028 } };
  const promptTokens = 21_000;
  const completionTokens = 120;
  const cacheReadInputTokens = 20_000;

  const rows = [];
  recordApiUsageRowWithCostGuard({
    provider: 'deepseek',
    model: cacheModel,
    callType: 'apollo_chat',
    promptTokens,
    completionTokens,
    cacheReadInputTokens,
    billingSource: 'sivants',
    ts: PEAK_EVENT_TS,
  }, {
    pricing: cachePricing,
    calculateCost: calculateApiUsageCost,
    recordApiUsage: (row) => rows.push(row),
    now: () => OFFPEAK_EVENT_TS,
  });

  const cachedAtEvent = calculateApiUsageCost({
    pricing: cachePricing,
    model: cacheModel,
    promptTokens,
    completionTokens,
    cacheReadInputTokens,
    at: PEAK_EVENT_TS,
    warn: () => {},
  });
  const cachedAtInsertion = calculateApiUsageCost({
    pricing: cachePricing,
    model: cacheModel,
    promptTokens,
    completionTokens,
    cacheReadInputTokens,
    at: OFFPEAK_EVENT_TS,
    warn: () => {},
  });
  const uncachedAtEvent = calculateApiUsageCost({
    pricing: cachePricing,
    model: cacheModel,
    promptTokens,
    completionTokens,
    cacheReadInputTokens: 0,
    at: PEAK_EVENT_TS,
    warn: () => {},
  });

  assert.equal(rows[0].cost_usd, cachedAtEvent);
  assert.ok(rows[0].cost_usd < uncachedAtEvent, 'cache hits remain cheaper than misses');
  assert.ok(rows[0].cost_usd > cachedAtInsertion, 'the event-side peak multiplier is applied to the cached rate');
});
