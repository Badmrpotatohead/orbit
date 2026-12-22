// #5962 defect 1/2/4 — the commit guard's 60s deadline, the Git-lock contention wait, and
// the operator copy that must not promise a retry Orbit never schedules.
//
// Row 205 (#5955) was a two-file source commit. Its guard validation is trivial, yet it
// spent the whole 60s blocked on the busy shared tree and then reported
// GUARD_DEADLINE_EXCEEDED as though the validator were slow. The guard now recognises Git
// lock contention and waits it out (bounded), crediting the wait back to the deadline
// instead of racing it — so a healthy small commit is not failed for a deadline it spent
// queued rather than validating.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  isGitLockContention,
  planGuardLockWait,
  protectedGuardMessage,
  GUARD_DEADLINE_CODE,
  GUARD_LOCK_CONTENTION_CODE,
  GUARD_LOCK_WAIT_MS,
} from '../src/protected-run.js';

describe('#5962 — Git lock-contention detection', () => {
  for (const contention of [
    "fatal: Unable to create '/repo/.git/index.lock': File exists.",
    'Another git process seems to be running in this repository, e.g.',
    'error: cannot lock ref \'refs/heads/master\'',
    'fatal: could not lock config file .git/config: File exists',
    "Unable to create '/repo/.git/worktrees/w/index.lock': File exists",
  ]) {
    test(`contention: ${JSON.stringify(contention.slice(0, 40))}`, () => {
      assert.equal(isGitLockContention(contention), true);
    });
  }

  for (const other of [
    'fatal: not a git repository',
    'error: pathspec did not match any files',
    '',
    'nothing to commit, working tree clean',
  ]) {
    test(`not contention: ${JSON.stringify(other.slice(0, 40))}`, () => {
      assert.equal(isGitLockContention(other), false);
    });
  }
});

describe('#5962 — contention wait is bounded and credited', () => {
  test('backs off exponentially until the contention budget is exhausted', () => {
    const cap = 1_000;
    let spent = 0;
    const waits = [];
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const plan = planGuardLockWait({ attempt, contentionSpentMs: spent, contentionBudgetMs: cap });
      if (plan.exhausted) break;
      waits.push(plan.wait);
      spent = plan.nextSpentMs;
    }
    // 200 + 400 = 600 <= 1000; +800 would be 1400 > 1000 → stop after two waits.
    assert.deepEqual(waits, [200, 400]);
    assert.ok(spent <= cap);
    const exhausted = planGuardLockWait({ attempt: 2, contentionSpentMs: spent, contentionBudgetMs: cap });
    assert.equal(exhausted.exhausted, true);
    assert.equal(exhausted.wait, 0);
  });

  test('a generous budget waits many rounds without exhausting', () => {
    const plan = planGuardLockWait({ attempt: 0, contentionSpentMs: 0, contentionBudgetMs: GUARD_LOCK_WAIT_MS });
    assert.equal(plan.exhausted, false);
    assert.equal(plan.wait, 200);
  });
});

describe('#5962 — operator copy names the deadline and never promises an unscheduled retry', () => {
  test('the guard-deadline message names the 60s deadline and the preserved work', () => {
    const msg = protectedGuardMessage(GUARD_DEADLINE_CODE);
    assert.match(msg, /60-second|60s/i);
    assert.match(msg, /preserved/i);
    // The promise that never fired.
    assert.doesNotMatch(msg, /will retry/i);
  });

  test('the contention message names the wait and the preserved work, no false retry', () => {
    const msg = protectedGuardMessage(GUARD_LOCK_CONTENTION_CODE);
    assert.match(msg, /preserved/i);
    assert.match(msg, /shared/i);
    assert.doesNotMatch(msg, /will retry/i);
  });
});
