import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git } from './helpers/git.mjs';
import { assignedBranchForRun, linkedWorktreeGitPaths, prepareLinkedWorktreeGitPolicy, resolveLinkedWorktreeGitBoundary } from '../src/linked-worktree-git-boundary.js';
import { recordedCoordinatorSubtaskBranch } from '../src/coordinator-subtask-settlement.js';

function worktreeOn(t, branch) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-assigned-branch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const worktree = join(root, 'sandbox');
  mkdirSync(repo);
  git(repo, ['init', '-q']);
  writeFileSync(join(repo, 'owned.txt'), 'base\n');
  git(repo, ['add', '--', 'owned.txt']);
  git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  git(repo, ['worktree', 'add', '-q', '-b', branch, worktree, 'HEAD']);
  return { repo, worktree };
}

function boundaryFor(f, { queueRowId, expectedBranchName }) {
  return resolveLinkedWorktreeGitBoundary({
    worktreePath: f.worktree,
    repositoryRoot: f.repo,
    queueRowId,
    expectedBranchName,
  });
}

test('assignedBranchForRun reads the provisioner record and never a worktree HEAD', () => {
  assert.equal(assignedBranchForRun({
    executionBranch: 'orbit/agy/q13123-8442abcd',
    coordinatorBranch: 'coord-63-sub-9',
    queueRowId: 13123,
  }), 'orbit/agy/q13123-8442abcd');
  assert.equal(assignedBranchForRun({
    executionBranch: 'refs/heads/orbit/agy/q13118-8441abcd',
    queueRowId: 13118,
  }), 'orbit/agy/q13118-8441abcd');
  assert.equal(assignedBranchForRun({
    coordinatorBranch: 'coord-63-sub-9',
    queueRowId: 63,
  }), 'coord-63-sub-9');
  assert.equal(assignedBranchForRun({ queueRowId: 1200 }), 'run/q1200');
  assert.equal(assignedBranchForRun({ executionBranch: '  ', queueRowId: 1200 }), 'run/q1200');
  assert.equal(recordedCoordinatorSubtaskBranch({ coordinator_id: 66 }, { id: 259 }), 'coord-66-sub-259');
  assert.equal(recordedCoordinatorSubtaskBranch({ coordinator_id: 66 }, null), null);
});

test('an antigravity sandbox passes only on the branch Orbit assigned', t => {
  const assigned = 'orbit/agy/q13123-8442abcd';
  const f = worktreeOn(t, assigned);
  const recorded = assignedBranchForRun({ executionBranch: assigned, queueRowId: 13123 });
  const accepted = boundaryFor(f, { queueRowId: 13123, expectedBranchName: recorded });
  assert.equal(accepted.ok, true, accepted.reason);
  assert.equal(accepted.branch, `refs/heads/${assigned}`);
  assert.equal(accepted.assignedBranch, `refs/heads/${assigned}`);
  const paths = linkedWorktreeGitPaths(accepted);
  assert.ok(paths.write.some(path => path.includes(join('orbit', 'agy', 'q13123-8442abcd'))));
  const policy = prepareLinkedWorktreeGitPolicy({ boundary: accepted, runner: 'codex', queueRowId: 13123 });
  assert.equal(policy.runner, 'codex');
  const unnamed = boundaryFor(f, { queueRowId: 13123, expectedBranchName: null });
  assert.equal(unnamed.ok, false);
  assert.equal(unnamed.reason, 'linked-worktree-run-branch-does-not-match-assignment');

  git(f.worktree, ['checkout', '-q', '-b', 'run/q13123']);
  const moved = boundaryFor(f, { queueRowId: 13123, expectedBranchName: recorded });
  assert.equal(moved.ok, false);
  assert.equal(moved.reason, 'linked-worktree-run-branch-does-not-match-assignment');

  const other = worktreeOn(t, 'orbit/agy/q13123-other');
  const mismatched = boundaryFor(other, { queueRowId: 13123, expectedBranchName: recorded });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.reason, 'linked-worktree-run-branch-does-not-match-assignment');
});

test('q13118 antigravity branch is not demanded to be run/q13118', t => {
  const assigned = 'orbit/agy/q13118-8441abcd';
  const f = worktreeOn(t, assigned);
  const recorded = assignedBranchForRun({ executionBranch: assigned, queueRowId: 13118 });
  const accepted = boundaryFor(f, { queueRowId: 13118, expectedBranchName: recorded });
  assert.equal(accepted.ok, true, accepted.reason);
  assert.equal(boundaryFor(f, { queueRowId: 13118 }).ok, false);
});

test('coordinator subtask and ordinary run/q branches still match only their assignment', t => {
  const coordinator = worktreeOn(t, 'coord-63-sub-9');
  const coordinatorName = recordedCoordinatorSubtaskBranch({ coordinator_id: 63 }, { id: 9 });
  const accepted = boundaryFor(coordinator, {
    queueRowId: 900,
    expectedBranchName: assignedBranchForRun({ coordinatorBranch: coordinatorName, queueRowId: 900 }),
  });
  assert.equal(accepted.ok, true, accepted.reason);
  assert.equal(accepted.branch, 'refs/heads/coord-63-sub-9');
  assert.doesNotThrow(() => prepareLinkedWorktreeGitPolicy({ boundary: accepted, runner: 'codex', queueRowId: 900 }));
  assert.equal(boundaryFor(coordinator, { queueRowId: 900, expectedBranchName: 'coord-63-sub-10' }).ok, false);
  assert.equal(boundaryFor(coordinator, { queueRowId: 900, expectedBranchName: 'run/q900' }).reason, 'linked-worktree-run-branch-does-not-match-assignment');

  const run = worktreeOn(t, 'run/q1200');
  const ordinary = boundaryFor(run, { queueRowId: 1200, expectedBranchName: assignedBranchForRun({ queueRowId: 1200 }) });
  assert.equal(ordinary.ok, true, ordinary.reason);
  assert.equal(ordinary.branch, 'refs/heads/run/q1200');
  assert.equal(boundaryFor(run, { queueRowId: 1201 }).ok, false);
  assert.throws(() => prepareLinkedWorktreeGitPolicy({ boundary: ordinary, runner: 'codex', queueRowId: 1201 }), /assigned run branch/);
});

test('omitting the recorded branch does not accept whatever HEAD the sandbox is on', t => {
  const f = worktreeOn(t, 'unassigned-topic');
  assert.equal(boundaryFor(f, { queueRowId: 13123, expectedBranchName: '../master' }).reason, 'linked-worktree-assigned-branch-name-not-recognized');
  assert.equal(boundaryFor(f, { queueRowId: 13123, expectedBranchName: 'unassigned-topic' }).ok, true);
  assert.equal(boundaryFor(f, { queueRowId: 13123 }).reason, 'linked-worktree-run-branch-does-not-match-assignment');
  const spawn = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const boundary = readFileSync(new URL('../src/linked-worktree-git-boundary.js', import.meta.url), 'utf8');
  assert.match(spawn, /expectedBranchName: assignedBranchForRun\(/);
  assert.doesNotMatch(spawn, /coord-\$\{Number\(row\.coordinator_id\)\}-sub-/);
  assert.doesNotMatch(boundary, /ASSIGNED_BRANCH_RE/);
  assert.doesNotMatch(boundary, /coord-\\d\+-sub-\\d\+/);
});
