// tests/reconciliation-adoption-6509.test.mjs
// A replacement server adopts its predecessor's verified-owned live runs.
//
// On 2026-08-17 the hardcoded `canAdopt: () => false` at the sole production
// call site made startup reconciliation SIGTERM two live runs that had already
// committed real work (q10726/#6503 and q10730/#6507) with
// `reason: 'reconciliation_unmonitorable'`. The adoption branch was already
// built; only the predicate was pinned off.

import test from 'node:test';
import assert from 'node:assert/strict';
// Runtime-selecting DatabaseSync: `node:sqlite` does not exist under Electron's
// bundled Node 20, and scripts/run-electron-node-test.mjs is the only sanctioned
// runner. See tests/helpers/sqlite.mjs.
import { DatabaseSync } from './helpers/sqlite.mjs';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ensureProcessOwnershipSchema,
  establishLaunchIntent,
  attachProcessIdentity,
  reconcilePriorInstanceProcesses,
  OWNERSHIP_STATES,
} from '../src/verified-process-ownership.js';
import { reconcileVerifiedRunnerProcesses, recoverVerifiedRunnerOwnership } from '../src/verified-process-runtime.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const nullLog = () => {};

function db() {
  const database = new DatabaseSync(':memory:');
  database.exec(`CREATE TABLE IF NOT EXISTS worktree_run_lifecycle (
    queue_row_id INTEGER PRIMARY KEY, project TEXT, pid INTEGER,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);`);
  ensureProcessOwnershipSchema(database);
  return database;
}

function registerLiveRun(database, { queueRowId = 6503, serverInstanceId, pid = 4242 } = {}) {
  const tuple = {
    queueRowId,
    project: 'orbit',
    runToken: randomUUID(),
    launchAttemptId: randomUUID(),
    sessionId: randomUUID(),
    runnerType: 'grok',
    serverInstanceId,
    leaseDeadline: new Date(Date.now() + 4 * 3600 * 1000).toISOString(),
    maxAttemptDeadline: new Date(Date.now() + 8 * 3600 * 1000).toISOString(),
  };
  const intent = establishLaunchIntent(database, tuple);
  attachProcessIdentity(database, {
    queueRowId,
    intentToken: intent.intentToken,
    pid,
    processStartIdentity: `${pid}:2026-08-17T21:00:00Z`,
    registrationEvidence: { test: true },
  });
  return tuple;
}

function killSpy() {
  const signals = [];
  const fn = (pid, signal) => { signals.push([pid, signal]); return true; };
  fn.signals = signals;
  return fn;
}

test('a verified-owned live process is adopted across a respawn, not killed', async () => {
  const database = db();
  const priorServer = randomUUID();
  const newServer = randomUUID();
  registerLiveRun(database, { serverInstanceId: priorServer });
  const kill = killSpy();

  // No canAdopt supplied — this is exactly the production call shape.
  const result = await reconcilePriorInstanceProcesses(database, {
    serverInstanceId: newServer,
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    killImpl: kill,
    graceMs: 0,
    log: nullLog,
  });

  assert.equal(result.adopted, 1, 'the live run must be adopted');
  assert.equal(result.terminated, 0, 'a live verified run must not be terminated');
  assert.deepEqual(kill.signals, [], 'no signal may be sent to an adopted process');
  const row = database.prepare('SELECT * FROM runner_process_ownership WHERE queue_row_id = ?').get(6503);
  assert.equal(row.server_instance_id, newServer);
  assert.equal(row.ownership_state, OWNERSHIP_STATES.VERIFIED);
  assert.equal(row.termination_reason, null);
  database.close();
});

test('the runtime wrapper adopts by default too', async () => {
  const database = db();
  registerLiveRun(database, { queueRowId: 6507, serverInstanceId: 'server-prior' });
  const kill = killSpy();
  const result = await reconcileVerifiedRunnerProcesses(database, {
    serverInstanceId: 'server-new',
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    killImpl: kill,
    graceMs: 0,
    log: nullLog,
  });
  assert.equal(result.adopted, 1);
  assert.deepEqual(kill.signals, []);
  database.close();
});

test('a runner-owned session preserves its immutable broker grant while the front desk adopts it', async () => {
  const database = db();
  registerLiveRun(database, { serverInstanceId: 'broker-registration-owner' });
  const before = database.prepare('SELECT * FROM runner_process_ownership WHERE queue_row_id = ?').get(6503);
  const result = await reconcileVerifiedRunnerProcesses(database, {
    serverInstanceId: 'replacement-front-desk', preserveRegistrationOwner: () => true,
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    killImpl: () => assert.fail('adoption must preserve the payload'), log: nullLog,
  });
  const after = database.prepare('SELECT * FROM runner_process_ownership WHERE queue_row_id = ?').get(6503);
  assert.equal(result.adopted, 1);
  assert.equal(after.server_instance_id, before.server_instance_id);
  assert.equal(after.run_token, before.run_token);
  assert.equal(after.launch_attempt_id, before.launch_attempt_id);
  database.close();
});

test('authenticated runner handle proof permits adoption before the lazy OS identity stamp', async () => {
  const database = db();
  registerLiveRun(database, { serverInstanceId: 'broker-registration-owner' });
  const row = database.prepare('SELECT * FROM runner_process_ownership WHERE queue_row_id = ?').get(6503);
  database.prepare('UPDATE runner_process_ownership SET process_start_identity = NULL, registration_evidence_json = ? WHERE queue_row_id = ?')
    .run(JSON.stringify({ intentToken: row.intent_token, processHandleProof: true, processProofEvidence: 'live-child-handle' }), 6503);
  const result = await reconcileVerifiedRunnerProcesses(database, {
    serverInstanceId: 'replacement-front-desk', preserveRegistrationOwner: () => true,
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    killImpl: () => assert.fail('authenticated runner must remain alive'), log: nullLog,
  });
  assert.equal(result.adopted, 1);
  assert.equal(result.incidents, 0);
  assert.equal(recoverVerifiedRunnerOwnership(database, { queueRowId: 6503, pid: 4242,
    serverInstanceId: 'broker-registration-owner' }).ok, true);
  database.close();
});

test('an authenticated completed-session replay can recover a released tuple without making it active', () => {
  const database = db();
  registerLiveRun(database, { serverInstanceId: 'broker-registration-owner' });
  database.prepare('UPDATE runner_process_ownership SET ownership_state = ? WHERE queue_row_id = ?')
    .run(OWNERSHIP_STATES.RELEASED, 6503);
  assert.equal(recoverVerifiedRunnerOwnership(database, { queueRowId: 6503, pid: 4242 }).ok, false);
  assert.equal(recoverVerifiedRunnerOwnership(database, { queueRowId: 6503, pid: 4242,
    serverInstanceId: 'broker-registration-owner', allowReleased: true }).ok, true);
  assert.equal(recoverVerifiedRunnerOwnership(database, { queueRowId: 6503, pid: 4242,
    serverInstanceId: 'different-owner', allowReleased: true }).ok, false);
  assert.equal(database.prepare('SELECT ownership_state FROM runner_process_ownership WHERE queue_row_id = ?').get(6503).ownership_state, OWNERSHIP_STATES.RELEASED);
  database.close();
});

test('an unverifiable process is still terminated or quarantined, never adopted', async () => {
  // PID reused → never signal, never adopt.
  const reused = db();
  registerLiveRun(reused, { serverInstanceId: randomUUID() });
  const reusedKill = killSpy();
  const reusedResult = await reconcilePriorInstanceProcesses(reused, {
    serverInstanceId: randomUUID(),
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.PID_REUSED,
    killImpl: reusedKill,
    log: nullLog,
  });
  assert.equal(reusedResult.adopted, 0);
  assert.equal(reusedResult.incidents, 1);
  assert.deepEqual(reusedKill.signals, []);
  reused.close();

  // Identity unavailable → never adopt.
  const unknown = db();
  registerLiveRun(unknown, { serverInstanceId: randomUUID() });
  const unknownResult = await reconcilePriorInstanceProcesses(unknown, {
    serverInstanceId: randomUUID(),
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.UNKNOWN,
    killImpl: killSpy(),
    log: nullLog,
  });
  assert.equal(unknownResult.adopted, 0);
  assert.equal(unknownResult.incidents, 1);
  unknown.close();

  // Incomplete ownership record → never adopt, never signal.
  const partial = db();
  partial.prepare(`INSERT INTO runner_process_ownership
    (queue_row_id, project, pid, process_start_identity, server_instance_id, ownership_state)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run(6503, 'orbit', 4242, '4242:2026-08-17T21:00:00Z', randomUUID(), OWNERSHIP_STATES.REGISTERED);
  const partialKill = killSpy();
  const partialResult = await reconcilePriorInstanceProcesses(partial, {
    serverInstanceId: randomUUID(),
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    killImpl: partialKill,
    log: nullLog,
  });
  assert.equal(partialResult.adopted, 0);
  assert.equal(partialResult.incidents, 1);
  assert.deepEqual(partialKill.signals, []);
  partial.close();
});

test('a stale legacy deadline does not terminate while cumulative verified runtime remains', async () => {
  const database = db();
  const tuple = registerLiveRun(database, { serverInstanceId: randomUUID() });
  database.prepare('UPDATE runner_process_ownership SET lease_deadline = ? WHERE queue_row_id = ?')
    .run(new Date(Date.now() - 3600 * 1000).toISOString(), tuple.queueRowId);
  const kill = killSpy();
  const result = await reconcilePriorInstanceProcesses(database, {
    serverInstanceId: randomUUID(),
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    killImpl: kill,
    graceMs: 0,
    log: nullLog,
  });
  assert.equal(result.adopted, 1);
  assert.equal(result.terminated, 0);
  assert.deepEqual(kill.signals, []);
  database.close();
});

test('exhausted cumulative verified runtime still terminates during adoption', async () => {
  const database = db();
  const tuple = registerLiveRun(database, { serverInstanceId: randomUUID() });
  const row = database.prepare('SELECT configured_budget_ms FROM runner_process_ownership WHERE queue_row_id = ?')
    .get(tuple.queueRowId);
  database.prepare(`
    UPDATE runner_process_ownership
    SET cumulative_consumed_ms = ?, verified_consumed_ms = ?
    WHERE queue_row_id = ?
  `).run(row.configured_budget_ms, row.configured_budget_ms, tuple.queueRowId);
  const kill = killSpy();
  const result = await reconcilePriorInstanceProcesses(database, {
    serverInstanceId: randomUUID(),
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    killImpl: kill,
    graceMs: 0,
    log: nullLog,
  });
  assert.equal(result.adopted, 0);
  assert.equal(result.terminated, 1);
  assert.ok(kill.signals.length > 0);
  database.close();
});

test('the production call site no longer hardcodes adoption off', () => {
  const source = readFileSync(join(repoRoot, 'src', 'server.js'), 'utf8');
  const callAt = source.indexOf('reconcileVerifiedRunnerProcesses(getDb(), {');
  assert.ok(callAt > 0, 'the startup reconciliation call site must exist');
  assert.equal(/canAdopt:\s*\(\)\s*=>\s*false/.test(source.slice(callAt, callAt + 1500)), false,
    'startup reconciliation must not pin adoption off');
});
