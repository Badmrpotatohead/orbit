import test from 'node:test';
import assert from 'node:assert/strict';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { createIoGovernor } from '../src/io-governor.js';
import { recoverQueueRowBeforeClaim } from '../src/worktree-recovery-spine.js';
import {
  LEASED_POOL_STATES,
  SLOT_STATE_LEASE_MS,
  armSlotStateLease,
  clearSlotStateLease,
  ensureSlotStateLeaseSchema,
  enforceExpiredLaunchStageDeadlines,
  enforceExpiredSlotLease,
  enforceExpiredSlotStateLeases,
  listExpiredLaunchStageDeadlines,
  listExpiredSlotStateLeases,
  resolveSelfBlockingSlotLease,
  staleOwnershipDeferralReleasesAdmission,
} from '../src/slot-state-leases.js';

const T0 = Date.parse('2030-01-01T00:00:00.000Z');
const OLD = '2029-12-31T23:00:00.000Z';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY,
    project TEXT,
    status TEXT,
    metadata TEXT,
    launch_attempt_id TEXT,
    launch_stage TEXT,
    launch_stage_started_at TEXT,
    launch_stage_deadline_at TEXT,
    launch_stage_reason TEXT,
    owner_pid INTEGER
  )`);
  ensureSlotStateLeaseSchema(db);
  return db;
}

function addPrompt(db, id, {
  status = 'pending',
  stage = null,
  deadlineAt = null,
  pid = null,
} = {}) {
  db.prepare(`INSERT INTO prompts
    (id, project, status, metadata, launch_attempt_id, launch_stage,
     launch_stage_started_at, launch_stage_deadline_at, launch_stage_reason, owner_pid)
    VALUES (?, 'orbit', ?, '{}', ?, ?, ?, ?, ?, ?)`)
    .run(id, status, `attempt-${id}`, stage, stage ? OLD : null, deadlineAt, null, pid);
}

function addSlot(db, {
  slotId = 1,
  queueRowId = 100,
  state = 'cleanup-pending',
  leaseExpiresAt = null,
  pid = null,
} = {}) {
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token,
     owner_pid, owner_process_started_at, created_at, updated_at,
     lease_armed_at, lease_expires_at, lease_state)
    VALUES ('orbit', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      slotId,
      `C:/fake/slot-${slotId}`,
      state,
      queueRowId,
      queueRowId ? `token-${queueRowId}` : null,
      pid,
      pid ? `${pid}:start` : null,
      OLD,
      OLD,
      leaseExpiresAt ? OLD : null,
      leaseExpiresAt,
      leaseExpiresAt ? state : null,
    );
}

function addLifecycle(db, {
  queueRowId = 100,
  slotId = 1,
  state = 'cleanup-pending',
  pid = null,
} = {}) {
  db.prepare(`INSERT INTO worktree_run_lifecycle
    (queue_row_id, slug, state, ownership_json, owner_pid,
     owner_process_started_at, created_at, updated_at)
    VALUES (?, 'orbit', ?, ?, ?, ?, ?, ?)`)
    .run(queueRowId, state, JSON.stringify({
      slug: 'orbit',
      queueRowId,
      runToken: `token-${queueRowId}`,
      slotId,
      worktreePath: `C:/fake/slot-${slotId}`,
      runBranch: `run/q${queueRowId}`,
      baselineCommit: 'a'.repeat(40),
    }), pid, pid ? `${pid}:start` : null, OLD, OLD);
}

const cleanProtection = async () => ({
  rootedService: false,
  unintegrated: false,
  diagnostics: [],
});

function deadOwner() {
  return PROCESS_IDENTITY_RESULTS.DEAD;
}

for (const state of LEASED_POOL_STATES) {
  test(`${state} lease is persisted, survives a simulated restart, and expires on a fake clock`, () => {
    const db = fixture();
    addSlot(db, { slotId: 1, queueRowId: 10, state, leaseExpiresAt: null });
    const armed = armSlotStateLease(db, { slug: 'orbit', slotId: 1, state, now: T0 });
    assert.equal(armed.ok, true);
    assert.equal(armed.leaseExpiresAt, new Date(T0 + SLOT_STATE_LEASE_MS[state]).toISOString());

    const persisted = db.prepare('SELECT lease_expires_at, lease_state, lease_armed_at FROM worktree_dependency_pool WHERE slot_id = 1').get();
    assert.equal(persisted.lease_state, state);
    assert.equal(persisted.lease_expires_at, armed.leaseExpiresAt);
    assert.ok(persisted.lease_armed_at);

    // Simulated restart: new callers, same SQLite rows, no in-memory deadline.
    const stillHeld = listExpiredSlotStateLeases(db, { now: T0 + SLOT_STATE_LEASE_MS[state] - 1 });
    assert.equal(stillHeld.length, 0);
    const expired = listExpiredSlotStateLeases(db, { now: T0 + SLOT_STATE_LEASE_MS[state] });
    assert.equal(expired.length, 1);
    assert.equal(expired[0].state, state);
  });
}

test('expired launch_stage_deadline_at on worktree_preparation is acted on', async () => {
  const db = fixture();
  addPrompt(db, 44, {
    status: 'launching',
    stage: 'worktree_preparation',
    deadlineAt: new Date(T0 - 90 * 60 * 1000).toISOString(),
  });
  addSlot(db, {
    slotId: 1,
    queueRowId: 44,
    state: 'provisioning',
    leaseExpiresAt: new Date(T0 - 1000).toISOString(),
  });
  addLifecycle(db, { queueRowId: 44, state: 'provisioning' });

  const before = listExpiredLaunchStageDeadlines(db, { now: T0 });
  assert.equal(before.length, 1);

  const result = await enforceExpiredLaunchStageDeadlines(db, {
    now: T0,
    verifyOwner: deadOwner,
    inspectProtection: cleanProtection,
  });
  assert.equal(result.expired, 1);
  assert.equal(result.outcomes[0].acted, true);

  const row = db.prepare('SELECT status, launch_stage, launch_stage_deadline_at, launch_stage_reason FROM prompts WHERE id = 44').get();
  assert.equal(row.status, 'pending');
  assert.equal(row.launch_stage, null);
  assert.equal(row.launch_stage_deadline_at, null);
  assert.match(String(row.launch_stage_reason || ''), /expired worktree_preparation deadline/i);

  const slot = db.prepare('SELECT state, owner_queue_row_id FROM worktree_dependency_pool WHERE slot_id = 1').get();
  assert.equal(slot.state, 'available');
  assert.equal(slot.owner_queue_row_id, null);
});

test('expired lease with a dead owner, no rooted process, and integrated work releases the slot', async () => {
  const db = fixture();
  addPrompt(db, 100, { status: 'pending' });
  addSlot(db, { state: 'cleanup-pending', leaseExpiresAt: new Date(T0 - 1).toISOString() });
  addLifecycle(db, { state: 'cleanup-pending' });

  const outcome = await enforceExpiredSlotLease(db, db.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id = 1').get(), {
    now: T0,
    verifyOwner: deadOwner,
    inspectProtection: cleanProtection,
  });
  assert.equal(outcome.action, 'released');
  const slot = db.prepare('SELECT state, owner_queue_row_id, lease_expires_at FROM worktree_dependency_pool WHERE slot_id = 1').get();
  assert.equal(slot.state, 'available');
  assert.equal(slot.owner_queue_row_id, null);
  assert.equal(slot.lease_expires_at, null);
  const lifecycle = db.prepare('SELECT state FROM worktree_run_lifecycle WHERE queue_row_id = 100').get();
  assert.equal(lifecycle.state, 'cleaned');
});

test('expired lease with a rooted process quarantines and does not release', async () => {
  const db = fixture();
  addPrompt(db, 100, { status: 'pending' });
  addSlot(db, { state: 'cleanup-pending', leaseExpiresAt: new Date(T0 - 1).toISOString() });
  addLifecycle(db, { state: 'cleanup-pending' });

  const outcome = await enforceExpiredSlotLease(db, db.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id = 1').get(), {
    now: T0,
    verifyOwner: deadOwner,
    inspectProtection: async () => ({ rootedService: true, unintegrated: false, diagnostics: [], processes: [{ pid: 9 }] }),
  });
  assert.equal(outcome.action, 'quarantined');
  assert.equal(outcome.released, false);
  assert.equal(outcome.reason, 'rooted-process');
  const slot = db.prepare('SELECT state, owner_queue_row_id FROM worktree_dependency_pool WHERE slot_id = 1').get();
  assert.equal(slot.state, 'cleanup-pending');
  assert.equal(slot.owner_queue_row_id, null);
  const open = db.prepare("SELECT * FROM worktree_slot_ownership_escalations WHERE status = 'open'").all();
  assert.equal(open.length, 1);
  assert.equal(open[0].divergence_class, 'rooted-service');
  assert.match(open[0].action, /Stop or relocate/i);
});

test('expired lease with unintegrated run-branch work quarantines and does not release', async () => {
  const db = fixture();
  addPrompt(db, 100, { status: 'pending' });
  addSlot(db, { state: 'cleanup-pending', leaseExpiresAt: new Date(T0 - 1).toISOString() });
  addLifecycle(db, { state: 'cleanup-pending' });

  const outcome = await enforceExpiredSlotLease(db, db.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id = 1').get(), {
    now: T0,
    verifyOwner: deadOwner,
    inspectProtection: async () => ({
      rootedService: false,
      unintegrated: true,
      runBranch: 'run/q100',
      diagnostics: [],
    }),
  });
  assert.equal(outcome.action, 'quarantined');
  assert.equal(outcome.released, false);
  assert.equal(outcome.reason, 'unintegrated-work');
  const slot = db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = 1').get();
  assert.equal(slot.state, 'cleanup-pending');
  const open = db.prepare("SELECT * FROM worktree_slot_ownership_escalations WHERE status = 'open'").all();
  assert.equal(open.length, 1);
  assert.equal(open[0].divergence_class, 'unintegrated-run-branch');
  assert.match(open[0].action, /Integrate or explicitly preserve run\/q100/i);
});

test('live owner extends the lease rather than expiring it', async () => {
  const db = fixture();
  addPrompt(db, 100, { status: 'running' });
  addSlot(db, {
    state: 'cleanup-pending',
    leaseExpiresAt: new Date(T0 - 1).toISOString(),
    pid: 4242,
  });
  addLifecycle(db, { state: 'cleanup-pending', pid: 4242 });

  const outcome = await enforceExpiredSlotLease(db, db.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id = 1').get(), {
    now: T0,
    ownerIsLive: true,
    inspectProtection: async () => {
      throw new Error('must not probe filesystem under a live owner');
    },
  });
  assert.equal(outcome.action, 'extended');
  const slot = db.prepare('SELECT state, owner_queue_row_id, lease_expires_at FROM worktree_dependency_pool WHERE slot_id = 1').get();
  assert.equal(slot.state, 'cleanup-pending');
  assert.equal(slot.owner_queue_row_id, 100);
  assert.equal(slot.lease_expires_at, new Date(T0 + SLOT_STATE_LEASE_MS['cleanup-pending']).toISOString());
});

test('unknown owner identity defers the lease without inspecting or releasing the slot', async () => {
  const db = fixture();
  addPrompt(db, 100, { status: 'retrying' });
  addSlot(db, {
    state: 'cleanup-pending',
    leaseExpiresAt: new Date(T0 - 1).toISOString(),
    pid: 43434,
  });
  addLifecycle(db, { state: 'cleanup-pending', pid: 43434 });

  const outcome = await enforceExpiredSlotLease(db, db.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id = 1').get(), {
    now: T0,
    verifyOwner: async () => PROCESS_IDENTITY_RESULTS.UNKNOWN,
    inspectProtection: async () => {
      throw new Error('UNKNOWN must fail closed before filesystem inspection');
    },
  });
  assert.equal(outcome.action, 'deferred');
  assert.equal(outcome.ownerIdentity, PROCESS_IDENTITY_RESULTS.UNKNOWN);
  const slot = db.prepare('SELECT state, owner_queue_row_id, lease_expires_at FROM worktree_dependency_pool WHERE slot_id = 1').get();
  assert.equal(slot.state, 'cleanup-pending');
  assert.equal(slot.owner_queue_row_id, 100);
  assert.equal(slot.lease_expires_at, new Date(T0 + SLOT_STATE_LEASE_MS['cleanup-pending']).toISOString());
});

test('self-blocking cleanup-pending row resolves without manual intervention', async () => {
  const db = fixture();
  addPrompt(db, 10465, { status: 'pending' });
  addSlot(db, {
    slotId: 1,
    queueRowId: 10465,
    state: 'cleanup-pending',
    leaseExpiresAt: new Date(T0 + 10 * 60 * 1000).toISOString(),
  });
  addLifecycle(db, { queueRowId: 10465, state: 'cleanup-pending' });

  const recovered = await recoverQueueRowBeforeClaim({
    db,
    projectRoot: 'C:/fake',
    queueRowId: 10465,
    verifyOwner: deadOwner,
    inspectProtection: cleanProtection,
    runGit: async () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
  });
  assert.equal(recovered.ok, true);
  assert.match(String(recovered.reason || ''), /self-block-released|self-block-quarantined/);

  const owned = db.prepare('SELECT * FROM worktree_dependency_pool WHERE owner_queue_row_id = 10465').get();
  assert.equal(owned, undefined);
});

test('launch deferring on stale ownership does not retain io-governor admission', async () => {
  const db = fixture();
  addPrompt(db, 77, { status: 'pending' });
  addSlot(db, { slotId: 1, queueRowId: 77, state: 'cleanup-pending', pid: 88 });
  addLifecycle(db, { queueRowId: 77, state: 'cleanup-pending', pid: 88 });

  const governor = createIoGovernor({
    getHealthSnapshot: () => ({ status: 'ok' }),
    log: () => {},
  });
  let admitted = 0;
  let stillRunningAfterDefer = null;
  const pending = governor.run('launch-worktree-isolation', async () => {
    admitted += 1;
    const recovered = await recoverQueueRowBeforeClaim({
      db,
      projectRoot: 'C:/fake',
      queueRowId: 77,
      ownerIsLive: true,
      verifyOwner: () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    });
    assert.equal(recovered.ok, false);
    assert.equal(staleOwnershipDeferralReleasesAdmission(recovered), true);
    stillRunningAfterDefer = governor.running;
    return recovered;
  });
  // IoGovernor intentionally unrefs its zero-delay pump timer in production.
  // Drive the pump directly so this isolated test does not let Node exit while
  // the only remaining work is an unreferenced timer.
  await governor._pump();
  await pending;
  assert.equal(admitted, 1);
  assert.equal(governor.running, null);
  assert.equal(governor.queue.length, 0);
  assert.ok(stillRunningAfterDefer, 'job is still the in-flight governor occupant only until it returns');
});

test('enforceExpiredSlotStateLeases walks every expired leased state', async () => {
  const db = fixture();
  let slotId = 1;
  for (const state of LEASED_POOL_STATES) {
    addSlot(db, {
      slotId,
      queueRowId: 200 + slotId,
      state,
      leaseExpiresAt: new Date(T0 - 1).toISOString(),
    });
    slotId += 1;
  }
  const result = await enforceExpiredSlotStateLeases(db, {
    now: T0,
    verifyOwner: deadOwner,
    inspectProtection: cleanProtection,
  });
  assert.equal(result.expired, LEASED_POOL_STATES.length);
  assert.equal(result.outcomes.filter(item => item.action === 'released').length, LEASED_POOL_STATES.length);
});

test('clearing a lease after a healthy transition leaves no deadline behind', () => {
  const db = fixture();
  addSlot(db, { state: 'cleanup-pending' });
  armSlotStateLease(db, { slug: 'orbit', slotId: 1, state: 'cleanup-pending', now: T0 });
  clearSlotStateLease(db, { slug: 'orbit', slotId: 1, now: T0 });
  const row = db.prepare('SELECT lease_expires_at, lease_state FROM worktree_dependency_pool WHERE slot_id = 1').get();
  assert.equal(row.lease_expires_at, null);
  assert.equal(row.lease_state, null);
});
