// #4726 — the projection stale-negative backfill must gather git/FS inputs ONCE per
// rebuild via prepareSharedResolveContextFn, then classify every qualifying entry from
// that shared snapshot. These tests assert the module-level contract that makes the
// event-loop-blocking per-entry git spawn impossible:
//   1. the preparer is called exactly ONCE per rebuild (not once per entry), and it
//      receives the qualifying entry set;
//   2. each per-entry resolver invocation receives that same shared context object;
//   3. when the preparer returns null (e.g. git rev-list HEAD failed), the backfill is
//      SKIPPED for that pass rather than falling back to per-entry resolution.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git as sanitizedGit } from './helpers/git.mjs';

import { updateProjectionCacheIncremental } from '../src/completion-projection-cache.js';

const COMMIT_A = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

function git(cwd, args) {
  sanitizedGit(cwd, args);
}

function makeHarness({ sharedContext = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-shared-resolve-'));
  const repo = join(root, 'repo');
  const cacheRoot = join(root, 'cache');
  const completionLogPath = join(repo, 'COMPLETION_LOG.md');
  mkdirSync(repo, { recursive: true });

  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'orbit@example.test']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'seed.txt'), 'seed', 'utf8');
  git(repo, ['add', 'seed.txt']);
  git(repo, ['commit', '-m', 'chore: seed repo']);
  writeFileSync(completionLogPath, '# Completion Log\n', 'utf8');

  const store = new Map();
  const statusStore = new Map();
  const rowsSpec = [];
  const prepareCalls = [];   // one entry per prepareSharedResolveContextFn invocation
  const resolverCtxSeen = []; // the sharedCtx each resolver call received
  // null sharedContext lets a test simulate "git rev-list failed → skip this pass".
  const preparerReturns = sharedContext;

  function makeRow(spec) {
    return {
      id: spec.id,
      prompt_number: String(spec.number),
      status: statusStore.get(spec.id) ?? spec.status,
      model: 'test-model',
      metadata: '{}',
      content: `[Orbit] Prompt #${spec.number} — Test`,
      started_at: '2026-07-02 00:00:00',
      completed_at: '2026-07-02 00:00:01',
      updated_at: spec.updatedAt || '2026-07-02 00:00:01',
      expected_outcome: 'commit',
      error: null,
      terminal_reason: store.has(spec.id) ? JSON.stringify(store.get(spec.id)) : null,
      apollo_autopsy: null,
      reported_commit_hash: spec.commit || null,
      commit_verified_hash: null,
      sandbox_session_id: null,
    };
  }

  async function run() {
    return updateProjectionCacheIncremental('orbit', {
      projectPath: repo,
      baseDir: cacheRoot,
      completionLogPath,
      getPromptRowsPaged: () => rowsSpec.map(makeRow),
      getTerminalReasonFn: (id) => store.get(id) ?? null,
      setTerminalReasonFn: (id, reason) => { store.set(id, reason); },
      getRowStatusFn: (id) => statusStore.get(id) ?? null,
      setRowStatusFn: (id) => { statusStore.set(id, 'completed'); },
      prepareSharedResolveContextFn: async (entries) => {
        prepareCalls.push({ count: Array.isArray(entries) ? entries.length : -1 });
        return preparerReturns; // {} truthy shared ctx, or null to force a skip
      },
      resolveTerminalReasonFn: async (entry, sharedCtx) => {
        resolverCtxSeen.push(sharedCtx);
        return { state: 'FAILED', headline: 'Failed again', evidence: { commit: null } };
      },
    });
  }

  return {
    run, rowsSpec, store, statusStore, prepareCalls, resolverCtxSeen,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function seedStaleNegative(h, id, number, commit) {
  h.statusStore.set(id, 'failed');
  h.store.set(id, { state: 'WORK_NOT_COMMITTED', headline: 'No commit', evidence: { commit: null } });
  h.rowsSpec.push({ id, number, status: 'failed', commit });
}

test('prepareSharedResolveContextFn is called ONCE per rebuild and every resolver sees the shared ctx', async () => {
  const sentinel = { marker: 'shared-ctx' };
  const h = makeHarness({ sharedContext: sentinel });
  try {
    for (let i = 0; i < 5; i++) seedStaleNegative(h, 200 + i, 200 + i, COMMIT_A);

    await h.run();

    assert.equal(h.prepareCalls.length, 1, 'the shared preparer runs exactly once for the whole qualifying set');
    assert.equal(h.prepareCalls[0].count, 5, 'the preparer receives all qualifying stale-negatives up front');
    assert.equal(h.resolverCtxSeen.length, 5, 'each stale-negative is still resolved');
    for (const ctx of h.resolverCtxSeen) {
      assert.strictEqual(ctx, sentinel, 'every per-entry resolver call receives the ONE shared context object');
    }
  } finally {
    h.cleanup();
  }
});

test('a null shared context (git unavailable) skips the backfill pass instead of resolving per-entry', async () => {
  const h = makeHarness({ sharedContext: null });
  try {
    seedStaleNegative(h, 300, 300, COMMIT_A);

    await h.run();

    assert.equal(h.prepareCalls.length, 1, 'the preparer was invoked');
    assert.equal(h.resolverCtxSeen.length, 0, 'no per-entry resolve ran when the shared context could not be built');
    // The persisted reason is untouched (no marker stamped) — it will retry next rebuild.
    assert.equal(h.store.get(300).resolvedForCommit, undefined, 'no marker stamped on a skipped pass');
  } finally {
    h.cleanup();
  }
});
