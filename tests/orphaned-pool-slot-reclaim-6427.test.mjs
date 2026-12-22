import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  auditSlotStateExits,
  SLOT_STATE_EXIT_TRANSITIONS,
} from '../src/operator-action-coverage.js';
import {
  ensureSlotStateLeaseSchema,
  enforceExpiredSlotLease,
  enforceExpiredSlotStateLeases,
} from '../src/slot-state-leases.js';
import { NATIVE_VERIFICATION_POOL_STATES } from '../src/worktree-isolation-contracts.js';

const NOW = Date.parse('2030-01-01T00:00:00.000Z');
const EXPIRED = '2029-12-31T23:00:00.000Z';

function fixture() {
  const db = new DatabaseSync(':memory:');
  ensureSlotStateLeaseSchema(db);
  return db;
}

function addOwnerlessSlot(db, { slug = 'canary-c', slotId = 2 } = {}) {
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id,
     released_from_queue_row_id, owner_run_token, owner_pid,
     owner_process_started_at, last_error, created_at, updated_at,
     lease_armed_at, lease_expires_at, lease_state)
    VALUES (?, ?, ?, 'cleanup-pending', NULL, NULL, NULL, NULL, NULL,
      ?, ?, ?, ?, ?, 'cleanup-pending')`)
    .run(slug, slotId, `/fixture/${slug}/slot-${slotId}`,
      `${slug} slot ${slotId} lease expired with a live process rooted in /fixture/${slug}/slot-${slotId}.`,
      EXPIRED, EXPIRED, EXPIRED, EXPIRED);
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

test('sweep re-probes a stale ownerless blocker and returns the slot to available', async () => {
  const db = fixture();
  addOwnerlessSlot(db);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM worktree_dependency_pool WHERE state = 'available'").get().count, 0);
  const sweep = await enforceExpiredSlotStateLeases(db, { now: NOW, inspectProtection: confirmedClear });
  assert.equal(sweep.expired, 1);
  assert.equal(sweep.outcomes[0].action, 'released');
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM worktree_dependency_pool WHERE state = 'available'").get().count, 1);
  assert.deepEqual({ ...db.prepare(`SELECT state, owner_queue_row_id, released_from_queue_row_id,
    last_error, lease_expires_at FROM worktree_dependency_pool WHERE slug = 'canary-c' AND slot_id = 2`).get() }, {
    state: 'available', owner_queue_row_id: null, released_from_queue_row_id: null,
    last_error: null, lease_expires_at: null,
  });
});

test('guarded ownerless recovery clears an unavailable stale-provisioning slot only after a clear inspection', async () => {
  const db = fixture();
  addOwnerlessSlot(db, { slug: 'hereforit', slotId: 1 });
  db.prepare("UPDATE worktree_dependency_pool SET state = 'unavailable', lease_state = NULL, lease_expires_at = NULL WHERE slug = 'hereforit' AND slot_id = 1").run();
  const slot = db.prepare("SELECT * FROM worktree_dependency_pool WHERE slug = 'hereforit' AND slot_id = 1").get();
  const outcome = await enforceExpiredSlotLease(db, slot, {
    now: NOW, force: true, allowUnleasedOwnerless: true, inspectProtection: confirmedClear,
  });
  assert.equal(outcome.released, true);
  assert.deepEqual({ ...db.prepare("SELECT state, last_error FROM worktree_dependency_pool WHERE slug = 'hereforit' AND slot_id = 1").get() }, {
    state: 'available', last_error: null,
  });
});

test('guarded ownerless recovery refuses an unexpired lease', async () => {
  const db = fixture();
  addOwnerlessSlot(db, { slug: 'hereforit', slotId: 1 });
  db.prepare("UPDATE worktree_dependency_pool SET state = 'unavailable', lease_state = NULL, lease_expires_at = '2030-01-01T01:00:00.000Z' WHERE slug = 'hereforit' AND slot_id = 1").run();
  const slot = db.prepare("SELECT * FROM worktree_dependency_pool WHERE slug = 'hereforit' AND slot_id = 1").get();
  const outcome = await enforceExpiredSlotLease(db, slot, {
    now: NOW, force: true, allowUnleasedOwnerless: true, inspectProtection: confirmedClear,
  });
  assert.equal(outcome.released, undefined);
  assert.equal(outcome.reason, 'lease-not-expired');
  assert.equal(db.prepare("SELECT state FROM worktree_dependency_pool WHERE slug = 'hereforit' AND slot_id = 1").get().state, 'unavailable');
});

test('reclaim refuses a genuinely rooted process and records its pid', async () => {
  const db = fixture();
  addOwnerlessSlot(db, { slug: 'orbit', slotId: 1 });
  const slot = db.prepare("SELECT * FROM worktree_dependency_pool WHERE slug = 'orbit' AND slot_id = 1").get();
  const outcome = await enforceExpiredSlotLease(db, slot, {
    now: NOW,
    force: true,
    inspectProtection: async () => ({
      rootedService: true,
      processes: [{ pid: 70659, command: 'Electron' }],
      services: [],
      processDiagnostics: [],
      gitDiagnostics: [],
      livenessProbe: 'confirmed-live',
      unintegrated: false,
      diagnostics: [],
    }),
  });
  assert.equal(outcome.released, false);
  assert.equal(outcome.reason, 'rooted-process');
  assert.match(outcome.detail, /pid 70659/);
  const retained = db.prepare("SELECT state, last_error FROM worktree_dependency_pool WHERE slug = 'orbit' AND slot_id = 1").get();
  assert.equal(retained.state, 'cleanup-pending');
  assert.match(retained.last_error, /pid 70659/);
});

test('permission-limited liveness probe refuses release and records why', async () => {
  const db = fixture();
  addOwnerlessSlot(db);
  const slot = db.prepare("SELECT * FROM worktree_dependency_pool WHERE slug = 'canary-c' AND slot_id = 2").get();
  const outcome = await enforceExpiredSlotLease(db, slot, {
    now: NOW,
    force: true,
    inspectProtection: async () => ({
      rootedService: false,
      processes: [],
      services: [],
      processDiagnostics: ['lsof: permission denied'],
      gitDiagnostics: [],
      livenessProbe: 'inconclusive',
      unintegrated: false,
      diagnostics: ['lsof: permission denied'],
    }),
  });
  assert.equal(outcome.released, false);
  assert.equal(outcome.reason, 'inspection-uncertain');
  assert.match(outcome.detail, /permission denied/);
  assert.match(db.prepare("SELECT last_error FROM worktree_dependency_pool WHERE slot_id = 2").get().last_error, /permission denied/);
});

test('ownerless release endpoint keeps typed confirmation and has no queue-row precondition', () => {
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  assert.match(server, /RELEASE \$\{slug\}\/slot-\$\{slotId\} OWNERLESS/);
  assert.match(server, /_operatorConfirmation\(req, expected\)/);
  assert.match(server, /if \(!hasRecordedOwner\)[\s\S]*?_enforceExpiredSlotLease/);
  assert.doesNotMatch(server, /Valid slot and owner row IDs are required/);
  assert.match(dashboard, /slot\.state === 'cleanup-pending'/);
  assert.match(dashboard, /RELEASE \$\{slug\}\/slot-\$\{slot\.slot_id\} OWNERLESS/);
});

test('every non-available pool state has an operator exit, including ownerless cleanup-pending', () => {
  const audit = auditSlotStateExits({ states: NATIVE_VERIFICATION_POOL_STATES });
  assert.equal(audit.ok, true, audit.message);
  const cleanup = audit.entries.find(entry => entry.state === 'cleanup-pending');
  assert.equal(cleanup.path[0].supportsOwnerless, true);
  assert.equal(cleanup.path[0].typedConfirmation, true);
});

test('pool-slot exit gate fails loudly and names a state with no reachable exit', () => {
  const transitions = { ...SLOT_STATE_EXIT_TRANSITIONS };
  delete transitions.cleanup_pending_fixture;
  const audit = auditSlotStateExits({
    states: [...NATIVE_VERIFICATION_POOL_STATES, 'cleanup_pending_fixture'],
    transitions,
  });
  assert.equal(audit.ok, false);
  assert.deepEqual(audit.gaps.map(gap => gap.state), ['cleanup_pending_fixture']);
  assert.equal(audit.message, 'Pool slot states without a reachable operator exit to available: cleanup_pending_fixture');
});

test('before/after available counts show one stale slot reclaimed for each affected project', async () => {
  const db = fixture();
  addOwnerlessSlot(db, { slug: 'orbit', slotId: 1 });
  addOwnerlessSlot(db, { slug: 'canary-c', slotId: 2 });
  const counts = () => Object.fromEntries(db.prepare(`SELECT slug, COUNT(*) AS count
    FROM worktree_dependency_pool WHERE state = 'available' GROUP BY slug`).all()
    .map(row => [row.slug, row.count]));
  const before = { orbit: counts().orbit || 0, 'canary-c': counts()['canary-c'] || 0 };
  await enforceExpiredSlotStateLeases(db, { now: NOW, inspectProtection: confirmedClear });
  const after = { orbit: counts().orbit || 0, 'canary-c': counts()['canary-c'] || 0 };
  assert.deepEqual({ before, after }, {
    before: { orbit: 0, 'canary-c': 0 },
    after: { orbit: 1, 'canary-c': 1 },
  });
});
