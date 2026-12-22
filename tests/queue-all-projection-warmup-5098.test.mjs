import assert from 'node:assert/strict';
import test from 'node:test';

import {
  holdPersistedVerdictWhileProjectionWarming,
  normalizeQueueAllProjectionSnapshot,
} from '../src/routes/queue.js';

test('#5098 cache-only miss is explicitly warming, not an authoritative empty projection', () => {
  assert.deepEqual(
    normalizeQueueAllProjectionSnapshot({ availability: 'warming', entries: [] }),
    { availability: 'warming', entries: [] },
  );
});

test('#5098 completed DB row holds Shipped while its projection is warming', () => {
  const item = { status: 'failed', finalState: 'FAILED', terminalReason: { state: 'FAILED' } };
  const held = holdPersistedVerdictWhileProjectionWarming(item, { status: 'completed', terminal_reason: null }, 'warming');
  assert.equal(held, true);
  assert.equal(item.status, 'completed');
  assert.equal(item.finalState, 'SHIPPED');
  assert.equal(item.terminalReason.state, 'SHIPPED');
});

test('#5098 persisted failures stay failed during projection warmup', () => {
  const item = { status: 'failed', finalState: 'FAILED', terminalReason: { state: 'FAILED' } };
  const held = holdPersistedVerdictWhileProjectionWarming(item, {
    status: 'failed',
    terminal_reason: JSON.stringify({ state: 'FAILED', headline: 'Session ended unexpectedly — needs re-run' }),
  }, 'warming');
  assert.equal(held, false);
  assert.equal(item.status, 'failed');
});

test('#5098 a positively classified no-commit ghost remains failed during warmup', () => {
  const item = { status: 'failed', completionVerdict: 'ghost' };
  assert.equal(
    holdPersistedVerdictWhileProjectionWarming(item, { status: 'completed' }, 'warming'),
    false,
  );
  assert.equal(item.status, 'failed');
});

test('#5098 the hold releases once the projection is loaded', () => {
  const item = { status: 'failed', finalState: 'FAILED' };
  assert.equal(holdPersistedVerdictWhileProjectionWarming(item, { status: 'completed' }, 'loaded'), false);
  assert.equal(item.status, 'failed');
});
