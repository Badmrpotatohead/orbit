import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  decideRuntimeReview,
  ensureRuntimeReviewSchema,
  requestRuntimeReview,
} from '../src/runtime-review.js';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });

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
  queueRowId = 7190,
  launchAttemptId = 'attempt-7190-a',
  sessionId = 'orbit--q7190',
  pid = 71900,
  processStartIdentity = 'start-71900',
  status = 'running',
  insert = true,
} = {}) {
  const startedAt = new Date(now - 2 * 60 * 60 * 1000).toISOString();
  const deadline = new Date(now).toISOString();
  if (insert) {
    db.prepare(`INSERT INTO prompts VALUES (?, 'orbit', ?, ?, '#7190', ?, ?, ?, ?)`).run(
      queueRowId,
      '[Orbit] PROMPT #7190 — Stop monitoring this prompt\ncomplexity: high',
      status,
      JSON.stringify({ model: 'gpt-5' }),
      startedAt,
      startedAt,
      new Date(now - 30_000).toISOString(),
    );
    db.prepare(`INSERT INTO prompt_content_revisions VALUES (?, 3)`).run(queueRowId);
    db.prepare(`
      INSERT INTO runner_process_ownership (
        queue_row_id, project, run_token, intent_token, launch_attempt_id, session_id,
        runner_type, pid, process_start_identity, server_instance_id, lease_deadline,
        max_attempt_deadline, configured_budget_ms, cumulative_consumed_ms,
        active_interval_started_at, ownership_state, updated_at
      ) VALUES (
        ?, 'orbit', 'run-token', 'intent-token', ?, ?, 'codex', ?, ?,
        'server-a', ?, ?, ?, 0, ?, 'verified', ?
      )
    `).run(
      queueRowId, launchAttemptId, sessionId, pid, processStartIdentity,
      deadline, deadline, 2 * 60 * 60 * 1000, startedAt, deadline,
    );
  }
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

function decide(db, { review, action, now, operatorId = 'operator-a', idempotencyKey }) {
  return decideRuntimeReview(db, {
    id: review.id,
    expectedRevision: review.decisionRevision,
    action,
    operatorId,
    authenticationResult: 'authenticated',
    authorizationResult: 'authorized',
    idempotencyKey: idempotencyKey || `${action}-${review.id}-${review.decisionRevision}`,
    now,
  });
}

test('(a) continue_unmonitored records the decision and mutes this ownership', () => {
  const db = new DatabaseSync(':memory:');
  createSchema(db);
  const now = Date.parse('2030-01-01T02:00:00.000Z');
  const grant = seedOwnedRun(db, { now });
  const pending = requestRuntimeReview(db, { grant, now, cumulativeRuntimeMs: 7_200_000 });
  assert.equal(pending.ok, true);
  assert.equal(pending.state.reviewMuted, false);

  const decision = decide(db, { review: pending.state, action: 'continue_unmonitored', now });
  assert.equal(decision.ok, true);
  assert.equal(decision.action, 'continue_unmonitored');
  assert.equal(decision.state.status, 'continued', 'the run keeps going, just like a plain continue');
  assert.equal(decision.state.reviewMuted, true);
  assert.equal(decision.state.reviewMutedBy, 'operator-a');
  assert.ok(decision.state.reviewMutedAt);

  const owner = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(grant.queueRowId);
  assert.equal(owner.review_muted_by, 'operator-a');
  assert.equal(owner.review_muted_launch_attempt_id, grant.launchAttemptId);
  assert.equal(owner.review_muted_process_start_identity, grant.processStartIdentity);
  assert.equal(Number(owner.review_muted_pid), grant.pid);
  assert.equal(owner.review_muted_session_id, grant.sessionId);
  db.close();
});

test('(b) a subsequent checkpoint for the same ownership is muted, not re-requested', () => {
  const db = new DatabaseSync(':memory:');
  createSchema(db);
  const now = Date.parse('2030-01-01T02:00:00.000Z');
  const grant = seedOwnedRun(db, { now });
  const pending = requestRuntimeReview(db, { grant, now });
  decide(db, { review: pending.state, action: 'continue_unmonitored', now });

  const nextCheckpoint = requestRuntimeReview(db, {
    grant,
    now: now + 3 * 60 * 60_000,
    cumulativeRuntimeMs: 5 * 60 * 60_000,
    source: 'server-runtime-review-monitor',
  });
  assert.equal(nextCheckpoint.ok, false);
  assert.equal(nextCheckpoint.reason, 'runtime-review-muted');
  assert.equal(nextCheckpoint.requested, undefined, 'a muted checkpoint never becomes a pending row');

  const rows = db.prepare(`SELECT COUNT(*) AS n FROM runtime_reviews`).get();
  assert.equal(rows.n, 1, 'no new runtime_reviews row was created for the muted checkpoint');
  db.close();
});

test('(c) a different launch attempt on the same queue row is not muted', () => {
  const db = new DatabaseSync(':memory:');
  createSchema(db);
  const now = Date.parse('2030-01-01T02:00:00.000Z');
  const grant = seedOwnedRun(db, { now });
  const pending = requestRuntimeReview(db, { grant, now });
  decide(db, { review: pending.state, action: 'continue_unmonitored', now });

  const muted = requestRuntimeReview(db, { grant, now: now + 60_000 });
  assert.equal(muted.ok, false);
  assert.equal(muted.reason, 'runtime-review-muted');

  // Simulate a retry / new launch attempt on the same queue row: production
  // reinstalls a fresh ownership identity tuple onto this same PK row without
  // separately clearing the old mute columns (see verified-process-ownership.js
  // attachProcessIdentity/registerLaunchIntent). The mute must not carry over.
  const retryNow = now + 30 * 60_000;
  const retryDeadline = new Date(retryNow + 2 * 60 * 60_000).toISOString();
  db.prepare(`
    UPDATE runner_process_ownership SET
      launch_attempt_id = ?, session_id = ?, pid = ?, process_start_identity = ?,
      max_attempt_deadline = ?, lease_deadline = ?, cumulative_consumed_ms = 0,
      active_interval_started_at = ?, ownership_state = 'verified'
    WHERE queue_row_id = ?
  `).run(
    'attempt-7190-b', 'orbit--q7190-retry', 71901, 'start-71901',
    retryDeadline, retryDeadline, new Date(retryNow).toISOString(), grant.queueRowId,
  );
  db.prepare(`UPDATE prompts SET status = 'running' WHERE id = ?`).run(grant.queueRowId);

  const retryGrant = {
    ...grant,
    launchAttemptId: 'attempt-7190-b',
    sessionId: 'orbit--q7190-retry',
    pid: 71901,
    processStartIdentity: 'start-71901',
    maxAttemptDeadline: retryDeadline,
    leaseDeadline: retryDeadline,
  };
  const freshCheckpoint = requestRuntimeReview(db, {
    grant: retryGrant,
    now: retryNow + 2 * 60 * 60_000 + 1_000,
    cumulativeRuntimeMs: 2 * 60 * 60_000,
  });
  assert.equal(freshCheckpoint.ok, true, "a new launch attempt is not muted by the old attempt's mute");
  assert.equal(freshCheckpoint.requested, true);
  assert.equal(freshCheckpoint.state.reviewMuted, false);
  db.close();
});

test('(d) Stop still works normally on a muted run', () => {
  // The mute only ever gates requestRuntimeReview (no new checkpoint is
  // requested). It must never gate deciding an existing pending review —
  // that is how liveness/inactivity watchdogs and an operator-initiated Stop
  // keep working after "Stop monitoring this prompt" was chosen.
  const db = new DatabaseSync(':memory:');
  createSchema(db);
  const now = Date.parse('2030-01-01T02:00:00.000Z');
  const grant = seedOwnedRun(db, { now });
  const first = requestRuntimeReview(db, { grant, now });
  decide(db, { review: first.state, action: 'continue_unmonitored', now });

  const muted = requestRuntimeReview(db, { grant, now: now + 60_000 });
  assert.equal(muted.reason, 'runtime-review-muted', 'sanity: this ownership is muted');

  // Simulate a pending checkpoint that already existed for this exact
  // ownership identity (e.g. requested a moment before the mute landed) —
  // reopen the existing row to 'pending' directly, the way a real reopen
  // would, rather than routing through the muted requestRuntimeReview gate.
  db.prepare(`UPDATE runtime_reviews SET status = 'pending', decision_revision = decision_revision + 1 WHERE id = ?`).run(first.state.id);
  const stillOwnedPending = db.prepare(`SELECT decision_revision FROM runtime_reviews WHERE id = ?`).get(first.state.id);

  const stopped = decide(db, {
    review: { id: first.state.id, decisionRevision: stillOwnedPending.decision_revision },
    action: 'stop',
    now: now + 120_000,
    operatorId: 'operator-b',
  });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.action, 'stop');
  assert.equal(stopped.state.status, 'stop_requested', 'Stop is unaffected by the mute');
  db.close();
});

test('(e) unknown action is still rejected', () => {
  const db = new DatabaseSync(':memory:');
  createSchema(db);
  const now = Date.parse('2030-01-01T02:00:00.000Z');
  const grant = seedOwnedRun(db, { now });
  const pending = requestRuntimeReview(db, { grant, now });
  const rejected = decide(db, { review: pending.state, action: 'ignore-forever', now });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'runtime-review-decision-invalid');
  db.close();
});
