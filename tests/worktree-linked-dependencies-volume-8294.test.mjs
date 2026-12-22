import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { linkCanonicalDependencies } from '../src/worktree-linked-dependencies.js';

function temporary(t, parent = tmpdir()) {
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'orbit-volume-8294-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixture(t) {
  const root = temporary(t);
  const repo = join(root, 'repo');
  const source = join(repo, 'node_modules');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'fixture.js'), 'volume fixture');
  return { root, repo, source, worktree: join(root, 'missing', 'worktree') };
}

function noProbes(directory) {
  assert.ok(readdirSync(directory).every(name => !name.startsWith('.orbit-volume-probe-')));
}

test('shared physical volume provisions despite differing logical drive-root devices', t => {
  const f = fixture(t);
  // Model the mount alias independently of host drive availability. Both
  // physical paths share a device; their logical drive-root devices differ.
  const stat = path => ({ dev: path === 'C:\\' ? 1 : path === 'D:\\' ? 2 : 3 });
  assert.notEqual(stat('C:\\').dev, stat('D:\\').dev);
  const calls = [];
  const result = linkCanonicalDependencies(f.repo, f.worktree, {
    resolveRealPath(path) {
      const physical = realpathSync.native(path);
      assert.equal(stat(physical).dev, 3);
      return physical;
    },
    linkFile(source, target) {
      calls.push({ source, target });
      assert.equal(stat(dirname(source)).dev, stat(dirname(target)).dev);
      linkSync(source, target);
    },
  });
  assert.equal(result.status, 'linked', result.error);
  assert.equal(result.kind, 'hardlink-mirror');
  assert.equal(calls.length, 2, 'one probe followed by the fixture file');
  assert.equal(dirname(calls[0].target), realpathSync.native(f.root), 'probe uses nearest existing ancestor');
  assert.equal(readFileSync(join(f.worktree, 'node_modules', 'fixture.js'), 'utf8'), 'volume fixture');
  assert.equal(lstatSync(join(f.worktree, 'node_modules')).isSymbolicLink(), false);
  noProbes(f.source);
  noProbes(f.root);
});

test('EXDEV refuses with logical and physical paths and removes the source probe', t => {
  const f = fixture(t);
  const physicalSource = join(f.root, 'physical-source');
  const physicalParent = join(f.root, 'physical-destination');
  mkdirSync(physicalSource);
  mkdirSync(physicalParent);
  const physicalTarget = join(physicalParent, 'missing', 'worktree', 'node_modules');
  let attempts = 0;
  const result = linkCanonicalDependencies(f.repo, f.worktree, {
    resolveRealPath(path) {
      if (path === f.source) return physicalSource;
      if (path === f.root) return physicalParent;
      return realpathSync.native(path);
    },
    linkFile() {
      attempts += 1;
      throw Object.assign(new Error('simulated cross-volume link'), { code: 'EXDEV' });
    },
  });
  assert.equal(result.status, 'link_failed');
  assert.equal(attempts, 1);
  assert.ok(result.error.includes(`logical: ${f.source} -> ${join(f.worktree, 'node_modules')}`));
  assert.ok(result.error.includes(`physical: ${physicalSource} -> ${physicalTarget}`));
  assert.match(result.error, /not on the same volume/);
  assert.equal(existsSync(f.worktree), false);
  noProbes(f.source);
  noProbes(physicalSource);
  noProbes(physicalParent);
  noProbes(f.root);
  t.diagnostic(result.error);
});

test('non-EXDEV probe failures refuse without a junction and clean temporary files', t => {
  const f = fixture(t);
  const result = linkCanonicalDependencies(f.repo, f.worktree, {
    linkFile() { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); },
  });
  assert.equal(result.status, 'link_failed');
  assert.match(result.error, /hard-link volume probe failed: permission denied/);
  assert.equal(existsSync(f.worktree), false);
  noProbes(f.source);
  noProbes(f.root);
});

test('Windows real probe across available volumes', { skip: process.platform !== 'win32' && 'Windows only' }, t => {
  const f = fixture(t);
  const targetParent = temporary(t, resolve('.orbit/tmp'));
  if (statSync(f.source).dev === statSync(targetParent).dev) {
    t.skip('Temporary directory and workspace are on the same volume; no second writable volume available');
    return;
  }
  const result = linkCanonicalDependencies(f.repo, join(targetParent, 'worktree'));
  assert.equal(result.status, 'link_failed');
  assert.match(result.error, /not on the same volume/);
  noProbes(f.source);
  noProbes(targetParent);
});

test('Windows real probe through the existing volume mount alias', { skip: process.platform !== 'win32' && 'Windows only' }, t => {
  const mount = 'C:\\Sivants Projects';
  if (!existsSync(mount)) return t.skip('No existing volume mount alias available');
  const mountPhysical = realpathSync.native(mount);
  const scratch = temporary(t, resolve('.orbit/tmp'));
  const relation = relative(mountPhysical, realpathSync.native(scratch));
  if (relation.startsWith('..') || resolve(mountPhysical, relation) !== realpathSync.native(scratch)) {
    return t.skip('Workspace is outside the existing volume mount');
  }
  const sourceRepo = join(scratch, 'repo');
  mkdirSync(join(sourceRepo, 'node_modules'), { recursive: true });
  writeFileSync(join(sourceRepo, 'node_modules', 'fixture.js'), 'mount fixture');
  const logicalRepo = join(mount, relation, 'repo');
  const worktree = join(scratch, 'worktree');
  const result = linkCanonicalDependencies(logicalRepo, worktree);
  assert.equal(result.status, 'linked', result.error);
  assert.equal(result.kind, 'hardlink-mirror');
  assert.equal(statSync(join(sourceRepo, 'node_modules', 'fixture.js')).ino,
    statSync(join(worktree, 'node_modules', 'fixture.js')).ino);
  noProbes(join(sourceRepo, 'node_modules'));
  noProbes(scratch);
});
