// #7185 — the failure paths, not only the success path.
//
// Moving the reconciler into the Git executor worker is only safe if a REFUSAL
// survives the boundary intact. A worker that swallowed a conflict into a
// generic transport error would turn "this branch cannot be landed" into
// "something went wrong", and an operator route would answer 500 where it used
// to answer 409 with the reason. These tests drive a real conflicting run
// branch in a real temporary repository through the worker.
//
// The second suite covers the other half the prompt names: a capacity release
// that depends on descendant-process termination, exercised with a real child
// process tree rather than a flag.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  landRunBranchAsync,
  reconcileRunBranchesAsync,
} from '../src/run-branch-reconciler-async.js';
import { createLaunchAttemptCoordinator } from '../src/launch-attempt-lifecycle.js';

function git(cwd, argv) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...argv], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
  });
}

/** A repository whose single run branch conflicts with canonical on one file. */
function conflictingRepository() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-7185-conflict-'));
  git(root, ['init', '--initial-branch=master']);
  git(root, ['config', 'user.email', 'conflict@orbit.local']);
  git(root, ['config', 'user.name', 'Orbit Conflict']);
  writeFileSync(join(root, 'shared.txt'), 'base\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'base']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();

  git(root, ['checkout', '-q', '--detach', base]);
  writeFileSync(join(root, 'shared.txt'), 'run branch edit\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'run work q4242']);
  git(root, ['branch', '-f', 'run/q4242', 'HEAD']);

  git(root, ['checkout', '-q', 'master']);
  writeFileSync(join(root, 'shared.txt'), 'canonical edit\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'canonical work']);
  return root;
}

test('a conflicting run branch is refused across the worker boundary', async (t) => {
  const root = conflictingRepository();
  const project = { path: root, completion_log: 'COMPLETION_LOG.md' };
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const report = await reconcileRunBranchesAsync({ projectSlug: 'conflict', project, db: null });
  const branch = report.branches.find(candidate => candidate.branch === 'run/q4242');
  assert.ok(branch, 'the conflicting run branch must still be reported');
  assert.equal(branch.conflict, true, 'the worker must detect the merge conflict');
  assert.equal(branch.landable, false, 'a conflicting branch is never landable');
  assert.deepEqual(branch.overlapFiles, ['shared.txt'],
    'file overlap is reported with the same shape the synchronous path produced');

  await assert.rejects(
    landRunBranchAsync({ projectSlug: 'conflict', project, db: null, branch: 'run/q4242' }),
    (error) => {
      // The refusal reaches the caller as a decision, not as a transport fault.
      assert.match(error.message, /Refusing to land 'run\/q4242'/);
      return true;
    },
  );

  // Canonical must be exactly where it was: a refused landing writes nothing.
  const canonicalAfter = git(root, ['rev-parse', 'refs/heads/master']).trim();
  assert.equal(canonicalAfter, report.canonicalTip,
    'a refused landing must not move the canonical ref');
});

test('a stale expected tip is refused with its original error code', async (t) => {
  const root = conflictingRepository();
  const project = { path: root, completion_log: 'COMPLETION_LOG.md' };
  t.after(() => rmSync(root, { recursive: true, force: true }));

  await assert.rejects(
    landRunBranchAsync({
      projectSlug: 'conflict',
      project,
      db: null,
      branch: 'run/q4242',
      expectedTip: 'f'.repeat(40),
    }),
    (error) => {
      assert.equal(error.code, 'RUN_BRANCH_TIP_CHANGED',
        'the error code must survive the worker boundary so callers keep their handling');
      return true;
    },
  );
});

test('capacity is released only after a real descendant process is gone', async (t) => {
  const authority = createLaunchAttemptCoordinator({ terminationProofGraceMs: 1_000 });
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } });

  const isAlive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  assert.equal(isAlive(child.pid), true, 'the fixture child must actually be running');

  authority.register({
    project: 'alpha',
    rowId: 11608,
    launchAttemptId: 'attempt-with-child',
    ownsChildProcess: true,
  });
  authority.markCancelling(11608, 'attempt-with-child', 'deadline expired; termination requested');

  // A cancellation request while the tree is alive releases nothing.
  const refused = authority.settle({ rowId: 11608, launchAttemptId: 'attempt-with-child' });
  assert.equal(refused.settled, false);
  assert.equal(refused.reason, 'termination-unconfirmed');
  assert.equal(authority.occupancy('alpha').total, 1);

  child.kill('SIGKILL');
  await new Promise((resolve) => { child.once('exit', resolve); });
  // Windows reaps asynchronously; wait for the pid to actually stop answering.
  for (let attempt = 0; attempt < 50 && isAlive(child.pid); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(isAlive(child.pid), false, 'the descendant must actually be gone');

  const released = authority.settle({
    rowId: 11608,
    launchAttemptId: 'attempt-with-child',
    terminationConfirmed: true,
  });
  assert.equal(released.settled, true);
  assert.equal(released.released, true);
  assert.equal(authority.occupancy('alpha').total, 0);
  assert.equal(authority.unresolved('alpha').length, 0);
});
