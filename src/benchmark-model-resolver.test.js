import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveBenchmarkModel, resolveBenchmarkRate } from './benchmark-model-resolver.js';
import { buildVerdict, buildModelResult } from './benchmark-results.js';

// This is the benchmark pricing registry, intentionally independent from both
// sources of rates. Removing a model from the JSON catalog and its legacy
// override therefore fails this gate instead of silently shrinking coverage.
const BENCHMARK_PRICING_REGISTRY = Object.freeze([
  ['openai', 'gpt-5.6-sol'], ['openai', 'gpt-5.6-terra'], ['openai', 'gpt-5.6-luna'],
  ['openai', 'gpt-5.5'], ['openai', 'gpt-5.4-mini'],
  ['google', 'gemini-2.5-flash'], ['google', 'gemini-3.1-flash-lite'],
  ['google', 'gemini-3.1-pro'], ['google', 'gemini-3.5-flash'], ['google', 'gemini-3.7-flash'],
  ['anthropic', 'claude-sonnet-4-6'], ['anthropic', 'claude-opus-4-8'],
  ['anthropic', 'claude-fable-5'], ['anthropic', 'claude-opus-4-7'], ['anthropic', 'claude-haiku-4-5'],
  ['deepseek', 'deepseek-v4-pro'], ['deepseek', 'deepseek-flash'], ['deepseek', 'deepseek-v4-flash'], ['ollama', 'qwen2.5-coder:32b'],
  ['anthropic', 'claude-sonnet-5'], ['anthropic', 'claude-sonnet-5-5'], ['google', 'gemini-3-flash-preview'],
].map(([provider, model]) => ({ provider, model, selectable: true })));

// The daily catalog updater has not published rates for these selectable rows.
// New exemptions require an explicit, commented entry here. Empty since #7852:
// claude-sonnet-5 is priced in PRICING_OVERRIDES and gemini-3-flash-preview in
// the JSON catalog, so both are held to full coverage now.
const UNPRICED_BENCHMARK_ALLOWLIST = new Set([]);

function assertBenchmarkPricingCoverage({ priceTable, overrides } = {}) {
  for (const { provider, model, selectable } of BENCHMARK_PRICING_REGISTRY) {
    if (!selectable || UNPRICED_BENCHMARK_ALLOWLIST.has(`${provider}:${model}`)) continue;
    const rate = resolveBenchmarkRate({ provider, model }, { priceTable, overrides });
    assert.notEqual(rate.source, 'missing', `Benchmark pricing coverage missing for selectable model: ${provider}:${model}`);
  }
}

test('resolveBenchmarkRate uses the catalog rate for GPT-5.6 Luna', () => {
  assert.deepEqual(resolveBenchmarkRate({ provider: 'openai', model: 'gpt-5.6-luna' }), {
    inputUsdPerToken: 2e-7, outputUsdPerToken: 1.2e-6, source: 'catalog',
  });
});

test('resolveBenchmarkRate uses legacy overrides only after the catalog misses', () => {
  assert.deepEqual(resolveBenchmarkRate({ provider: 'anthropic', model: 'claude-sonnet-4-6' }), {
    inputUsdPerToken: 3e-6, outputUsdPerToken: 1.5e-5, source: 'legacy-override',
  });
  assert.deepEqual(resolveBenchmarkRate({ provider: 'google', model: 'gemini-2.5-flash' }), {
    inputUsdPerToken: 3e-7, outputUsdPerToken: 2.5e-6, source: 'legacy-override',
  });
  assert.deepEqual(resolveBenchmarkRate({ provider: 'google', model: 'gemini-3.7-flash' }), {
    inputUsdPerToken: 7.5e-7, outputUsdPerToken: 3.75e-6, source: 'legacy-override',
  });
});

test('Claude Sonnet 5.5 benchmark pricing resolves from the canonical catalog', () => {
  assert.deepEqual(resolveBenchmarkRate({ provider: 'anthropic', model: 'claude-sonnet-5-5' }), {
    inputUsdPerToken: 2e-6, outputUsdPerToken: 1e-5, source: 'catalog',
  });
});

test('benchmark pricing coverage names any selectable model that loses both pricing sources', () => {
  assert.doesNotThrow(() => assertBenchmarkPricingCoverage());
  assert.throws(
    () => assertBenchmarkPricingCoverage({ priceTable: {}, overrides: {} }),
    /Benchmark pricing coverage missing for selectable model: openai:gpt-5\.6-sol/,
  );
});

test('fabricated ids remain missing', () => {
  for (const [provider, model] of [
    ['anthropic', 'claude-fabricated-model-id'],
    ['google', 'gemini-fabricated-preview'],
    ['openai', 'fabricated-model-id'],
  ]) assert.equal(resolveBenchmarkRate({ provider, model }).source, 'missing');
});

test('subscription benchmark rows use the catalog for their own runner', () => {
  const gemini = resolveBenchmarkModel({ provider: 'agy', model: 'gemini-4-neon' });
  assert.equal(gemini.modelKey, 'agy:gemini-4-neon');
  assert.deepEqual(gemini.pricingAvailability, {
    inputUsdPerToken: 3e-6, outputUsdPerToken: 1.5e-5, source: 'catalog',
  });
  const openCode = resolveBenchmarkModel({ provider: 'opencode', model: 'opencode-go/deepseek-v4.1-flash' });
  assert.equal(openCode.modelKey, 'opencode:opencode-go/deepseek-v4.1-flash');
  assert.deepEqual(openCode.pricingAvailability, {
    inputUsdPerToken: 1.5e-7, outputUsdPerToken: 6e-7, source: 'opencode-go',
  });
  assert.equal(openCode.pricingAvailability.cachedInputUsdPerToken, 3e-9);
  for (const [provider, model] of [
    ['agy', 'gemini-unknown'],
    ['agy', 'claude-opus-4-8'],
    ['opencode', 'opencode-go/gemini-4-neon'],
    ['opencode', 'deepseek-v4.1-flash'],
    ['anthropic', 'gemini-4-neon'],
  ]) assert.equal(resolveBenchmarkRate({ provider, model }).source, 'missing');
});

test('gemini-3-flash-preview resolves from the catalog (#7852)', () => {
  assert.deepEqual(resolveBenchmarkRate({ provider: 'gemini', model: 'gemini-3-flash-preview' }), {
    inputUsdPerToken: 5e-7, outputUsdPerToken: 3e-6, source: 'catalog',
  });
});

test('unpriced Gemini returns missing and cannot win the cheapest ranking', () => {
  assert.equal(resolveBenchmarkRate({ provider: 'gemini', model: 'gemini-fabricated-preview' }).source, 'missing');
  const timestamp = '2026-01-01T00:00:00.000Z';
  const unavailable = buildModelResult({
    model: 'gemini-fabricated-preview', label: 'Unknown Gemini', provider: 'gemini',
    pricingAvailability: { source: 'missing' },
    tasks: [{ taskId: 'one', runs: [{ outcome: 'clean_completion', runStatus: 'completed', costStatus: 'unavailable', pricingAvailability: { source: 'missing' }, egress: { costUSD: null, usage: { input: 100, output: 100 } }, timingMs: { total: 1 } }] }],
  }, [1], timestamp);
  const priced = buildModelResult({
    model: 'priced', label: 'Priced model', provider: 'openai', pricingAvailability: { source: 'catalog' },
    tasks: [{ taskId: 'one', runs: [{ outcome: 'clean_completion', runStatus: 'completed', costStatus: 'available', egress: { costUSD: 0.02, usage: { input: 100, output: 100 } }, timingMs: { total: 1 } }] }],
  }, [1], timestamp);
  assert.equal(unavailable.costStatus, 'unavailable');
  assert.equal(unavailable.cost.totalUSD, null);
  const verdict = buildVerdict([unavailable, priced]);
  assert.equal(verdict.picks.bestCostAcceptableQuality.model, 'priced');
  assert.ok(!verdict.pareto.paretoOptimal.some((row) => row.model === 'gemini-fabricated-preview'));
});
