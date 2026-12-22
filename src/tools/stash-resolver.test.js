// Run: node --test src/tools/stash-resolver.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { resolveStash } from './stash-resolver.js';

const TMP_ROOT = join(process.cwd(), '.tmp', 'stash-resolver-tests');

function git(cwd, args, input) {
  return spawnSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    shell: false,
  });
}

function mustGit(cwd, args, input) {
  const result = git(cwd, args, input);
  assert.equal(
    result.status,
    0,
    `git ${args.join(' ')} failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result;
}

function write(root, rel, text) {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
}

function read(root, rel) {
  return readFileSync(join(root, rel), 'utf8');
}

function makeRepo(t) {
  const root = join(TMP_ROOT, `${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(root, { recursive: true });
  t.after(() => {
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  });
  mustGit(root, ['init']);
  mustGit(root, ['config', 'core.autocrlf', 'false']);
  mustGit(root, ['config', 'user.email', 'orbit-test@example.test']);
  mustGit(root, ['config', 'user.name', 'Orbit Test']);
  write(root, 'COMPLETION_LOG.md', 'base log\n');
  write(root, 'src/app.js', 'base app\n');
  mustGit(root, ['add', '.']);
  mustGit(root, ['commit', '-m', 'base']);
  return root;
}

function configFor(root) {
  return { projects: { fixture: { path: root } } };
}

test('stash pop merges same tracked file with non-overlapping edits and drops stash', async (t) => {
  const root = makeRepo(t);
  write(root, 'src/app.js', 'line 1\nline 2\nline 3\n');
  mustGit(root, ['add', 'src/app.js']);
  mustGit(root, ['commit', '-m', 'expand app']);
  write(root, 'src/app.js', 'line 1\nline 2\nstashed line 3\n');
  mustGit(root, ['stash', 'push', '-m', 'target stash', '--', 'src/app.js']);

  write(root, 'src/app.js', 'current line 1\nline 2\nline 3\n');
  const result = await resolveStash({
    action: 'pop',
    project: 'fixture',
    stashId: '0',
    config: configFor(root),
  });

  assert.equal(result.success, true, result.error);
  assert.equal(result.exit_code, 0);
  assert.equal(read(root, 'src/app.js'), 'current line 1\nline 2\nstashed line 3\n');
  assert.deepEqual(result.restoredFiles, ['src/app.js']);
  assert.equal(mustGit(root, ['stash', 'list']).stdout.trim(), '');
});

test('stash pop with a true same-line conflict writes nothing and leaves stash intact', async (t) => {
  const root = makeRepo(t);
  write(root, 'src/app.js', 'stashed app\n');
  mustGit(root, ['stash', 'push', '-m', 'target stash', '--', 'src/app.js']);

  write(root, 'src/app.js', 'current local app\n');
  const result = await resolveStash({
    action: 'pop',
    project: 'fixture',
    stashId: '0',
    config: configFor(root),
  });

  assert.equal(result.success, false);
  assert.equal(result.code, 'STASH_CONFLICT');
  assert.deepEqual(result.conflictedFiles, ['src/app.js']);
  assert.equal(read(root, 'src/app.js'), 'current local app\n');
  assert.match(mustGit(root, ['stash', 'list']).stdout, /target stash/);
});

test('stash pop restores untracked files only when destination is absent', async (t) => {
  const root = makeRepo(t);
  write(root, 'src/new.txt', 'stashed untracked\n');
  mustGit(root, ['stash', 'push', '-u', '-m', 'target stash', '--', 'src/new.txt']);

  let result = await resolveStash({
    action: 'pop',
    project: 'fixture',
    stashId: '0',
    config: configFor(root),
  });

  assert.equal(result.success, true, result.error);
  assert.equal(read(root, 'src/new.txt'), 'stashed untracked\n');
  assert.equal(mustGit(root, ['stash', 'list']).stdout.trim(), '');

  mustGit(root, ['add', 'src/new.txt']);
  mustGit(root, ['commit', '-m', 'track restored file']);
  write(root, 'src/unsafe.txt', 'stashed untracked\n');
  mustGit(root, ['stash', 'push', '-u', '-m', 'unsafe stash', '--', 'src/unsafe.txt']);
  write(root, 'src/unsafe.txt', 'current untracked\n');

  result = await resolveStash({
    action: 'pop',
    project: 'fixture',
    stashId: '0',
    config: configFor(root),
  });

  assert.equal(result.success, false);
  assert.equal(result.code, 'STASH_UNTRACKED_UNSAFE');
  assert.deepEqual(result.unsafeUntrackedFiles, ['src/unsafe.txt']);
  assert.equal(read(root, 'src/unsafe.txt'), 'current untracked\n');
  assert.match(mustGit(root, ['stash', 'list']).stdout, /unsafe stash/);
});

test('stash pop reports binary tracked files as unsupported without writing', async (t) => {
  const root = makeRepo(t);
  writeFileSync(join(root, 'src/blob.bin'), Buffer.from([0, 1, 2, 3, 4]));
  mustGit(root, ['add', 'src/blob.bin']);
  mustGit(root, ['commit', '-m', 'binary base']);
  writeFileSync(join(root, 'src/blob.bin'), Buffer.from([0, 1, 9, 3, 4]));
  mustGit(root, ['stash', 'push', '-m', 'binary stash', '--', 'src/blob.bin']);

  const result = await resolveStash({
    action: 'pop',
    project: 'fixture',
    stashId: '0',
    config: configFor(root),
  });

  assert.equal(result.success, false);
  assert.equal(result.code, 'STASH_UNSUPPORTED');
  assert.deepEqual(result.unsupportedFiles, ['src/blob.bin']);
  assert.deepEqual([...readFileSync(join(root, 'src/blob.bin'))], [0, 1, 2, 3, 4]);
  assert.match(mustGit(root, ['stash', 'list']).stdout, /binary stash/);
});

test('stash drop remains a raw drop operation with normal result payload', async (t) => {
  const root = makeRepo(t);
  write(root, 'src/app.js', 'drop me\n');
  mustGit(root, ['stash', 'push', '-m', 'drop target', '--', 'src/app.js']);

  const result = await resolveStash({
    action: 'drop',
    project: 'fixture',
    stashId: '0',
    config: configFor(root),
  });

  assert.equal(result.success, true, result.error);
  assert.equal(result.exit_code, 0);
  assert.match(result.stdout, /Dropped stash@\{0\}/);
  assert.equal(result.stderr, '');
  assert.equal(mustGit(root, ['stash', 'list']).stdout.trim(), '');
});
