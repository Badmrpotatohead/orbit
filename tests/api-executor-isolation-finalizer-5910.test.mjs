import test from 'node:test';
import assert from 'node:assert/strict';

import { finalizeApiExecutorIsolation } from '../src/api-executor-isolation-finalizer.js';

for (const runner of ['grok', 'deepseek']) {
  test(`${runner} API success releases in-process ownership and publishes the integrated identity`, async () => {
    const calls = [];
    const outcome = await finalizeApiExecutorIsolation({
      isolatedWorktree: `C:/worktrees/${runner}`,
      status: 'completed',
      attributedCommit: 'a'.repeat(40),
      releaseOwner: () => calls.push('release-owner'),
      integrate: async commit => {
        calls.push(`integrate:${commit}`);
        return {
          state: 'integrated',
          result: { implementationCommit: commit, integrationCommit: 'b'.repeat(40) },
        };
      },
      cleanup: async () => { calls.push('cleanup'); return { ok: true }; },
    });
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.commit, 'b'.repeat(40));
    assert.deepEqual(calls, ['release-owner', `integrate:${'a'.repeat(40)}`]);
  });
}

test('API partial work integrates but preserves its partial verdict', async () => {
  const outcome = await finalizeApiExecutorIsolation({
    isolatedWorktree: 'C:/worktrees/partial',
    status: 'partial',
    attributedCommit: 'c'.repeat(40),
    integrate: async () => ({
      state: 'integrated',
      result: { integrationCommit: 'd'.repeat(40) },
    }),
  });
  assert.equal(outcome.status, 'partial');
  assert.equal(outcome.commit, 'd'.repeat(40));
});

test('API integration conflict is terminal partial and preserves the run branch', async () => {
  let cleaned = false;
  const outcome = await finalizeApiExecutorIsolation({
    isolatedWorktree: 'C:/worktrees/conflict',
    status: 'completed',
    attributedCommit: 'e'.repeat(40),
    integrate: async () => ({ state: 'conflict', conflictFiles: ['src/server.js'] }),
    cleanup: async () => { cleaned = true; },
  });
  assert.equal(outcome.status, 'partial');
  assert.equal(outcome.commit, 'e'.repeat(40));
  assert.equal(outcome.preserveRunBranch, true);
  assert.equal(cleaned, false);
});

test('API failure releases the slot without integrating failed work', async () => {
  const calls = [];
  const outcome = await finalizeApiExecutorIsolation({
    isolatedWorktree: 'C:/worktrees/failed',
    status: 'failed',
    releaseOwner: () => calls.push('release-owner'),
    integrate: async () => { calls.push('integrate'); },
    cleanup: async () => { calls.push('cleanup'); return { ok: true }; },
  });
  assert.equal(outcome.status, 'failed');
  assert.deepEqual(calls, ['release-owner', 'cleanup']);
});
