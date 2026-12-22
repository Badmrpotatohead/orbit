import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';

import { git as sanitizedGit } from './helpers/git.mjs';
import {
  HARDLINK_MIRROR_MARKER,
  inspectWorktreeDependencyShape,
  isHardlinkMirrorDirectory,
  linkCanonicalDependencies,
} from '../src/worktree-linked-dependencies.js';
import { provisionRunDependencies } from '../src/worktree-run-isolation.js';
import { removeOwnedWorktree } from '../src/worktree-removal-authority.js';

const roots = [];
const quiet = () => {};

function hashTree(root) {
  const hash = createHash('sha256');
  const visit = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name);
      hash.update(relative(root, path).replace(/\\/g, '/'));
      hash.update('\0');
      if (entry.isDirectory() && !entry.isSymbolicLink()) visit(path);
      else if (!entry.isSymbolicLink()) hash.update(readFileSync(path));
      hash.update('\0');
    }
  };
  visit(root);
  return hash.digest('hex');
}

function countFiles(root) {
  let count = 0;
  const visit = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) visit(path);
      else count += 1;
    }
  };
  visit(root);
  return count;
}

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-hardlink-6423-'));
  roots.push(root);
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = args => sanitizedGit(repo, args);
  git(['init', '-q', '-b', 'master']);
  git(['config', 'user.email', 'hardlink@example.test']);
  git(['config', 'user.name', 'hardlink']);
  writeFileSync(join(repo, 'README.md'), 'hardlink\n', 'utf8');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'hardlink-fixture', version: '1.0.0' }), 'utf8');
  git(['add', '-A']);
  git(['commit', '-qm', 'init']);
  const worktree = join(root, 'worktree');
  git(['worktree', 'add', '--detach', worktree]);
  mkdirSync(join(repo, 'node_modules', 'left-pad'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 6423;\n', 'utf8');
  writeFileSync(join(repo, 'node_modules', 'sentinel.bin'), Buffer.from([6, 4, 2, 3, 255]), 'utf8');
  return { root, repo, worktree };
}

test.afterEach(() => {
  while (roots.length) {
    try { rmSync(roots.pop(), { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }); } catch { /* best effort */ }
  }
});

test('Prompt #6423: recursive delete of a junction-backed worktree destroys the canonical tree', () => {
  const { repo, worktree } = makeRepo();
  symlinkSync(join(repo, 'node_modules'), join(worktree, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  rmSync(join(worktree, 'node_modules', 'left-pad'), { recursive: true, force: true });
  assert.equal(existsSync(join(repo, 'node_modules', 'left-pad', 'index.js')), false);
});

test('Prompt #6423: recursive delete inside a hard-linked worktree leaves the canonical tree intact', () => {
  const { repo, worktree } = makeRepo();
  const canonical = join(repo, 'node_modules');
  const beforeHash = hashTree(canonical);
  const beforeCount = countFiles(canonical);
  const linked = linkCanonicalDependencies(repo, worktree);
  assert.equal(linked.status, 'linked');
  assert.equal(linked.kind, 'hardlink-mirror');
  assert.equal(isHardlinkMirrorDirectory(join(worktree, 'node_modules')), true);
  assert.equal(inspectWorktreeDependencyShape(repo, worktree).shape, 'hardlink-mirror');

  rmSync(join(worktree, 'node_modules'), { recursive: true, force: true });
  assert.equal(existsSync(join(repo, 'node_modules', 'left-pad', 'index.js')), true);
  assert.equal(readFileSync(join(repo, 'node_modules', 'left-pad', 'index.js'), 'utf8'), 'module.exports = 6423;\n');
  assert.equal(countFiles(canonical), beforeCount);
  assert.equal(hashTree(canonical), beforeHash);
});

test('Prompt #6423: a sample file shares inode identity and a link count greater than one', () => {
  const { repo, worktree } = makeRepo();
  assert.equal(linkCanonicalDependencies(repo, worktree).status, 'linked');
  const canonicalFile = join(repo, 'node_modules', 'left-pad', 'index.js');
  const worktreeFile = join(worktree, 'node_modules', 'left-pad', 'index.js');
  const canonicalStat = lstatSync(canonicalFile);
  const worktreeStat = lstatSync(worktreeFile);
  assert.equal(canonicalStat.ino, worktreeStat.ino);
  assert.ok(canonicalStat.nlink > 1);
  assert.ok(worktreeStat.nlink > 1);
});

test('Prompt #6423: a hard-link failure refuses launch and creates no junction', () => {
  const { repo, worktree } = makeRepo();
  const linked = linkCanonicalDependencies(repo, worktree, {
    linkFile() { throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' }); },
  });
  assert.equal(linked.status, 'link_failed');
  assert.match(linked.error, /could not be hard-linked/i);
  assert.match(linked.error, /will not create a junction/i);
  assert.equal(existsSync(join(worktree, 'node_modules')), false);
  assert.throws(
    () => provisionRunDependencies({
      projectRoot: repo,
      worktreePath: worktree,
      worktreeConfig: { isolation: 'required', dependencyMode: 'link', nativeModules: [] },
      linkDependencies: () => linked,
    }),
    /could not be hard-linked/i,
  );
  assert.equal(existsSync(join(worktree, 'node_modules')), false);
});

test('Prompt #6423: git worktree remove of a hard-link mirror leaves the canonical tree intact', async () => {
  const { repo, worktree } = makeRepo();
  const canonical = join(repo, 'node_modules');
  const beforeHash = hashTree(canonical);
  assert.equal(linkCanonicalDependencies(repo, worktree).status, 'linked');
  const removed = await removeOwnedWorktree({
    projectRoot: repo,
    worktreePath: worktree,
    force: true,
    ownership: { rowActive: false, ownerPid: null, ownerProcessStartedAt: null },
    log: quiet,
  });
  assert.equal(removed.ok, true);
  assert.equal(existsSync(worktree), false);
  assert.equal(hashTree(canonical), beforeHash);
  assert.equal(existsSync(join(canonical, HARDLINK_MIRROR_MARKER)), false);
});

test('Prompt #6423: an existing canonical junction is converted instead of left in service', () => {
  const { repo, worktree } = makeRepo();
  symlinkSync(join(repo, 'node_modules'), join(worktree, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(inspectWorktreeDependencyShape(repo, worktree).shape, 'junction');
  const linked = linkCanonicalDependencies(repo, worktree);
  assert.equal(linked.status, 'linked');
  assert.equal(inspectWorktreeDependencyShape(repo, worktree).shape, 'hardlink-mirror');
  assert.equal(lstatSync(join(worktree, 'node_modules')).isSymbolicLink(), false);
  const beforeHash = hashTree(join(repo, 'node_modules'));
  rmSync(join(worktree, 'node_modules', 'left-pad'), { recursive: true, force: true });
  assert.equal(hashTree(join(repo, 'node_modules')), beforeHash);
});
