import assert from 'node:assert/strict';
import test from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { ensureProcessOwnershipSchema } from '../src/verified-process-ownership.js';
import {
  prepareVerifiedRunnerLaunch,
  registerVerifiedRunnerProcess,
  releaseVerifiedRunnerProcess,
} from '../src/verified-process-runtime.js';

const HOUR_MS = 60 * 60 * 1000;

function createDb() {
  const db = new DatabaseSync(':memory:');
  ensureProcessOwnershipSchema(db);
  return db;
}

function createPreRepairDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE runner_process_ownership (
      queue_row_id INTEGER PRIMARY KEY, project TEXT, pid INTEGER, run_token TEXT,
      intent_token TEXT, launch_attempt_id TEXT, session_id TEXT, runner_type TEXT,
      process_start_identity TEXT, server_instance_id TEXT, lease_deadline TEXT,
      max_attempt_deadline TEXT, configured_budget_ms INTEGER,
      cumulative_consumed_ms INTEGER NOT NULL DEFAULT 0, active_interval_started_at TEXT,
      runtime_budget_migrated_at TEXT, runtime_budget_migration_source TEXT,
      ownership_state TEXT, registration_evidence_json TEXT, last_verified_at TEXT,
      termination_reason TEXT, termination_evidence_json TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE job_lifecycle_events (
      queue_row_id INTEGER NOT NULL,
      event_type TEXT NOT NULL
    );
  `);
  return db;
}

function prepare(db, queueRowId, now) {
  return prepareVerifiedRunnerLaunch(db, {
    queueRowId,
    project: 'ownerless-runtime-regression',
    runToken: `run-${queueRowId}-${now}`,
    launchAttemptId: `attempt-${queueRowId}-${now}`,
    sessionId: `session-${queueRowId}-${now}`,
    runnerType: 'codex',
    serverInstanceId: 'server-a',
    maxDurationMs: HOUR_MS,
    now,
  });
}

async function register(db, prepared, pid, now) {
  return registerVerifiedRunnerProcess(db, prepared, {
    pid,
    registrationEvidence: { test: true },
    inspectIdentity: async () => ({ identity: `${pid}:stable-start`, reason: 'test' }),
    now,
  });
}

test('q10998 ownerless full-budget corruption is repaired and the supported retry can relaunch', () => {
  const startedAt = Date.parse('2026-08-27T15:26:00.000Z');
  const db = createPreRepairDb();
  // Red-first specimen: the pre-repair schema says the full window was spent,
  // while every durable ownership source proves that no process registered.
  db.prepare(`
    INSERT INTO runner_process_ownership (
      queue_row_id, project, run_token, intent_token, launch_attempt_id, session_id,
      runner_type, server_instance_id, lease_deadline, max_attempt_deadline,
      configured_budget_ms, cumulative_consumed_ms, active_interval_started_at,
      ownership_state, termination_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
  `).run(
    10998, 'ownerless-runtime-regression', 'old-run', 'old-intent', 'old-attempt', 'old-session',
    'codex', 'old-server', new Date(startedAt + HOUR_MS).toISOString(),
    new Date(startedAt + HOUR_MS).toISOString(), HOUR_MS, HOUR_MS, 'released',
    'pre-registration-exit:process-spawn',
  );
  ensureProcessOwnershipSchema(db);

  const retry = prepare(db, 10998, Date.parse('2026-08-27T18:58:00.000Z'));
  assert.equal(retry.ok, true, retry.reason);
  assert.equal(retry.lease.maxDurationMs, HOUR_MS);
  const repaired = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = 10998`).get();
  assert.equal(repaired.cumulative_consumed_ms, 0);
  assert.equal(repaired.verified_consumed_ms, 0);
  assert.equal(repaired.runtime_budget_repair_source, 'verified-consumption-authority');
  db.close();
});

test('repair migration preserves an exhausted interval with a durable process registration receipt', () => {
  const db = createPreRepairDb();
  const startedAt = Date.parse('2026-08-27T15:26:00.000Z');
  db.prepare(`
    INSERT INTO runner_process_ownership (
      queue_row_id, project, run_token, intent_token, launch_attempt_id, session_id,
      runner_type, server_instance_id, lease_deadline, max_attempt_deadline,
      configured_budget_ms, cumulative_consumed_ms, active_interval_started_at,
      ownership_state, termination_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
  `).run(
    10997, 'ownerless-runtime-regression', 'old-run', 'old-intent', 'old-attempt', 'old-session',
    'codex', 'old-server', new Date(startedAt + HOUR_MS).toISOString(),
    new Date(startedAt + HOUR_MS).toISOString(), HOUR_MS, HOUR_MS, 'released',
    'pre-registration-exit:later-retry',
  );
  db.prepare(`INSERT INTO job_lifecycle_events (queue_row_id, event_type) VALUES (?, ?)`)
    .run(10997, 'process_registered');

  ensureProcessOwnershipSchema(db);
  const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = 10997`).get();
  assert.equal(row.cumulative_consumed_ms, HOUR_MS);
  assert.equal(row.verified_consumed_ms, HOUR_MS);
  assert.equal(row.runtime_budget_repaired_at, null);
  const retry = prepare(db, 10997, startedAt + 2 * HOUR_MS);
  assert.equal(retry.ok, false);
  assert.equal(retry.reason, 'runtime-budget-exhausted-no-retry');
  db.close();
});

test('a genuinely agent-consumed budget remains exhausted and cannot retry', async () => {
  const db = createDb();
  const startedAt = Date.parse('2026-08-27T15:26:00.000Z');
  const first = prepare(db, 10999, startedAt);
  const registered = await register(db, first, 109990, startedAt);
  assert.equal(registered.ok, true);
  assert.equal(
    releaseVerifiedRunnerProcess(db, registered.ownership, 'agent-process-exited', { now: startedAt + HOUR_MS }).ok,
    true,
  );

  const retry = prepare(db, 10999, startedAt + 2 * HOUR_MS);
  assert.equal(retry.ok, false);
  assert.equal(retry.reason, 'runtime-budget-exhausted-no-retry');
  const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = 10999`).get();
  assert.equal(row.cumulative_consumed_ms, HOUR_MS);
  assert.equal(row.verified_consumed_ms, HOUR_MS);
  db.close();
});

test('an ownerless stale active timestamp cannot accrue runtime', () => {
  const db = createDb();
  const startedAt = Date.parse('2026-08-27T15:26:00.000Z');
  const first = prepare(db, 11000, startedAt);
  assert.equal(first.ok, true);
  db.prepare(`
    UPDATE runner_process_ownership SET active_interval_started_at = ?
    WHERE queue_row_id = 11000
  `).run(new Date(startedAt).toISOString());

  assert.equal(
    releaseVerifiedRunnerProcess(db, first, 'pre-registration-exit:wedged', { now: startedAt + HOUR_MS }).ok,
    true,
  );
  const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = 11000`).get();
  assert.equal(row.cumulative_consumed_ms, 0);
  assert.equal(row.verified_consumed_ms, 0);
  db.close();
});
