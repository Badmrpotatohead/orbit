import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { reconcileCanonicalWorkspace } from '../src/canonical-worktree-sync.js';
import { runGitInWorker } from '../src/git-executor.js';

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

// A canonical checkout on master at `previous`, with `target` (one commit
// adding `incoming`) already on the ref's history but not checked out.
function fixture(t, incoming = 'incoming.txt') {
  const root = mkdtempSync(join(tmpdir(), 'orbit-8153-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-q', '-b', 'master']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'Test']);
  git(root, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, 'tracked.txt'), 'base\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'base']);
  const previous = git(root, ['rev-parse', 'HEAD']);
  mkdirSync(join(root, incoming, '..'), { recursive: true });
  writeFileSync(join(root, incoming), 'published\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'publish']);
  const target = git(root, ['rev-parse', 'HEAD']);
  git(root, ['reset', '-q', '--hard', previous]);
  const reconcile = () => reconcileCanonicalWorkspace({
    projectRoot: root,
    projectConfig: { gitPublish: { branch: 'master' } },
    previousTip: previous,
    newTip: target,
    runGit: runGitInWorker,
  });
  return { root, previous, target, reconcile };
}

test('#8153 untracked files that do not overlap incoming paths do not block the fast-forward', async t => {
  const f = fixture(t);
  mkdirSync(join(f.root, 'design refs'), { recursive: true });
  writeFileSync(join(f.root, 'design refs', 'ORBIT DESIGN.zip'), 'operator bytes\n');
  writeFileSync(join(f.root, 'notes.md'), 'operator notes\n');

  const result = await f.reconcile();

  assert.equal(result.lastReconciliationAction, 'fast-forwarded', JSON.stringify(result));
  assert.equal(git(f.root, ['rev-parse', 'HEAD']), f.target);
  assert.deepEqual(result.syncedPaths, ['incoming.txt']);
  assert.equal(readFileSync(join(f.root, 'design refs', 'ORBIT DESIGN.zip'), 'utf8'), 'operator bytes\n');
  assert.equal(readFileSync(join(f.root, 'notes.md'), 'utf8'), 'operator notes\n');
});

test('#8153 an untracked file at an incoming path still blocks and is preserved', async t => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'incoming.txt'), 'operator copy\n');

  const result = await f.reconcile();

  assert.equal(result.lastReconciliationAction, 'blocked-dirty');
  assert.equal(result.preservationReason, 'dirty-behind');
  assert.equal(git(f.root, ['rev-parse', 'HEAD']), f.previous);
  assert.equal(readFileSync(join(f.root, 'incoming.txt'), 'utf8'), 'operator copy\n');
});

test('#8153 an untracked file inside an incoming directory path blocks, compared case-insensitively', async t => {
  const f = fixture(t, 'Docs/guide.md');
  mkdirSync(join(f.root, 'docs'), { recursive: true });
  writeFileSync(join(f.root, 'docs', 'guide.md'), 'operator guide\n');

  const result = await f.reconcile();

  assert.equal(result.lastReconciliationAction, 'blocked-dirty');
  assert.equal(git(f.root, ['rev-parse', 'HEAD']), f.previous);
});

// #8235: an unstaged tracked edit that does not overlap now fast-forwards
// (canonical-sync-tracked-overlap-8235); staged changes still block.
test('#8153 staged edits still block even when the untracked files do not overlap', async t => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'notes.md'), 'operator notes\n');
  writeFileSync(join(f.root, 'tracked.txt'), 'operator edit\n');
  git(f.root, ['add', 'tracked.txt']);

  const result = await f.reconcile();

  assert.equal(result.lastReconciliationAction, 'blocked-dirty');
  assert.equal(git(f.root, ['rev-parse', 'HEAD']), f.previous);
  assert.equal(readFileSync(join(f.root, 'tracked.txt'), 'utf8'), 'operator edit\n');
});
