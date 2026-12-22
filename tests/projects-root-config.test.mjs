import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { homedir } from 'node:os';

import {
  defaultProjectsRoot,
  findProjectsOutsideProjectsRoot,
  projectPathIsInsideProjectsRoot,
  resolveCanonicalProjectsRoot,
  setCanonicalProjectsRoot,
} from '../src/config.js';

test('resolveCanonicalProjectsRoot adopts existing parent Memtrace workspace', () => {
  const root = resolveCanonicalProjectsRoot({
    memtrace: { workspaceMode: 'parent', workspacePath: 'C:/Users/example/Sivants Projects' },
    projects: {
      orbit: { path: 'C:/Users/example/Orbit Projects/Orbit' },
    },
  });
  assert.equal(root.replace(/\\/g, '/'), 'C:/Users/example/Sivants Projects');
});

test('resolveCanonicalProjectsRoot falls back to OS projects directory on fresh install', () => {
  assert.equal(resolveCanonicalProjectsRoot({ projects: {} }), defaultProjectsRoot());
  assert.equal(defaultProjectsRoot(), join(homedir(), 'Projects'));
});

test('setCanonicalProjectsRoot syncs Memtrace parent workspace', () => {
  const config = {};
  const root = setCanonicalProjectsRoot(config, 'C:/Users/example/Work');
  assert.equal(root.replace(/\\/g, '/'), 'C:/Users/example/Work');
  assert.equal(config.projectsRoot.replace(/\\/g, '/'), 'C:/Users/example/Work');
  assert.equal(config.memtrace.workspaceMode, 'parent');
  assert.equal(config.memtrace.workspacePath.replace(/\\/g, '/'), 'C:/Users/example/Work');
});

test('findProjectsOutsideProjectsRoot reports registered projects outside default root', () => {
  const root = 'C:/Users/example/Sivants Projects';
  assert.equal(projectPathIsInsideProjectsRoot('C:/Users/example/Sivants Projects/App', root), true);
  assert.equal(projectPathIsInsideProjectsRoot('C:/Users/example/Orbit Projects/App', root), false);
  const outside = findProjectsOutsideProjectsRoot({
    app: { display_name: 'App', path: 'C:/Users/example/Sivants Projects/App' },
    stray: { display_name: 'Stray', path: 'C:/Users/example/Orbit Projects/Stray' },
  }, root);
  assert.deepEqual(outside.map((p) => p.slug), ['stray']);
});
