// Regression: tracked, unstaged paths lost their first character.
//
// `git status --porcelain` lists tracked changes before untracked ones, so the
// first record is often ` M path`. The git runner trims stdout by default, and
// trimming the blob strips that leading space. Slicing the fixed three-byte
// `XY ` prefix afterwards then ate one path character: the canonical dirty
// warning reported "eries/orbit-atlas/…" and session parking failed with
// `fatal: pathspec 'cripts/tts.mjs' did not match any files`.
// Untracked `?? path` records have no leading space, so they survived.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  manifestPathFor,
  parseGitStatusPorcelain,
  parseGitStatusPorcelainZ,
  runRunnerCommit,
} from '../src/runner-commit.js';
import { endSessionWorktree, provisionSessionWorktree } from '../src/session-worktree-isolation.js';
import { defaultRunGit } from '../src/worktree-run-isolation.js';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ORBIT_TEST_DISABLE_GIT_HOOKS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function write(root, path, content) {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), content);
}

// Tracked paths are named so the ` M` record sorts first, reproducing the
// incident's shape: it is the only record whose leading space a trim removes.
function fixture() {
  const root = mkdtempSync(join(scratchRoot, 'status-leading-space-'));
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'core.autocrlf', 'false']);
  for (const path of [
    'scripts/tts.mjs',
    'series/orbit-atlas/videos/git-first-sync/script.json',
    'staged.txt',
    'x-both.txt',
    'z-old.txt',
  ]) write(root, path, 'base\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'seed']);
  return root;
}

test('-z parser keeps the X column of a leading unstaged record and every other shape', () => {
  const stdout = [
    ' M scripts/tts.mjs',
    'M  staged.txt',
    'MM x-both.txt',
    'R  z new name.txt', 'z-old.txt',
    ' D gone.txt',
    '?? untracked dir/new file.txt',
    '',
  ].join('\0');
  assert.deepEqual(parseGitStatusPorcelainZ(stdout), [
    { x: ' ', y: 'M', path: 'scripts/tts.mjs', origPath: null },
    { x: 'M', y: ' ', path: 'staged.txt', origPath: null },
    { x: 'M', y: 'M', path: 'x-both.txt', origPath: null },
    { x: 'R', y: ' ', path: 'z new name.txt', origPath: 'z-old.txt' },
    { x: ' ', y: 'D', path: 'gone.txt', origPath: null },
    { x: '?', y: '?', path: 'untracked dir/new file.txt', origPath: null },
  ]);
  assert.deepEqual(parseGitStatusPorcelainZ(''), []);
});

test('-z parser refuses trimmed output instead of guessing a shortened path', () => {
  const trimmed = ' M scripts/tts.mjs\0?? notes.md\0'.trim();
  assert.throws(() => parseGitStatusPorcelainZ(trimmed), /malformed git status -z record: "M scripts\/tts\.mjs"/);
  assert.throws(() => parseGitStatusPorcelainZ('R  new.txt\0'), /rename record has no source path/);
});

test('line parser keeps the first path when handed untrimmed porcelain v1', () => {
  const out = parseGitStatusPorcelain(' M scripts/tts.mjs\nM  staged.txt\nMM x-both.txt\nR  z-old.txt -> z-new.txt\n?? notes.md\n');
  assert.deepEqual([...out], ['scripts/tts.mjs', 'staged.txt', 'x-both.txt', 'z-new.txt', 'notes.md']);
});

test('canonical dirty warning and session parking keep full paths through the default git runner', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Canonical checkout: a tracked, unstaged modification sorted first, plus an untracked path.
  write(root, 'series/orbit-atlas/videos/git-first-sync/script.json', 'canonical edit\n');
  write(root, 'series/untracked.md', 'untracked\n');
  const session = await provisionSessionWorktree({ projectRoot: root, sessionId: 'leading-space', kind: 'external-agent' });
  assert.equal(session.canonicalWarning?.code, 'CANONICAL_DIRTY_OUTSIDE_INTEGRATION');
  assert.deepEqual(session.canonicalWarning.paths.sort(), [
    'series/orbit-atlas/videos/git-first-sync/script.json',
    'series/untracked.md',
  ]);

  const wt = session.worktreePath;
  write(wt, 'scripts/tts.mjs', 'unstaged edit\n');                        // " M"
  write(wt, 'staged.txt', 'staged edit\n');
  git(wt, ['add', '--', 'staged.txt']);                                   // "M "
  write(wt, 'x-both.txt', 'staged half\n');
  git(wt, ['add', '--', 'x-both.txt']);
  write(wt, 'x-both.txt', 'staged half\nunstaged half\n');                // "MM"
  git(wt, ['mv', '--', 'z-old.txt', 'z new name.txt']);                   // "R "
  write(wt, 'y-added.txt', 'added then deleted\n');
  git(wt, ['add', '--', 'y-added.txt']);
  unlinkSync(join(wt, 'y-added.txt'));                                    // "AD"
  write(wt, 'notes/untracked.md', 'untracked\n');                         // "??"
  const rawStatus = execFileSync('git', ['status', '--porcelain=v1'], { cwd: wt, encoding: 'utf8' });
  assert.ok(rawStatus.startsWith(' M scripts/tts.mjs\n'), `fixture must lead with " M": ${JSON.stringify(rawStatus)}`);

  const ended = await endSessionWorktree({ projectRoot: root, sessionId: 'leading-space', kind: 'external-agent' });
  assert.equal(ended.ok, true, JSON.stringify(ended.parking || ended));
  assert.equal(ended.removed, true);
  assert.deepEqual([...ended.changedPaths].sort(), [
    'notes/untracked.md',
    'scripts/tts.mjs',
    'staged.txt',
    'x-both.txt',
    'z new name.txt',
    'z-old.txt',
  ]);

  const ref = ended.parked.refName;
  assert.equal(git(root, ['show', `${ref}:scripts/tts.mjs`]), 'unstaged edit');
  assert.equal(git(root, ['show', `${ref}:staged.txt`]), 'staged edit');
  assert.equal(git(root, ['show', `${ref}:x-both.txt`]), 'staged half\nunstaged half');
  assert.equal(git(root, ['show', `${ref}:z new name.txt`]), 'base');
  assert.equal(git(root, ['show', `${ref}:notes/untracked.md`]), 'untracked');
  const parkedTree = git(root, ['ls-tree', '-r', '--name-only', ref]).split('\n');
  assert.equal(parkedTree.includes('z-old.txt'), false, 'a parked rename must drop its source path');
  assert.equal(parkedTree.includes('y-added.txt'), false);
});

test('runner commit stages a leading unstaged modification through the production runner options', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, 'scripts/tts.mjs', 'runner edit\n');
  write(root, 'staged.txt', 'runner staged\n');
  git(root, ['add', '--', 'staged.txt']);
  mkdirSync(join(manifestPathFor(root), '..'), { recursive: true });
  writeFileSync(manifestPathFor(root), JSON.stringify({
    promptNumber: '9001',
    promptTitle: 'Leading space regression',
    commitMessage: '#9001 — leading space regression',
    filesChanged: ['scripts/tts.mjs', 'staged.txt'],
    excludePatterns: [],
    verification: [{ cmd: 'node --version', exit: 0 }],
    agentExitStatus: 'applied',
    timestamp: '2026-09-24T00:00:00Z',
  }));

  const result = runRunnerCommit({
    worktreePath: root,
    // Mirrors server.js: the caller forwards runner-commit's options.
    deps: { runGit: (args, options) => defaultRunGit(root, args, options) },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual([...result.stage].sort(), ['scripts/tts.mjs', 'staged.txt']);
  assert.deepEqual(result.hallucinated, []);
  assert.equal(git(root, ['show', 'HEAD:scripts/tts.mjs']), 'runner edit');
});
