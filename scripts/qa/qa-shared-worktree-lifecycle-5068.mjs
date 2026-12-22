import assert from 'node:assert/strict';
import { execFileSync } from '../../src/managed-child-process.js';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyCleanWorktreeUserResolution,
  inheritCleanWorktreeResolution,
  resolveCleanWorktreeBeforeExecution,
  verifyGitRepositoryClean,
} from '../../src/clean-worktree-execution-gate.js';

const root = mkdtempSync(join(tmpdir(), 'orbit-shared-worktree-5068-'));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = (name, value) => writeFileSync(join(root, name), value);

try {
  git('init');
  git('config', 'core.hooksPath', '.git/hooks');
  git('config', 'user.email', 'qa@orbit.local');
  git('config', 'user.name', 'Orbit QA');
  write('target.txt', 'alpha\nbeta\ngamma\n');
  write('unrelated.txt', 'owner baseline\n');
  git('add', '--', 'target.txt', 'unrelated.txt');
  git('commit', '--no-verify', '-m', 'baseline');

  // Simulated concurrent rows create tracked, untracked, and target changes.
  await Promise.all([
    Promise.resolve().then(() => write('unrelated.txt', 'owner existing work\n')),
    Promise.resolve().then(() => write('scratch.txt', 'indexer scratch\n')),
    Promise.resolve().then(() => write('target.txt', 'alpha\nbeta\ngamma\ntask-owned delta\n')),
  ]);
  const before = verifyGitRepositoryClean(root);
  assert.equal(before.clean, false);
  assert.match(before.porcelain, /unrelated\.txt/);
  assert.match(before.porcelain, /scratch\.txt/);

  let persisted;
  const queueRow = { id: 1, content: 'Update target.txt and preserve unrelated work.', metadata: {}, created_at: new Date().toISOString() };
  const ready = await resolveCleanWorktreeBeforeExecution(queueRow, {
    projectRoot: root,
    persistMetadata: (_row, metadata) => { persisted = metadata; },
  });
  assert.equal(ready.outcome, 'READY_SHARED_WORKTREE');

  // Safe partial staging includes only task ownership; broad staging is detected.
  git('add', '--', 'target.txt');
  assert.equal(git('diff', '--cached', '--name-only').trim(), 'target.txt');
  git('add', '-A');
  const swept = git('diff', '--cached', '--name-only').trim().split(/\r?\n/);
  assert.ok(swept.includes('unrelated.txt') && swept.includes('scratch.txt'));
  git('reset', '--', 'unrelated.txt', 'scratch.txt');
  assert.equal(git('diff', '--cached', '--name-only').trim(), 'target.txt');
  git('commit', '--no-verify', '-m', 'task-owned change');
  assert.equal(readFileSync(join(root, 'unrelated.txt'), 'utf8'), 'owner existing work\n');
  assert.equal(readFileSync(join(root, 'scratch.txt'), 'utf8'), 'indexer scratch\n');

  // Block, explicitly resolve, serialize as a restart, then inherit to both
  // same-provider and cross-provider fallback rows without reinterpretation.
  const blockedRow = { id: 2, content: 'Require a clean repository because for safety.', metadata: {}, created_at: new Date().toISOString() };
  let blockedMetadata;
  const blocked = await resolveCleanWorktreeBeforeExecution(blockedRow, {
    projectRoot: root,
    persistMetadata: (_row, metadata) => { blockedMetadata = metadata; },
  });
  assert.equal(blocked.outcome, 'BLOCKED_NEEDS_USER_RESOLUTION');
  const approved = applyCleanWorktreeUserResolution({ ...blockedRow, metadata: blockedMetadata }, 'run-shared-worktree', { resolvedBy: 'qa-user' });
  assert.equal(approved.ok, true);
  const restartedMetadata = JSON.parse(JSON.stringify(approved.metadata));
  for (const provider of ['same-provider', 'cross-provider']) {
    const fallbackMetadata = inheritCleanWorktreeResolution(restartedMetadata, { fallbackProvider: provider });
    const fallback = await resolveCleanWorktreeBeforeExecution({ ...blockedRow, id: provider, metadata: fallbackMetadata }, { projectRoot: root });
    assert.equal(fallback.outcome, 'READY_SHARED_WORKTREE');
    assert.equal(fallback.resolution.inherited, true);
  }

  // A clean-tree task blocks and does not stash/reset/delete existing files.
  const cleanRequired = await resolveCleanWorktreeBeforeExecution({
    id: 3,
    content: 'Require a clean repository because release packaging compares the entire repository against the known baseline, so unrelated changes invalidate the comparison.',
    metadata: {}, created_at: new Date().toISOString(),
  }, { projectRoot: root });
  assert.equal(cleanRequired.outcome, 'BLOCKED_REPOSITORY_NOT_CLEAN');
  assert.equal(readFileSync(join(root, 'unrelated.txt'), 'utf8'), 'owner existing work\n');
  assert.equal(readFileSync(join(root, 'scratch.txt'), 'utf8'), 'indexer scratch\n');

  // Same-hunk conflict is represented deterministically by a patch that no
  // longer applies; the script does not use sleeps or race-sensitive polling.
  write('target.txt', readFileSync(join(root, 'target.txt'), 'utf8').replace('alpha', 'owner changed alpha'));
  const patch = 'diff --git a/target.txt b/target.txt\n--- a/target.txt\n+++ b/target.txt\n@@ -1,3 +1,3 @@\n-alpha\n+conflicting alpha\n beta\n gamma\n';
  write('same-hunk.patch', patch);
  let conflictDetected = false;
  try { git('apply', '--check', 'same-hunk.patch'); } catch { conflictDetected = true; }
  assert.equal(conflictDetected, true);

  console.log(JSON.stringify({ ok: true, qa: 'shared-worktree-lifecycle-5068', deterministic: true }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
