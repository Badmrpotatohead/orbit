import test from 'node:test';
import assert from 'node:assert/strict';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  ensureIntegrationTransactionSchema,
  setTransactionState,
} from '../src/worktree-run-integration.js';
import { resolveCanonicalCompletionEvidence } from '../src/canonical-completion-resolver.js';

const INTEGRATED = 'a'.repeat(40);
const UNREACHABLE = 'b'.repeat(40);

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, metadata TEXT)");
  ensureIntegrationTransactionSchema(db);
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (6338, 'orbit', 'finalizing', '{}')").run();
  db.prepare(`INSERT INTO run_integration_transactions
    (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
     integrated_commit_hash, state, created_at, updated_at)
    VALUES (6338, 'orbit', 'refs/heads/master', 'run/q6338', ?, ?, ?, 'row_recorded', 'fixture', 'fixture')`)
    .run(INTEGRATED, INTEGRATED, null);
  return db;
}

function reachableGit(projectRoot, args) {
  assert.equal(projectRoot, 'fixture-root');
  if (args[0] === 'rev-parse') return { ok: true, stdout: INTEGRATED, stderr: '' };
  if (args[0] === 'merge-base') return { ok: true, stdout: '', stderr: '' };
  throw new Error(`unexpected git command: ${args.join(' ')}`);
}

test('complete is rejected without an integrated commit hash', () => {
  const db = fixture();
  try {
    assert.throws(
      () => setTransactionState(db, 6338, 'complete', {}, { projectRoot: 'fixture-root', runGit: reachableGit }),
      /requires integrated_commit_hash/,
    );
  } finally {
    db.close();
  }
});

test('complete is rejected when its integrated hash is not reachable from canonical_ref', () => {
  const db = fixture();
  try {
    db.prepare('UPDATE run_integration_transactions SET integrated_commit_hash = ? WHERE queue_row_id = 6338').run(UNREACHABLE);
    assert.throws(
      () => setTransactionState(db, 6338, 'complete', {}, {
        projectRoot: 'fixture-root',
        runGit: (projectRoot, args) => {
          if (args[0] === 'rev-parse') return { ok: true, stdout: INTEGRATED, stderr: '' };
          if (args[0] === 'merge-base') return { ok: false, stdout: '', stderr: 'not an ancestor' };
          throw new Error(`unexpected git command: ${args.join(' ')}`);
        },
      }),
      /commit-not-reachable/,
    );
  } finally {
    db.close();
  }
});

test('schema rejects a direct complete row without an integrated commit hash', () => {
  const db = fixture();
  try {
    assert.throws(() => db.prepare(`INSERT INTO run_integration_transactions
      (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
       state, created_at, updated_at)
      VALUES (6339, 'orbit', 'refs/heads/master', 'run/q6339', ?, ?, 'complete', 'fixture', 'fixture')`)
      .run(INTEGRATED, INTEGRATED), /integrated_commit_hash/);
  } finally {
    db.close();
  }
});

test('integrated-but-unpublished remains distinct from never integrated', () => {
  const integrated = resolveCanonicalCompletionEvidence({
    identity: {
      project: 'orbit', queueRowId: 6338, promptNumber: '6338', canonicalRef: 'refs/heads/master',
      baselineCommit: UNREACHABLE, sourceNode: 'fixture-node',
      startedAt: '2026-08-14T00:00:00.000Z', completedAt: '2026-08-14T00:01:00.000Z',
    },
    candidate: {
      hash: INTEGRATED, exists: true, committedAt: '2026-08-14T00:00:30.000Z',
      reachableFromCanonicalRef: true, ownedPatchPresentOnCanonicalRef: true,
      attribution: { promptNumber: '6338', durableQueueRowAttribution: true, timeWindowMatches: true, sourceNode: 'fixture-node', ownedPatchMatches: true },
    },
    upstream: { required: true, fetchOk: true, containsCommit: false },
  });
  assert.equal(integrated.verdict, 'integrated_not_published');
  assert.notEqual(resolveCanonicalCompletionEvidence({}).verdict, 'integrated_not_published');
});
