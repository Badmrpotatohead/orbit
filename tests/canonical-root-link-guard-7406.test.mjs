import assert from 'node:assert/strict';
import test from 'node:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assertCanonicalRootLinksSafe,
  inspectCanonicalRootLinks,
  sweepCanonicalRootLinks,
} from '../src/canonical-root-link-guard.js';

const roots = [];
const isWindows = process.platform === 'win32';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-canonical-root-links-7406-'));
  roots.push(root);
  const pool = join(root, '.worktrees', 'dependency-pool', 'slot-2');
  mkdirSync(pool, { recursive: true });
  writeFileSync(join(pool, 'keep.txt'), 'keep\n', 'utf8');
  writeFileSync(join(pool, 'also-keep.txt'), 'also keep\n', 'utf8');
  return { root, pool };
}

function countTargetEntries(pool) {
  return readdirSync(pool).length;
}

function removeLink(path, junction = false) {
  try {
    if (junction && isWindows) rmdirSync(path);
    else unlinkSync(path);
  } catch {
    try { rmdirSync(path); } catch { /* cleanup only */ }
  }
}

test.after(() => {
  while (roots.length) {
    try { rmSync(roots.pop(), { recursive: true, force: true }); } catch { /* cleanup only */ }
  }
});

test('a symlink from the canonical root into the pool is detected and refused', () => {
  const { root, pool } = fixture();
  const link = join(root, 'prompt-853-visual-worktree-symlink');
  try {
    symlinkSync(pool, link, 'dir');
  } catch (error) {
    if (isWindows && ['EPERM', 'EACCES'].includes(error?.code)) {
      test.skip(`Windows symlink creation is unavailable: ${error.code}`);
      return;
    }
    throw error;
  }
  try {
    const inspection = inspectCanonicalRootLinks(root);
    assert.equal(inspection.links.length, 1);
    assert.match(inspection.links[0].kind, /symlink|junction/i);
    assert.equal(inspection.links[0].targetPath.toLowerCase(), pool.toLowerCase());
    assert.throws(
      () => assertCanonicalRootLinksSafe(root),
      error => error.code === 'ORBIT_CANONICAL_ROOT_LINK_REFUSED'
        && error.message.includes('ORBIT_PROJECT_ROOT')
        && error.message.includes('live agent worktree'),
    );
  } finally {
    removeLink(link);
  }
});

test('a Windows junction from the canonical root is explicitly detected and refused', { skip: !isWindows }, () => {
  const { root, pool } = fixture();
  const link = join(root, 'prompt-853-visual-worktree-junction');
  symlinkSync(pool, link, 'junction');
  try {
    const inspection = inspectCanonicalRootLinks(root);
    assert.equal(inspection.links.length, 1);
    assert.match(inspection.links[0].kind, /junction/i);
    assert.match(inspection.links[0].mechanism, /reparse.*junction/i);
    assert.throws(() => assertCanonicalRootLinksSafe(root), /junction.*unsafe|unsafe.*junction/i);
  } finally {
    removeLink(link, true);
  }
});

test('the all-project sweep removes only link entries and preserves the target', () => {
  const { root, pool } = fixture();
  const symlinkPath = join(root, 'symlink-link');
  const junctionPath = join(root, 'junction-link');
  symlinkSync(pool, symlinkPath, 'dir');
  if (isWindows) symlinkSync(pool, junctionPath, 'junction');
  const before = countTargetEntries(pool);
  const result = sweepCanonicalRootLinks({
    projects: { fixture: { path: root } },
    remove: true,
  });
  assert.equal(result.scannedProjects, 1);
  assert.equal(result.projectsWithLinks, 1);
  assert.equal(result.detected.length, isWindows ? 2 : 1);
  assert.equal(result.removed.length, result.detected.length);
  assert.equal(result.removalFailures.length, 0);
  assert.equal(countTargetEntries(pool), before);
  assert.equal(existsSync(join(pool, 'keep.txt')), true);
  assert.equal(existsSync(symlinkPath), false);
  if (isWindows) assert.equal(existsSync(junctionPath), false);
});

test('the guard source covers hardlinked directories as a separate mechanism', () => {
  const root = join(tmpdir(), 'orbit-hardlinked-directory-fixture');
  const worktrees = join(root, '.worktrees');
  const pool = join(worktrees, 'dependency-pool');
  const slot = join(pool, 'slot-2');
  const alias = join(root, 'alias');
  const inspection = inspectCanonicalRootLinks(root, {
    fs: {
      lstat(path) {
        if (path === root) return { isDirectory: () => true, isSymbolicLink: () => false, nlink: 1 };
        if (path === worktrees) return { isDirectory: () => true, isSymbolicLink: () => false, dev: 1, ino: 1 };
        if (path === pool) return { isDirectory: () => true, isSymbolicLink: () => false, dev: 1, ino: 2 };
        if (path === slot) return { isDirectory: () => true, isSymbolicLink: () => false, nlink: 2, dev: 1, ino: 3 };
        if (path === alias) return { isDirectory: () => true, isSymbolicLink: () => false, nlink: 2, dev: 1, ino: 3 };
        return null;
      },
      readdir(path) {
        if (path === root) return [{ name: 'alias', isDirectory: () => true, isSymbolicLink: () => false }];
        if (path === worktrees) return [{ name: 'dependency-pool', isDirectory: () => true, isSymbolicLink: () => false }];
        if (path === pool) return [{ name: 'slot-2', isDirectory: () => true, isSymbolicLink: () => false }];
        return [];
      },
    },
  });
  assert.equal(inspection.links.length, 1);
  assert.equal(inspection.links[0].kind, 'hardlinked-directory');
});
