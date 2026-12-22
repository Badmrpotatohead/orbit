// Regression: run integration misread the first ` M path` status record.
//
// `git status --porcelain` lists tracked changes first, so the first record is
// often ` M path`. proveOwnedRunHasNoRepositoryDelta and
// inspectIntegrationWorktree read status through defaultRunGit /
// defaultRunGitAsync, which trim stdout by default. The trim strips that
// record's leading space (its X column). An offset heuristic kept the path
// whole, but the staged/unstaged split read the trimmed record as staged: an
// explicit-none run whose only change was an unstaged edit failed closed as
// "staged-changes" instead of "dirty-worktree", naming the unstaged file as
// staged, and the integration hygiene evidence lost the record's X column.
// A staged rename was also classified by its source path, so renaming a
// completion log onto a real file hid that file as an ignored log change.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  inspectIntegrationWorktree,
  proveOwnedRunHasNoRepositoryDelta,
} from '../src/worktree-run-integration.js';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ORBIT_TEST_DISABLE_GIT_HOOKS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function write(root, path, content) {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), content);
}

function repoFixture(t) {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'integration-leading-space-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'core.autocrlf', 'false']);
  for (const path of ['COMPLETION_LOG.md', 'scripts/tts.mjs', 'staged.txt', 'z-old.txt']) write(root, path, `${path} base\n`);
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'seed']);
  return root;
}

// scripts/tts.mjs sorts first among the tracked changes, so status leads with
// its unstaged ` M` record: the only record shape a trim damages.
function assertLeadsWithUnstagedRecord(root) {
  assert.ok(
    git(root, ['status', '--porcelain=v1']).startsWith(' M scripts/tts.mjs\n'),
    'fixture must lead with an unstaged " M" record',
  );
}

function ownershipFor(root) {
  return {
    baselineCommit: git(root, ['rev-parse', 'HEAD']).trim(),
    canonicalRef: 'master',
    worktreePath: root,
  };
}

test('an unstaged-only run worktree is dirty, not staged, through the default git runner', async (t) => {
  const root = repoFixture(t);
  write(root, 'scripts/tts.mjs', 'unstaged edit\n');                        // " M"
  write(root, 'notes/untracked.md', 'untracked\n');                         // "??"
  assertLeadsWithUnstagedRecord(root);

  const proof = await proveOwnedRunHasNoRepositoryDelta({ projectRoot: root, ownership: ownershipFor(root) });

  assert.equal(proof.ok, false);
  assert.equal(proof.reason, 'dirty-worktree');
  assert.deepEqual(proof.unstaged, ['scripts/tts.mjs']);
  assert.deepEqual(proof.untracked, ['notes/untracked.md']);
  assert.equal(proof.staged, undefined);
  assert.deepEqual(proof.dirty, [' M scripts/tts.mjs', '?? notes/untracked.md']);
});

test('staged paths exclude a leading unstaged record and name a rename by its destination', async (t) => {
  const root = repoFixture(t);
  write(root, 'scripts/tts.mjs', 'unstaged edit\n');                        // " M"
  write(root, 'staged.txt', 'staged edit\n');
  git(root, ['add', '--', 'staged.txt']);                                   // "M "
  git(root, ['mv', '--', 'z-old.txt', 'z new.txt']);                        // "R "
  assertLeadsWithUnstagedRecord(root);

  const proof = await proveOwnedRunHasNoRepositoryDelta({ projectRoot: root, ownership: ownershipFor(root) });

  assert.equal(proof.reason, 'staged-changes');
  assert.deepEqual(proof.staged, ['staged.txt', 'z new.txt']);
  assert.deepEqual(proof.dirty, [' M scripts/tts.mjs', 'M  staged.txt', 'R  z-old.txt -> z new.txt']);
});

test('renaming a completion log onto a real file is not ignored as a log change', async (t) => {
  const root = repoFixture(t);
  git(root, ['mv', '--', 'COMPLETION_LOG.md', 'released-notes.md']);        // "R "

  const proof = await proveOwnedRunHasNoRepositoryDelta({ projectRoot: root, ownership: ownershipFor(root) });

  assert.equal(proof.ok, false);
  assert.equal(proof.reason, 'staged-changes');
  assert.deepEqual(proof.staged, ['released-notes.md']);
});

test('a completion-log-only change still proves no repository delta', async (t) => {
  const root = repoFixture(t);
  write(root, 'COMPLETION_LOG.md', 'appended entry\n');                     // " M" (ignored)

  const proof = await proveOwnedRunHasNoRepositoryDelta({ projectRoot: root, ownership: ownershipFor(root) });

  assert.equal(proof.ok, true);
  assert.equal(proof.reason, 'owned-run-equals-baseline');
});

test('integration worktree hygiene keeps the X column of a leading unstaged record', async (t) => {
  const root = repoFixture(t);
  write(root, 'scripts/tts.mjs', 'unstaged edit\n');                        // " M"
  write(root, 'COMPLETION_LOG.archive.md', 'archived entry\n');             // "??" (ignored)
  write(root, 'notes/untracked.md', 'untracked\n');                         // "??"
  assertLeadsWithUnstagedRecord(root);

  const observed = await inspectIntegrationWorktree({ integrationWorktree: root });

  // Hygiene keeps git's normal untracked mode, which names the new directory.
  assert.equal(observed.ok, false);
  assert.deepEqual(observed.dirty, [' M scripts/tts.mjs', '?? notes/']);
  assert.deepEqual(observed.ignored, ['COMPLETION_LOG.archive.md']);
  assert.deepEqual(observed.inProgress, []);
});
