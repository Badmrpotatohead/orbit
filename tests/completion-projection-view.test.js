import test from 'node:test';
import assert from 'node:assert/strict';
import { toViewEntry, computeNextPromptNumber } from '../src/completion-projection.js';

test('toViewEntry carries terminalReason claimIntegrity into completion API payload shape', () => {
  const entry = toViewEntry({
    number: '3437',
    description: 'surface claim mismatch',
    status: 'completed',
    commit: 'abc1234',
    date: '2026-06-13T21:00:00.000Z',
    queueRowId: 6224,
    source: 'orbit-prompt',
    // A real git-shipped projection entry always carries this (pushGitEntry sets it);
    // without it the resolver can't confirm the commit and demotes to a failed/
    // WORK_NOT_COMMITTED state — which the #4676 consistency guard then (correctly)
    // strips the SHIPPED reason from. Set it so the input reflects a genuine ship.
    hasImplementationCommit: true,
    terminalReason: {
      state: 'SHIPPED',
      headline: 'Shipped as #3437 - abc1234',
      evidence: { commit: 'abc1234' },
      claimIntegrity: 'mismatch',
      claimedNotModified: ['src/not-touched.js'],
    },
  });

  assert.equal(entry.terminalReason.claimIntegrity, 'mismatch');
  assert.deepEqual(entry.terminalReason.claimedNotModified, ['src/not-touched.js']);
  assert.equal(entry.claimIntegrity, 'mismatch');
});

test('computeNextPromptNumber computes next number correctly across cases', () => {
  // latest entry has number: null, older highest numeric is 25 => nextNumber 26
  assert.equal(computeNextPromptNumber([
    { number: null, source: 'manual', status: 'manual' },
    { number: '25', source: 'orbit-prompt', status: 'completed' },
    { number: '10', source: 'orbit-prompt', status: 'completed' }
  ]), 26);

  // latest entry has number: null, older highest numeric is 4237 => nextNumber 4238
  assert.equal(computeNextPromptNumber([
    { number: null, source: 'manual', status: 'manual' },
    { number: '4237', source: 'orbit-prompt', status: 'completed' },
    { number: '4230b', source: 'orbit-prompt', status: 'completed' }
  ]), 4238);

  // numbered entries include suffixes like 4230b and 4237; nextNumber remains highest base numeric + 1
  assert.equal(computeNextPromptNumber([
    { number: '4237b', source: 'orbit-prompt', status: 'completed' },
    { number: '4230b', source: 'orbit-prompt', status: 'completed' }
  ]), 4238);

  // empty/no-number project may still return 1
  assert.equal(computeNextPromptNumber([]), 1);
  assert.equal(computeNextPromptNumber([
    { number: null, source: 'manual', status: 'manual' }
  ]), 1);

  // cancelled rows do not regress existing intended numbering behavior (they are ignored if queue-stubs)
  assert.equal(computeNextPromptNumber([
    { number: '4238', source: 'queue-stub', status: '🚫 Cancelled' },
    { number: '4237', source: 'orbit-prompt', status: 'completed' }
  ]), 4238);

  assert.equal(computeNextPromptNumber([
    { number: '4238', source: 'queue-stub', notShippedKind: 'cancelled', status: 'failed' },
    { number: '4237', source: 'orbit-prompt', status: 'completed' }
  ]), 4238);

  // Ensure non-cancelled queue stubs still count
  assert.equal(computeNextPromptNumber([
    { number: '4238', source: 'queue-stub', status: '❌ Failed' },
    { number: '4237', source: 'orbit-prompt', status: 'completed' }
  ]), 4239);
});

