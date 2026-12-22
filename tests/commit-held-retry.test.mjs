// Completing a commit Orbit HELD is not simply "the owner left, so go".
//
// The owning run may have committed its OWN version of the same file while this run was
// held. Replaying the held run's stale content over the top would silently revert it —
// which is exactly the collision the hold existed to prevent, arriving late.
//
// Observed on BLC 2026-07-26: #1035 staged www/app.js while #1037 was editing the same
// file. Committing #1035's staged blob after #1037 landed would have reverted #1037's
// work with no trace and a green verdict on both.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  planHeldCommitRetry,
  completeHeldCommit,
  HELD_RETRY_REASONS,
} from '../src/commit-held-retry.js';

const HELD = ['www/app.js'];

describe('when a held commit may be completed', () => {
  test('owner gone, baseline intact, work still present', () => {
    const plan = planHeldCommitRetry({
      heldPaths: HELD, liveOwnedPaths: [], pathsCommittedSinceBase: [], dirtyPaths: HELD,
    });
    assert.equal(plan.retry, true);
    assert.equal(plan.reason, HELD_RETRY_REASONS.READY);
    assert.deepEqual(plan.paths, HELD);
  });

  test('only the still-dirty held paths are committed', () => {
    const plan = planHeldCommitRetry({
      heldPaths: ['www/app.js', 'www/index.html'],
      dirtyPaths: ['www/app.js', 'unrelated/other.js'],
    });
    assert.deepEqual(plan.paths, ['www/app.js'], 'never widen beyond the held-and-dirty intersection');
  });
});

describe('the anti-clobber rule', () => {
  test('#1035 vs #1037: a commit touched the held file, so refuse', () => {
    const plan = planHeldCommitRetry({
      heldPaths: HELD,
      liveOwnedPaths: [],
      pathsCommittedSinceBase: ['www/app.js'],   // #1037 landed its own version
      dirtyPaths: HELD,
    });
    assert.equal(plan.retry, false);
    assert.equal(plan.reason, HELD_RETRY_REASONS.BASELINE_MOVED);
    assert.deepEqual(plan.conflicts, ['www/app.js'],
      'the conflicting path must be named so a human can merge it');
  });

  test('a commit to an UNRELATED path does not block the retry', () => {
    const plan = planHeldCommitRetry({
      heldPaths: HELD,
      pathsCommittedSinceBase: ['README.md', 'api/other.js'],
      dirtyPaths: HELD,
    });
    assert.equal(plan.retry, true, 'only overlap with a held path matters');
  });

  test('one moved path out of several blocks the whole retry', () => {
    // Committing the safe subset would split one run's work across two commits and
    // leave the row half-landed. All or nothing.
    const plan = planHeldCommitRetry({
      heldPaths: ['www/app.js', 'www/index.html'],
      pathsCommittedSinceBase: ['www/index.html'],
      dirtyPaths: ['www/app.js', 'www/index.html'],
    });
    assert.equal(plan.retry, false);
    assert.equal(plan.reason, HELD_RETRY_REASONS.BASELINE_MOVED);
  });
});

describe('fail closed while anything is live', () => {
  test('a live owner blocks even with an intact baseline', () => {
    const plan = planHeldCommitRetry({
      heldPaths: HELD, liveOwnedPaths: HELD, pathsCommittedSinceBase: [], dirtyPaths: HELD,
    });
    assert.equal(plan.retry, false);
    assert.equal(plan.reason, HELD_RETRY_REASONS.STILL_HELD);
  });

  test('liveness is checked before the baseline — a live writer is the stronger signal', () => {
    const plan = planHeldCommitRetry({
      heldPaths: HELD, liveOwnedPaths: HELD, pathsCommittedSinceBase: HELD, dirtyPaths: HELD,
    });
    assert.equal(plan.reason, HELD_RETRY_REASONS.STILL_HELD);
  });
});

describe('nothing to do', () => {
  test('the work already landed by another route', () => {
    const plan = planHeldCommitRetry({ heldPaths: HELD, dirtyPaths: [] });
    assert.equal(plan.retry, false);
    assert.equal(plan.reason, HELD_RETRY_REASONS.NOTHING_TO_COMMIT);
  });

  test('no held paths recorded', () => {
    assert.equal(planHeldCommitRetry({}).reason, HELD_RETRY_REASONS.NO_HELD_PATHS);
    assert.equal(planHeldCommitRetry({ heldPaths: [] }).retry, false);
  });

  test('guard path objects and backslashes are normalized', () => {
    const plan = planHeldCommitRetry({
      heldPaths: [{ path: 'www\\app.js' }],
      dirtyPaths: ['www/app.js'],
    });
    assert.equal(plan.retry, true, 'a Windows-style path must match its POSIX form');
  });
});

describe('performing the commit', () => {
  function harness(responses = {}) {
    const calls = [];
    const io = {
      git: (args) => {
        calls.push(args);
        const key = args[0];
        if (key in responses) return responses[key];
        if (key === 'diff') return { ok: true, stdout: 'www/app.js\n' };
        if (key === 'rev-parse') return { ok: true, stdout: 'abc1234def\n' };
        return { ok: true, stdout: '' };
      },
    };
    return { calls, io };
  }
  const plan = planHeldCommitRetry({ heldPaths: HELD, dirtyPaths: HELD });

  test('legacy retry returns an explicit operator action without touching Git', () => {
    const { calls, io } = harness();
    const result = completeHeldCommit({ plan, promptNumber: '1035', description: 'Booking dates', io });
    assert.equal(result.committed, false);
    assert.equal(result.reason, 'legacy-index-write-disabled');
    assert.deepEqual(result.operatorAction.paths, ['www/app.js']);
    assert.match(result.operatorAction.command, /^git add -- www\/app\.js && git commit -m /);
    assert.match(result.operatorAction.command, /#1035/);
    assert.equal(calls.length, 0);
  });

  test('legacy retry ignores old staging response hooks because it runs no Git', () => {
    const { calls, io } = harness();
    const result = completeHeldCommit({ plan, promptNumber: '1035', io });
    assert.equal(result.committed, false);
    assert.equal(calls.length, 0);
  });

  test('a refused plan performs no git at all', () => {
    const { calls, io } = harness();
    const blocked = planHeldCommitRetry({ heldPaths: HELD, liveOwnedPaths: HELD, dirtyPaths: HELD });
    const result = completeHeldCommit({ plan: blocked, promptNumber: '1035', io });
    assert.equal(result.committed, false);
    assert.equal(calls.length, 0, 'a refused plan must not touch the repository');
  });
});
