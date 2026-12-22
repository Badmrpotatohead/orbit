// tests/verified-process-ownership.test.js
// Prompt #6475/#6475b — verified process ownership authority suite.
//
// Tests ownership lifecycle, PID-reuse safety, identity-mismatch refusal,
// reconciliation, lease authority, and termination path inventory compliance.

import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
// Runtime-selecting DatabaseSync: `node:sqlite` does not exist under Electron's
// bundled Node 20, and scripts/run-electron-node-test.mjs is the only sanctioned
// runner. See tests/helpers/sqlite.mjs.
import { DatabaseSync } from './helpers/sqlite.mjs';
import { randomUUID } from 'node:crypto';

import {
  ensureProcessOwnershipSchema,
  OWNERSHIP_STATES,
  establishLaunchIntent,
  attachProcessIdentity,
  verifyOwnership,
  terminateVerifiedOrbitProcess,
  reconcilePriorInstanceProcesses,
  recordOwnershipIncident,
} from '../src/verified-process-ownership.js';

import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';

import {
  createProcessLease,
  renewHeartbeat,
  checkLeaseExpired,
  remainingLeaseForRetry,
  LEASE_DEFAULTS,
} from '../src/process-lease-authority.js';

import {
  TERMINATION_PATH_INVENTORY,
  getVerifiedRunnerPaths,
  getNonRunnerExceptions,
} from '../src/termination-path-inventory.js';

// ─── Test harness ────────────────────────────────────────────────────

function createTestDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE IF NOT EXISTS worktree_run_lifecycle (
      queue_row_id INTEGER PRIMARY KEY,
      project TEXT,
      pid INTEGER,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  ensureProcessOwnershipSchema(db);
  return db;
}

function makeVerifier(result) {
  return async () => result;
}

function makeKiller() {
  const calls = [];
  const fn = (pid, signal) => { calls.push({ pid, signal }); return true; };
  fn.calls = calls;
  return fn;
}

function baseTuple(overrides = {}) {
  return {
    queueRowId: overrides.queueRowId ?? 1,
    project: overrides.project ?? 'test-project',
    runToken: overrides.runToken ?? randomUUID(),
    launchAttemptId: overrides.launchAttemptId ?? randomUUID(),
    sessionId: overrides.sessionId ?? randomUUID(),
    runnerType: overrides.runnerType ?? 'claude-code',
    serverInstanceId: overrides.serverInstanceId ?? randomUUID(),
    leaseDeadline: overrides.leaseDeadline ?? new Date(Date.now() + 4 * 3600 * 1000).toISOString(),
    maxAttemptDeadline: overrides.maxAttemptDeadline ?? new Date(Date.now() + 8 * 3600 * 1000).toISOString(),
  };
}

function registerProcess(db, tuple, pid, startIdentity) {
  const intent = establishLaunchIntent(db, tuple);
  attachProcessIdentity(db, {
    queueRowId: tuple.queueRowId,
    intentToken: intent.intentToken,
    pid,
    processStartIdentity: startIdentity,
    registrationEvidence: { test: true },
  });
}

const nullLog = () => {};

// ─── Tests ───────────────────────────────────────────────────────────

describe('Verified Process Ownership Authority', () => {

  // ═══ 1. Schema extension is additive ═══
  it('1. dedicated ownership schema leaves existing worktree lifecycle data untouched', () => {
    const db = createTestDb();
    db.prepare(`INSERT INTO worktree_run_lifecycle (queue_row_id, project) VALUES (99, 'existing')`).run();
    // Run schema again — should be idempotent.
    ensureProcessOwnershipSchema(db);
    const row = db.prepare(`SELECT * FROM worktree_run_lifecycle WHERE queue_row_id = 99`).get();
    assert.equal(row.project, 'existing');
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runner_process_ownership'").get());
    db.close();
  });

  // ═══ 2. Launch intent creates durable record ═══
  it('2. launch intent creates durable ownership record before spawn', () => {
    const db = createTestDb();
    const tuple = baseTuple();
    const result = establishLaunchIntent(db, tuple);
    assert.ok(result.ok, 'intent should succeed');
    assert.ok(result.intentToken, 'must return intent token');
    const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(tuple.queueRowId);
    assert.equal(row.ownership_state, OWNERSHIP_STATES.INTENT);
    assert.equal(row.run_token, tuple.runToken);
    db.close();
  });

  // ═══ 3. Process identity attachment transitions state ═══
  it('3. process identity attachment transitions intent to registered', () => {
    const db = createTestDb();
    const tuple = baseTuple();
    const intent = establishLaunchIntent(db, tuple);
    const result = attachProcessIdentity(db, {
      queueRowId: tuple.queueRowId, intentToken: intent.intentToken, pid: 12345,
      processStartIdentity: '12345:2026-08-17T00:00:00Z',
      registrationEvidence: { spawned: true },
    });
    assert.ok(result.ok);
    const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(tuple.queueRowId);
    assert.equal(row.ownership_state, OWNERSHIP_STATES.REGISTERED);
    assert.equal(row.pid, 12345);
    db.close();
  });

  // ═══ 4. Attachment fails without prior intent ═══
  it('4. process identity attachment fails without prior launch intent', () => {
    const db = createTestDb();
    const result = attachProcessIdentity(db, {
      queueRowId: 999, intentToken: randomUUID(), pid: 12345,
      processStartIdentity: '12345:2026-08-17T00:00:00Z',
      registrationEvidence: {},
    });
    assert.ok(!result.ok);
    assert.equal(result.reason, 'launch-intent-not-found-or-invalid-state');
    db.close();
  });

  // ═══ 5. Verified ownership with matching identity ═══
  it('5. ownership verification succeeds with exact identity match', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');
    const result = await verifyOwnership(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      verifyImpl: makeVerifier(PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS),
    });
    assert.ok(result.verified);
    assert.ok(result.tuple);
    db.close();
  });

  // ═══ 6. PID mismatch refuses ═══
  it('6. ownership verification refuses when PID does not match stored PID', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');
    const result = await verifyOwnership(db, {
      queueRowId: tuple.queueRowId, pid: 99999,
      verifyImpl: makeVerifier(PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS),
    });
    assert.ok(!result.verified);
    assert.equal(result.reason, 'pid-mismatch');
    db.close();
  });

  // ═══ 7. PID reuse detected ═══
  it('7. ownership verification detects PID reuse via OS-level identity mismatch', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');
    const result = await verifyOwnership(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      verifyImpl: makeVerifier(PROCESS_IDENTITY_RESULTS.PID_REUSED),
    });
    assert.ok(!result.verified);
    assert.equal(result.reason, 'process-identity-mismatch');
    db.close();
  });

  // ═══ 8. Dead process detected ═══
  it('8. ownership verification reports process gone when OS says dead', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');
    const result = await verifyOwnership(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      verifyImpl: makeVerifier(PROCESS_IDENTITY_RESULTS.DEAD),
    });
    assert.ok(!result.verified);
    assert.equal(result.reason, 'process-gone');
    db.close();
  });

  // ═══ 9. Unknown identity refuses ═══
  it('9. ownership verification refuses when OS identity probe is unavailable', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');
    const result = await verifyOwnership(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      verifyImpl: makeVerifier(PROCESS_IDENTITY_RESULTS.UNKNOWN),
    });
    assert.ok(!result.verified);
    assert.equal(result.reason, 'process-identity-unknown');
    db.close();
  });

  // ═══ 10. Missing ownership record refuses ═══
  it('10. ownership verification refuses for unknown queue row (external process)', async () => {
    const db = createTestDb();
    const result = await verifyOwnership(db, {
      queueRowId: 99999, pid: 12345,
      verifyImpl: makeVerifier(PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS),
    });
    assert.ok(!result.verified);
    assert.equal(result.reason, 'missing-ownership-record');
    db.close();
  });

  // ═══ 11. Missing run token refuses ═══
  it('11. ownership verification refuses when run token is missing from record', async () => {
    const db = createTestDb();
    const tuple = baseTuple({ runToken: '' });
    // Manually insert a row with empty run_token.
    db.prepare(`INSERT INTO runner_process_ownership (queue_row_id, project, pid, process_start_identity, ownership_state, run_token, session_id, launch_attempt_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(1, 'test', 12345, '12345:2026-08-17T00:00:00Z', OWNERSHIP_STATES.REGISTERED, null, 'sid', 'laid');
    const result = await verifyOwnership(db, {
      queueRowId: 1, pid: 12345,
      verifyImpl: makeVerifier(PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS),
    });
    assert.ok(!result.verified);
    assert.equal(result.reason, 'missing-run-token');
    db.close();
  });

  // ═══ 12. Verified termination sends SIGTERM then SIGKILL ═══
  it('12. verified termination sends SIGTERM, waits, reverifies, then SIGKILL', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');
    const killer = makeKiller();
    const result = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'test-termination', policy: 'test',
      killImpl: killer,
      // Escalation routes through the platform force impl (taskkill /F /T on
      // win32); inject it so the mock observes the SIGKILL rung on every OS.
      forceKillImpl: async (pid) => killer(pid, 'SIGKILL'),
      verifyImpl: makeVerifier(PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS),
      graceMs: 10, log: nullLog,
    });
    assert.ok(result.ok, 'termination should succeed');
    assert.ok(result.evidence.forceKilled, 'should have force-killed');
    assert.deepEqual(killer.calls.map(c => c.signal), ['SIGTERM', 'SIGKILL']);
    const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(tuple.queueRowId);
    assert.equal(row.ownership_state, OWNERSHIP_STATES.TERMINATED);
    db.close();
  });

  // ═══ 13. Termination skips SIGKILL when process exits after SIGTERM ═══
  it('13. termination skips SIGKILL when process dies after SIGTERM', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');
    const killer = makeKiller();
    let callCount = 0;
    const verifier = async () => {
      callCount++;
      // First call (during verifyOwnership) returns LIVE, second (reverify) returns DEAD.
      return callCount <= 1 ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS : PROCESS_IDENTITY_RESULTS.DEAD;
    };
    const result = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'test-graceful', policy: 'test',
      killImpl: killer, verifyImpl: verifier,
      graceMs: 10, log: nullLog,
    });
    assert.ok(result.ok);
    assert.ok(!result.evidence.forceKilled, 'should NOT force-kill when process already exited');
    assert.deepEqual(killer.calls.map(c => c.signal), ['SIGTERM']);
    db.close();
  });

  it('13b. accepted graceful signal is durable before slow post-signal verification', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');
    const killer = makeKiller();
    let verifyCalls = 0;
    let releaseReverify;
    let markReverifyStarted;
    const reverifyGate = new Promise(resolve => { releaseReverify = resolve; });
    const reverifyStarted = new Promise(resolve => { markReverifyStarted = resolve; });
    const verifier = async () => {
      verifyCalls++;
      if (verifyCalls === 1) return PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS;
      markReverifyStarted();
      await reverifyGate;
      return PROCESS_IDENTITY_RESULTS.DEAD;
    };

    const termination = terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'slow-post-signal-check', policy: 'test',
      killImpl: killer, verifyImpl: verifier,
      graceMs: 0, log: nullLog,
    });
    await reverifyStarted;
    const checkpoint = db.prepare(`SELECT termination_reason, termination_evidence_json FROM runner_process_ownership WHERE queue_row_id = ?`)
      .get(tuple.queueRowId);
    assert.equal(checkpoint.termination_reason, 'slow-post-signal-check');
    const checkpointEvidence = JSON.parse(checkpoint.termination_evidence_json);
    assert.deepEqual({
      ...checkpointEvidence,
      runtimeBudget: undefined,
    }, {
      signalAccepted: true,
      signal: 'SIGTERM',
      policy: 'test',
      originalReason: 'slow-post-signal-check',
      recordedBeforePostSignalVerification: true,
      runtimeBudget: undefined,
    });
    assert.equal(checkpointEvidence.runtimeBudget.configuredBudgetMs, 8 * 3600 * 1000);
    assert.ok(checkpointEvidence.runtimeBudget.cumulativeConsumedRuntimeMs >= 0);
    assert.equal(checkpointEvidence.runtimeBudget.terminationAuthorizedReason, 'slow-post-signal-check');
    releaseReverify();
    assert.equal((await termination).ok, true);
    db.close();
  });

  // ═══ 14. Termination refuses for PID-reused process ═══
  it('14. termination refuses and records incident when PID reused', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');
    const killer = makeKiller();
    const result = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'test-reuse', policy: 'test',
      killImpl: killer,
      verifyImpl: makeVerifier(PROCESS_IDENTITY_RESULTS.PID_REUSED),
      graceMs: 10, log: nullLog,
    });
    assert.ok(!result.ok, 'must refuse');
    assert.equal(result.reason, 'process-identity-mismatch');
    assert.equal(killer.calls.length, 0, 'must NOT send any signal');
    const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(tuple.queueRowId);
    assert.equal(row.ownership_state, OWNERSHIP_STATES.INCIDENT);
    db.close();
  });

  // ═══ 15. Termination refuses for unknown queue row ═══
  it('15. termination refuses for process with no ownership record', async () => {
    const db = createTestDb();
    const killer = makeKiller();
    const result = await terminateVerifiedOrbitProcess(db, {
      queueRowId: 99999, pid: 12345,
      reason: 'external-process', policy: 'test',
      killImpl: killer,
      verifyImpl: makeVerifier(PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS),
      graceMs: 10, log: nullLog,
    });
    assert.ok(!result.ok, 'must refuse');
    assert.equal(result.reason, 'missing-ownership-record');
    assert.equal(killer.calls.length, 0, 'must NOT send any signal to external process');
    db.close();
  });

  // ═══ 16. Termination does not escalate when PID reused after SIGTERM ═══
  it('16. termination does not escalate SIGKILL when PID is reused after SIGTERM', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');
    const killer = makeKiller();
    let callCount = 0;
    const verifier = async () => {
      callCount++;
      return callCount <= 1 ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS : PROCESS_IDENTITY_RESULTS.PID_REUSED;
    };
    const result = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'test-reuse-after-sigterm', policy: 'test',
      killImpl: killer, verifyImpl: verifier,
      graceMs: 10, log: nullLog,
    });
    assert.ok(result.ok);
    assert.ok(!result.evidence.forceKilled, 'must NOT escalate when PID was reused');
    assert.deepEqual(killer.calls.map(c => c.signal), ['SIGTERM']);
    db.close();
  });

  // ═══ 17. Reconciliation handles dead prior-instance processes ═══
  it('17. reconciliation records an observation, not inferred termination, for dead prior-instance processes', async () => {
    const db = createTestDb();
    const oldServerId = randomUUID();
    const newServerId = randomUUID();
    const tuple = baseTuple({ serverInstanceId: oldServerId });
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');
    const result = await reconcilePriorInstanceProcesses(db, {
      serverInstanceId: newServerId,
      verifyImpl: makeVerifier(PROCESS_IDENTITY_RESULTS.DEAD),
      log: nullLog,
    });
    assert.equal(result.reconciled, 1);
    assert.equal(result.terminated, 0);
    const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(tuple.queueRowId);
    assert.equal(row.ownership_state, OWNERSHIP_STATES.RELEASED);
    assert.equal(row.termination_reason, 'observed_gone_without_signal_evidence');
    db.close();
  });

  // ═══ 18. Reconciliation never signals PID-reused process ═══
  it('18. reconciliation never signals a PID-reused prior-instance process', async () => {
    const db = createTestDb();
    const oldServerId = randomUUID();
    const newServerId = randomUUID();
    const tuple = baseTuple({ serverInstanceId: oldServerId });
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');
    const killer = makeKiller();
    const result = await reconcilePriorInstanceProcesses(db, {
      serverInstanceId: newServerId,
      verifyImpl: makeVerifier(PROCESS_IDENTITY_RESULTS.PID_REUSED),
      killImpl: killer,
      log: nullLog,
    });
    assert.equal(result.incidents, 1, 'should record incident');
    assert.equal(killer.calls.length, 0, 'must NOT signal PID-reused process');
    const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(tuple.queueRowId);
    assert.equal(row.ownership_state, OWNERSHIP_STATES.INCIDENT);
    db.close();
  });

  // ═══ 19. Reconciliation restores review for exhausted verified owner ═══
  it('19. reconciliation restores review and adopts a prior-instance process after cumulative runtime is exhausted', async () => {
    const db = createTestDb();
    const oldServerId = randomUUID();
    const newServerId = randomUUID();
    const tuple = baseTuple({ serverInstanceId: oldServerId });
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');
    const durable = db.prepare(`SELECT configured_budget_ms FROM runner_process_ownership WHERE queue_row_id = ?`)
      .get(tuple.queueRowId);
    db.prepare(`
      UPDATE runner_process_ownership
      SET cumulative_consumed_ms = ?, verified_consumed_ms = ?
      WHERE queue_row_id = ?
    `).run(durable.configured_budget_ms, durable.configured_budget_ms, tuple.queueRowId);
    const killer = makeKiller();
    const reviews = [];
    const result = await reconcilePriorInstanceProcesses(db, {
      serverInstanceId: newServerId,
      verifyImpl: makeVerifier(PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS),
      killImpl: killer, graceMs: 10,
      onRuntimeReviewRequired: async (owner, runtimeBudget) => {
        reviews.push({ owner, runtimeBudget });
        return { ok: true, reason: 'test-runtime-review-restored' };
      },
      log: nullLog,
    });
    assert.equal(result.terminated, 0);
    assert.equal(result.adopted, 1);
    assert.equal(killer.calls.length, 0, 'elapsed runtime must not send a signal');
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].owner.queue_row_id, tuple.queueRowId);
    assert.equal(reviews[0].runtimeBudget.exhausted, true);
    const adopted = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(tuple.queueRowId);
    assert.equal(adopted.server_instance_id, newServerId);
    db.close();
  });

  // ═══ 20. Reconciliation adopts active verified-owned process ═══
  it('20. reconciliation adopts active verified-owned process with valid lease', async () => {
    const db = createTestDb();
    const oldServerId = randomUUID();
    const newServerId = randomUUID();
    const tuple = baseTuple({ serverInstanceId: oldServerId });
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');
    const result = await reconcilePriorInstanceProcesses(db, {
      serverInstanceId: newServerId,
      verifyImpl: makeVerifier(PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS),
      canAdopt: () => true,
      log: nullLog,
    });
    assert.equal(result.adopted, 1);
    const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(tuple.queueRowId);
    assert.equal(row.server_instance_id, newServerId);
    assert.equal(row.ownership_state, OWNERSHIP_STATES.VERIFIED);
    db.close();
  });

  // ═══ 21. Reconciliation rejects incomplete ownership records ═══
  it('21. reconciliation records incident for incomplete prior-instance ownership', async () => {
    const db = createTestDb();
    const oldServerId = randomUUID();
    const newServerId = randomUUID();
    // Insert row with missing run_token.
    db.prepare(`INSERT INTO runner_process_ownership (queue_row_id, project, pid, process_start_identity, server_instance_id, ownership_state) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(1, 'test', 12345, '12345:2026-08-17T00:00:00Z', oldServerId, OWNERSHIP_STATES.REGISTERED);
    const killer = makeKiller();
    const result = await reconcilePriorInstanceProcesses(db, {
      serverInstanceId: newServerId,
      killImpl: killer,
      log: nullLog,
    });
    assert.equal(result.incidents, 1);
    assert.equal(killer.calls.length, 0, 'must NOT signal process with incomplete ownership');
    db.close();
  });

  // ═══ 22. Incident recording updates state to INCIDENT ═══
  it('22. recordOwnershipIncident updates state and preserves evidence', () => {
    const db = createTestDb();
    const tuple = baseTuple();
    establishLaunchIntent(db, tuple);
    recordOwnershipIncident(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'test-incident', evidence: { test: true },
    });
    const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(tuple.queueRowId);
    assert.equal(row.ownership_state, OWNERSHIP_STATES.INCIDENT);
    assert.equal(row.termination_reason, 'test-incident');
    db.close();
  });

  // ═══ 23. Ownership state INCIDENT blocks verification ═══
  it('23. verification refuses when ownership state is already INCIDENT', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');
    recordOwnershipIncident(db, { queueRowId: tuple.queueRowId, pid: 12345, reason: 'prior-incident', evidence: {} });
    const result = await verifyOwnership(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      verifyImpl: makeVerifier(PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS),
    });
    assert.ok(!result.verified);
    assert.equal(result.reason, 'ownership-state-invalid');
    db.close();
  });
});

// ─── Lease authority tests ───────────────────────────────────────────

describe('Process Lease Authority', () => {

  // ═══ 24. Heartbeat does not extend absolute deadline ═══
  it('24. heartbeat renewal increments count but cannot extend absolute deadline', () => {
    const lease = createProcessLease({
      queueRowId: 1,
      maxDurationMs: 60000,
      startedAt: '2026-08-17T00:00:00Z',
      serverInstanceId: 'test',
    });
    const originalDeadline = lease.absoluteDeadline;
    renewHeartbeat(lease);
    renewHeartbeat(lease);
    renewHeartbeat(lease);
    assert.equal(lease.absoluteDeadline, originalDeadline, 'deadline must not change');
    assert.equal(lease.heartbeatCount, 3);
    assert.ok(lease.lastHeartbeatAt, 'lastHeartbeatAt should be set');
  });

  // ═══ 24b. Lease expiry detected correctly ═══
  it('24b. lease expiry detected when past absolute deadline plus grace', () => {
    const lease = createProcessLease({
      queueRowId: 1,
      maxDurationMs: 60000,
      startedAt: '2026-08-17T00:00:00Z',
      serverInstanceId: 'test',
    });
    // Check well past deadline.
    const pastDeadline = new Date(Date.parse(lease.absoluteDeadline) + LEASE_DEFAULTS.GRACE_PERIOD_MS + 1000).toISOString();
    const result = checkLeaseExpired(lease, { now: pastDeadline });
    assert.ok(result.expired);
    assert.equal(result.remainingMs, 0);
  });

  // ═══ 24c. Retry gets remaining time, not fresh lease ═══
  it('24c. retry gets remaining time from original deadline, not a fresh lease', () => {
    const lease = createProcessLease({
      queueRowId: 1,
      maxDurationMs: 600000, // 10 min
      startedAt: new Date(Date.now() - 500000).toISOString(), // 8.3 min ago
      serverInstanceId: 'test',
    });
    const result = remainingLeaseForRetry(lease);
    // ~100 seconds remaining, which is less than MIN_REMAINING_FOR_RETRY_MS (5 min).
    assert.ok(!result.canRetry, 'should not allow retry with < 5 min remaining');
    assert.ok(result.remainingMs < LEASE_DEFAULTS.MIN_REMAINING_FOR_RETRY_MS);
  });
});

// ─── Termination path inventory tests ────────────────────────────────

describe('Termination Path Inventory', () => {

  // ═══ 25. Every billable-runner path routes through verified authority ═══
  it('25. every billable-runner path is classified as verified-runner and documented', () => {
    const runnerPaths = getVerifiedRunnerPaths();
    assert.ok(runnerPaths.length > 0, 'must have at least one verified-runner path');
    for (const path of runnerPaths) {
      assert.equal(path.classification, 'verified-runner');
      assert.ok(path.routesThroughVerifiedAuthority, `${path.id} must route through verified authority`);
      assert.ok(path.file, `${path.id} must specify file`);
      assert.ok(path.caller, `${path.id} must specify caller`);
      assert.ok(path.description, `${path.id} must have description`);
    }
  });

  // ═══ 25b. Non-runner exceptions have justifications ═══
  it('25b. every non-runner exception has a justification', () => {
    const exceptions = getNonRunnerExceptions();
    for (const path of exceptions) {
      assert.ok(path.justification, `${path.id} must have justification for being outside verified authority`);
      assert.ok(!path.routesThroughVerifiedAuthority, `${path.id} is an exception — should not claim to route through verified authority`);
    }
  });

  // ═══ 25c. Inventory IDs are unique ═══
  it('25c. all termination path IDs are unique', () => {
    const ids = TERMINATION_PATH_INVENTORY.map(entry => entry.id);
    const unique = new Set(ids);
    assert.equal(ids.length, unique.size, 'duplicate termination path IDs found');
  });
});
