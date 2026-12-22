import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_API_PRICING,
  applyApiPricingDefaults,
  getAvailableSivantsModels,
} from '../src/config.js';
import { calculateApiUsageCost } from '../src/api-usage-cost.js';
import {
  PRICING_OVERRIDES,
  auditApiUsagePricing,
  calculateCaptureProxyUsageCost,
  hasModelPricing,
  loadModelPriceTable,
  normalizeModelPriceTable,
  resolvePricingEntry,
} from '../src/model-prices.js';
import { isWithinPeakWindowUtc } from '../src/peak-pricing.js';
import {
  recordApiUsageRowWithCostGuard,
  resolveApiUsageBillingSource,
} from '../src/api-usage-recorder.js';

test('DEFAULT_API_PRICING includes current Sivants model rates and model keys', () => {
  assert.deepEqual(DEFAULT_API_PRICING['gemini-3.1-flash-lite'], { input: 0.25, output: 1.50, cachedInput: 0.025 });
  assert.deepEqual(DEFAULT_API_PRICING['gemini-2.5-flash'], { input: 0.30, output: 2.50 });
  assert.deepEqual(DEFAULT_API_PRICING['gemini-2.5-pro'], { input: 1.25, output: 10.00 });
  assert.deepEqual(DEFAULT_API_PRICING['gemini-3.5-flash'], { input: 1.50, output: 9.00, cachedInput: 0.15 });
  // Pinned because this table is not display-only: the apollo_chat rolling spend gate computes
  // against it. A launch-day estimate of 0.50/3.00 sat here unasserted and fired the gate on a
  // guided-onboarding run that had really spent $0.019 of its $0.02 cap.
  // cachedInput moved 0.05 -> 0.03 in #6619. 0.05 was never sourced; $0.03 is the
  // published "Context caching price" on ai.google.dev/gemini-api/docs/pricing and
  // is what MODEL_RATES had carried, with a citation, since 2026-07-23.
  assert.deepEqual(DEFAULT_API_PRICING['gemini-3.5-flash-lite'], { input: 0.30, output: 2.50, cachedInput: 0.03 });
  assert.deepEqual(DEFAULT_API_PRICING['gemini-3.7-flash'], { input: 0.75, output: 3.75, cachedInput: 0.075 });
  assert.deepEqual(DEFAULT_API_PRICING['gemini-3.8-flash'], { input: 0.75, output: 3.75, cachedInput: 0.075 });
  assert.deepEqual(DEFAULT_API_PRICING['deepseek-flash'], { input: 0.15, output: 0.60, cachedInput: 0.003 });
  assert.deepEqual(DEFAULT_API_PRICING['deepseek-v4-flash'], { input: 0.15, output: 0.60, cachedInput: 0.003 });
  assert.deepEqual(DEFAULT_API_PRICING['deepseek-v4-flash-vision-exp'], { input: 0.15, output: 0.60, cachedInput: 0.003 });
  assert.deepEqual(DEFAULT_API_PRICING['deepseek-v4-pro'], { input: 0.66, output: 1.98, cachedInput: 0.022 });
  assert.deepEqual(DEFAULT_API_PRICING['glm-5.3'], { input: 1.40, output: 4.40, cachedInput: 0.26 });
  assert.deepEqual(DEFAULT_API_PRICING['glm-5.3-flash'], { input: 0.15, output: 0.50, cachedInput: 0.03 });
  assert.deepEqual(DEFAULT_API_PRICING['gpt-6-astra'], { input: 10.00, output: 50.00, cachedInput: 1.00 });
  assert.deepEqual(DEFAULT_API_PRICING['gpt-6.1-terra'], {
    input: 1.00,
    output: 5.00,
    cachedInput: 0.05,
    cacheWriteInput: 1.25,
    cacheWrite12hInput: 2.50,
    longContext: { input: 2.00, output: 7.50, cachedInput: 0.10, cacheWriteInput: 2.50, cacheWrite12hInput: 5.00 },
  });
  assert.deepEqual(DEFAULT_API_PRICING['gpt-6.1-sol'], {
    input: 2.00,
    output: 10.00,
    cachedInput: 0.10,
    cacheWriteInput: 2.50,
    longContext: { input: 4.00, output: 15.00, cachedInput: 0.20, cacheWriteInput: 5.00 },
  });
  assert.deepEqual(DEFAULT_API_PRICING['gpt-5.6-sol'], { input: 4.00, output: 20.00, cachedInput: 0.40 });
  assert.equal(DEFAULT_API_PRICING['claude-fable-5'].cachedInput, 1.00);
  assert.deepEqual(DEFAULT_API_PRICING['claude-fable-5-1'], { input: 10.00, output: 50.00, cachedInput: 0.25, cacheWriteInput: 12.50, cacheWrite1hInput: 20.00 });
  assert.deepEqual(DEFAULT_API_PRICING['claude-sonnet-5-5'], { input: 2.00, output: 10.00, cachedInput: 0.10, cacheWriteInput: 2.50, cacheWrite1hInput: 4.00 });
  assert.deepEqual(DEFAULT_API_PRICING['claude-haiku-5-5'], {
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

  const available = getAvailableSivantsModels();
  for (const key of [
    'gemini-2.5-flash',
    'gemini-2.5-pro',
    'gemini-3.5-flash',
    'gemini-3.7-flash',
    'gemini-3.8-flash',
    'gemini-4-carbon',
    'gemini-4-hydrogen',
    'gemini-4-neon',
    'deepseek-flash',
    'deepseek-v4-flash',
    'deepseek-v4-flash-vision-exp',
    'deepseek-v4-pro',
  ]) {
    assert.equal(available.includes(key), true, `${key} should be available`);
  }
});

test('Gemini 4 Carbon, Hydrogen, and Neon API usage rates follow Google dates and named service tiers', () => {
  assert.equal(calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING, model: 'gemini-4-carbon',
    promptTokens: 1_000_000, completionTokens: 1_000_000,
    at: new Date('2026-11-30T23:59:59Z'), warn: null,
  }), 12);
  assert.equal(calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING, model: 'gemini-4-carbon',
    promptTokens: 1_000_000, completionTokens: 1_000_000,
    at: new Date('2026-12-01T00:00:00Z'), warn: null,
  }), 24);
  assert.equal(calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING, model: 'gemini-4-neon',
    promptTokens: 1_000_000, completionTokens: 1_000_000, warn: null,
  }), 18);
  assert.equal(calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING, model: 'gemini-4-hydrogen',
    promptTokens: 1_000_000, completionTokens: 1_000_000, warn: null,
  }), 9);
  const carbon = loadModelPriceTable()['gemini-4-carbon'];
  assert.equal(carbon.pricingTiers.batch_introductory.input, 0.000001);
  assert.equal(carbon.pricingTiers.batch_standard.input, 0.000002);
  assert.equal(carbon.pricingTiers.priority_standard.input, 0.0000072);
  const neon = loadModelPriceTable()['gemini-4-neon'];
  assert.equal(neon.pricingTiers.batch.input, 0.0000015);
  assert.equal(neon.pricingTiers.flex.input, 0.0000015);
  assert.equal(neon.pricingTiers.priority.input, 0.0000054);
  const hydrogen = loadModelPriceTable()['gemini-4-hydrogen'];
  assert.equal(hydrogen.input, 0.0000015);
  assert.equal(hydrogen.output, 0.0000075);
  assert.equal(hydrogen.cachedInput, 0.000000075);
  assert.deepEqual(hydrogen.pricingTiers, {
    batch: { input: 0.00000075, output: 0.00000375, cachedInput: 0.0000000375 },
    flex: { input: 0.00000075, output: 0.00000375, cachedInput: 0.0000000375 },
    priority: { input: 0.0000027, output: 0.0000135, cachedInput: 0.000000135 },
  });
});

test('applyApiPricingDefaults migrates stale Gemini defaults without changing custom rows', () => {
  const config = {
    apiPricing: {
      _updatedAt: '2026-05-29',
      'gemini-2.5-flash': { input: 0.15, output: 0.60 },
      'gemini-2.5-pro': { input: 9, output: 9 },
      'gemini-3.1-flash-lite': { input: 0.10, output: 0.40 },
    },
  };

  assert.equal(applyApiPricingDefaults(config), true);
  assert.deepEqual(config.apiPricing['gemini-2.5-flash'], { input: 0.30, output: 2.50 });
  assert.deepEqual(config.apiPricing['gemini-2.5-pro'], { input: 9, output: 9 });
  // #5700 — the migration also back-fills the newly-added cachedInput rate onto
  // existing installs, so Apollo cache hits are billed correctly without a reinstall.
  assert.deepEqual(config.apiPricing['gemini-3.1-flash-lite'], { input: 0.25, output: 1.50, cachedInput: 0.025 });
  assert.deepEqual(config.apiPricing['deepseek-flash'], { input: 0.15, output: 0.60, cachedInput: 0.003 });
  assert.deepEqual(config.apiPricing['deepseek-v4-flash'], { input: 0.15, output: 0.60, cachedInput: 0.003 });
  assert.deepEqual(config.apiPricing['deepseek-v4-flash-vision-exp'], { input: 0.15, output: 0.60, cachedInput: 0.003 });
  assert.deepEqual(config.apiPricing['deepseek-v4-pro'], { input: 0.66, output: 1.98, cachedInput: 0.022 });
});

test('applyApiPricingDefaults migrates expired GLM-5.3-Flash introductory rates', () => {
  const config = {
    apiPricing: {
      ...DEFAULT_API_PRICING,
      'glm-5.3-flash': { input: 0.075, output: 0.25, cachedInput: 0.015 },
    },
  };

  assert.equal(applyApiPricingDefaults(config), true);
  assert.deepEqual(config.apiPricing['glm-5.3-flash'], { input: 0.15, output: 0.50, cachedInput: 0.03 });
  assert.equal(applyApiPricingDefaults(config), false);
});

test('calculateApiUsageCost bills cached input disjointly and falls back when cachedInput is missing', () => {
  const cached = calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING,
    model: 'deepseek-v4-flash',
    promptTokens: 1000,
    completionTokens: 200,
    cacheReadInputTokens: 400,
    at: new Date('2026-07-15T13:00:00Z'),
    warn: null,
  });
  assert.equal(cached, ((400 * 0.003) + (600 * 0.15) + (200 * 0.60)) / 1_000_000);

  const warnings = [];
  const fallback = calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING,
    model: 'gemini-2.5-flash',
    promptTokens: 1000,
    completionTokens: 200,
    cacheReadInputTokens: 400,
    warn: (message) => warnings.push(message),
  });
  assert.equal(fallback, ((1000 * 0.30) + (200 * 2.50)) / 1_000_000);
  assert.equal(warnings.length, 1);
});

test('Muse Ember API usage applies its published long-context and cache rates', () => {
  const short = calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING, model: 'muse-ember-1.0',
    promptTokens: 200_000, completionTokens: 10_000, cacheReadInputTokens: 100_000, warn: null,
  });
  const long = calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING, model: 'muse-ember-1.0',
    promptTokens: 200_001, completionTokens: 10_000, cacheReadInputTokens: 100_000, warn: null,
  });
  assert.equal(short, ((100_000 * 0.004) + (100_000 * 0.10) + (10_000 * 0.50)) / 1_000_000);
  assert.equal(long, ((100_000 * 0.012) + (100_001 * 0.30) + (10_000 * 1.50)) / 1_000_000);
});

test('GPT-6.1 Sol API usage uses only the documented standard short-context tier', () => {
  const cost = calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING,
    model: 'gpt-6.1-sol',
    promptTokens: 1_000_000,
    completionTokens: 1_000_000,
    cacheReadInputTokens: 250_000,
    warn: null,
  });
  assert.equal(cost, (250_000 * 0.10 + 750_000 * 2.00 + 1_000_000 * 10.00) / 1_000_000);
});

test('GPT-6.1 Terra API usage selects its published long-context rates above 272K tokens', () => {
  const standard = calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING,
    model: 'gpt-6.1-terra',
    promptTokens: 272_000,
    completionTokens: 0,
    warn: null,
  });
  const long = calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING,
    model: 'gpt-6.1-terra',
    promptTokens: 273_000,
    completionTokens: 1_000_000,
    cacheReadInputTokens: 100_000,
    warn: null,
  });
  assert.equal(standard, 0.272);
  assert.equal(long, 7.856);
});

test('GPT-6 Sol and Luna API usage select published long-context rates above 272K tokens', () => {
  for (const [model, standard, long] of [
    ['gpt-6-sol', { input: 2, cachedInput: 0.2, output: 10 }, { input: 4, cachedInput: 0.4, output: 15 }],
    ['gpt-6-luna', { input: 0.1, cachedInput: 0.01, output: 0.5 }, { input: 0.2, cachedInput: 0.02, output: 0.75 }],
  ]) {
    const atThreshold = calculateApiUsageCost({ pricing: DEFAULT_API_PRICING, model, promptTokens: 272_000, warn: null });
    const overThreshold = calculateApiUsageCost({
      pricing: DEFAULT_API_PRICING, model, promptTokens: 273_000, completionTokens: 1_000_000,
      cacheReadInputTokens: 100_000, warn: null,
    });
    assert.ok(Math.abs(atThreshold - (272_000 * standard.input / 1_000_000)) < 1e-12);
    assert.ok(Math.abs(overThreshold - ((100_000 * long.cachedInput + 173_000 * long.input + 1_000_000 * long.output) / 1_000_000)) < 1e-12);
  }
});

test('MiniMax M3 selects published long-context standard rates and preserves priority tiers', () => {
  const standardAtThreshold = calculateCaptureProxyUsageCost({
    priceTable: loadModelPriceTable(), model: 'minimax-m3', promptTokens: 512_000,
    upstreamBaseUrl: 'https://api.minimax.io',
  });
  const standardLong = calculateCaptureProxyUsageCost({
    priceTable: loadModelPriceTable(), model: 'minimax-m3', promptTokens: 513_000,
    completionTokens: 100_000, cacheReadInputTokens: 100_000,
    upstreamBaseUrl: 'https://api.minimax.io',
  });
  const rates = PRICING_OVERRIDES['minimax-m3'];
  assert.equal(standardAtThreshold.cost_usd, 512_000 * 0.0000003);
  assert.equal(standardLong.cost_usd, 100_000 * 0.00000012 + 413_000 * 0.0000006 + 100_000 * 0.0000024);
  assert.deepEqual(rates.pricingTiers.priority_short_context, {
    input: 0.00000045, output: 0.0000018, cachedInput: 0.00000009,
  });
  assert.deepEqual(rates.pricingTiers.priority_long_context, {
    input: 0.0000009, output: 0.0000036, cachedInput: 0.00000018,
  });
});

test('corrected gemini-3.1-flash-lite rate matches expected June 2026 cost', () => {
  const cost = calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING,
    model: 'gemini-3.1-flash-lite',
    promptTokens: 1_453_804,
    completionTokens: 274_857,
    warn: null,
  });
  assert.equal(cost, ((1_453_804 * 0.25) + (274_857 * 1.50)) / 1_000_000);
  assert.equal(Number(cost.toFixed(3)), 0.776);
});

test('api usage billing source classifier keeps BYOK covered-model usage distinct', () => {
  assert.equal(resolveApiUsageBillingSource({
    provider: 'google',
    model: 'gemini-3.1-flash-lite',
    isByok: true,
  }), 'byok');
  assert.equal(resolveApiUsageBillingSource({
    provider: 'google',
    model: 'gemini-3.1-flash-lite',
  }), 'sivants');
  assert.equal(resolveApiUsageBillingSource({
    provider: 'openai',
    model: 'openai-models',
    system: true,
  }), 'system');

  // Verify internal background call types resolve to 'sivants' (or 'system' if system is true) even when isByok is true
  assert.equal(resolveApiUsageBillingSource({
    provider: 'google',
    model: 'gemini-2.5-flash',
    isByok: true,
    callType: 'apollo_autopsy',
  }), 'sivants');
  assert.equal(resolveApiUsageBillingSource({
    provider: 'google',
    model: 'gemini-2.5-flash',
    isByok: true,
    callType: 'apollo_autopsy',
    system: true,
  }), 'system');
  assert.equal(resolveApiUsageBillingSource({
    provider: 'openai',
    model: 'gpt-4o',
    isByok: true,
    callType: 'integrity_triage',
  }), 'sivants');
});

test('recordApiUsageRowWithCostGuard persists billing_source with cost rows', () => {
  const rows = [];
  recordApiUsageRowWithCostGuard({
    provider: 'google',
    model: 'gemini-3.1-flash-lite',
    callType: 'apollo-chat',
    promptTokens: 100,
    completionTokens: 50,
    billingSource: 'byok',
  }, {
    pricing: DEFAULT_API_PRICING,
    calculateCost: calculateApiUsageCost,
    recordApiUsage: (row) => rows.push(row),
    now: () => 123,
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].call_type, 'apollo_chat');
  assert.equal(rows[0].billing_source, 'byok');
  assert.equal(rows[0].cost_usd, ((100 * 0.25) + (50 * 1.50)) / 1_000_000);
  assert.equal(rows[0].imputed_usd, null);
});

test('recordApiUsageRowWithCostGuard falls back for absent, invalid, and non-positive timestamps while preserving valid timestamps', () => {
  const fallbackTimestamp = 1_777_777_777_777;
  const invalidTimestamps = [null, undefined, 0, NaN, '', -1];

  for (const ts of invalidTimestamps) {
    const rows = [];
    recordApiUsageRowWithCostGuard({
      provider: 'google',
      model: 'gemini-3.1-flash-lite',
      callType: 'apollo-chat',
      promptTokens: 1,
      completionTokens: 1,
      ts,
    }, {
      pricing: DEFAULT_API_PRICING,
      calculateCost: calculateApiUsageCost,
      recordApiUsage: (row) => rows.push(row),
      now: () => fallbackTimestamp,
    });
    assert.equal(rows[0].ts, fallbackTimestamp, `ts=${String(ts)} falls back to now()`);
  }

  const rows = [];
  const explicitTimestamp = 1_700_000_000_123;
  recordApiUsageRowWithCostGuard({
    provider: 'google',
    model: 'gemini-3.1-flash-lite',
    callType: 'apollo-chat',
    promptTokens: 1,
    completionTokens: 1,
    ts: explicitTimestamp,
  }, {
    pricing: DEFAULT_API_PRICING,
    calculateCost: calculateApiUsageCost,
    recordApiUsage: (row) => rows.push(row),
    now: () => fallbackTimestamp,
  });
  assert.equal(rows[0].ts, explicitTimestamp);
});

test('recordApiUsageRowWithCostGuard records subscription marginal cost separately from imputed cost', () => {
  const rows = [];
  recordApiUsageRowWithCostGuard({
    provider: 'openai',
    model: 'gpt-5.5',
    callType: 'agent-session',
    promptTokens: 1000,
    completionTokens: 1000,
    billingSource: 'subscription',
  }, {
    pricing: DEFAULT_API_PRICING,
    calculateCost: calculateApiUsageCost,
    recordApiUsage: (row) => rows.push(row),
    now: () => 123,
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].billing_source, 'subscription');
  assert.equal(rows[0].cost_usd, 0);
  assert.equal(rows[0].imputed_usd, 0.035);
});

test('recordApiUsageRowWithCostGuard keeps BYOK cost marginal and leaves imputed null', () => {
  const rows = [];
  recordApiUsageRowWithCostGuard({
    provider: 'openai',
    model: 'gpt-5.5',
    callType: 'apollo-chat',
    promptTokens: 1000,
    completionTokens: 1000,
    billingSource: 'byok',
  }, {
    pricing: DEFAULT_API_PRICING,
    calculateCost: calculateApiUsageCost,
    recordApiUsage: (row) => rows.push(row),
    now: () => 123,
  });

  assert.equal(rows[0].billing_source, 'byok');
  assert.equal(rows[0].cost_usd, 0.035);
  assert.equal(rows[0].imputed_usd, null);
});

test('recordApiUsageRowWithCostGuard records unpriceable subscription imputed cost as null without throwing', () => {
  const rows = [];
  recordApiUsageRowWithCostGuard({
    provider: 'local',
    model: 'unpriceable-local-model',
    callType: 'agent-session',
    promptTokens: 1000,
    completionTokens: 1000,
    billingSource: 'subscription',
  }, {
    pricing: DEFAULT_API_PRICING,
    calculateCost: calculateApiUsageCost,
    recordApiUsage: (row) => rows.push(row),
    now: () => 123,
    log: () => {},
  });

  assert.equal(rows[0].billing_source, 'subscription');
  assert.equal(rows[0].cost_usd, 0);
  assert.equal(rows[0].imputed_usd, null);
});

test('recordApiUsageRowWithCostGuard accepts capture metadata and missing nullable identity fields', () => {
  const rows = [];
  recordApiUsageRowWithCostGuard({
    provider: null,
    model: null,
    callType: 'capture-proxy',
    project: null,
    sessionId: null,
    agent: 'codex',
    taskId: 'q7539',
    promptTokens: null,
    completionTokens: null,
    cacheReadInputTokens: null,
    latencyMs: 125,
    ttftMs: 10,
    tokensPerSec: null,
    usageSource: 'unsupported_estimation',
    billingSource: 'byok',
  }, {
    pricing: DEFAULT_API_PRICING,
    calculateCost: () => null,
    recordApiUsage: (row) => rows.push(row),
    now: () => 456,
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, null);
  assert.equal(rows[0].model, null);
  assert.equal(rows[0].call_type, 'capture_proxy');
  assert.equal(rows[0].agent, 'codex');
  assert.equal(rows[0].task_id, 'q7539');
  assert.equal(rows[0].latency_ms, 125);
  assert.equal(rows[0].ttft_ms, 10);
  assert.equal(rows[0].tokens_per_sec, null);
  assert.equal(rows[0].usage_source, 'unsupported_estimation');
  assert.equal(rows[0].billing_source, 'byok');
});

test('calculateApiUsageCost doubles deepseek inside a peak window and bills 1x outside', () => {
  const peakAt = new Date('2026-07-15T06:30:00Z'); // inside 06:00–10:00 UTC
  const offPeakAt = new Date('2026-07-15T13:00:00Z'); // off-peak

  for (const model of ['deepseek-v4-flash', 'deepseek-v4-pro']) {
    const rates = DEFAULT_API_PRICING[model];
    const peak = calculateApiUsageCost({
      pricing: DEFAULT_API_PRICING,
      model,
      promptTokens: 1_000_000,
      completionTokens: 1_000_000,
      at: peakAt,
      warn: null,
    });
    const offPeak = calculateApiUsageCost({
      pricing: DEFAULT_API_PRICING,
      model,
      promptTokens: 1_000_000,
      completionTokens: 1_000_000,
      at: offPeakAt,
      warn: null,
    });
    assert.equal(Number(offPeak.toFixed(6)), Number((rates.input + rates.output).toFixed(6)));
    assert.equal(peak, offPeak * 2);
  }
});

test('calculateApiUsageCost doubles cache-hit deepseek cost inside a peak window', () => {
  const peakAt = new Date('2026-07-15T06:30:00Z');
  const offPeakAt = new Date('2026-07-15T13:00:00Z');
  const args = {
    pricing: DEFAULT_API_PRICING,
    model: 'deepseek-v4-flash',
    promptTokens: 1000,
    completionTokens: 200,
    cacheReadInputTokens: 400,
    warn: null,
  };
  const offPeak = calculateApiUsageCost({ ...args, at: offPeakAt });
  const peak = calculateApiUsageCost({ ...args, at: peakAt });
  assert.equal(offPeak, ((400 * 0.003) + (600 * 0.15) + (200 * 0.60)) / 1_000_000);
  assert.equal(peak, offPeak * 2);
});

test('calculateApiUsageCost peak timestamp leaves non-deepseek models unaffected', () => {
  const base = {
    pricing: DEFAULT_API_PRICING,
    model: 'gemini-2.5-flash',
    promptTokens: 1000,
    completionTokens: 200,
    warn: null,
  };
  const peak = calculateApiUsageCost({ ...base, at: new Date('2026-07-15T06:30:00Z') });
  const offPeak = calculateApiUsageCost({ ...base, at: new Date('2026-07-15T13:00:00Z') });
  assert.equal(peak, offPeak);
  assert.equal(peak, ((1000 * 0.30) + (200 * 2.50)) / 1_000_000);
});

test('calculateApiUsageCost never mutates the injected pricing object', () => {
  const pricing = { 'deepseek-flash': { input: 0.15, output: 0.60, cachedInput: 0.003 } };
  calculateApiUsageCost({
    pricing,
    model: 'deepseek-flash',
    promptTokens: 1_000_000,
    completionTokens: 1_000_000,
    at: new Date('2026-07-15T06:30:00Z'),
    warn: null,
  });
  assert.deepEqual(pricing['deepseek-flash'], { input: 0.15, output: 0.60, cachedInput: 0.003 });
});

test('model-prices strict JSON loads LiteLLM per-token source rates', () => {
  const table = loadModelPriceTable();
  assert.equal(table['deepseek-flash'].input, 0.00000015);
  assert.equal(table['deepseek-flash'].cachedInput, 0.000000003);
  assert.equal(table['deepseek-flash'].output, 0.0000006);
  assert.equal(table['deepseek-v4-pro'].input, 0.00000066);
  assert.equal(table['deepseek-v4-pro'].cachedInput, 0.000000022);
  assert.equal(table['deepseek-v4-pro'].output, 0.00000198);
  assert.equal(table['deepseek-v4-flash'], table['deepseek-flash']);
  assert.equal(table['deepseek-v4-flash-vision-exp'], table['deepseek-flash']);
  assert.equal(table['deepseek-chat'], table['deepseek-flash']);
  assert.equal(table['deepseek-reasoner'], table['deepseek-flash']);
  assert.notEqual(table['deepseek-reasoner'], table['deepseek-v4-pro']);
  assert.equal(table['deepseek-reasoner'].input, table['deepseek-flash'].input);
  assert.equal(table['gpt-5.5'].input, 0.000005);
  assert.equal(table['gpt-5.4-mini'].input, 0.00000075);
  assert.equal(table['gpt-5.4-mini'].cachedInput, 0.000000075);
  assert.equal(table['gpt-5.4-mini'].output, 0.0000045);
  assert.equal(table['claude-fable-5-1'].input, 0.000010);
  assert.equal(resolvePricingEntry(table, 'claude-fable-5').entry.cachedInput, 0.000001);
  assert.equal(table['claude-fable-5-1'].cachedInput, 0.00000025);
  assert.equal(table['claude-fable-5-1'].output, 0.000050);
  for (const [model, fiveMinute, oneHour] of [
    ['claude-fable-5', 12.5, 20],
    ['claude-opus-5-5', 5, 8],
    ['claude-opus-4-8', 6.25, 10],
    ['claude-sonnet-5-5', 2.5, 4],
    ['claude-sonnet-4-6', 3.75, 6],
    ['claude-haiku-4-5', 1.25, 2],
  ]) {
    const rates = PRICING_OVERRIDES[model];
    assert.equal(rates.cacheWriteInput, fiveMinute / 1_000_000, `${model} 5-minute cache write`);
    assert.equal(rates.cacheWrite1hInput, oneHour / 1_000_000, `${model} 1-hour cache write`);
  }
});

test('model price normalization converts per-million source rates to per-token rates', () => {
  const table = normalizeModelPriceTable({
    perToken: {
      input_cost_per_token: 0.25,
      cache_read_input_token_cost: 0.05,
      output_cost_per_token: 0.75,
    },
    perMillion: {
      input_cost_per_million_tokens: 2,
      cache_read_input_token_cost_per_million_tokens: 0.5,
      output_cost_per_million_tokens: 8,
    },
  });

  assert.deepEqual(table.pertoken, { input: 0.25, output: 0.75, cachedInput: 0.05 });
  assert.deepEqual(table.permillion, { input: 0.000002, output: 0.000008, cachedInput: 0.0000005 });
});

test('capture proxy cost applies cached rate when present and flags missing cached rates', () => {
  const cached = calculateCaptureProxyUsageCost({
    priceTable: { model: { input: 0.000001, cachedInput: 0.0000001, output: 0.000002 } },
    model: 'model',
    promptTokens: 100,
    completionTokens: 20,
    cacheReadInputTokens: 40,
    upstreamBaseUrl: 'https://api.example.com',
  });
  assert.equal(cached.cost_usd, (40 * 0.0000001) + (60 * 0.000001) + (20 * 0.000002));
  assert.equal(cached.cost_flag, null);

  const missing = calculateCaptureProxyUsageCost({
    priceTable: { model: { input: 0.000001, output: 0.000002 } },
    model: 'model',
    promptTokens: 100,
    completionTokens: 20,
    cacheReadInputTokens: 40,
    upstreamBaseUrl: 'https://api.example.com',
  });
  assert.equal(missing.cost_usd, (100 * 0.000001) + (20 * 0.000002));
  assert.equal(missing.cost_flag, 'cached_rate_missing');
});

test('capture proxy cost applies deepseek peak pricing without mutating shared rates', () => {
  const table = loadModelPriceTable();
  const flashRegular = calculateCaptureProxyUsageCost({
    priceTable: table,
    model: 'deepseek-v4-flash',
    completionTokens: 1_000_000,
    upstreamBaseUrl: 'https://api.deepseek.com',
    at: new Date('2026-07-15T13:00:00Z'),
  });
  const flashPeak = calculateCaptureProxyUsageCost({
    priceTable: table,
    model: 'deepseek-v4-flash',
    completionTokens: 1_000_000,
    upstreamBaseUrl: 'https://api.deepseek.com',
    at: new Date('2026-07-15T06:30:00Z'),
  });
  const proRegular = calculateCaptureProxyUsageCost({
    priceTable: table,
    model: 'deepseek-v4-pro',
    promptTokens: 1_000_000,
    completionTokens: 1_000_000,
    upstreamBaseUrl: 'https://api.deepseek.com',
    at: new Date('2026-07-15T13:00:00Z'),
  });
  const proPeak = calculateCaptureProxyUsageCost({
    priceTable: table,
    model: 'deepseek-v4-pro',
    promptTokens: 1_000_000,
    completionTokens: 1_000_000,
    upstreamBaseUrl: 'https://api.deepseek.com',
    at: new Date('2026-07-15T06:30:00Z'),
  });

  assert.equal(flashRegular.cost_usd, 0.60);
  assert.equal(flashPeak.cost_usd, 1.20);
  assert.equal(flashPeak.cost_usd, flashRegular.cost_usd * 2);
  assert.equal(flashPeak.cost_flag, 'peak_pricing');
  assert.equal(proPeak.cost_usd, proRegular.cost_usd * 2);
  assert.notEqual(proRegular.cost_usd, flashRegular.cost_usd);
  assert.equal(table['deepseek-v4-flash'].output, 0.0000006);
  assert.equal(table['deepseek-v4-flash-vision-exp'].output, table['deepseek-v4-flash'].output);
  assert.equal(table['deepseek-v4-pro'].input, 0.00000066);
});

test('deepseek flash output-only pricing agrees across API and capture proxy paths', () => {
  const table = loadModelPriceTable();
  const peakAt = new Date('2026-07-15T06:30:00Z');
  const offPeakAt = new Date('2026-07-15T13:00:00Z');

  const apiPeak = calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING,
    model: 'deepseek-v4-flash',
    completionTokens: 1_000_000,
    at: peakAt,
    warn: null,
  });
  const proxyPeak = calculateCaptureProxyUsageCost({
    priceTable: table,
    model: 'deepseek-v4-flash',
    completionTokens: 1_000_000,
    upstreamBaseUrl: 'https://api.deepseek.com',
    at: peakAt,
  });
  const apiOffPeak = calculateApiUsageCost({
    pricing: DEFAULT_API_PRICING,
    model: 'deepseek-v4-flash',
    completionTokens: 1_000_000,
    at: offPeakAt,
    warn: null,
  });
  const proxyOffPeak = calculateCaptureProxyUsageCost({
    priceTable: table,
    model: 'deepseek-v4-flash',
    completionTokens: 1_000_000,
    upstreamBaseUrl: 'https://api.deepseek.com',
    at: offPeakAt,
  });

  assert.equal(apiPeak, 1.2);
  assert.equal(proxyPeak.cost_usd, 1.2);
  assert.equal(apiOffPeak, 0.6);
  assert.equal(proxyOffPeak.cost_usd, 0.6);
});

test('deepseek peak pricing observes UTC window boundaries', () => {
  assert.equal(isWithinPeakWindowUtc(new Date('2026-07-15T00:59:00Z')), false);
  assert.equal(isWithinPeakWindowUtc(new Date('2026-07-15T01:00:00Z')), true);
  assert.equal(isWithinPeakWindowUtc(new Date('2026-07-15T04:00:00Z')), false);
  assert.equal(isWithinPeakWindowUtc(new Date('2026-07-15T06:00:00Z')), true);
  assert.equal(isWithinPeakWindowUtc(new Date('2026-07-15T10:00:00Z')), false);
});

test('capture proxy peak pricing doubles cached input and preserves existing flags', () => {
  const table = loadModelPriceTable();
  const regular = calculateCaptureProxyUsageCost({
    priceTable: table,
    model: 'deepseek-v4-flash',
    promptTokens: 1_000_000,
    cacheReadInputTokens: 1_000_000,
    upstreamBaseUrl: 'https://api.deepseek.com',
    at: new Date('2026-07-15T13:00:00Z'),
  });
  const peak = calculateCaptureProxyUsageCost({
    priceTable: table,
    model: 'deepseek-v4-flash',
    promptTokens: 1_000_000,
    cacheReadInputTokens: 1_000_000,
    upstreamBaseUrl: 'https://api.deepseek.com',
    at: new Date('2026-07-15T06:30:00Z'),
  });
  const missingCachedPeak = calculateCaptureProxyUsageCost({
    priceTable: {
      'deepseek-v4-flash': {
        input: 0.000001,
        output: 0.000002,
      },
    },
    model: 'deepseek-v4-flash',
    promptTokens: 100,
    completionTokens: 20,
    cacheReadInputTokens: 40,
    upstreamBaseUrl: 'https://api.example.com',
    at: new Date('2026-07-15T06:30:00Z'),
  });

  assert.equal(regular.cost_usd, 0.003);
  assert.equal(peak.cost_usd, 0.006);
  assert.equal(peak.cost_usd, regular.cost_usd * 2);
  // The catalog prices deepseek-v4-flash cached reads, so the doubled case
  // carries the peak flag and nothing else. Asserted explicitly because the
  // "preserves existing flags" half below is meaningless without a baseline.
  assert.equal(regular.cost_flag, null);
  assert.equal(peak.cost_flag, 'peak_pricing');

  // #6621 — was 'peak_pricing'. The caller here hands calculateCaptureProxyUsageCost
  // a priceTable with NO cachedInput, and that table REPLACES the catalog (the
  // `priceTable` argument is the catalog slot). Since #6351 made the caller's
  // table authoritative, 40 cached tokens really are billed at the full input
  // rate, and cached_rate_missing is the honest report of that. Before the flip
  // the override map silently supplied a cached rate the caller never asked for,
  // and the flag was suppressed — which is the failure mode, not the fix.
  assert.equal(missingCachedPeak.cost_flag, 'cached_rate_missing,peak_pricing');
  // 100 prompt tokens at the doubled input rate + 20 completion at the doubled
  // output rate; the 40 cached tokens get no discount. Pinned so the flag is not
  // the only witness to what was actually charged.
  assert.equal(missingCachedPeak.cost_usd, 0.00028);
});

test('capture proxy peak timestamp leaves non-deepseek models unaffected', () => {
  const table = loadModelPriceTable();
  const regular = calculateCaptureProxyUsageCost({
    priceTable: table,
    model: 'gpt-4o',
    promptTokens: 1000,
    completionTokens: 200,
    cacheReadInputTokens: 400,
    upstreamBaseUrl: 'https://api.openai.com',
    at: new Date('2026-07-15T13:00:00Z'),
  });
  const peakWindow = calculateCaptureProxyUsageCost({
    priceTable: table,
    model: 'gpt-4o',
    promptTokens: 1000,
    completionTokens: 200,
    cacheReadInputTokens: 400,
    upstreamBaseUrl: 'https://api.openai.com',
    at: new Date('2026-07-15T06:30:00Z'),
  });

  assert.deepEqual(peakWindow, regular);
});

test('capture proxy cost returns local zero or remote missing flags for unmatched models', () => {
  const local = calculateCaptureProxyUsageCost({
    priceTable: {},
    model: 'unpriced-local',
    promptTokens: 100,
    completionTokens: 50,
    upstreamBaseUrl: 'http://192.168.1.25:11434',
  });
  assert.deepEqual(local, { cost_usd: 0, cost_flag: 'local_model_pricing' });

  const remote = calculateCaptureProxyUsageCost({
    priceTable: {},
    model: 'unpriced-remote',
    promptTokens: 100,
    completionTokens: 50,
    upstreamBaseUrl: 'https://api.example.com',
  });
  assert.deepEqual(remote, { cost_usd: null, cost_flag: 'price_missing' });
});

// #6621 — RENAMED. This was 'pricing override map consulted before snapshot and
// resolves gpt-5.5 and gpt-5.4-mini', and it asserted the opposite of the shipped
// contract for ~270 prompts.
//
// #6351 deliberately flipped resolvePricingEntry from overrides-first to
// catalog-first ("The checked-in catalog is authoritative. These legacy values
// exist only as a compatibility fallback"), #6359 built the
// {entry, source: 'catalog' | 'legacy-override'} tagging on top of that reading,
// and #6618 made src/data/model-prices.json the single source of truth outright.
// The flip is the intended design; the test title was simply left behind.
//
// #6621 collapsed the last piece: calculateApiUsageCost's resolver used to start
// at PRICING_OVERRIDES and never read the catalog. Both entry points now share
// ONE order:
//
//     data/model-prices.json catalog  ->  PRICING_OVERRIDES  ->  caller table
//
// "Caller table" means different things at the two entry points, which is why
// they used to look like they disagreed:
//   * calculateCaptureProxyUsageCost's `priceTable` IS the catalog slot (it
//     defaults to DEFAULT_MODEL_PRICE_TABLE). Passing a table there REPLACES the
//     catalog, so the caller's rates win — including a deliberate zero.
//   * calculateApiUsageCost's `pricing` is a fourth table in USD per 1M
//     (config.js DEFAULT_API_PRICING, or the on-disk config.apiPricing copy),
//     consulted only after both canonical per-token tables miss.
test('catalog outranks the legacy override map, which is only a fallback', () => {
  // A caller-supplied catalog wins outright. It used to lose to the override map,
  // which made the priceTable argument decorative for any overridden model.
  const costRes = calculateCaptureProxyUsageCost({
    priceTable: {
      'gpt-5.5': { input: 0, output: 0 },
    },
    model: 'gpt-5.5',
    promptTokens: 1000,
    completionTokens: 1000,
    upstreamBaseUrl: 'https://api.openai.com',
  });
  assert.equal(costRes.cost_usd, 0, 'an explicit zero-rate catalog entry must not be overridden');

  // ...and the override map still fills the gap when the catalog misses. That
  // fallback role is the part of the old contract that survived the flip.
  const costOverrideRes = calculateCaptureProxyUsageCost({
    priceTable: {},
    model: 'gpt-5.5',
    promptTokens: 1000,
    completionTokens: 1000,
    upstreamBaseUrl: 'https://api.openai.com',
  });
  assert.equal(costOverrideRes.cost_usd, 0.035, 'should resolve gpt-5.5 from the fallback when the snapshot is empty');

  // The api-usage path reaches the same 0.035, but for a different reason: its
  // `pricing` argument is the per-1M table, which now ranks BELOW the catalog, so
  // a stale zero there cannot suppress the real rate.
  const apiOverrideRes = calculateApiUsageCost({
    pricing: { 'gpt-5.5': { input: 0, output: 0 } },
    model: 'gpt-5.5',
    promptTokens: 1000,
    completionTokens: 1000,
    warn: null,
  });
  assert.equal(apiOverrideRes, 0.035, 'a stale per-1M config entry must not shadow the catalog');

  // Both resolvers land on the same number for the same model. That equality is
  // the actual invariant #6618 wanted and #6621 now gets structurally.
  assert.equal(costOverrideRes.cost_usd, apiOverrideRes, 'the two resolvers must agree');

  const miniRes = calculateCaptureProxyUsageCost({
    priceTable: {
      'gpt-5.4-mini': { input: 0, output: 0, cachedInput: 0 },
    },
    model: 'gpt-5.4-mini',
    promptTokens: 1000,
    completionTokens: 1000,
    upstreamBaseUrl: 'https://api.openai.com',
  });
  assert.equal(miniRes.cost_usd, 0, 'a caller-supplied catalog wins for gpt-5.4-mini too');

  // The pre-#6351 numbers, still reachable — via the fallback, not by shadowing.
  assert.equal(
    calculateCaptureProxyUsageCost({
      priceTable: {},
      model: 'gpt-5.4-mini',
      promptTokens: 1000,
      completionTokens: 1000,
      upstreamBaseUrl: 'https://api.openai.com',
    }).cost_usd,
    0.00525,
  );

  assert.equal(hasModelPricing({}, 'gpt-5.5'), true);
  assert.equal(hasModelPricing({}, 'gpt-5.4-mini'), true);

  const warnings = [];
  const costUnknown = calculateApiUsageCost({
    pricing: {},
    model: 'truly-unknown-model-foo',
    promptTokens: 1000,
    completionTokens: 1000,
    warn: (msg) => warnings.push(msg),
  });
  assert.equal(costUnknown, 0);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('missing pricing for model truly-unknown-model-foo'));
});

// #6621 — the one behavior change from unifying the two resolvers. Catalog-only
// models (no PRICING_OVERRIDES entry, no config.js per-1M entry) used to fall off
// the end of the api-usage resolver and record as $0 with a warning, even though
// the capture proxy had been pricing them from the catalog all along.
test('catalog-only models now cost the same on the api-usage and capture-proxy paths', () => {
  const table = loadModelPriceTable();
  for (const model of ['gpt-4o', 'o3', 'deepseek-chat']) {
    const warnings = [];
    const apiCost = calculateApiUsageCost({
      pricing: DEFAULT_API_PRICING,
      model,
      promptTokens: 1_000_000,
      completionTokens: 1_000_000,
      at: Date.parse('2026-07-15T13:00:00Z'),
      warn: (message) => warnings.push(message),
    });
    const proxyCost = calculateCaptureProxyUsageCost({
      priceTable: table,
      model,
      promptTokens: 1_000_000,
      completionTokens: 1_000_000,
      upstreamBaseUrl: 'https://api.openai.com',
      at: Date.parse('2026-07-15T13:00:00Z'),
    }).cost_usd;

    assert.ok(apiCost > 0, `${model} should no longer record as free`);
    // Tolerance, not equality: the api-usage path scales the per-token catalog up
    // to per-1M and divides back down, so it lands a few ULPs off the proxy path.
    assert.ok(
      Math.abs(apiCost - proxyCost) <= Math.abs(proxyCost) * 1e-12,
      `${model} must cost the same on both paths: api=${apiCost} proxy=${proxyCost}`,
    );
    assert.deepEqual(warnings, [], `${model} should not warn about missing pricing`);
  }
});

// #6621 — guards the precedence collapse itself. Every model any canonical
// per-token table prices must resolve identically through both entry points.
// A hand-written override that drifts from the catalog fails here.
test('every catalog and override model resolves identically through both resolvers', () => {
  const table = loadModelPriceTable();
  const models = [...new Set([...Object.keys(table), ...Object.keys(PRICING_OVERRIDES)])];
  assert.ok(models.length > 20, 'sanity: the price tables should not be empty');

  const mismatched = [];
  for (const model of models) {
    // Off-peak so the DeepSeek multiplier is 1 on both sides.
    const at = Date.parse('2026-07-15T13:00:00Z');
    const apiCost = calculateApiUsageCost({
      pricing: {}, completionTokens: 1_000_000, model, at, warn: null,
    });
    const proxyCost = calculateCaptureProxyUsageCost({
      priceTable: table, model, completionTokens: 1_000_000, at,
      upstreamBaseUrl: 'https://api.example.com',
    }).cost_usd;
    if (Math.abs(apiCost - proxyCost) > 1e-9) mismatched.push(`${model}: api=${apiCost} proxy=${proxyCost}`);
  }
  assert.deepEqual(mismatched, [], `these models resolve to different rates depending on which resolver you ask:\n${mismatched.join('\n')}`);
});

test('startup audit helper ignores override-covered models and logs only genuinely unpriced ones once', () => {
  const warnings = [];
  const unpriced = auditApiUsagePricing({
    pricingTable: {},
    models: ['gpt-5.5', 'gpt-5.4-mini', 'truly-unknown-model-foo', 'gpt-5.5'],
    warn: (message) => warnings.push(message),
  });

  assert.deepEqual(unpriced, ['truly-unknown-model-foo']);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('startup audit: model truly-unknown-model-foo is unpriced'));
});



test('xAI Grok 4.6 and 4.7 apply long-context prices at 200k tokens', () => {
  for (const model of ['grok-4.6', 'grok-4.7']) {
    for (const promptTokens of [199999, 200000, 200001]) {
      const cached = 1000;
      const long = promptTokens >= 200000;
      const expected = ((promptTokens - cached) * (long ? 0.000004 : 0.000002)
        + cached * (long ? 0.000001 : 0.0000005) + 100 * (long ? 0.000012 : 0.000006));
      const usage = { model, promptTokens, completionTokens: 100, cacheReadInputTokens: cached };
      assert.ok(Math.abs(calculateApiUsageCost({ ...usage, pricing: DEFAULT_API_PRICING }) - expected) < 1e-12);
      assert.ok(Math.abs(calculateCaptureProxyUsageCost(usage).cost_usd - expected) < 1e-12);
    }
  }
});
