// #6817 — an escalation nobody ever closes is not an escalation, it is a log
// line with a table. This one drives Needs You (src/server.js feeds
// listSlotOwnershipEscalations into buildNeedsYouInventoryAsync), so an entry
// that outlives its own condition is a permanent false alarm in the operator's
// queue.
//
// Measured 2026-08-29: worktree_slot_ownership_escalations held 206 rows, 177
// still open, oldest 2026-08-12. By class: 78 worktree-inspection-uncertain,
// 44 unintegrated-run-branch, 39 rooted-service, 11 live-owner-divergence,
// 5 process-identity-uncertain. The 39 rooted-service entries name processes
// that were verified dead — 12 of 12 pids — and the slots they name re-derive
// as process-free on a fresh probe. Nothing closed any of them because only
// the reconciler's repair path resolves escalations; the lease-enforcement
// path, which raises most of them, never did.
//
// This adds no sweeper. Closure happens on the existing enforcement read: when
// the lease is re-derived and the condition it recorded is no longer true, the
// stale entry resolves in the same pass that observed the change.
import test from 'node:test';
import assert from 'node:assert/strict';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  ensureSlotStateLeaseSchema,
  enforceExpiredSlotLease,
} from '../src/slot-state-leases.js';

const NOW = Date.parse('2030-01-01T00:00:00.000Z');

function fixture() {
  const db = new DatabaseSync(':memory:');
  ensureSlotStateLeaseSchema(db);
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id,
     released_from_queue_row_id, owner_run_token, owner_pid,
     owner_process_started_at, last_error, created_at, updated_at,
     lease_armed_at, lease_expires_at, lease_state)
    VALUES ('orbit', 1, '/fixture/orbit/slot-1', 'cleanup-pending', NULL, NULL, NULL, NULL, NULL,
      'orbit slot 1 lease expired with a live process (pids 39040, 57208) rooted in /fixture/orbit/slot-1',
      ?, ?, ?, ?, 'cleanup-pending')`)
    .run(new Date(NOW - 3_600_000).toISOString(), new Date(NOW - 3_600_000).toISOString(),
      new Date(NOW - 3_600_000).toISOString(), new Date(NOW - 3_590_000).toISOString());
  return db;
}

function openEscalation(db, divergenceClass) {
  const at = new Date(NOW - 3_500_000).toISOString();
  db.prepare(`INSERT INTO worktree_slot_ownership_escalations
    (dedupe_key, slug, slot_id, queue_row_id, divergence_class, status, named_owner,
     action, detail, retry_after, first_seen_at, last_seen_at, resolved_at)
    VALUES (?, 'orbit', 1, NULL, ?, 'open', 'Orbit queue operations',
      'act', 'recorded when it was true', ?, ?, ?, NULL)`)
    .run(`slot-lease:orbit:1:ownerless:${divergenceClass}`, divergenceClass, at, at, at);
}

function statuses(db) {
  return db.prepare(`SELECT divergence_class, status FROM worktree_slot_ownership_escalations
    ORDER BY divergence_class`).all();
}

const slotRow = db => db.prepare("SELECT * FROM worktree_dependency_pool WHERE slug = 'orbit' AND slot_id = 1").get();

const clean = async () => ({
  rootedService: false,
  processes: [],
  services: [],
  processDiagnostics: [],
  gitDiagnostics: [],
  livenessProbe: 'confirmed-clear',
  unintegrated: false,
  dirty: false,
  dirtyPaths: 0,
  holdReasons: [],
  diagnostics: [],
});

const dirtyOnly = async () => ({
  ...(await clean()),
  unintegrated: true,
  dirty: true,
  dirtyPaths: 3,
  holdReasons: ['dirty-working-tree'],
  runBranch: 'run/q11050',
  runBranchSource: 'worktree-head',
  integrationStatus: 'integrated',
  integrationRef: 'refs/remotes/origin/master',
});

test('releasing a slot closes the escalations that were holding it', async () => {
  const db = fixture();
  try {
    openEscalation(db, 'rooted-service');
    openEscalation(db, 'worktree-inspection-uncertain');

    const outcome = await enforceExpiredSlotLease(db, slotRow(db), {
      now: NOW,
      force: true,
      inspectProtection: clean,
      ownerIsLive: false,
    });
    assert.equal(outcome.action, 'released');
    for (const row of statuses(db)) {
      assert.equal(row.status, 'resolved', `${row.divergence_class} outlived the condition it recorded`);
    }
  } finally {
    db.close();
  }
});

test('a re-derived slot keeps only the escalation that is still true', async () => {
  const db = fixture();
  try {
    // Recorded when a process really was rooted in the tree. That process is
    // dead now and the tree is merely dirty: one of these two is still true.
    openEscalation(db, 'rooted-service');

    const outcome = await enforceExpiredSlotLease(db, slotRow(db), {
      now: NOW,
      force: true,
      inspectProtection: dirtyOnly,
      ownerIsLive: false,
    });
    assert.equal(outcome.action, 'quarantined');
    assert.equal(outcome.reason, 'dirty-working-tree');

    const byClass = Object.fromEntries(statuses(db).map(row => [row.divergence_class, row.status]));
    assert.equal(byClass['rooted-service'], 'resolved',
      'the dead-process claim is refuted by this very pass and must not stay in Needs You');
    assert.equal(byClass['dirty-working-tree'], 'open',
      'the condition that IS true is still raised');
  } finally {
    db.close();
  }
});
