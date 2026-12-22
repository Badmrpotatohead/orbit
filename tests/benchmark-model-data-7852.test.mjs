// #7852 — Benchmark Mode model data found while running HereForIt meal-photo
// benchmarks (jobs 56-73):
//   1. deepseek-flash (DeepSeek V4.1 Flash) reads images, so image benchmarks
//      must run it instead of skipping it as "cannot read images".
//   2. gemini-3-flash-preview carries Google's published rate, so a spend cap
//      can project its cost instead of skipping it as "no public rate".
//   3. the review consolidator configured as gpt-5.6-luna is called through
//      OpenAI even when the surrounding config names Google (job 53 seq 2).
import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveVisionCapability, resolveBenchmarkRate } from '../src/benchmark-model-resolver.js';
import { BENCHMARK_VERIFIED_VISION_MODELS } from '../src/model-registry.js';
import { consolidateReviewScorecards } from '../src/benchmark-review.js';

const perMillion = (perToken) => Math.round(perToken * 1_000_000 * 1e6) / 1e6;

test('deepseek-flash and its V4 Flash aliases are image-capable in benchmarks', () => {
  assert.ok(BENCHMARK_VERIFIED_VISION_MODELS.deepseek.includes('deepseek-flash'));
  for (const model of ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']) {
    const capability = resolveVisionCapability({ provider: 'deepseek', model });
    assert.equal(capability.model, 'supported', model);
    assert.equal(capability.effective, 'supported', model);
  }
});

test('deepseek-v4-pro stays text-only', () => {
  assert.equal(resolveVisionCapability({ provider: 'deepseek', model: 'deepseek-v4-pro' }).effective, 'unsupported');
});

test('gemini-3-flash-preview is priced at $0.50 / $3.00 per 1M from the catalog', () => {
  for (const provider of ['google', 'gemini']) {
    const rate = resolveBenchmarkRate({ provider, model: 'gemini-3-flash-preview' });
    assert.equal(rate.source, 'catalog', provider);
    assert.equal(perMillion(rate.inputUsdPerToken), 0.5, provider);
    assert.equal(perMillion(rate.outputUsdPerToken), 3, provider);
  }
});

test('gemini-3.1-flash-lite and gemini-3.8-flash match Google\'s published rates', () => {
  const lite = resolveBenchmarkRate({ provider: 'google', model: 'gemini-3.1-flash-lite' });
  assert.deepEqual([perMillion(lite.inputUsdPerToken), perMillion(lite.outputUsdPerToken)], [0.25, 1.5]);
  // Introductory rate through 2026-12-31.
  const flash = resolveBenchmarkRate({ provider: 'google', model: 'gemini-3.8-flash' });
  assert.deepEqual([perMillion(flash.inputUsdPerToken), perMillion(flash.outputUsdPerToken)], [0.75, 3.75]);
});

test('a gpt-5.6-luna consolidator is called through OpenAI even under a Google config', async () => {
  const calls = [];
  const callModel = async (opts) => {
    calls.push({ provider: opts.provider, model: opts.model });
    return { ok: true, text: JSON.stringify({ synthesis: 'ok', disputes: [] }), usage: { input: 1, output: 1 } };
  };
  const result = await consolidateReviewScorecards({
    job: { id: 1, prompt: 'p' },
    scorecards: [],
    consolidatorConfig: { provider: 'google', model: 'gpt-5.6-luna', fallbackProvider: 'google', fallbackModel: 'gemini-3.1-flash-lite', callModel },
  });
  assert.deepEqual(calls, [{ provider: 'openai', model: 'gpt-5.6-luna' }]);
  assert.equal(result.consolidateError, null);
  assert.equal(result.consolidatorModel, 'gpt-5.6-luna');
});
