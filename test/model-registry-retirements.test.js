import assert from 'node:assert/strict';
import test from 'node:test';
import { MODEL_REGISTRY, MODEL_REGISTRY_VIEWS } from '../src/model-registry.js';

test('retired Claude Sonnet 4.5 remains readable but leaves active model lists', () => {
  const retired = MODEL_REGISTRY.anthropic.find((model) => model.id === 'claude-sonnet-4-5');

  assert.ok(retired, 'keep the exact ID for saved settings and history');
  assert.equal(retired.selectable, false);
  assert.equal(retired.curated, false);
  assert.equal(retired.benchmarkVision, false);
  assert.equal(MODEL_REGISTRY_VIEWS.tierModels.anthropic?.includes(retired.id), false);
  assert.equal(MODEL_REGISTRY_VIEWS.curatedModels.anthropic?.includes(retired.id), false);
  assert.equal(MODEL_REGISTRY_VIEWS.benchmarkVisionModels.anthropic?.includes(retired.id), false);
});
