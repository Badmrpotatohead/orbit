// Regression: the worktree reaper could not park an unstaged tracked edit.
//
// statusPathsFromPorcelain trimmed every `git status --porcelain` line before
// stripping the `XY` prefix with /^..\s+/. A trimmed ` M scripts/tts.mjs` is
// "M scripts/tts.mjs", which that pattern does not match, so the path stayed
// "M scripts/tts.mjs" — for every unstaged (` M`, ` D`) record, not only the
// first. salvageWorktreeWork handed those paths to parkWorktreePaths, whose
// `git add -A -- "M scripts/tts.mjs"` failed ("temporary-index-add-failed"),
// so a kept tree holding an unstaged edit was never parked. Untracked `??`
// records survived, which is all the reaper's own salvage test used.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inventoryWorktrees, reapProjectWorktrees } from '../src/worktree-reaper.js';
import { worktreeStatusPaths } from '../src/session-worktree-isolation.js';

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const futureNow = () => Date.now() + THIRTY_DAYS_MS;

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

// A project with one aged run worktree whose status leads with an unstaged
// ` M scripts/tts.mjs` record, followed by a staged edit, a staged rename, an
// index-only addition deleted from disk, and an untracked file.
function dirtyRunWorktreeFixture(t) {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'reaper-leading-space-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['config', 'core.hooksPath', join(root, '.no-hooks')]);
  write(root, '.gitignore', 'node_modules/\n.orbit/\n.worktrees/\n');
  for (const path of ['scripts/tts.mjs', 'staged.txt', 'z-old.txt']) write(root, path, 'base\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'seed']);

  const worktree = join(root, '.worktrees', 'run-q930');
  mkdirSync(join(root, '.worktrees'), { recursive: true });
  git(root, ['worktree', 'add', '-b', 'run/q930', worktree, 'master']);
  write(worktree, 'scripts/tts.mjs', 'unstaged edit\n');                      // " M"
  write(worktree, 'staged.txt', 'staged edit\n');
  git(worktree, ['add', '--', 'staged.txt']);                                 // "M "
  git(worktree, ['mv', '--', 'z-old.txt', 'z new.txt']);                      // "R "
  write(worktree, 'y-index-only.txt', 'added then deleted\n');
  git(worktree, ['add', '--', 'y-index-only.txt']);
  unlinkSync(join(worktree, 'y-index-only.txt'));                             // "AD"
  write(worktree, 'notes/untracked.md', 'untracked\n');                       // "??"
  assert.ok(
    git(worktree, ['status', '--porcelain=v1']).startsWith(' M scripts/tts.mjs\n'),
    'fixture must lead with an unstaged " M" record',
  );
  return { root, worktree };
}

test('status paths keep every record whole and park a rename source but not an index-only addition', () => {
  const statusZ = [
    ' M scripts/tts.mjs',
    'M  staged.txt',
    'R  z new.txt', 'z-old.txt',
    'AD y-index-only.txt',
    '?? .orbit-session-owner.json',
    '?? notes/untracked.md',
    '',
  ].join('\0');
  assert.deepEqual(worktreeStatusPaths(statusZ), {
    dirty: ['scripts/tts.mjs', 'staged.txt', 'z new.txt', 'y-index-only.txt', 'notes/untracked.md'],
    parkable: ['scripts/tts.mjs', 'staged.txt', 'z-old.txt', 'z new.txt', 'notes/untracked.md'],
  });
  assert.throws(() => worktreeStatusPaths(statusZ.trim()), /malformed git status -z record: "M scripts\/tts\.mjs"/);
});

test('the reaper measures a leading unstaged record by its full path through the default git runner', async (t) => {
  const { root, worktree } = dirtyRunWorktreeFixture(t);

  const inventory = await inventoryWorktrees({ projectRoot: root, now: futureNow });
  const entry = inventory.entries.find(item => item.path.replace(/\\/g, '/') === worktree.replace(/\\/g, '/'));

  assert.ok(entry, 'the run worktree is inventoried');
  assert.equal(entry.stateError, null);
  // Every record keeps the tree, including the index-only addition parking cannot name.
  assert.equal(entry.uncommittedFiles, 5);
  assert.deepEqual([...entry.uncommittedPaths].sort(), [
    'notes/untracked.md',
    'scripts/tts.mjs',
    'staged.txt',
    'z new.txt',
    'z-old.txt',
  ]);
});

test('a kept worktree holding an unstaged edit is parked under refs/salvage with its full paths', async (t) => {
  const { root, worktree } = dirtyRunWorktreeFixture(t);

  const pass = await reapProjectWorktrees({ projectRoot: root, slug: 'orbit', now: futureNow });

  assert.equal(pass.ok, true);
  assert.deepEqual(pass.reaped, [], 'a tree holding work is never removed');
  assert.equal(existsSync(worktree), true);
  const refs = git(root, ['for-each-ref', '--format=%(refname)', 'refs/salvage']).split(/\r?\n/).filter(Boolean);
  const parkedRef = refs.find(ref => ref.includes('run-q930'));
  assert.ok(parkedRef, `expected a salvage ref for the dirty tree, got ${refs.join(', ') || 'none'}`);

  const parkedTree = git(root, ['ls-tree', '-r', '--name-only', parkedRef]).split(/\r?\n/).filter(Boolean).sort();
  assert.deepEqual(parkedTree, ['.gitignore', 'notes/untracked.md', 'scripts/tts.mjs', 'staged.txt', 'z new.txt']);
  assert.equal(git(root, ['show', `${parkedRef}:scripts/tts.mjs`]), 'unstaged edit\n');
  assert.equal(git(root, ['show', `${parkedRef}:staged.txt`]), 'staged edit\n');
});
