// q11147 (canary-a #61, parity round 4, 2026-08-29): an aborted launch left its
// own child running, and that child made the row unrunnable forever.
//
// spawnClaudeCode's catch block has two branches for a crash before process
// registration. The ordinary-crash branch reaps the orphan:
//
//     await _failUnregisteredLaunchClaim(...)
//     killSpawnOrphan(activeCodeProcesses.get(claim.sessionId), { label: where })
//
// The LaunchStageTimeoutError branch does not. It settles the claim and cleans
// up antigravity, and never touches the child the abandoned launch spawned.
//
// Live consequence: a 180s deadline fired during worktree provisioning; the
// Codex child kept running with its CWD inside `.worktrees/run-q11147`, so the
// worktree could not be removed, so every retry hit
// `disowned-orphan-not-removable`. One timeout, and the prompt could never run.
//
// The reap must be conditional on the claim actually being RELEASED. A timeout
// that raced a real registration leaves a live, legitimate owner, and killing
// that would destroy a running agent — strictly worse than the leak.
import test from 'node:test';
import assert from 'node:assert/strict';

import { killSpawnOrphan, reapDecision } from '../src/spawn-failure-guards.js';

test('an ordinary pre-registration crash reaps its orphan, as it always has', () => {
  assert.equal(reapDecision({ isTimeout: false, claimReleased: false }).reap, true);
});

test('a launch TIMEOUT whose claim was released must reap the child it spawned', () => {
  const decision = reapDecision({ isTimeout: true, claimReleased: true });
  assert.equal(
    decision.reap,
    true,
    'the timeout branch abandoned its child — this is the q11147 undeletable worktree',
  );
  assert.equal(decision.reason, 'timeout-claim-released');
});

test('a launch timeout that raced a real registration must NOT kill the live owner', () => {
  const decision = reapDecision({ isTimeout: true, claimReleased: false });
  assert.equal(decision.reap, false, 'killing a legitimately registered agent is worse than the leak');
});

test('killSpawnOrphan signals a live child and reports it', () => {
  const signalled = [];
  const ok = killSpawnOrphan({ pid: 4242 }, {
    label: 'q11147 fixture',
    probe: () => true,
    kill: (pid, signal) => { signalled.push([pid, signal]); },
    logger: () => {},
  });
  assert.equal(ok, true);
  assert.deepEqual(signalled, [[4242, 'SIGTERM']]);
});

test('killSpawnOrphan is a no-op for an already-dead child and for a missing pid', () => {
  const dead = killSpawnOrphan({ pid: 4242 }, {
    label: 'q11147 fixture',
    probe: () => { const e = new Error('gone'); e.code = 'ESRCH'; throw e; },
    kill: () => { throw new Error('must not signal a dead process'); },
    logger: () => {},
  });
  assert.equal(dead, false);

  for (const orphan of [null, undefined, {}, { pid: 0 }, { pid: -1 }]) {
    assert.equal(
      killSpawnOrphan(orphan, { probe: () => true, kill: () => { throw new Error('must not signal'); }, logger: () => {} }),
      false,
      `killSpawnOrphan must ignore ${JSON.stringify(orphan)}`,
    );
  }
});
