import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  calculateVerifiedRuntimeBudget,
  resolveProcessLeaseMaxDurationMs,
} from '../src/process-lease-authority.js';
import {
  ensureProcessOwnershipSchema,
  migrateVerifiedActiveRuntimeBudget,
  pauseProcessRuntimeBudget,
  resumeProcessRuntimeBudget,
} from '../src/verified-process-ownership.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import {
  prepareVerifiedRunnerLaunch,
  readVerifiedRunnerRuntimeBudget,
  reconcileVerifiedRunnerProcesses,
  recoverVerifiedRunnerOwnership,
  registerVerifiedRunnerProcess,
  releaseVerifiedRunnerProcess,
} from '../src/verified-process-runtime.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const FOUR_HOURS_MS = 4 * HOUR_MS;

function createDb() {
  const db = new DatabaseSync(':memory:');
  ensureProcessOwnershipSchema(db);
  return db;
}

test('schema migration adds cumulative accounting columns once to legacy ownership tables', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE runner_process_ownership (
      queue_row_id INTEGER PRIMARY KEY,
      ownership_state TEXT,
      server_instance_id TEXT
    )
  `);
  ensureProcessOwnershipSchema(db);
  ensureProcessOwnershipSchema(db);
  const columns = new Set(db.prepare(`PRAGMA table_info(runner_process_ownership)`).all().map(column => column.name));
  assert.equal(columns.has('configured_budget_ms'), true);
  assert.equal(columns.has('cumulative_consumed_ms'), true);
  assert.equal(columns.has('active_interval_started_at'), true);
  assert.equal(columns.has('cumulative_parked_ms'), true);
  assert.equal(columns.has('runtime_paused_at'), true);
  assert.equal(columns.has('runtime_budget_migrated_at'), true);
  db.close();
});

function prepare(db, queueRowId, now, maxDurationMs = FOUR_HOURS_MS) {
  return prepareVerifiedRunnerLaunch(db, {
    queueRowId,
    project: 'lease-regression',
    runToken: `run-${queueRowId}-${now}`,
    launchAttemptId: `attempt-${queueRowId}-${now}`,
    sessionId: `session-${queueRowId}-${now}`,
    runnerType: 'codex',
    serverInstanceId: 'server-a',
    maxDurationMs,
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

test('legacy per-complexity lease limits are bounded before becoming durable budgets', () => {
  assert.equal(resolveProcessLeaseMaxDurationMs({ sessionMaxMinutesLow: 1 }, 'low'), 5 * MINUTE_MS);
  assert.equal(resolveProcessLeaseMaxDurationMs({ sessionMaxMinutesMedium: '90' }, 'medium'), 90 * MINUTE_MS);
  assert.equal(resolveProcessLeaseMaxDurationMs({ sessionMaxMinutesHigh: 50_000 }, 'high'), 480 * MINUTE_MS);
  assert.equal(resolveProcessLeaseMaxDurationMs({ sessionMaxMinutesHigh: 'invalid', sessionMaxRuntimeMinutes: 120 }, 'high'), 120 * MINUTE_MS);
  assert.equal(resolveProcessLeaseMaxDurationMs({}, 'medium'), undefined);
});

test('Phase 1.7 evaluates cumulative durable runtime before observed liveness can bypass enforcement', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const phase = source.slice(
    source.indexOf('pollMark("phase1.7:session-timeouts")'),
    source.indexOf('pollMark("phase2:stuck-detection")'),
  );
  const budgetCheck = phase.indexOf('readVerifiedRunnerRuntimeBudget(getDb(), entry._verifiedOwnership, { now })');
  const livenessGuard = phase.indexOf('if (entry._observedLiveness) continue;');
  assert.ok(budgetCheck >= 0, 'Phase 1.7 must read cumulative durable runtime');
  assert.ok(livenessGuard > budgetCheck, 'active output may bypass policy only while cumulative runtime remains');
  assert.match(phase, /cumulativeConsumedRuntimeMs/);
  assert.match(phase, /terminationAuthorization/);
});

test('q832 failed launch and four-hour pause consume zero; retry receives the full remaining runtime', async () => {
  const db = createDb();
  const firstIntentAt = Date.parse('2026-08-25T13:33:15.044Z');
  const first = prepare(db, 832, firstIntentAt);
  assert.equal(first.ok, true);
  assert.equal(releaseVerifiedRunnerProcess(db, first, 'launch-failed', { now: firstIntentAt + MINUTE_MS }).ok, true);
  const afterFailure = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = 832`).get();
  assert.equal(afterFailure.cumulative_consumed_ms, 0);
  assert.equal(afterFailure.active_interval_started_at, null);

  const retryAt = Date.parse('2026-08-25T17:20:31.939Z');
  const retry = prepare(db, 832, retryAt);
  const registration = await register(db, retry, 8320, retryAt);
  assert.equal(registration.ok, true);
  assert.equal(registration.ownership.configuredBudgetMs, FOUR_HOURS_MS);
  const oldDeadlinePassed = readVerifiedRunnerRuntimeBudget(db, registration.ownership, {
    now: Date.parse('2026-08-25T17:34:00.000Z'),
  });
  assert.equal(oldDeadlinePassed.exhausted, false, 'old failed-launch deadline must not poison the retry');
  assert.ok(oldDeadlinePassed.remainingRuntimeMs > 3 * HOUR_MS + 45 * MINUTE_MS);
  const exhausted = readVerifiedRunnerRuntimeBudget(db, registration.ownership, { now: retryAt + FOUR_HOURS_MS });
  assert.equal(exhausted.exhausted, true);
  assert.equal(exhausted.cumulativeConsumedRuntimeMs, FOUR_HOURS_MS);
  db.close();
});

test('multiple productive retries consume one ceiling while paused wall clock consumes nothing', async () => {
  const db = createDb();
  const start = Date.parse('2026-08-25T00:00:00.000Z');
  const first = prepare(db, 900, start);
  const firstRegistration = await register(db, first, 9001, start);
  releaseVerifiedRunnerProcess(db, firstRegistration.ownership, 'first-exit', { now: start + 90 * MINUTE_MS });

  const retryAt = start + 10 * HOUR_MS;
  const second = prepare(db, 900, retryAt);
  const secondRegistration = await register(db, second, 9002, retryAt);
  let budget = readVerifiedRunnerRuntimeBudget(db, secondRegistration.ownership, { now: retryAt });
  assert.equal(budget.remainingRuntimeMs, 150 * MINUTE_MS);
  releaseVerifiedRunnerProcess(db, secondRegistration.ownership, 'second-exit', { now: retryAt + HOUR_MS });

  const thirdAt = retryAt + 24 * HOUR_MS;
  const third = prepare(db, 900, thirdAt);
  const thirdRegistration = await register(db, third, 9003, thirdAt);
  budget = readVerifiedRunnerRuntimeBudget(db, thirdRegistration.ownership, { now: thirdAt + 90 * MINUTE_MS });
  assert.equal(budget.exhausted, true);
  assert.equal(budget.cumulativeConsumedRuntimeMs, FOUR_HOURS_MS);
  db.close();
});

test('awaiting operator input stops the durable budget and reports parked time separately', async () => {
  const db = createDb();
  const start = Date.parse('2026-08-25T00:00:00.000Z');
  const prepared = prepare(db, 906, start, HOUR_MS);
  const registration = await register(db, prepared, 9061, start);
  const parkedAt = start + 20 * MINUTE_MS;

  const parked = pauseProcessRuntimeBudget(db, { queueRowId: 906, now: parkedAt });
  assert.equal(parked.ok, true);
  assert.equal(parked.runtimeBudget.cumulativeConsumedRuntimeMs, 20 * MINUTE_MS);
  assert.equal(parked.runtimeBudget.paused, true);

  const answeredAt = parkedAt + 24 * HOUR_MS;
  let budget = readVerifiedRunnerRuntimeBudget(db, registration.ownership, { now: answeredAt });
  assert.equal(budget.exhausted, false, 'human wait must not consume billable runtime');
  assert.equal(budget.cumulativeConsumedRuntimeMs, 20 * MINUTE_MS);
  assert.equal(budget.cumulativeParkedRuntimeMs, 24 * HOUR_MS);
  assert.equal(budget.paused, true);

  const resumed = resumeProcessRuntimeBudget(db, { queueRowId: 906, now: answeredAt });
  assert.equal(resumed.ok, true);
  budget = readVerifiedRunnerRuntimeBudget(db, registration.ownership, { now: answeredAt + 40 * MINUTE_MS });
  assert.equal(budget.cumulativeConsumedRuntimeMs, HOUR_MS);
  assert.equal(budget.cumulativeParkedRuntimeMs, 24 * HOUR_MS);
  assert.equal(budget.paused, false);
  db.close();
});

test('queue awaiting-input transitions pause and resume verified runtime without changing idle-session guards', () => {
  const queueSource = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  const timeoutSource = readFileSync(new URL('../tests/awaiting-input-timeout.test.js', import.meta.url), 'utf8');
  assert.match(queueSource, /pauseProcessRuntimeBudget\(d, \{ queueRowId: id \}\)/);
  assert.match(queueSource, /resumeProcessRuntimeBudget\(d, \{ queueRowId: id \}\)/);
  assert.match(timeoutSource, /a runaway running session must still be killed by the stuck detector/);
});

test('pre-registration failures consume zero and short-lived processes consume only their verified live interval', async () => {
  const db = createDb();
  const start = Date.parse('2026-08-25T00:00:00.000Z');
  const failed = prepare(db, 901, start, HOUR_MS);
  releaseVerifiedRunnerProcess(db, failed, 'registration-never-completed', { now: start + 40 * MINUTE_MS });
  const retryAt = start + 3 * HOUR_MS;
  const retry = prepare(db, 901, retryAt, HOUR_MS);
  const registration = await register(db, retry, 9011, retryAt);
  releaseVerifiedRunnerProcess(db, registration.ownership, 'short-process-exit', { now: retryAt + 1250 });
  const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = 901`).get();
  assert.equal(row.cumulative_consumed_ms, 1250);
  assert.equal(row.active_interval_started_at, null);
  db.close();
});

test('an exhausted cumulative budget refuses every later retry instead of minting a new lease', async () => {
  const db = createDb();
  const start = Date.parse('2026-08-25T00:00:00.000Z');
  const first = prepare(db, 902, start, HOUR_MS);
  const registration = await register(db, first, 9021, start);
  releaseVerifiedRunnerProcess(db, registration.ownership, 'budget-used', { now: start + HOUR_MS });
  const retry = prepare(db, 902, start + 2 * HOUR_MS, HOUR_MS);
  assert.equal(retry.ok, false);
  assert.equal(retry.reason, 'runtime-budget-exhausted-no-retry');
  db.close();
});

test('legacy inactive stale deadlines are migrated once and cannot repeatedly mint budget', async () => {
  const db = createDb();
  db.prepare(`
    INSERT INTO runner_process_ownership (
      queue_row_id, project, run_token, intent_token, launch_attempt_id, session_id,
      runner_type, server_instance_id, lease_deadline, max_attempt_deadline,
      ownership_state, configured_budget_ms, cumulative_consumed_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)
  `).run(
    903, 'lease-regression', 'legacy-run', 'legacy-intent', 'legacy-attempt', 'legacy-session',
    'codex', 'old-server', '2026-08-25T04:00:00.000Z', '2026-08-25T04:00:00.000Z', 'released',
  );
  const retryAt = Date.parse('2026-08-25T10:00:00.000Z');
  const migrated = prepare(db, 903, retryAt, FOUR_HOURS_MS);
  assert.equal(migrated.ok, true);
  const registration = await register(db, migrated, 9031, retryAt);
  releaseVerifiedRunnerProcess(db, registration.ownership, 'legacy-first-retry-exit', { now: retryAt + HOUR_MS });
  const secondAt = retryAt + 12 * HOUR_MS;
  const second = prepare(db, 903, secondAt, FOUR_HOURS_MS);
  assert.equal(second.ok, true);
  assert.equal(second.lease.absoluteDeadline, new Date(secondAt + 3 * HOUR_MS).toISOString());
  const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = 903`).get();
  assert.equal(row.configured_budget_ms, FOUR_HOURS_MS);
  assert.equal(row.cumulative_consumed_ms, HOUR_MS);
  assert.equal(row.runtime_budget_migration_source, 'legacy-inactive-explicit-retry');
  db.close();
});

test('legacy verified-live migration preserves q832 runtime and interprets SQLite timestamps as UTC', async () => {
  const db = createDb();
  const initial = prepare(db, 905, Date.parse('2026-08-25T13:33:15.000Z'));
  await register(db, initial, 9051, Date.parse('2026-08-25T17:20:31.000Z'));
  db.prepare(`
    UPDATE runner_process_ownership SET
      configured_budget_ms = NULL, cumulative_consumed_ms = 0,
      active_interval_started_at = NULL,
      lease_deadline = ?, max_attempt_deadline = ?,
      created_at = ?, updated_at = ?,
      runtime_budget_migrated_at = NULL, runtime_budget_migration_source = NULL
    WHERE queue_row_id = 905
  `).run(
    '2026-08-25T17:33:15.000Z',
    '2026-08-25T17:33:15.000Z',
    '2026-08-25 13:33:15',
    '2026-08-25 17:20:31',
  );
  const legacyRow = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = 905`).get();
  const migrated = migrateVerifiedActiveRuntimeBudget(db, legacyRow, {
    now: Date.parse('2026-08-25T17:34:00.000Z'),
  });
  assert.equal(migrated.ok, true);
  assert.equal(migrated.runtimeBudget.configuredBudgetMs, FOUR_HOURS_MS);
  assert.equal(migrated.runtimeBudget.exhausted, false);
  assert.equal(migrated.runtimeBudget.activeIntervalStartedAt, '2026-08-25T17:20:31.000Z');
  assert.ok(migrated.runtimeBudget.remainingRuntimeMs > 3 * HOUR_MS + 45 * MINUTE_MS);
  db.close();
});

test('pure budget projection preserves an active interval across adoption without double counting', () => {
  const activeStart = Date.parse('2026-08-25T00:00:00.000Z');
  const beforeRestart = calculateVerifiedRuntimeBudget({
    configuredBudgetMs: FOUR_HOURS_MS,
    cumulativeConsumedMs: HOUR_MS,
    activeIntervalStartedAt: new Date(activeStart).toISOString(),
    now: activeStart + 30 * MINUTE_MS,
  });
  const afterAdoption = calculateVerifiedRuntimeBudget({
    configuredBudgetMs: FOUR_HOURS_MS,
    cumulativeConsumedMs: HOUR_MS,
    activeIntervalStartedAt: new Date(activeStart).toISOString(),
    now: activeStart + 45 * MINUTE_MS,
  });
  assert.equal(beforeRestart.cumulativeConsumedRuntimeMs, 90 * MINUTE_MS);
  assert.equal(afterAdoption.cumulativeConsumedRuntimeMs, 105 * MINUTE_MS);
});

test('restart reconciliation adopts one active interval and rehydrates its exact ownership grant', async () => {
  const db = createDb();
  const now = Date.now();
  const startedAt = now - 30 * MINUTE_MS;
  const prepared = prepareVerifiedRunnerLaunch(db, {
    queueRowId: 904,
    project: 'lease-regression',
    runToken: 'restart-run',
    launchAttemptId: 'restart-attempt',
    sessionId: 'restart-session',
    runnerType: 'codex',
    serverInstanceId: 'old-server',
    maxDurationMs: FOUR_HOURS_MS,
    now: startedAt,
  });
  await register(db, prepared, 9041, startedAt);
  const activeStartedAt = db.prepare(`SELECT active_interval_started_at FROM runner_process_ownership WHERE queue_row_id = 904`).get().active_interval_started_at;
  const reconciled = await reconcileVerifiedRunnerProcesses(db, {
    serverInstanceId: 'new-server',
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    log: () => {},
  });
  assert.equal(reconciled.adopted, 1);
  const recovered = recoverVerifiedRunnerOwnership(db, {
    queueRowId: 904,
    pid: 9041,
    serverInstanceId: 'new-server',
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.ownership.activeIntervalStartedAt, activeStartedAt);
  const budget = readVerifiedRunnerRuntimeBudget(db, recovered.ownership, { now });
  assert.ok(Math.abs(budget.cumulativeConsumedRuntimeMs - 30 * MINUTE_MS) < 1000);
  db.close();
});
