import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { git as sanitizedGit } from './helpers/git.mjs';

import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { removeOwnedWorktree } from '../src/worktree-removal-authority.js';

const roots = [];
const quiet = () => {};

function hashTree(root) {
  const hash = createHash('sha256');
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name);
      hash.update(relative(root, path).replace(/\\/g, '/'));
      hash.update('\0');
      if (entry.isDirectory()) visit(path);
      else hash.update(readFileSync(path));
      hash.update('\0');
    }
  };
  visit(root);
  return hash.digest('hex');
}

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-removal-authority-'));
  roots.push(root);
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = args => sanitizedGit(repo, args);
  git(['init', '-q', '.']);
  git(['config', 'user.email', 'guard@example.test']);
  git(['config', 'user.name', 'guard']);
  writeFileSync(join(repo, 'README.md'), 'guard\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-qm', 'init']);
  const worktree = join(root, 'worktree');
  git(['worktree', 'add', '--detach', worktree]);
  mkdirSync(join(repo, 'node_modules', 'left-pad'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n', 'utf8');
  return { root, repo, worktree };
}

function linkDirectory(target, linkPath) {
  try { symlinkSync(target, linkPath, 'junction'); }
  catch { symlinkSync(target, linkPath, 'dir'); }
}

function inactiveOwnership(overrides = {}) {
  return { rowActive: false, ownerPid: null, ownerProcessStartedAt: null, ...overrides };
}

test.afterEach(() => {
  while (roots.length) {
    try { rmSync(roots.pop(), { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test('Prompt #6318: linked worktree removal leaves canonical node_modules byte-identical', async () => {
  const { repo, worktree } = makeRepo();
  linkDirectory(join(repo, 'node_modules'), join(worktree, 'node_modules'));
  const before = hashTree(join(repo, 'node_modules'));

  const result = await removeOwnedWorktree({
    projectRoot: repo,
    worktreePath: worktree,
    force: true,
    ownership: inactiveOwnership(),
    log: quiet,
  });

  assert.equal(result.ok, true);
  assert.equal(result.removed, true);
  assert.deepEqual(result.detached, [join(worktree, 'node_modules')]);
  assert.equal(existsSync(worktree), false);
  assert.equal(hashTree(join(repo, 'node_modules')), before);
});

test('Prompt #6318: a real dependency directory quarantines the untouched worktree', async () => {
  const { repo, worktree } = makeRepo();
  const dependencyPath = join(worktree, 'node_modules');
  linkDirectory(join(repo, 'node_modules'), dependencyPath);
  rmdirSync(dependencyPath);
  mkdirSync(join(worktree, 'node_modules', 'private-dep'), { recursive: true });
  writeFileSync(join(worktree, 'node_modules', 'private-dep', 'index.js'), 'private\n', 'utf8');
  let gitCalled = false;

  const result = await removeOwnedWorktree({
    projectRoot: repo,
    worktreePath: worktree,
    ownership: inactiveOwnership(),
    runGit: () => { gitCalled = true; throw new Error('must not run'); },
    log: quiet,
  });

  assert.equal(result.quarantined, true);
  assert.equal(result.reason, 'dependency-is-real-directory');
  assert.equal(gitCalled, false);
  assert.equal(existsSync(join(worktree, 'node_modules', 'private-dep', 'index.js')), true);
});

test('Prompt #6345: install-mode run-local dependencies are removed and canonical node_modules stays byte-identical', async () => {
  const { repo, worktree } = makeRepo();
  mkdirSync(join(worktree, 'node_modules', 'private-dep'), { recursive: true });
  writeFileSync(join(worktree, 'node_modules', 'private-dep', 'index.js'), 'private\n', 'utf8');
  const before = hashTree(join(repo, 'node_modules'));
  const decisions = [];

  const result = await removeOwnedWorktree({
    projectRoot: repo,
    worktreePath: worktree,
    dependencyModeEffective: 'link',
    force: true,
    dependencyModeEffective: 'install',
    ownership: inactiveOwnership(),
    log: line => decisions.push(line),
  });

  assert.equal(result.ok, true);
  assert.equal(result.removed, true);
  assert.equal(existsSync(worktree), false);
  assert.equal(hashTree(join(repo, 'node_modules')), before);
  assert.ok(decisions.some(line => line.includes('removed:') && line.includes('install-mode-run-local-dependencies')));
});

test('Prompt #6318: a dependency link to a non-canonical target quarantines untouched', async () => {
  const { root, repo, worktree } = makeRepo();
  const foreign = join(root, 'foreign-node-modules');
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, 'foreign.js'), 'foreign\n', 'utf8');
  linkDirectory(foreign, join(worktree, 'node_modules'));

  const result = await removeOwnedWorktree({
    projectRoot: repo,
    worktreePath: worktree,
    ownership: inactiveOwnership(),
    runGit: () => { throw new Error('must not run'); },
    log: quiet,
  });

  assert.equal(result.quarantined, true);
  assert.equal(result.reason, 'dependency-target-mismatch');
  assert.equal(lstatSync(join(worktree, 'node_modules')).isSymbolicLink(), true);
  assert.equal(readFileSync(join(foreign, 'foreign.js'), 'utf8'), 'foreign\n');
});

test('Prompt #6318: a live owner retains the worktree and link', async () => {
  const { repo, worktree } = makeRepo();
  linkDirectory(join(repo, 'node_modules'), join(worktree, 'node_modules'));

  const result = await removeOwnedWorktree({
    projectRoot: repo,
    worktreePath: worktree,
    ownership: inactiveOwnership({ ownerPid: 4242, ownerProcessStartedAt: '4242:123' }),
    verifyOwner: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    runGit: () => { throw new Error('must not run'); },
    log: quiet,
  });

  assert.equal(result.retained, true);
  assert.equal(result.reason, 'owner-live-or-unknown');
  assert.equal(existsSync(worktree), true);
  assert.equal(lstatSync(join(worktree, 'node_modules')).isSymbolicLink(), true);
});

test('Prompt #6318: an active ownership row retains the worktree before process probing', async () => {
  const { repo, worktree } = makeRepo();
  let verified = false;
  const result = await removeOwnedWorktree({
    projectRoot: repo,
    worktreePath: worktree,
    ownership: inactiveOwnership({ rowActive: true, rowState: 'running', ownerPid: 4242, ownerProcessStartedAt: '4242:123' }),
    verifyOwner: async () => { verified = true; return PROCESS_IDENTITY_RESULTS.DEAD; },
    log: quiet,
  });
  assert.equal(result.retained, true);
  assert.equal(result.reason, 'ownership-row-active');
  assert.equal(verified, false);
  assert.equal(existsSync(worktree), true);
});

test('Prompt #6318: normal removal does not acquire --force', async () => {
  const { repo, worktree } = makeRepo();
  const calls = [];
  const result = await removeOwnedWorktree({
    projectRoot: repo,
    worktreePath: worktree,
    force: false,
    ownership: inactiveOwnership(),
    runGit: (cwd, argv) => {
      calls.push(argv);
      return { ok: true, status: 0, stdout: sanitizedGit(cwd, argv), stderr: '' };
    },
    log: quiet,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.find(argv => argv[0] === 'worktree' && argv[1] === 'remove'), ['worktree', 'remove', worktree]);
});

test('Prompt #6341: an already-detached registered worktree resumes removal without relinking', async () => {
  const { repo, worktree } = makeRepo();
  const canonicalDependencies = join(repo, 'node_modules');
  const before = hashTree(canonicalDependencies);
  const decisions = [];
  let failOnce = true;

  const runGit = (cwd, argv) => {
    if (argv[0] === 'worktree' && argv[1] === 'remove' && failOnce) {
      failOnce = false;
      return { ok: false, status: 1, stdout: '', stderr: 'simulated crash after detach' };
    }
    return { ok: true, status: 0, stdout: sanitizedGit(cwd, argv), stderr: '' };
  };
  const first = await removeOwnedWorktree({
    projectRoot: repo, worktreePath: worktree, force: true, ownership: inactiveOwnership(), runGit,
    log: line => decisions.push(line),
  });
  assert.equal(first.ok, false);
  assert.equal(existsSync(worktree), true);
  assert.equal(existsSync(join(worktree, 'node_modules')), false);

  const second = await removeOwnedWorktree({
    projectRoot: repo, worktreePath: worktree, force: true, ownership: inactiveOwnership(), runGit,
    log: line => decisions.push(line),
  });
  assert.equal(second.ok, true);
  assert.equal(existsSync(worktree), false);
  assert.equal(hashTree(canonicalDependencies), before);
  assert.ok(decisions.some(line => line.includes('detached:') && line.includes('recovery-resume-already-detached')));
  assert.ok(decisions.some(line => line.includes('removed:')));
});

test('Prompt #6341: every physical and registry partial state has a logged idempotent decision', async () => {
  const { repo, worktree } = makeRepo();
  const decisions = [];
  const registered = await removeOwnedWorktree({
    projectRoot: repo, worktreePath: worktree, force: true, ownership: inactiveOwnership(), log: line => decisions.push(line),
  });
  assert.equal(registered.ok, true);

  const fullyRemoved = await removeOwnedWorktree({
    projectRoot: repo, worktreePath: worktree, force: true, ownership: inactiveOwnership(), log: line => decisions.push(line),
  });
  assert.equal(fullyRemoved.ok, true);
  assert.equal(fullyRemoved.reason, 'already-removed');

  const missingPath = makeRepo();
  rmSync(missingPath.worktree, { recursive: true, force: true });
  const missingButRegistered = await removeOwnedWorktree({
    projectRoot: missingPath.repo, worktreePath: missingPath.worktree, force: true, ownership: inactiveOwnership(), log: line => decisions.push(line),
  });
  assert.equal(missingButRegistered.ok, true);
  assert.equal(missingButRegistered.removed, true);

  const stray = join(repo, 'stray-worktree');
  mkdirSync(stray, { recursive: true });
  writeFileSync(join(stray, 'README.md'), 'not registered\n', 'utf8');
  const unregistered = await removeOwnedWorktree({
    projectRoot: repo, worktreePath: stray, force: true, ownership: inactiveOwnership(), log: line => decisions.push(line),
  });
  assert.equal(unregistered.ok, false);
  assert.equal(unregistered.reason, 'worktree-registry-entry-missing');
  assert.equal(existsSync(stray), true);
  assert.ok(decisions.some(line => line.includes('retained:') && line.includes('worktree-registry-entry-missing')));
});
