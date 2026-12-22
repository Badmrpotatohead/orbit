import assert from 'node:assert/strict';
import test from 'node:test';
import { derivePipelineHealth } from '../src/ship-divergence.js';

test('shipping health reports disagreement instead of choosing a winner', () => {
  const result = derivePipelineHealth({
    rows: [{ status: 'finalizing', verdict: null }, { status: 'completed', verdict: 'shipped' }],
    recantMetrics: { recantRate: 0.083 },
    divergences: [{ diverging: true }],
  });
  assert.deepEqual(result, {
    terminalRows: 1,
    notCleanRows: 0,
    notCleanRate: 0,
    recantRate: 0.083,
    divergingRows: 1,
    slotAccounting: {
      active: false,
      liveCount: 0,
      statusCount: 0,
      consecutivePolls: 0,
    },
  });
});

test('shipping health exposes one persistent live-vs-row slot signal', () => {
  const result = derivePipelineHealth({
    slotAccounting: {
      active: true,
      liveCount: 1,
      statusCount: 3,
      consecutivePolls: 2,
    },
  });
  assert.deepEqual(result.slotAccounting, {
    active: true,
    liveCount: 1,
    statusCount: 3,
    consecutivePolls: 2,
  });
});
