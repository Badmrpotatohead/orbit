import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { removeOwnedWorktree } from '../src/worktree-removal-authority.js';

const scratchParent = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchParent, { recursive: true });
const scratch = mkdtempSync(join(scratchParent, 'worktree-path-alias-'));
const physical = join(scratch, 'physical');
const alias = join(scratch, 'alias');
const noHooks = join(scratch, 'no-hooks');
mkdirSync(physical);
mkdirSync(noHooks);
symlinkSync(physical, alias, process.platform === 'win32' ? 'junction' : 'dir');

function git(repo, args) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const repository = join(realpathSync.native(physical), 'repo');
mkdirSync(repository);
git(repository, ['init']);
git(repository, ['config', 'user.email', 'orbit-test@example.invalid']);
git(repository, ['config', 'user.name', 'Orbit Test']);
writeFileSync(join(repository, 'README.md'), 'registered checkout\n');
git(repository, ['add', 'README.md']);
git(repository, ['-c', `core.hooksPath=${noHooks}`, 'commit', '-m', 'Initialize worktree alias fixture']);

function addWorktree(name) {
  const registered = join(realpathSync.native(physical), name);
  git(repository, ['worktree', 'add', '--detach', registered]);
  return { registered, requested: join(alias, name) };
}

function ownership() {
  return { rowActive: false, ownerPid: null, ownerProcessStartedAt: null };
}

test.after(() => {
  const parent = realpathSync.native(scratchParent);
  const target = realpathSync.native(scratch);
  assert.ok(target.startsWith(parent + sep), 'fixture cleanup stays inside the Orbit scratch directory');
  rmSync(scratch, { recursive: true, force: true });
});

test('a linked spelling of a registered worktree can be removed', async () => {
  const { registered, requested } = addWorktree('registered');
  const listing = git(repository, ['worktree', 'list', '--porcelain']);
  assert.ok(listing.includes(`worktree ${registered.replaceAll('\\', '/')}`));

  const result = await removeOwnedWorktree({
    projectRoot: join(alias, 'repo'), worktreePath: requested,
    ownership: ownership(), log: () => {},
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(existsSync(registered), false);
});

test('an unrelated unregistered directory is still retained', async () => {
  const stray = join(alias, 'stray');
  mkdirSync(stray);
  writeFileSync(join(stray, 'private.txt'), 'keep this file\n');
  const result = await removeOwnedWorktree({
    projectRoot: join(alias, 'repo'), worktreePath: stray,
    ownership: ownership(), log: () => {},
  });
  assert.equal(result.reason, 'worktree-registry-entry-missing');
  assert.equal(existsSync(join(stray, 'private.txt')), true);
});

test('a missing linked path can still be matched to its Git registration', async () => {
  const { registered, requested } = addWorktree('missing');
  assert.ok(registered.startsWith(realpathSync.native(physical) + sep));
  rmSync(registered, { recursive: true, force: true });
  const result = await removeOwnedWorktree({
    projectRoot: join(alias, 'repo'), worktreePath: requested,
    ownership: ownership(), log: () => {},
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(git(repository, ['worktree', 'list', '--porcelain']).includes('missing'), false);
});
