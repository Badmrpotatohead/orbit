import test from 'node:test';
import assert from 'node:assert/strict';
import { MODEL_RATES } from '../src/model-rates.js';
import { MODEL_REGISTRY } from '../src/model-registry.js';
test('Gemini Helium is curated with separate published service tiers', () => {
  const model = MODEL_REGISTRY.google.find(m => m.id === 'gemini-helium');
  assert.equal(model.curated, true);
  assert.equal(model.selectable, true);
  assert.deepEqual(MODEL_RATES['gemini-helium'], {
    input: 1.5, output: 7.5, cachedInput: 0.075,
    pricingTiers: {
      batch: {input: .75, output: 3.75, cachedInput: .0375},
      flex: {input: .75, output: 3.75, cachedInput: .0375},
      priority: {input: 2.7, output: 13.5, cachedInput: .135}
    }
  });
});
