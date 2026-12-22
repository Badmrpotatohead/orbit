import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import {
  decideRuntimeReview,
  ensureRuntimeReviewSchema,
  getRuntimeReview,
  listPendingRuntimeReviews,
  recordRuntimeReviewTerminationOutcome,
  requestRuntimeReview,
  runtimeReviewHistory,
} from '../src/runtime-review.js';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
const fakePtyEntry = join(process.cwd(), 'tests', 'fixtures', 'fake-node-pty-6760.cjs');
mkdirSync(scratchRoot, { recursive: true });

test('desktop review surface uses the required durable decision hierarchy', () => {
  const source = readFileSync(join(process.cwd(), 'src', 'modules', 'pipeline.js'), 'utf8');
  assert.match(source, /This prompt has been running for \$\{esc\(elapsed\)\}\. Would you like it to continue, or stop it\?/);
  assert.match(source, /background:var\(--primary\)[^>]+>Continue<\/button>/);
  assert.match(source, /background:transparent[^>]+>Stop<\/button>/);
  assert.match(source, /No response, closing this modal, or disconnecting the dashboard keeps the prompt running/);
  assert.match(source, /Runtime review pending/);
  assert.match(source, /RP_RUNTIME_REVIEW_REMINDER_MS = 10 \* 60_000/);
});

function createSchema(db) {
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL,
      prompt_number TEXT,
      metadata TEXT,
      started_at TEXT,
      created_at TEXT,
      last_stream_activity_at TEXT
    );
    CREATE TABLE prompt_content_revisions (
      queue_row_id INTEGER NOT NULL,
      revision INTEGER NOT NULL
    );
    CREATE TABLE runner_process_ownership (
      queue_row_id INTEGER PRIMARY KEY,
      project TEXT,
      run_token TEXT,
      intent_token TEXT,
      launch_attempt_id TEXT,
      session_id TEXT,
      runner_type TEXT,
      pid INTEGER,
      process_start_identity TEXT,
      server_instance_id TEXT,
      lease_deadline TEXT,
      max_attempt_deadline TEXT,
      configured_budget_ms INTEGER,
      cumulative_consumed_ms INTEGER,
      active_interval_started_at TEXT,
      ownership_state TEXT,
      updated_at TEXT
    );
  `);
  ensureRuntimeReviewSchema(db);
}

function seedOwnedRun(db, {
  now = Date.parse('2030-01-01T02:00:00.000Z'),
  queueRowId = 6807,
  launchAttemptId = 'attempt-6807-a',
  sessionId = 'orbit--q6807',
  pid = 68070,
  processStartIdentity = 'start-68070',
  status = 'running',
} = {}) {
  const startedAt = new Date(now - 2 * 60 * 60 * 1000).toISOString();
  const deadline = new Date(now).toISOString();
  db.prepare(`INSERT INTO prompts VALUES (?, 'orbit', ?, ?, '#6807', ?, ?, ?, ?)`).run(
    queueRowId,
    '[Orbit] PROMPT #6807 — Ask before stopping long-running prompts\ncomplexity: high',
    status,
    JSON.stringify({ model: 'gpt-5' }),
    startedAt,
    startedAt,
    new Date(now - 30_000).toISOString(),
  );
  db.prepare(`INSERT INTO prompt_content_revisions VALUES (?, 3)`).run(queueRowId);
  db.prepare(`
    INSERT INTO runner_process_ownership VALUES (
      ?, 'orbit', 'run-token', 'intent-token', ?, ?, 'codex', ?, ?,
      'server-a', ?, ?, ?, 0, ?, 'verified', ?
    )
  `).run(
    queueRowId, launchAttemptId, sessionId, pid, processStartIdentity,
    deadline, deadline, 2 * 60 * 60 * 1000, startedAt, deadline,
  );
  return {
    queueRowId,
    project: 'orbit',
    runToken: 'run-token',
    intentToken: 'intent-token',
    launchAttemptId,
    sessionId,
    runnerType: 'codex',
    pid,
    processStartIdentity,
    serverInstanceId: 'server-a',
    leaseDeadline: deadline,
    maxAttemptDeadline: deadline,
  };
}

test('virtual-time runtime review keeps healthy and quiet exact owners alive without a decision', () => {
  const db = new DatabaseSync(':memory:');
  createSchema(db);
  const now = Date.parse('2030-01-01T02:00:00.000Z');
  const grant = seedOwnedRun(db, { now });
  const first = requestRuntimeReview(db, {
    grant,
    now,
    cumulativeRuntimeMs: 2 * 60 * 60 * 1000,
    latestActivityAt: new Date(now - 30_000).toISOString(),
    outputAdvancing: true,
    responsive: true,
  });
  assert.equal(first.ok, true);
  assert.equal(first.requested, true);
  assert.equal(first.state.status, 'pending');
  assert.equal(first.state.outputAdvancing, true);
  assert.equal(first.state.responsive, true);
  assert.equal(runtimeReviewHistory(db, first.state.id)[0].evidence.noSignalSent, true);

  const quiet = requestRuntimeReview(db, {
    grant,
    now: now + 90 * 60_000,
    cumulativeRuntimeMs: 210 * 60_000,
    latestActivityAt: new Date(now - 30_000).toISOString(),
    outputAdvancing: false,
    responsive: true,
    source: 'no-dashboard-connected',
  });
  assert.equal(quiet.state.id, first.state.id);
  assert.equal(quiet.state.status, 'pending', 'no response must remain pending, never Stop');
  assert.equal(quiet.state.outputAdvancing, false);
  assert.equal(quiet.state.responsive, true, 'quiet but responsive is healthy');
  assert.equal(runtimeReviewHistory(db, first.state.id).length, 1, 'reminders do not create overlapping decisions');
  db.close();
});

test('Continue preserves cumulative runtime and creates only a later checkpoint', () => {
  const db = new DatabaseSync(':memory:');
  createSchema(db);
  const now = Date.parse('2030-01-01T02:00:00.000Z');
  const grant = seedOwnedRun(db, { now });
  const pending = requestRuntimeReview(db, { grant, now, cumulativeRuntimeMs: 7_200_000 });
  const continued = decideRuntimeReview(db, {
    id: pending.state.id,
    expectedRevision: pending.state.decisionRevision,
    action: 'continue',
    operatorId: 'operator-a',
    authenticationResult: 'authenticated',
    authorizationResult: 'authorized',
    idempotencyKey: 'continue-a',
    now,
    nextReviewIntervalMs: 60 * 60_000,
  });
  assert.equal(continued.ok, true);
  assert.equal(continued.state.status, 'continued');
  assert.equal(continued.state.cumulativeRuntimeMs, 7_200_000);

  const early = requestRuntimeReview(db, { grant, now: now + 59 * 60_000, cumulativeRuntimeMs: 10_740_000 });
  assert.equal(early.requested, false);
  assert.equal(early.state.status, 'continued');
  const later = requestRuntimeReview(db, { grant, now: now + 61 * 60_000, cumulativeRuntimeMs: 10_860_000 });
  assert.equal(later.state.status, 'pending');
  assert.equal(later.state.checkpointNumber, 2);
  assert.equal(later.state.cumulativeRuntimeMs, 10_860_000, 'accumulated runtime was not reset');
  db.close();
});

test('concurrent dashboards, stale launches, cancellation, and completion fail closed', () => {
  const db = new DatabaseSync(':memory:');
  createSchema(db);
  const now = Date.parse('2030-01-01T02:00:00.000Z');
  const grant = seedOwnedRun(db, { now });
  const pending = requestRuntimeReview(db, { grant, now });
  const winner = decideRuntimeReview(db, {
    id: pending.state.id,
    expectedRevision: pending.state.decisionRevision,
    action: 'continue',
    operatorId: 'dashboard-a',
    authenticationResult: 'authenticated',
    authorizationResult: 'authorized',
    idempotencyKey: 'dashboard-a-choice',
    now,
  });
  const loser = decideRuntimeReview(db, {
    id: pending.state.id,
    expectedRevision: pending.state.decisionRevision,
    action: 'stop',
    operatorId: 'dashboard-b',
    authenticationResult: 'authenticated',
    authorizationResult: 'authorized',
    idempotencyKey: 'dashboard-b-choice',
    now,
  });
  assert.equal(winner.ok, true);
  assert.equal(loser.ok, false);
  assert.equal(loser.reason, 'runtime-review-stale-decision');

  db.prepare(`UPDATE runtime_reviews SET status = 'pending', decision_revision = decision_revision + 1 WHERE id = ?`).run(pending.state.id);
  const current = getRuntimeReview(db, pending.state.id);
  db.prepare(`UPDATE prompts SET status = 'cancelled' WHERE id = ?`).run(grant.queueRowId);
  const completedDuringModal = decideRuntimeReview(db, {
    id: current.id,
    expectedRevision: current.decisionRevision,
    action: 'stop',
    operatorId: 'dashboard-a',
    authenticationResult: 'authenticated',
    authorizationResult: 'authorized',
    idempotencyKey: 'cancel-race',
    now,
  });
  assert.equal(completedDuringModal.processExited, true);
  assert.equal(completedDuringModal.state.status, 'process_exited');
  assert.equal(runtimeReviewHistory(db, current.id).at(-1).evidence.signalAttempted, false);
  db.close();
});

test('Stop is authenticated, idempotent, and reports unconfirmed attempts truthfully', () => {
  const db = new DatabaseSync(':memory:');
  createSchema(db);
  const now = Date.parse('2030-01-01T02:00:00.000Z');
  const grant = seedOwnedRun(db, { now });
  const pending = requestRuntimeReview(db, { grant, now });
  const denied = decideRuntimeReview(db, {
    id: pending.state.id,
    expectedRevision: pending.state.decisionRevision,
    action: 'stop',
    operatorId: '',
    authenticationResult: 'unauthenticated',
    authorizationResult: 'denied',
    idempotencyKey: 'denied',
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'runtime-review-operator-not-authorized');

  const stopped = decideRuntimeReview(db, {
    id: pending.state.id,
    expectedRevision: pending.state.decisionRevision,
    action: 'stop',
    operatorId: 'operator-a',
    authenticationResult: 'authenticated',
    authorizationResult: 'authorized',
    idempotencyKey: 'stop-a',
    now,
  });
  assert.equal(stopped.state.status, 'stop_requested');
  const replay = decideRuntimeReview(db, {
    id: pending.state.id,
    expectedRevision: pending.state.decisionRevision,
    action: 'stop',
    operatorId: 'operator-a',
    authenticationResult: 'authenticated',
    authorizationResult: 'authorized',
    idempotencyKey: 'stop-a',
    now,
  });
  assert.equal(replay.idempotent, true);
  const timeout = recordRuntimeReviewTerminationOutcome(db, {
    id: pending.state.id,
    outcome: 'windows_taskkill_timeout',
    evidence: { gracefulAccepted: false, forcedAttempted: true, forcedConfirmed: false },
    recoveryAction: 'Resume preserved Codex session',
  });
  assert.equal(timeout.state.status, 'termination_unconfirmed');
  assert.equal(timeout.state.terminationOutcome, 'windows_taskkill_timeout');
  assert.equal(timeout.state.recoveryAction, 'Resume preserved Codex session');
  assert.equal(listPendingRuntimeReviews(db)[0].status, 'termination_unconfirmed', 'unconfirmed termination remains visibly unresolved');
  db.close();
});

test('production-equivalent broker reaches the threshold without sending a signal', { timeout: 20_000 }, async () => {
  const root = mkdtempSync(join(scratchRoot, 'runtime-review-6807-'));
  const dbPath = join(root, 'queue.db');
  const seed = new DatabaseSync(dbPath);
  createSchema(seed);
  seed.close();
  const broker = createAgentPtyBroker({ controlDbPath: dbPath, controlTimeoutMs: 1_000 });
  let child;
  let grant;
  try {
    child = await broker.spawn({
      nodePtyEntry: fakePtyEntry,
      command: 'runtime-review-fixture',
      args: [],
      cwd: process.cwd(),
      env: { ...process.env },
      cols: 80,
      rows: 24,
    });
    const now = Date.now() + 120;
    const write = new DatabaseSync(dbPath);
    grant = seedOwnedRun(write, {
      now,
      pid: child.pid,
      processStartIdentity: `fixture-start-${child.pid}`,
      sessionId: 'broker-runtime-review-6807',
    });
    grant.maxAttemptDeadline = new Date(now).toISOString();
    grant.leaseDeadline = grant.maxAttemptDeadline;
    write.close();
    const installed = await child.installTerminationGrant(grant);
    assert.equal(installed.accepted, true);
    await new Promise(resolve => setTimeout(resolve, 300));

    let output = '';
    child.onData(chunk => { output += chunk; });
    child.write('still-running-after-review');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.match(output, /still-running-after-review/, 'PTY remained live after crossing the threshold');

    const verify = new DatabaseSync(dbPath);
    const pending = listPendingRuntimeReviews(verify);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].pid, child.pid);
    assert.equal(pending[0].responsive, true);
    assert.equal(runtimeReviewHistory(verify, pending[0].id)[0].evidence.noSignalSent, true);
    verify.close();
  } finally {
    if (child && grant) await child.terminateVerified(grant, 'SIGTERM', 'fixture-cleanup');
    await broker.shutdownAndWait();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
