import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ROOT_WATCH_BOUNDARY_NAMES,
  createProjectWatchIgnored,
  isIgnoredAtWatchRoot,
  projectWatchIgnored,
} from '../src/filewatch-ignore.js';

const ROOT = process.platform === 'win32' ? 'C:\\repo' : '/repo';
const joinRoot = (...parts) => [ROOT, ...parts].join(process.platform === 'win32' ? '\\' : '/');

test('root watch boundary ignores node_modules, git internals, build, and temp dirs', () => {
  for (const name of ['node_modules', '.git', 'dist', 'build', 'tmp', 'temp', 'out', 'coverage']) {
    assert.equal(projectWatchIgnored(joinRoot(name, 'x.js')), true, name);
    assert.ok(ROOT_WATCH_BOUNDARY_NAMES.has(name) || name === 'temp', name);
  }
  assert.equal(projectWatchIgnored(joinRoot('src', 'server.js')), false);
  assert.equal(projectWatchIgnored(joinRoot('src', 'build-css-if-stale.mjs')), false);
});

test('ignored directories are rejected at the watch-root first segment', () => {
  assert.equal(isIgnoredAtWatchRoot(joinRoot('node_modules'), [ROOT]), true);
  assert.equal(isIgnoredAtWatchRoot(joinRoot('.git', 'objects'), [ROOT]), true);
  assert.equal(isIgnoredAtWatchRoot(joinRoot('dist', 'bundle.js'), [ROOT]), true);
  assert.equal(isIgnoredAtWatchRoot(joinRoot('src', 'index.js'), [ROOT]), false);
  const ignored = createProjectWatchIgnored([ROOT]);
  assert.equal(ignored(joinRoot('tmp', 'scratch.txt')), true);
  assert.equal(ignored(joinRoot('COMPLETION_LOG.md')), false);
});
