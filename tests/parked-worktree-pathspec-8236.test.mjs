import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parkWorktreePaths } from '../src/parked-worktree-ref.js';

function fixture(t) {
  const scratch = resolve('.orbit/tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'parking-8236-'));
  t.after(() => {
    assert.equal(resolve(root, '..'), scratch);
    rmSync(root, { recursive: true, force: true });
  });
  const git = (args, opts = {}) => spawnSync('git', args, {
    cwd: root, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, ...opts.env }, input: opts.input,
    maxBuffer: 8 * 1024 * 1024,
  });
  const ok = args => {
    const result = git(args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  ok(['init', '-b', 'master']);
  ok(['config', 'user.name', 'Orbit Test']);
  ok(['config', 'user.email', 'orbit-test@example.invalid']);
  ok(['config', 'core.hooksPath', join(root, 'no-hooks')]);
  ok(['config', 'core.longpaths', 'true']);
  ok(['config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, '.gitignore'), '.orbit/\n');
  return { root, git, ok };
}

test('parks the measured 6251-path partial-sweep shape without changing the live index or files', async t => {
  const { root, git, ok } = fixture(t);
  // Match the retained session: 3129 deletions plus 3122 staging files.
  const old = Array.from({ length: 3129 }, (_, i) => 'old-' + i + '-' + 'a'.repeat(155) + '.txt');
  for (const name of old) writeFileSync(join(root, name), 'old\n');
  writeFileSync(join(root, 'unrelated.txt'), 'base\n');
  ok(['add', '-A']); ok(['commit', '-m', 'fixture base']);
  for (const name of old) unlinkSync(join(root, name));
  const added = Array.from({ length: 3122 }, (_, i) => 'new-' + i + '-' + 'b'.repeat(155) + '.txt');
  added[0] = 'literal[one] ü.txt';
  for (const name of added) writeFileSync(join(root, name), 'recovered\n');
  writeFileSync(join(root, 'literalone ü.txt'), 'do not include\n');
  writeFileSync(join(root, 'unrelated.txt'), 'staged unrelated\n');
  ok(['add', '--', 'unrelated.txt']);
  const indexPath = join(root, '.git', 'index');
  const indexBefore = readFileSync(indexPath);
  const before = ok(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const wanted = [...old, ...added];
  assert.ok(wanted.join('\0').length > 1_000_000);
  const result = await parkWorktreePaths({
    projectRoot: root, paths: wanted, namespace: 'test-large-parking',
    runGit: async (args, options) => git(args, options),
  });
  assert.equal(result.ok, true, result.error);
  const tree = ok(['ls-tree', '-r', '--name-only', '-z', result.commit]).split('\0').filter(Boolean);
  assert.deepEqual(new Set(tree), new Set(['.gitignore', 'unrelated.txt', ...added]));
  assert.equal(ok(['show', result.commit + ':literal[one] ü.txt']), 'recovered\n');
  assert.equal(ok(['show', result.commit + ':unrelated.txt']), 'base\n');
  assert.deepEqual(readFileSync(indexPath), indexBefore);
  assert.equal(ok(['status', '--porcelain=v1', '-z', '--untracked-files=all']), before);
});

test('failed staging retains work and creates no salvage ref', async t => {
  const { root, git, ok } = fixture(t);
  writeFileSync(join(root, 'owned.txt'), 'base\n');
  ok(['add', '-A']); ok(['commit', '-m', 'fixture base']);
  writeFileSync(join(root, 'owned.txt'), 'retained\n');
  const before = readFileSync(join(root, '.git', 'index'));
  const result = await parkWorktreePaths({
    projectRoot: root, paths: ['owned.txt'],
    runGit: async (args, options) => args[0] === 'add'
      ? { status: 1, stderr: 'injected staging failure' } : git(args, options),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'temporary-index-add-failed');
  assert.equal(readFileSync(join(root, 'owned.txt'), 'utf8'), 'retained\n');
  assert.deepEqual(readFileSync(join(root, '.git', 'index')), before);
  assert.equal(ok(['for-each-ref', '--format=%(refname)', 'refs/salvage']).trim(), '');
});
