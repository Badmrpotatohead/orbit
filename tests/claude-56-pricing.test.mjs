import test from 'node:test';
import assert from 'node:assert/strict';
import { MODEL_RATES } from '../src/model-rates.js';
import { MODEL_REGISTRY } from '../src/model-registry.js';

test('Claude 5.6 models expose published standard and cache prices', () => {
  for (const [id, input, output, cachedInput, cacheWriteInput, cacheWrite1hInput] of [
    ['claude-opus-5-6', 4, 20, .2, 5, 8],
    ['claude-sonnet-5-6', 2, 10, .1, 2.5, 4],
  ]) {
    assert.equal(MODEL_REGISTRY.anthropic.find(m => m.id === id)?.curated, true);
    assert.deepEqual(MODEL_RATES[id], {
      input, output, cachedInput, cacheWriteInput, cacheWrite1hInput,
      batch: { input: input / 2, output: output / 2, cachedInput: cachedInput / 2,
        cacheWriteInput: cacheWriteInput / 2, cacheWrite1hInput: cacheWrite1hInput / 2 },
    });
  }
});
