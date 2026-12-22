import test from 'node:test';
import assert from 'node:assert/strict';
import { COST_RATES } from '../src/config.js';
import { computeCoordinatorCostProjection } from '../src/coordinator-cost-estimate.js';

test('coordinator cost projection uses COST_RATES and per-model breakdown', () => {
  const projection = computeCoordinatorCostProjection({
    config: {
      modelTiers: {
        low: { model: 'gemini-3.1-flash-lite', authMode: 'subscription' },
        medium: { model: 'deepseek-v4-pro', authMode: 'subscription' },
        high: { model: 'claude-opus-4-8', authMode: 'api_key' },
      },
      settings: {
        coordinatorCostEstimate: {
          inputTokensPerSubtask: 1000000,
          outputTokensPerSubtask: 1000000,
        },
      },
    },
    subtasks: [
      { title: 'A', complexity: 'medium' },
      { title: 'B', complexity: 'medium' },
      { title: 'C', complexity: 'low' },
      { title: 'D', model: 'claude-opus-4-8' },
    ],
  });

  assert.equal(projection.pricingSource, 'config.js COST_RATES');
  assert.equal(projection.exact, false);
  assert.match(projection.breakdownText, /2 subtasks -> DS Pro/);
  assert.match(projection.breakdownText, /1 subtask -> flash-lite/);
  assert.equal(projection.billingSource, 'mixed');

  const expected = (COST_RATES['deepseek-v4-pro'].input + COST_RATES['deepseek-v4-pro'].output) * 2
    + COST_RATES['gemini-3.1-flash-lite'].input + COST_RATES['gemini-3.1-flash-lite'].output
    + COST_RATES['claude-opus-4-8'].input + COST_RATES['claude-opus-4-8'].output;
  assert.equal(projection.totalUSD, expected);
});

test('coordinator cost projection labels Sivants coverage and default token estimate', () => {
  const projection = computeCoordinatorCostProjection({
    config: {
      modelTiers: {
        high: { model: 'deepseek-v4-pro', authMode: 'subscription' },
      },
    },
    subtasks: [{ title: 'Default high route' }],
  });

  assert.equal(projection.billingSource, 'sivants');
  assert.match(projection.billingNote, /daily coverage/);
  assert.equal(projection.tokenEstimate.inputTokensPerSubtask, 18000);
  assert.equal(projection.tokenEstimate.outputTokensPerSubtask, 6000);
  assert.equal(projection.subtaskCount, 1);
});
