import test from 'node:test';
import assert from 'node:assert/strict';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  CLEANUP_PENDING_STALE_MS,
  SLOT_STATE_LEASE_MS,
  cleanupPendingSlotIsStale,
  ensureSlotStateLeaseSchema,
  enforceExpiredSlotStateLeases,
  listStaleCleanupPendingSlots,
  reclaimStaleCleanupPendingSlots,
} from '../src/slot-state-leases.js';

const NOW = Date.parse('2030-01-01T00:00:00.000Z');

function fixture() {
  const db = new DatabaseSync(':memory:');
  ensureSlotStateLeaseSchema(db);
  return db;
}

function addSlot(db, {
  slug = 'orbit',
  slotId = 1,
  state = 'cleanup-pending',
  updatedAt = new Date(NOW - 31_000).toISOString(),
  leaseExpiresAt = new Date(NOW + 14 * 60 * 1000).toISOString(),
} = {}) {
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id,
     released_from_queue_row_id, owner_run_token, owner_pid,
     owner_process_started_at, last_error, created_at, updated_at,
     lease_armed_at, lease_expires_at, lease_state)
    VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL,
      'stranded cleanup', ?, ?, ?, ?, ?)`)
    .run(slug, slotId, `/fixture/${slug}/slot-${slotId}`, state,
      updatedAt, updatedAt, updatedAt, leaseExpiresAt, state);
}

const confirmedClear = async () => ({
  rootedService: false,
  processes: [],
  services: [],
  processDiagnostics: [],
  gitDiagnostics: ['run branch unavailable for integration proof'],
  livenessProbe: 'confirmed-clear',
  unintegrated: false,
  dirty: false,
  diagnostics: ['run branch unavailable for integration proof'],
});

test('cleanup-pending auto-expire window is 30 seconds', () => {
  assert.equal(CLEANUP_PENDING_STALE_MS, 30_000);
  assert.equal(SLOT_STATE_LEASE_MS['cleanup-pending'], 30_000);
});

test('a slot stuck in cleanup-pending for more than 30s is stale even with a future lease', () => {
  const stale = {
    state: 'cleanup-pending',
    updated_at: new Date(NOW - 31_000).toISOString(),
    lease_expires_at: new Date(NOW + 14 * 60 * 1000).toISOString(),
  };
  const fresh = {
    state: 'cleanup-pending',
    updated_at: new Date(NOW - 5_000).toISOString(),
    lease_expires_at: new Date(NOW + 25_000).toISOString(),
  };
  assert.equal(cleanupPendingSlotIsStale(stale, NOW), true);
  assert.equal(cleanupPendingSlotIsStale(fresh, NOW), false);
});

test('reclaim recycles a stranded cleanup-pending slot so launches are not blocked', async () => {
  const db = fixture();
  addSlot(db, { slotId: 1, updatedAt: new Date(NOW - 31_000).toISOString() });
  addSlot(db, { slotId: 2, updatedAt: new Date(NOW - 5_000).toISOString() });
  assert.equal(listStaleCleanupPendingSlots(db, { now: NOW }).length, 1);

  const sweep = await reclaimStaleCleanupPendingSlots(db, {
    now: NOW,
    inspectProtection: confirmedClear,
  });
  assert.equal(sweep.expired, 1);
  assert.equal(sweep.outcomes[0].action, 'released');
  assert.equal(db.prepare("SELECT state FROM worktree_dependency_pool WHERE slot_id = 1").get().state, 'available');
  assert.equal(db.prepare("SELECT state FROM worktree_dependency_pool WHERE slot_id = 2").get().state, 'cleanup-pending');
});

test('lease enforcement also recycles stale cleanup-pending slots with unexpired leases', async () => {
  const db = fixture();
  addSlot(db, { slotId: 3, updatedAt: new Date(NOW - 45_000).toISOString() });
  const sweep = await enforceExpiredSlotStateLeases(db, {
    now: NOW,
    inspectProtection: confirmedClear,
  });
  assert.ok(sweep.expired >= 1);
  assert.equal(sweep.outcomes[0].action, 'released');
  assert.equal(db.prepare("SELECT state FROM worktree_dependency_pool WHERE slot_id = 3").get().state, 'available');
});
