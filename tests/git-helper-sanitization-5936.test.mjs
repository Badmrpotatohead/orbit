// Regression coverage for tests/helpers/git.mjs (#5936).
//
// Proves the actual failure mode from run q169 (#5914) cannot happen: a test
// that shells out to git through the shared helper must be immune to an
// ambient GIT_INDEX_FILE and to a poisoned GIT_CONFIG_COUNT/KEY_0/VALUE_0,
// even when those variables are present in process.env at call time (exactly
// how they arrive when a test runs inside a protected run's shell).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, gitAsync, sanitizeGitEnv } from './helpers/git.mjs';

function makeRepo(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git(root, ['add', '--', 'base.txt']);
  git(root, ['commit', '-m', 'base']);
  return root;
}

test('sanitizeGitEnv: strips GIT_INDEX_FILE and every git-boundary variable', () => {
  const polluted = { ...process.env, GIT_INDEX_FILE: '/somewhere/live-run/index' };
  const env = sanitizeGitEnv(polluted);
  assert.equal(env.GIT_INDEX_FILE, undefined);
  assert.equal(env.GIT_DIR, undefined);
  assert.equal(env.GIT_WORK_TREE, undefined);
  assert.equal(env.GIT_OBJECT_DIRECTORY, undefined);
  assert.equal(env.GIT_ALTERNATE_OBJECT_DIRECTORIES, undefined);
});

test('sanitizeGitEnv: strips a poisoned GIT_CONFIG_COUNT and every indexed KEY/VALUE it declares', () => {
  const polluted = {
    ...process.env,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '/attacker/hooks',
    GIT_CONFIG_KEY_1: 'user.name',
    GIT_CONFIG_VALUE_1: 'Attacker',
  };
  const env = sanitizeGitEnv(polluted);
  assert.equal(env.GIT_CONFIG_COUNT, undefined);
  assert.equal(env.GIT_CONFIG_KEY_0, undefined);
  assert.equal(env.GIT_CONFIG_VALUE_0, undefined);
  assert.equal(env.GIT_CONFIG_KEY_1, undefined);
  assert.equal(env.GIT_CONFIG_VALUE_1, undefined);
});

test('sanitizeGitEnv: never mutates the base object it is given', () => {
  const base = { ...process.env, GIT_INDEX_FILE: '/somewhere/live-run/index' };
  const frozenCopy = { ...base };
  sanitizeGitEnv(base);
  assert.deepEqual(base, frozenCopy, 'sanitizeGitEnv must not mutate its input');
});

test('regression (#5914): a git() call with GIT_INDEX_FILE ambient in process.env writes to its OWN index, and the file named by the ambient GIT_INDEX_FILE is untouched', () => {
  // Simulate the exact incident shape: a "live run" with its own isolated
  // index elsewhere on disk, plus a test that builds its own throwaway repo
  // while GIT_INDEX_FILE happens to be set in process.env for the whole
  // process (as it would be inside a protected run's shell).
  const liveRunDir = mkdtempSync(join(tmpdir(), 'orbit-live-run-'));
  const liveRunIndexPath = join(liveRunDir, 'live-run-index');
  // A real repo backs the live-run index so a genuine git write there is
  // meaningfully observable (not just "path doesn't exist"). `.git/index`
  // does not exist until the first `add`, so seed one real entry first.
  git(liveRunDir, ['init', '-b', 'master']);
  git(liveRunDir, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(liveRunDir, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(liveRunDir, 'live-run-file.txt'), 'genuinely live\n');
  git(liveRunDir, ['add', '--', 'live-run-file.txt']);
  const liveRunSnapshotBefore = readFileSync(join(liveRunDir, '.git', 'index'), { encoding: null }).toString('base64');

  const previousIndexFile = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = liveRunIndexPath;
  let testRepo;
  try {
    testRepo = makeRepo('orbit-pollution-regression-');
    writeFileSync(join(testRepo, 'other.txt'), 'test fixture content\n');
    git(testRepo, ['add', '--', 'other.txt']);
    git(testRepo, ['commit', '-m', 'test-owned commit']);

    // The live run's REAL on-disk index (.git/index) must be byte-identical
    // to before — the test's git add/commit never touched it.
    const liveRunSnapshotAfter = readFileSync(join(liveRunDir, '.git', 'index'), { encoding: null }).toString('base64');
    assert.equal(liveRunSnapshotAfter, liveRunSnapshotBefore, "the live run's real index must be untouched");

    // And the poisoned GIT_INDEX_FILE path itself was never created by the
    // test's git calls — sanitizeGitEnv stripped it before spawning.
    assert.equal(existsSync(liveRunIndexPath), false,
      'git() must never write to the ambient GIT_INDEX_FILE path');

    // The test's own commit landed in its OWN repo, not anywhere else.
    const tracked = git(testRepo, ['ls-files']);
    assert.match(tracked, /other\.txt/);
    assert.match(tracked, /base\.txt/);
  } finally {
    if (previousIndexFile === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = previousIndexFile;
    rmSync(liveRunDir, { recursive: true, force: true });
    if (testRepo) rmSync(testRepo, { recursive: true, force: true });
  }
});

test('regression (#5936): a poisoned GIT_CONFIG_COUNT/KEY_0/VALUE_0 ambient in process.env does not reach the git() child process', () => {
  const previousCount = process.env.GIT_CONFIG_COUNT;
  const previousKey0 = process.env.GIT_CONFIG_KEY_0;
  const previousValue0 = process.env.GIT_CONFIG_VALUE_0;
  // A poisoned core.hooksPath pointed at a directory containing a hostile
  // pre-commit hook would let an inherited GIT_CONFIG_* triple silently run
  // arbitrary code on every commit a test makes. Point it at a directory with
  // a hook that would fail the commit (proof the override did NOT apply).
  const hostileHooksDir = mkdtempSync(join(tmpdir(), 'orbit-hostile-hooks-'));
  const hookPath = join(hostileHooksDir, 'pre-commit');
  writeFileSync(hookPath, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'core.hooksPath';
  process.env.GIT_CONFIG_VALUE_0 = hostileHooksDir;
  let testRepo;
  try {
    testRepo = makeRepo('orbit-config-pollution-regression-');
    // If the poisoned hooksPath reached this call, the hostile hook would
    // reject the commit (exit 1) and this git() call would throw.
    writeFileSync(join(testRepo, 'file2.txt'), 'more content\n');
    git(testRepo, ['add', '--', 'file2.txt']);
    assert.doesNotThrow(() => git(testRepo, ['commit', '-m', 'second commit']));
  } finally {
    if (previousCount === undefined) delete process.env.GIT_CONFIG_COUNT; else process.env.GIT_CONFIG_COUNT = previousCount;
    if (previousKey0 === undefined) delete process.env.GIT_CONFIG_KEY_0; else process.env.GIT_CONFIG_KEY_0 = previousKey0;
    if (previousValue0 === undefined) delete process.env.GIT_CONFIG_VALUE_0; else process.env.GIT_CONFIG_VALUE_0 = previousValue0;
    rmSync(hostileHooksDir, { recursive: true, force: true });
    if (testRepo) rmSync(testRepo, { recursive: true, force: true });
  }
});

test('gitAsync(): also immune to an ambient GIT_INDEX_FILE', async () => {
  const liveRunDir = mkdtempSync(join(tmpdir(), 'orbit-live-run-async-'));
  const liveRunIndexPath = join(liveRunDir, 'live-run-index');
  const previousIndexFile = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = liveRunIndexPath;
  let testRepo;
  try {
    testRepo = mkdtempSync(join(tmpdir(), 'orbit-async-pollution-regression-'));
    await gitAsync(testRepo, ['init', '-b', 'master']);
    await gitAsync(testRepo, ['config', 'user.email', 'orbit-test@example.invalid']);
    await gitAsync(testRepo, ['config', 'user.name', 'Orbit Test']);
    writeFileSync(join(testRepo, 'owned-b.txt'), 'async fixture\n');
    await gitAsync(testRepo, ['add', '--', 'owned-b.txt']);
    await gitAsync(testRepo, ['commit', '-m', 'async test-owned commit']);
    const { stdout } = await gitAsync(testRepo, ['ls-files']);
    assert.match(stdout, /owned-b\.txt/);
    assert.equal(existsSync(liveRunIndexPath), false);
  } finally {
    if (previousIndexFile === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = previousIndexFile;
    rmSync(liveRunDir, { recursive: true, force: true });
    if (testRepo) rmSync(testRepo, { recursive: true, force: true });
  }
});
