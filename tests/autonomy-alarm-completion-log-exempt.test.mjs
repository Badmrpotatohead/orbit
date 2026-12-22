import test from 'node:test';
import assert from 'node:assert/strict';

import { STALL_DETECTOR_CONDITIONS } from '../src/autonomy-stall-detector.js';
import { isOrbitManagedPath } from '../src/git-exclude.js';

const DIRTY = STALL_DETECTOR_CONDITIONS.find(condition => condition.id === 'canonical-worktree-dirty');

function state(slug, dirtyPaths) {
  return {
    slug,
    path: `C:/Sivants Projects/${slug}`,
    branch: 'master',
    currentBranch: 'master',
    upstream: 'origin/master',
    ahead: 0,
    dirtyPaths,
  };
}

function detect(states) {
  return DIRTY.detect({ gitStates: async () => ({ states }) });
}

test('a checkout dirty only with COMPLETION_LOG.md raises no autonomy alarm', async () => {
  const { candidates } = await detect([state('orbit', ['COMPLETION_LOG.md'])]);
  assert.deepEqual(candidates, []);
});

test('the exemption survives Windows separators and leading ./', async () => {
  const { candidates } = await detect([
    state('maddie', ['.\\COMPLETION_LOG.md']),
    state('qubic', ['./COMPLETION_LOG.md']),
  ]);
  assert.deepEqual(candidates, []);
});

test('a real dirty path still alarms, and the log is excluded from its count', async () => {
  const { candidates } = await detect([state('orbit', ['COMPLETION_LOG.md', 'src/server.js'])]);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].metadata.dirtyCount, 1);
  assert.deepEqual(candidates[0].metadata.paths, ['src/server.js']);
  assert.match(candidates[0].diagnosis, /is dirty \(1 path: src\/server\.js\)/);
});

test('every inspected project stays in reconcile scope so cleared alarms still clear', async () => {
  const { reconcileScope } = await detect([
    state('orbit', ['COMPLETION_LOG.md']),
    state('maddie', ['src/app.js']),
  ]);
  assert.deepEqual([...reconcileScope.projects].sort(), ['maddie', 'orbit']);
});

// The exemption is scoped to the alarm on purpose. COMPLETION_LOG.md must stay a
// normal tracked file so canonical worktree sync keeps carrying it back; promoting
// it to an Orbit-managed path would silently stop that. Guarded here as well as in
// tests/orbit-managed-drift-6167.test.mjs so the two cannot drift apart.
test('COMPLETION_LOG.md is still not an Orbit-managed path', () => {
  assert.equal(isOrbitManagedPath('COMPLETION_LOG.md'), false);
  assert.equal(isOrbitManagedPath('COMPLETION_LOG.Builder.md'), false);
  assert.equal(isOrbitManagedPath('COMPLETION_LOG.Builder.archive.md'), false);
  assert.equal(isOrbitManagedPath('COMPLETION_LOG.archive.md'), true);
});

// Orbit's own Codex MCP config sync writes this file, so a checkout is not
// drifting when it appears. It raised a standing alarm in every synced project.
// The claim is scoped to the one managed file: the rest of .codex/ is the user's
// and must still register as real drift.
test('the Orbit-written Codex MCP config is managed, the rest of .codex is not', () => {
  assert.equal(isOrbitManagedPath('.codex/orbit-mcp-managed.json'), true);
  assert.equal(isOrbitManagedPath('.codex/config.toml'), false);
  assert.equal(isOrbitManagedPath('.codex/'), false);
});
