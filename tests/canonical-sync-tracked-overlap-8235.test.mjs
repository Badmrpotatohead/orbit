import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { reconcileCanonicalWorkspace } from '../src/canonical-worktree-sync.js';
import { runGitInWorker } from '../src/git-executor.js';

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

// Mixed line endings, no trailing newline and a non-ASCII byte: anything that
// rewrote the file (checkout, autocrlf, stash/pop) would change these bytes.
const OPERATOR_BYTES = Buffer.from('operator edit\r\nsecond line\né no newline', 'utf8');

// A canonical checkout on master at `previous`. `target` is one commit that
// writes `incoming` (path -> contents) and is on the ref's history but not
// checked out. `notes.md` and `tracked.txt` are tracked at both tips.
function fixture(t, incoming = { 'incoming.txt': 'published\n' }) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-8235-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-q', '-b', 'master']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'Test']);
  git(root, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, 'tracked.txt'), 'base\n');
  writeFileSync(join(root, 'notes.md'), 'base notes\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'base']);
  const previous = git(root, ['rev-parse', 'HEAD']);
  for (const [path, contents] of Object.entries(incoming)) writeFileSync(join(root, path), contents);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'publish']);
  const target = git(root, ['rev-parse', 'HEAD']);
  git(root, ['reset', '-q', '--hard', previous]);
  const reconcile = (options = {}) => reconcileCanonicalWorkspace({
    projectRoot: root,
    projectConfig: { gitPublish: { branch: 'master' } },
    previousTip: previous,
    newTip: target,
    runGit: runGitInWorker,
    ...options,
  });
  return { root, previous, target, reconcile };
}

test('#8235 a tracked edit outside the incoming paths fast-forwards and keeps its bytes exactly', async t => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'notes.md'), OPERATOR_BYTES);
  writeFileSync(join(f.root, 'scratch.txt'), 'untracked operator file\n');

  const result = await f.reconcile();

  assert.equal(result.lastReconciliationAction, 'fast-forwarded', JSON.stringify(result));
  assert.equal(result.preservationReason, null);
  assert.equal(result.error, null);
  assert.equal(git(f.root, ['rev-parse', 'HEAD']), f.target);
  assert.deepEqual(result.syncedPaths, ['incoming.txt']);
  assert.ok(readFileSync(join(f.root, 'notes.md')).equals(OPERATOR_BYTES), 'tracked edit must survive byte-for-byte');
  assert.equal(readFileSync(join(f.root, 'scratch.txt'), 'utf8'), 'untracked operator file\n');
  assert.equal(readFileSync(join(f.root, 'incoming.txt'), 'utf8'), 'published\n');
  // The edit is still an unstaged working-tree change, not committed or staged.
  assert.equal(git(f.root, ['diff', '--cached', '--name-only']), '');
  assert.equal(git(f.root, ['diff', '--name-only']), 'notes.md');
  // The paths left alone are reported so the UI can still mention them.
  assert.deepEqual(result.dirtyPaths, ['notes.md', 'scratch.txt']);
  assert.deepEqual(result.skippedPaths, ['notes.md', 'scratch.txt']);
});

test('#8235 a tracked edit to an incoming path still blocks and keeps its bytes', async t => {
  const f = fixture(t, { 'tracked.txt': 'published edit\n' });
  writeFileSync(join(f.root, 'tracked.txt'), OPERATOR_BYTES);

  const result = await f.reconcile();

  assert.equal(result.lastReconciliationAction, 'blocked-dirty');
  assert.equal(result.preservationReason, 'dirty-behind');
  assert.deepEqual(result.dirtyPaths, ['tracked.txt']);
  assert.match(result.error, /dirty.*tracked\.txt/);
  assert.equal(git(f.root, ['rev-parse', 'HEAD']), f.previous);
  assert.ok(readFileSync(join(f.root, 'tracked.txt')).equals(OPERATOR_BYTES));
});

test('#8235 an overlap is found when only one of several dirty paths is incoming', async t => {
  const f = fixture(t, { 'tracked.txt': 'published edit\n', 'incoming.txt': 'published\n' });
  writeFileSync(join(f.root, 'notes.md'), 'unrelated operator edit\n');
  writeFileSync(join(f.root, 'tracked.txt'), 'overlapping operator edit\n');

  const result = await f.reconcile();

  assert.equal(result.lastReconciliationAction, 'blocked-dirty');
  assert.equal(git(f.root, ['rev-parse', 'HEAD']), f.previous);
  assert.equal(readFileSync(join(f.root, 'notes.md'), 'utf8'), 'unrelated operator edit\n');
  assert.equal(readFileSync(join(f.root, 'tracked.txt'), 'utf8'), 'overlapping operator edit\n');
});

test('#8235 a failed incoming diff still blocks a non-overlapping tracked edit', async t => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'notes.md'), OPERATOR_BYTES);
  const failingDiff = (cwd, args, options) => (args[0] === 'diff' && args.includes('--name-only')
    ? Promise.resolve({ status: 128, stdout: '', stderr: 'fatal: simulated diff failure' })
    : runGitInWorker(cwd, args, options));

  const result = await f.reconcile({ runGit: failingDiff });

  assert.equal(result.lastReconciliationAction, 'blocked-dirty');
  assert.equal(result.preservationReason, 'dirty-behind');
  assert.equal(git(f.root, ['rev-parse', 'HEAD']), f.previous);
  assert.ok(readFileSync(join(f.root, 'notes.md')).equals(OPERATOR_BYTES));
});

test('#8235 a staged change still blocks even when it does not overlap', async t => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'notes.md'), 'staged operator edit\n');
  git(f.root, ['add', 'notes.md']);

  const result = await f.reconcile();

  assert.equal(result.lastReconciliationAction, 'blocked-dirty');
  assert.equal(git(f.root, ['rev-parse', 'HEAD']), f.previous);
  assert.equal(git(f.root, ['diff', '--cached', '--name-only']), 'notes.md');
});

test('#8235 the recheck before mutation still blocks dirt that starts overlapping', async t => {
  const f = fixture(t, { 'tracked.txt': 'published edit\n' });
  writeFileSync(join(f.root, 'notes.md'), 'unrelated operator edit\n');

  const result = await f.reconcile({
    onBeforeMutation: () => writeFileSync(join(f.root, 'tracked.txt'), 'late operator edit\n'),
  });

  assert.equal(result.lastReconciliationAction, 'retry-without-mutation');
  assert.equal(result.preservationReason, 'canonical-checkout-became-dirty-before-fast-forward');
  assert.equal(git(f.root, ['rev-parse', 'HEAD']), f.previous);
  assert.equal(readFileSync(join(f.root, 'tracked.txt'), 'utf8'), 'late operator edit\n');
  assert.equal(readFileSync(join(f.root, 'notes.md'), 'utf8'), 'unrelated operator edit\n');
});
