// Missing metadata is not evidence of a competing attempt (2026-08-30).
//
// When a run's worktree and branch are both provably absent, Orbit retires the
// ownership record so the row can launch again. That retirement is fenced
// against a rival attempt by comparing the lifecycle's ownership with the
// ownership stored on the prompt's metadata. If the metadata is GONE, the
// comparison cannot succeed -- so the fence refuses, forever, and the row is
// permanently unlaunchable. It burns its three attempts on an impossible check
// and reports "FAILED / attempts 3 of 3 / attempt-fence-mismatch".
//
// Measured live: worldgen q11229 (#57) and hereforit q11226 (#1461) both wedged
// this way; the second had ALREADY shipped 7208a87c to origin/master and still
// showed as failed. Absence of a claim is not a rival claim. The fences that
// actually prove a rival -- a DIFFERENT recorded ownership, a different live
// launch attempt, an external claim -- are unchanged and still refuse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {
  ensureRunLifecycleSchema,
  retireAbsentRunOwnershipTransaction,
} from '../src/worktree-run-isolation.js';

const OWNERSHIP = {
  slug: 'worldgen',
  queueRowId: 11229,
  runToken: 'run-c58a84c3',
  launchAttemptId: 'f3cda947-699b-41f5-8da5-595595df91dd',
  runBranch: 'run/q11229',
  worktreePath: 'C:\Sivants Projects\worldgen\.worktrees\run-q11229',
};

function fixture({ metadata, launchAttemptId = null } = {}) {
  const db = new Database(':memory:');
  ensureRunLifecycleSchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS prompts (id INTEGER PRIMARY KEY, metadata TEXT, launch_attempt_id TEXT)`);
  db.prepare('INSERT INTO prompts (id, metadata, launch_attempt_id) VALUES (?, ?, ?)')
    .run(OWNERSHIP.queueRowId, metadata === undefined ? null : JSON.stringify(metadata), launchAttemptId);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO worktree_run_lifecycle
      (queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at, created_at, updated_at)
      VALUES (?, ?, 'orphaned', ?, NULL, NULL, ?, ?)`)
    .run(OWNERSHIP.queueRowId, OWNERSHIP.slug, JSON.stringify(OWNERSHIP), now, now);
  return db;
}

function retire(db) {
  const lifecycle = db.prepare('SELECT * FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(OWNERSHIP.queueRowId);
  return retireAbsentRunOwnershipTransaction(db, { queueRowId: OWNERSHIP.queueRowId, ownership: OWNERSHIP, lifecycle });
}

test('an absent ownership record retires when the prompt records no rival claim', () => {
  const db = fixture({ metadata: {} });
  try {
    const result = retire(db);
    assert.equal(result.ok, true, 'missing metadata is not a rival attempt');
  } finally { db.close(); }
});

test('a prompt with no metadata at all retires too', () => {
  const db = fixture({ metadata: undefined });
  try {
    assert.equal(retire(db).ok, true);
  } finally { db.close(); }
});

test('a DIFFERENT recorded ownership still refuses', () => {
  const db = fixture({
    metadata: { worktreeRunOwnership: { ...OWNERSHIP, launchAttemptId: 'a-newer-attempt' } },
  });
  try {
    const result = retire(db);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'attempt-fence-mismatch');
  } finally { db.close(); }
});

test('a live launch attempt pointer that is not ours still refuses', () => {
  const db = fixture({ metadata: {}, launchAttemptId: 'someone-elses-attempt' });
  try {
    const result = retire(db);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'attempt-fence-mismatch');
  } finally { db.close(); }
});
