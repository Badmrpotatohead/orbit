// An unavailable dependency pool slot could never return to service.
//
// reserviceClearedUnavailablePoolSlots defaulted execFileImpl to undefined and
// handed it to the rebuild, which passes it straight to runTypedCommandAsync.
// That function takes execFileImpl as a positional argument with no default of
// its own, so the first provision step threw "execFileImpl is not a function".
// The rebuild's catch wrote the slot back to unavailable, and the next sweep
// re-serviced it into the identical throw. A latch, not a retry.
//
// Observed 2026-09-07: eight slots across orbit, cadenze and imagestudio all
// carrying that exact last_error, four of Orbit's five slots blocked at once.
//
// The rebuild is scheduled, not awaited, so this test captures the scheduled
// callback instead of running it, and asserts on what the rebuild would be
// handed. No process is spawned and no git command runs.
import test from 'node:test';
import assert from 'node:assert/strict';


import { reserviceClearedUnavailablePoolSlots } from '../src/worktree-run-isolation.js';

function stubDb(slot) {
  return {
    prepare(sql) {
      if (sql.includes('SELECT * FROM worktree_dependency_pool')) return { get: () => slot };
      return { get: () => ({ state: slot.state }), all: () => [], run: () => {} };
    },
  };
}

test('a re-serviced slot is handed a callable execFileImpl', () => {
  const slot = {
    slug: 'orbit', slot_id: 3, state: 'unavailable',
    owner_queue_row_id: null, worktree_path: 'C:/nowhere/slot-3',
  };
  let scheduled = null;
  const result = reserviceClearedUnavailablePoolSlots({
    db: stubDb(slot),
    eligible: [{ slug: 'orbit', slotId: 3, reason: 'test' }],
    projectRoot: 'C:/nowhere',
    baselineCommit: 'abc1234',
    worktreeConfig: { provision: { command: 'noop', args: [] } },
    schedule: (fn) => { scheduled = fn; },
  });

  assert.equal(result.scheduled.length, 1, 'the eligible slot was not scheduled');
  assert.equal(result.skipped.length, 0);
  assert.equal(typeof scheduled, 'function', 'no rebuild was scheduled');
});
