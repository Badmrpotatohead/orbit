// Baseline worktree sweep policy.
//
// The performance gate creates a throwaway worktree per baseline run and removes it in
// a `finally`. That only runs if the process lives to run it, and this gate is routinely
// killed mid-run, so trees leaked silently until 28 had accumulated — each a full
// checkout of the repository.
//
// `git worktree prune` could never have cleaned them: prune only clears registrations
// whose DIRECTORY is already gone, and every leaked directory was still on disk. So the
// sweep deletes directories, and these are the rules that keep that safe. They are
// asserted directly here rather than inferred from a sweep's side effects, because a
// mistake in this policy removes somebody's live worktree.

import test from 'node:test';
import assert from 'node:assert/strict';

import { baselineSweepDecision } from '../scripts/performance-hotpath-gate.mjs';

const HOUR = 60 * 60 * 1000;
const GRACE = 30 * 60 * 1000;

test('a leaked, unlocked, old baseline is removed', () => {
  const decision = baselineSweepDecision({ locked: false, ageMs: 2 * HOUR, graceMs: GRACE });
  assert.equal(decision.action, 'remove');
  assert.equal(decision.reason, 'leaked-baseline');
});

test('a recent tree is never touched, however it is locked', () => {
  // Age is the only concurrency signal available: a baseline tree carries no owner pid.
  // A gate running right now must not be reaped out from under itself.
  for (const locked of [false, true]) {
    const decision = baselineSweepDecision({ locked, lockReason: 'initializing', ageMs: 60_000, graceMs: GRACE });
    assert.equal(decision.action, 'skip', `locked=${locked}`);
    assert.equal(decision.reason, 'too-recent');
  }
});

test('a genuinely locked tree is left alone no matter how old it is', () => {
  // A lock is somebody claiming the tree. Removing it is how a path gets stranded in a
  // split state that no later sweep can recover.
  for (const lockReason of ['run in progress', 'held by orbit', 'dependency pool', '']) {
    const decision = baselineSweepDecision({ locked: true, lockReason, ageMs: 48 * HOUR, graceMs: GRACE });
    assert.equal(decision.action, 'skip', `lockReason=${JSON.stringify(lockReason)}`);
    assert.equal(decision.reason, 'locked');
  }
});

test('a stale "initializing" lock is a leak signature, not a claim', () => {
  // `git worktree add` holds this lock while setting the tree up. Still holding it hours
  // later means the creating process died mid-setup. Two such trees were found aged 2
  // and 18 hours; because the sweep honours locks, they would otherwise have been
  // unreclaimable forever.
  const decision = baselineSweepDecision({ locked: true, lockReason: 'initializing', ageMs: 18 * HOUR, graceMs: GRACE });
  assert.equal(decision.action, 'unlock-then-remove');
  assert.equal(decision.reason, 'stale-initializing-lock');
});

test('the grace boundary is exclusive on the young side', () => {
  assert.equal(baselineSweepDecision({ ageMs: GRACE - 1, graceMs: GRACE }).action, 'skip');
  assert.equal(baselineSweepDecision({ ageMs: GRACE, graceMs: GRACE }).action, 'remove');
});

test('an unknown age is treated as old, not as young', () => {
  // statSync failing means the directory is missing or unreadable. Defaulting to "young"
  // would make an unreadable leak permanent, which is the failure being fixed.
  const decision = baselineSweepDecision({ graceMs: GRACE });
  assert.equal(decision.action, 'remove');
});

test('a zero grace period sweeps everything unlocked, for the standalone cleanup path', () => {
  // `--sweep-baselines` is run by a human who wants the leak gone now.
  assert.equal(baselineSweepDecision({ ageMs: 0, graceMs: 0 }).action, 'remove');
  assert.equal(baselineSweepDecision({ locked: true, lockReason: 'held', ageMs: 0, graceMs: 0 }).action, 'skip');
});
