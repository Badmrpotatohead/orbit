// #8030 — pre-push may borrow dependencies, but only its disposable gate checkout
// ever links them. Plain `git worktree add` checkouts must not need node_modules.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { resolveDependencySource } from '../scripts/run-pre-push-at-refs.mjs';
import { registerManagedWorktreeLocation } from '../src/managed-worktree-locations.js';

function withLayout(body) {
  const root = mkdtempSync(path.join(tmpdir(), 'orbit-pre-push-deps-8030-'));
  const canonical = path.join(root, 'canonical');
  const worktree = path.join(canonical, '.worktrees', 'run-q8030');
  mkdirSync(path.join(canonical, '.git'), { recursive: true });
  mkdirSync(worktree, { recursive: true });
  try {
    return body({ canonical, worktree, commonGitDir: path.join(canonical, '.git') });
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

function resolve({ worktree, commonGitDir }) {
  return resolveDependencySource({ repoRoot: worktree, commonGitDir });
}

test('prefers dependencies belonging to the pushing worktree', () => {
  withLayout((layout) => {
    const local = path.join(layout.worktree, 'node_modules');
    const canonical = path.join(layout.canonical, 'node_modules');
    mkdirSync(local, { recursive: true });
    mkdirSync(canonical, { recursive: true });

    const resolution = resolve(layout);
    assert.equal(resolution.path, local);
    assert.equal(resolution.source, 'pushing worktree');
  });
});

test('borrows the main worktree dependencies when a plain worktree has none', () => {
  withLayout((layout) => {
    const canonical = path.join(layout.canonical, 'node_modules');
    mkdirSync(canonical, { recursive: true });

    const resolution = resolve(layout);
    assert.equal(resolution.path, canonical);
    assert.equal(resolution.source, 'main worktree');
    assert.equal(existsSync(path.join(layout.worktree, 'node_modules')), false,
      'resolution must never create a link in the pushing worktree');
  });
});

test('uses a ready dependency-pool slot only after both worktree locations are absent', () => {
  withLayout((layout) => {
    const slot = path.join(layout.canonical, '.worktrees', 'dependency-pool', 'slot-2', 'node_modules');
    mkdirSync(slot, { recursive: true });

    const resolution = resolve(layout);
    assert.equal(resolution.path, slot);
    assert.equal(resolution.source, 'dependency-pool slot');
  });
});

test('names every attempted dependency location when none is available', () => {
  withLayout((layout) => {
    assert.throws(() => resolve(layout), (error) => {
      assert.match(error.message, /pushing worktree/);
      assert.match(error.message, new RegExp(path.join(layout.worktree, 'node_modules').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.match(error.message, /main worktree/);
      assert.match(error.message, new RegExp(path.join(layout.canonical, 'node_modules').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.match(error.message, /dependency-pool slot/);
      assert.match(error.message, /slot-\*.*node_modules/);
      return true;
    });
  });
});

test('discovers a registered external pool without adding dependencies to the pushing tree', () => {
  withLayout(layout => {
    const location = registerManagedWorktreeLocation(layout.canonical, { projectId: 'external-push-fixture' });
    const dependencies = path.join(location.root, 'dependency-pool', 'slot-1', 'node_modules');
    mkdirSync(dependencies, { recursive: true });
    assert.equal(resolve(layout).path, dependencies);
    assert.equal(existsSync(path.join(layout.worktree, 'node_modules')), false);
  });
});
