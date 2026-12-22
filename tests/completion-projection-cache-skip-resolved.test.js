// #4699 — regression tests for skipping the redundant re-resolve of already-judged
// stale-negative entries in the projection backfill (_backfillNullTerminalReasons).
//
// A "stale-negative" is a DB-only projection entry that carries an attributed hex
// commit (reported_commit_hash) AND a persisted FAILED / WORK_NOT_COMMITTED
// terminal_reason. Before #4699 every rebuild re-ran the injected git resolver for
// each such entry, reproducing the same negative verdict — a permanent per-rebuild
// git tax. #4699 stamps `resolvedForCommit` on the persisted terminalReason and skips
// the re-resolve when the attributed commit is unchanged, while preserving the #3424
// heal (a NEW attributed commit still re-resolves and can flip to SHIPPED).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git as sanitizedGit } from './helpers/git.mjs';

import { updateProjectionCacheIncremental } from '../src/completion-projection-cache.js';

const COMMIT_A = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const COMMIT_B = 'f9e8d7c6b5a4f9e8d7c6b5a4f9e8d7c6b5a4f9e8';

function git(cwd, args) {
  sanitizedGit(cwd, args);
}

// Builds a temp git repo + in-memory DB shims wired the same way server.js wires
// updateProjectionCacheIncremental. `rowsSpec` entries drive getPromptRowsPaged;
// `store` simulates the persisted terminal_reason column (round-trips back into the
// rows on the next build); `verdicts` lets a test control what the resolver returns.
function makeHarness() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-skip-resolved-'));
  const repo = join(root, 'repo');
  const cacheRoot = join(root, 'cache');
  const completionLogPath = join(repo, 'COMPLETION_LOG.md');
  mkdirSync(repo, { recursive: true });

  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'orbit@example.test']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  // A manual (untagged) commit so HEAD exists and canIncrement works on later builds.
  // It tags no prompt number, so every #NNN below falls through to the DB-only path.
  writeFileSync(join(repo, 'seed.txt'), 'seed', 'utf8');
  git(repo, ['add', 'seed.txt']);
  git(repo, ['commit', '-m', 'chore: seed repo']);
  writeFileSync(completionLogPath, '# Completion Log\n', 'utf8');

  const store = new Map();       // queueRowId -> persisted terminal_reason object
  const statusStore = new Map(); // queueRowId -> row status
  const verdicts = new Map();    // queueRowId -> verdict the resolver returns
  const resolverCalls = [];      // { id, commit } per resolver invocation
  const rowsSpec = [];           // [{ id, number, status, commit }]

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
      resolveTerminalReasonFn: async (entry) => {
        resolverCalls.push({ id: entry.queueRowId, commit: entry.commit });
        // has() (not ??) so a test can force an explicit null verdict (resolver found
        // nothing) — `null ?? default` would swallow it into the default FAILED verdict.
        if (verdicts.has(entry.queueRowId)) return verdicts.get(entry.queueRowId);
        return { state: 'FAILED', headline: 'Failed again', evidence: { commit: null } };
      },
    });
  }

  function callsFor(id) {
    return resolverCalls.filter((c) => c.id === id);
  }

  return {
    run, rowsSpec, store, statusStore, verdicts, resolverCalls, callsFor,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function seedFailed(h, id, number, commit) {
  h.statusStore.set(id, 'failed');
  h.store.set(id, { state: 'FAILED', headline: 'Failed', evidence: { commit: null } });
  h.rowsSpec.push({ id, number, status: 'failed', commit });
}

test('stale-negative with unchanged commit is re-resolved once then skipped', async () => {
  const h = makeHarness();
  try {
    seedFailed(h, 5, 5, COMMIT_A);

    await h.run(); // first build: no marker yet → resolves once
    assert.equal(h.callsFor(5).length, 1, 'first build resolves the stale-negative once');
    // Marker stamped + persisted against the attributed commit.
    assert.equal(h.store.get(5).resolvedForCommit, COMMIT_A, 'resolvedForCommit stamped on persisted reason');
    assert.ok(h.store.get(5).resolvedAt, 'resolvedAt stamped on persisted reason');

    await h.run(); // second build: marker matches entry.commit → SKIP
    assert.equal(h.callsFor(5).length, 1, 'second build does NOT re-resolve the unchanged stale-negative');

    await h.run(); // third build: still skipped
    assert.equal(h.callsFor(5).length, 1, 'third build still skips — permanent per-rebuild tax removed');
  } finally {
    h.cleanup();
  }
});

test('#3424 heal preserved — a NEW attributed commit re-resolves and can flip to SHIPPED', async () => {
  const h = makeHarness();
  try {
    seedFailed(h, 7, 7, COMMIT_A);

    await h.run();
    assert.equal(h.callsFor(7).length, 1);
    assert.equal(h.store.get(7).resolvedForCommit, COMMIT_A);

    await h.run(); // unchanged → skipped
    assert.equal(h.callsFor(7).length, 1);

    // A new commit gets attributed to the row (the heal case). Resolver now returns SHIPPED.
    h.rowsSpec[0].commit = COMMIT_B;
    h.verdicts.set(7, { state: 'SHIPPED', headline: 'Shipped', evidence: { commit: COMMIT_B } });

    const payload = await h.run();
    assert.equal(h.callsFor(7).length, 2, 'a NEW attributed commit re-resolves (heal not lost)');
    assert.equal(h.callsFor(7)[1].commit, COMMIT_B, 'the re-resolve ran against the new commit');
    const entry = payload.entries.find((e) => e.queueRowId === 7);
    assert.equal(entry.finalState, 'SHIPPED', 'flip promotes finalState to SHIPPED');
    assert.equal(entry.status, 'completed', 'flip promotes status to completed');
    assert.equal(h.statusStore.get(7), 'completed', 'DB row promoted to completed');
  } finally {
    h.cleanup();
  }
});

test('null-partial entries still resolve every build (no marker gating)', async () => {
  const h = makeHarness();
  try {
    // A partial row with no commit and no persisted reason — the original backfill case.
    h.statusStore.set(9, 'partial');
    h.rowsSpec.push({ id: 9, number: 9, status: 'partial', commit: null, updatedAt: '2026-07-02 00:00:01' });
    h.verdicts.set(9, null); // resolver finds nothing yet → stays partial, still gets CALLED

    await h.run();
    assert.equal(h.callsFor(9).length, 1, 'null-partial resolved on first build');

    // Force a genuine rebuild (a truly-unchanged rebuild short-circuits at state-unchanged
    // before backfill runs). The null-partial must resolve AGAIN — the resolvedForCommit
    // marker only gates stale-negatives, never null-partials.
    h.rowsSpec[0].updatedAt = '2026-07-02 00:05:00';
    await h.run();
    assert.equal(h.callsFor(9).length, 2, 'null-partial still resolved on the next real rebuild (not gated)');
  } finally {
    h.cleanup();
  }
});

test('warm rebuild with N pre-resolved stale-negatives calls the resolver 0 times for them', async () => {
  const h = makeHarness();
  try {
    const ids = [];
    for (let i = 0; i < 20; i++) {
      const id = 100 + i;
      ids.push(id);
      seedFailed(h, id, id, COMMIT_A);
    }

    await h.run(); // cold: resolves each once and stamps the marker
    for (const id of ids) assert.equal(h.callsFor(id).length, 1, `id ${id} resolved once on cold build`);

    const before = h.resolverCalls.length;
    await h.run(); // warm: every marker matches → 0 resolver calls
    const warmCalls = h.resolverCalls.length - before;
    assert.equal(warmCalls, 0, 'warm rebuild spawns the git resolver 0 times for pre-resolved stale-negatives');
  } finally {
    h.cleanup();
  }
});
