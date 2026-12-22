import { createHash, randomUUID } from 'node:crypto';
import { ownershipTupleMismatches, registeredOwnershipProcessProof } from './ownership-grant-comparator.js';

export const RUNTIME_REVIEW_DEFAULT_INTERVAL_MS = 2 * 60 * 60 * 1000;
export const RUNTIME_REVIEW_STATES = Object.freeze({
  PENDING: 'pending',
  CONTINUED: 'continued',
  STOP_REQUESTED: 'stop_requested',
  STOPPED: 'stopped',
  TERMINATION_UNCONFIRMED: 'termination_unconfirmed',
  PROCESS_EXITED: 'process_exited',
});

const ACTIVE_OWNERSHIP_STATES = new Set(['registered', 'verified']);
const SCHEMA_READY = new WeakSet();
const OWNERSHIP_MUTE_COLUMNS_READY = new WeakSet();

// The mute is scoped to the exact ownership identity (launch attempt, process
// start identity, pid, session) that was active when the operator chose
// "Stop monitoring this prompt" — never to the prompt/queue row alone. A
// retry or a fresh launch attempt on the same queue row installs a new
// identity tuple onto runner_process_ownership, which stops matching the
// stored mute tuple and re-arms checkpoints automatically, with no separate
// reset step required.
function ensureOwnershipMuteColumns(db) {
  if (OWNERSHIP_MUTE_COLUMNS_READY.has(db)) return;
  try {
    const columns = new Set(db.prepare(`PRAGMA table_info(runner_process_ownership)`).all().map(col => col.name));
    const additions = [
      ['review_muted_at', 'TEXT'],
      ['review_muted_by', 'TEXT'],
      ['review_muted_launch_attempt_id', 'TEXT'],
      ['review_muted_process_start_identity', 'TEXT'],
      ['review_muted_pid', 'INTEGER'],
      ['review_muted_session_id', 'TEXT'],
    ];
    for (const [name, type] of additions) {
      if (!columns.has(name)) db.exec(`ALTER TABLE runner_process_ownership ADD COLUMN ${name} ${type}`);
    }
  } catch { /* runner_process_ownership not present yet; nothing to migrate */ }
  OWNERSHIP_MUTE_COLUMNS_READY.add(db);
}

function ownershipMuted(owner) {
  if (!owner || !owner.review_muted_at) return false;
  return text(owner.launch_attempt_id) === text(owner.review_muted_launch_attempt_id)
    && (text(owner.process_start_identity) === text(owner.review_muted_process_start_identity)
      || (!text(owner.review_muted_process_start_identity) && registeredOwnershipProcessProof(owner)))
    && Number(owner.pid || 0) === Number(owner.review_muted_pid || 0)
    && text(owner.session_id) === text(owner.review_muted_session_id);
}

function ownerMuteInfo(db, queueRowId) {
  try {
    const owner = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(queueRowId);
    return {
      muted: ownershipMuted(owner),
      mutedAt: owner?.review_muted_at || null,
      mutedBy: owner?.review_muted_by || null,
    };
  } catch {
    return { muted: false, mutedAt: null, mutedBy: null };
  }
}

function runInTransaction(db, work) {
  if (typeof db?.transaction === 'function') return db.transaction(work)();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve the originating failure */ }
    throw error;
  }
}

function positiveInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function iso(value = Date.now()) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
}

function text(value) {
  return String(value ?? '').trim();
}

function boundedInterval(value, fallback = RUNTIME_REVIEW_DEFAULT_INTERVAL_MS) {
  const number = Number(value);
  return Number.isFinite(number)
    ? Math.min(24 * 60 * 60 * 1000, Math.max(60_000, Math.floor(number)))
    : fallback;
}

function sha256(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function promptTitle(content, promptNumber) {
  const body = String(content || '');
  const tagged = body.match(/^\s*\[[^\]]+\]\s+prompt\s+#\S+\s+[—-]\s*(.+)$/im);
  if (tagged?.[1]) return tagged[1].trim().slice(0, 240);
  const first = body.split(/\r?\n/).map(line => line.trim()).find(line => line && !/^complexity\s*:/i.test(line));
  return (first || `Prompt #${promptNumber || '?'}`).replace(/^#+\s*/, '').slice(0, 240);
}

function metadataObject(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(raw || '{}'); } catch { return {}; }
}

function contentRevision(db, row) {
  let revision = 0;
  try {
    revision = Number(db.prepare(`
      SELECT COALESCE(MAX(revision), 0) AS revision
      FROM prompt_content_revisions
      WHERE queue_row_id = ?
    `).get(row.id)?.revision || 0);
  } catch { /* a pre-migration database still has content hash authority */ }
  return `${revision}:${sha256(row.content)}`;
}

function publicState(row, db = null) {
  if (!row) return null;
  const mute = db ? ownerMuteInfo(db, row.queue_row_id) : { muted: false, mutedAt: null, mutedBy: null };
  return {
    id: row.id,
    queueRowId: row.queue_row_id,
    project: row.project,
    promptNumber: row.prompt_number,
    promptTitle: row.prompt_title,
    launchAttemptId: row.launch_attempt_id,
    processStartIdentity: row.process_start_identity || null,
    pid: row.pid,
    sessionId: row.session_id,
    contentRevision: row.content_revision,
    runner: row.runner,
    model: row.model,
    runtimeStartedAt: row.runtime_started_at,
    cumulativeRuntimeMs: row.cumulative_runtime_ms,
    reviewIntervalMs: row.review_interval_ms,
    checkpointNumber: row.checkpoint_number,
    status: row.status,
    reviewDueAt: row.review_due_at,
    requestedAt: row.requested_at,
    latestActivityAt: row.latest_activity_at,
    outputAdvancing: row.output_advancing === 1,
    responsive: row.responsive === 1,
    resourceWarning: row.resource_warning,
    decisionRevision: row.decision_revision,
    operatorId: row.operator_id,
    authorizationResult: row.authorization_result,
    decidedAt: row.decided_at,
    terminationOutcome: row.termination_outcome,
    recoveryAction: row.recovery_action,
    reviewMuted: mute.muted,
    reviewMutedAt: mute.mutedAt,
    reviewMutedBy: mute.mutedBy,
  };
}

function appendEvent(db, stateId, eventType, data = {}, idempotencyKey = null) {
  const key = text(idempotencyKey) || randomUUID();
  const result = db.prepare(`
    INSERT OR IGNORE INTO runtime_review_events (
      event_key, runtime_review_id, event_type, decision_revision,
      operator_id, authorization_result, evidence_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    key,
    stateId,
    eventType,
    Number(data.decisionRevision || 0),
    text(data.operatorId) || null,
    text(data.authorizationResult) || null,
    JSON.stringify(data.evidence || {}),
    iso(data.now),
  );
  return { inserted: result.changes === 1, eventKey: key };
}

export function ensureRuntimeReviewSchema(db) {
  if (!db || SCHEMA_READY.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS runtime_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER NOT NULL REFERENCES prompts(id),
      project TEXT NOT NULL,
      prompt_number TEXT,
      prompt_title TEXT NOT NULL,
      launch_attempt_id TEXT NOT NULL,
      process_start_identity TEXT NOT NULL,
      pid INTEGER NOT NULL,
      session_id TEXT NOT NULL,
      run_token_fingerprint TEXT NOT NULL,
      content_revision TEXT NOT NULL,
      runner TEXT,
      model TEXT,
      runtime_started_at TEXT NOT NULL,
      cumulative_runtime_ms INTEGER NOT NULL DEFAULT 0,
      review_interval_ms INTEGER NOT NULL,
      checkpoint_number INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL CHECK (status IN ('pending','continued','stop_requested','stopped','termination_unconfirmed','process_exited')),
      review_due_at TEXT NOT NULL,
      requested_at TEXT,
      latest_activity_at TEXT,
      output_advancing INTEGER NOT NULL DEFAULT 0 CHECK (output_advancing IN (0,1)),
      responsive INTEGER NOT NULL DEFAULT 0 CHECK (responsive IN (0,1)),
      resource_warning TEXT,
      decision_revision INTEGER NOT NULL DEFAULT 1,
      operator_id TEXT,
      authentication_result TEXT,
      authorization_result TEXT,
      decided_at TEXT,
      termination_outcome TEXT,
      termination_evidence_json TEXT,
      recovery_action TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(queue_row_id, launch_attempt_id, process_start_identity, content_revision)
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_reviews_pending
      ON runtime_reviews(status, review_due_at, queue_row_id);

    CREATE TABLE IF NOT EXISTS runtime_review_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_key TEXT NOT NULL UNIQUE,
      runtime_review_id INTEGER NOT NULL REFERENCES runtime_reviews(id),
      event_type TEXT NOT NULL,
      decision_revision INTEGER NOT NULL,
      operator_id TEXT,
      authorization_result TEXT,
      evidence_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_review_events_state
      ON runtime_review_events(runtime_review_id, id);
  `);
  SCHEMA_READY.add(db);
}

/**
 * Turn an elapsed-runtime checkpoint into durable review state. This function
 * never signals, releases, or terminally settles a process.
 */
export function requestRuntimeReview(db, {
  grant = null,
  queueRowId = grant?.queueRowId,
  now = Date.now(),
  reviewIntervalMs = null,
  cumulativeRuntimeMs = null,
  latestActivityAt = null,
  outputAdvancing = false,
  responsive = true,
  resourceWarning = null,
  source = 'runtime-threshold',
} = {}) {
  ensureRuntimeReviewSchema(db);
  const rowId = positiveInteger(queueRowId);
  if (!rowId) return { ok: false, reason: 'runtime-review-queue-row-required' };
  const owner = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(rowId);
  if (!owner || !ACTIVE_OWNERSHIP_STATES.has(String(owner.ownership_state || '').toLowerCase())) {
    return { ok: false, reason: 'runtime-review-live-ownership-required' };
  }
  if (ownershipMuted(owner)) {
    // The operator chose "Stop monitoring this prompt" for this exact
    // ownership identity. No pending row is created and nothing is signalled
    // — the run keeps going, silently, for the rest of this launch attempt.
    return { ok: false, reason: 'runtime-review-muted', mutedAt: owner.review_muted_at, mutedBy: owner.review_muted_by };
  }
  const mismatches = ownershipTupleMismatches(owner, grant || owner);
  if (mismatches.length) return { ok: false, reason: `runtime-review-${mismatches[0]}-mismatch` };
  // Empty is the existing grant representation for an unstamped identity, not
  // an OS identity. Require the accepted registration proof before using it.
  if (!text(owner.process_start_identity) && !registeredOwnershipProcessProof(owner)) {
    return { ok: false, reason: 'runtime-review-registration-proof-required' };
  }
  const prompt = db.prepare(`SELECT * FROM prompts WHERE id = ?`).get(rowId);
  if (!prompt || String(prompt.status || '').toLowerCase() !== 'running') {
    return { ok: false, reason: 'runtime-review-row-not-running' };
  }

  const nowIso = iso(now);
  const revision = contentRevision(db, prompt);
  const interval = boundedInterval(reviewIntervalMs ?? owner.configured_budget_ms);
  const dueAt = Number.isFinite(Date.parse(owner.max_attempt_deadline || ''))
    ? iso(owner.max_attempt_deadline)
    : nowIso;
  const activityAt = latestActivityAt || prompt.last_stream_activity_at || prompt.started_at || owner.active_interval_started_at || null;
  const metadata = metadataObject(prompt.metadata);
  const cumulative = Math.max(0, Math.floor(Number(cumulativeRuntimeMs)
    || Number(owner.cumulative_consumed_ms || 0)
      + Math.max(0, Date.parse(nowIso) - Date.parse(owner.active_interval_started_at || nowIso))));
  const runTokenFingerprint = sha256(owner.run_token).slice(0, 24);

  return runInTransaction(db, () => {
    let state = db.prepare(`
      SELECT * FROM runtime_reviews
      WHERE queue_row_id = ? AND launch_attempt_id = ?
        AND pid = ? AND session_id = ? AND run_token_fingerprint = ? AND content_revision = ?
    `).get(rowId, owner.launch_attempt_id, owner.pid, owner.session_id, runTokenFingerprint, revision);

    if (state && text(state.process_start_identity) && text(owner.process_start_identity)
        && state.process_start_identity !== owner.process_start_identity) {
      return { ok: false, reason: 'runtime-review-processStartIdentity-mismatch' };
    }

    if (!state) {
      const insert = db.prepare(`
        INSERT INTO runtime_reviews (
          queue_row_id, project, prompt_number, prompt_title, launch_attempt_id,
          process_start_identity, pid, session_id, run_token_fingerprint,
          content_revision, runner, model, runtime_started_at,
          cumulative_runtime_ms, review_interval_ms, checkpoint_number, status,
          review_due_at, requested_at, latest_activity_at, output_advancing,
          responsive, resource_warning, decision_revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'pending', ?, ?, ?, ?, ?, ?, 1, ?, ?)
      `).run(
        rowId, prompt.project, prompt.prompt_number, promptTitle(prompt.content, prompt.prompt_number),
        owner.launch_attempt_id, text(owner.process_start_identity), owner.pid, owner.session_id,
        runTokenFingerprint, revision, owner.runner_type, metadata.model || metadata.resolvedModel || null,
        owner.active_interval_started_at || prompt.started_at || nowIso, cumulative, interval,
        dueAt, nowIso, activityAt, outputAdvancing ? 1 : 0, responsive ? 1 : 0,
        text(resourceWarning) || null, nowIso, nowIso,
      );
      state = db.prepare(`SELECT * FROM runtime_reviews WHERE id = ?`).get(insert.lastInsertRowid);
      appendEvent(db, state.id, 'checkpoint_requested', {
        decisionRevision: state.decision_revision,
        now,
        evidence: { source, dueAt, elapsedRuntimeMs: cumulative, noSignalSent: true },
      }, `checkpoint:${state.id}:${state.checkpoint_number}`);
      return { ok: true, requested: true, state: publicState(state, db) };
    }

    if ([RUNTIME_REVIEW_STATES.STOP_REQUESTED, RUNTIME_REVIEW_STATES.STOPPED,
      RUNTIME_REVIEW_STATES.TERMINATION_UNCONFIRMED, RUNTIME_REVIEW_STATES.PROCESS_EXITED].includes(state.status)) {
      return { ok: true, requested: false, terminal: true, state: publicState(state, db) };
    }

    const nextDueMs = Date.parse(state.review_due_at || '');
    const shouldReopen = state.status === RUNTIME_REVIEW_STATES.CONTINUED
      && Number.isFinite(nextDueMs) && nextDueMs <= Date.parse(nowIso);
    db.prepare(`
      UPDATE runtime_reviews SET
        status = CASE WHEN ? THEN 'pending' ELSE status END,
        checkpoint_number = checkpoint_number + CASE WHEN ? THEN 1 ELSE 0 END,
        requested_at = CASE WHEN ? THEN ? ELSE requested_at END,
        cumulative_runtime_ms = MAX(cumulative_runtime_ms, ?),
        latest_activity_at = COALESCE(?, latest_activity_at),
        output_advancing = ?, responsive = ?, resource_warning = ?,
        decision_revision = decision_revision + CASE WHEN ? THEN 1 ELSE 0 END,
        updated_at = ?
      WHERE id = ?
    `).run(
      shouldReopen ? 1 : 0, shouldReopen ? 1 : 0, shouldReopen ? 1 : 0, nowIso,
      cumulative, activityAt, outputAdvancing ? 1 : 0, responsive ? 1 : 0,
      text(resourceWarning) || null, shouldReopen ? 1 : 0, nowIso, state.id,
    );
    state = db.prepare(`SELECT * FROM runtime_reviews WHERE id = ?`).get(state.id);
    if (shouldReopen) {
      appendEvent(db, state.id, 'checkpoint_requested', {
        decisionRevision: state.decision_revision,
        now,
        evidence: { source, dueAt: state.review_due_at, elapsedRuntimeMs: cumulative, noSignalSent: true },
      }, `checkpoint:${state.id}:${state.checkpoint_number}`);
    }
    return { ok: true, requested: shouldReopen || state.status === RUNTIME_REVIEW_STATES.PENDING, state: publicState(state, db) };
  });
}

export function listPendingRuntimeReviews(db, { queueRowId = null } = {}) {
  ensureRuntimeReviewSchema(db);
  const rowId = positiveInteger(queueRowId);
  const rows = rowId
    ? db.prepare(`SELECT * FROM runtime_reviews WHERE status IN ('pending','stop_requested','termination_unconfirmed') AND queue_row_id = ? ORDER BY requested_at`).all(rowId)
    : db.prepare(`SELECT * FROM runtime_reviews WHERE status IN ('pending','stop_requested','termination_unconfirmed') ORDER BY requested_at`).all();
  return rows.map(row => publicState(row, db));
}

export function getRuntimeReview(db, id) {
  ensureRuntimeReviewSchema(db);
  return publicState(db.prepare(`SELECT * FROM runtime_reviews WHERE id = ?`).get(positiveInteger(id)), db);
}

/** Atomically records Continue/Stop before any process-control side effect. */
export function decideRuntimeReview(db, {
  id,
  expectedRevision,
  action,
  operatorId,
  authenticationResult,
  authorizationResult,
  idempotencyKey,
  now = Date.now(),
  nextReviewIntervalMs = null,
} = {}) {
  ensureRuntimeReviewSchema(db);
  const reviewId = positiveInteger(id);
  const revision = positiveInteger(expectedRevision);
  const normalizedAction = text(action).toLowerCase();
  const actor = text(operatorId);
  if (!reviewId || !revision || !['continue', 'stop', 'continue_unmonitored'].includes(normalizedAction)) {
    return { ok: false, reason: 'runtime-review-decision-invalid' };
  }
  if (!actor || text(authenticationResult).toLowerCase() !== 'authenticated'
      || text(authorizationResult).toLowerCase() !== 'authorized') {
    return { ok: false, reason: 'runtime-review-operator-not-authorized' };
  }
  const key = text(idempotencyKey);
  if (!key) return { ok: false, reason: 'runtime-review-idempotency-key-required' };

  return runInTransaction(db, () => {
    const replay = db.prepare(`SELECT * FROM runtime_review_events WHERE event_key = ?`).get(key);
    if (replay) {
      return { ok: true, idempotent: true, state: publicState(db.prepare(`SELECT * FROM runtime_reviews WHERE id = ?`).get(replay.runtime_review_id), db) };
    }
    const state = db.prepare(`SELECT * FROM runtime_reviews WHERE id = ?`).get(reviewId);
    if (!state) return { ok: false, reason: 'runtime-review-not-found' };
    if (state.status !== RUNTIME_REVIEW_STATES.PENDING || Number(state.decision_revision) !== revision) {
      return { ok: false, reason: 'runtime-review-stale-decision', state: publicState(state, db) };
    }
    const owner = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(state.queue_row_id);
    const prompt = db.prepare(`SELECT status FROM prompts WHERE id = ?`).get(state.queue_row_id);
    if (!prompt || String(prompt.status || '').toLowerCase() !== 'running') {
      const nowIso = iso(now);
      db.prepare(`
        UPDATE runtime_reviews SET status = 'process_exited', termination_outcome = 'process_exited_during_decision',
          decision_revision = decision_revision + 1, updated_at = ?
        WHERE id = ? AND status = 'pending' AND decision_revision = ?
      `).run(nowIso, reviewId, revision);
      const exited = db.prepare(`SELECT * FROM runtime_reviews WHERE id = ?`).get(reviewId);
      appendEvent(db, reviewId, 'process_exited_during_decision', {
        decisionRevision: exited.decision_revision,
        operatorId: actor,
        authorizationResult: 'authorized',
        now,
        evidence: { requestedAction: normalizedAction, signalAttempted: false },
      }, key);
      return { ok: true, action: 'process_exited', processExited: true, state: publicState(exited, db) };
    }
    const exactOwner = owner
      && ACTIVE_OWNERSHIP_STATES.has(String(owner.ownership_state || '').toLowerCase())
      && text(owner.launch_attempt_id) === state.launch_attempt_id
      && (text(owner.process_start_identity) === state.process_start_identity
        || (!state.process_start_identity && registeredOwnershipProcessProof(owner)))
      && sha256(owner.run_token).slice(0, 24) === state.run_token_fingerprint
      && Number(owner.pid) === Number(state.pid)
      && text(owner.session_id) === state.session_id;
    if (!exactOwner) return { ok: false, reason: 'runtime-review-exact-owner-no-longer-active', state: publicState(state, db) };

    const nowIso = iso(now);
    // 'continue' and 'continue_unmonitored' both keep the exact process
    // running and land on the same durable 'continued' status; the only
    // difference is that 'continue_unmonitored' also mutes this ownership
    // identity below so no further checkpoint gets requested for it.
    const continueLike = normalizedAction === 'continue' || normalizedAction === 'continue_unmonitored';
    const nextStatus = continueLike
      ? RUNTIME_REVIEW_STATES.CONTINUED
      : RUNTIME_REVIEW_STATES.STOP_REQUESTED;
    const interval = boundedInterval(nextReviewIntervalMs, boundedInterval(state.review_interval_ms));
    const nextDue = continueLike ? iso(Date.parse(nowIso) + interval) : state.review_due_at;
    const result = db.prepare(`
      UPDATE runtime_reviews SET
        status = ?, review_due_at = ?, review_interval_ms = ?,
        operator_id = ?, authentication_result = ?, authorization_result = ?,
        decided_at = ?, decision_revision = decision_revision + 1, updated_at = ?
      WHERE id = ? AND status = 'pending' AND decision_revision = ?
    `).run(
      nextStatus, nextDue, interval, actor, 'authenticated', 'authorized', nowIso, nowIso,
      reviewId, revision,
    );
    if (result.changes !== 1) {
      return { ok: false, reason: 'runtime-review-stale-decision', state: publicState(db.prepare(`SELECT * FROM runtime_reviews WHERE id = ?`).get(reviewId), db) };
    }
    if (normalizedAction === 'continue_unmonitored') {
      // Additive-only: mute this exact ownership identity (launch attempt +
      // process start identity + pid + session), never the prompt number. A
      // retry or new launch attempt installs a different identity tuple onto
      // this same queue_row_id row, which stops matching and re-arms
      // checkpoints with no separate reset step. The migration is applied
      // lazily, here, so a runner_process_ownership row can always be
      // inserted against whatever column set existed at insert time.
      ensureOwnershipMuteColumns(db);
      db.prepare(`
        UPDATE runner_process_ownership SET
          review_muted_at = ?, review_muted_by = ?,
          review_muted_launch_attempt_id = ?, review_muted_process_start_identity = ?,
          review_muted_pid = ?, review_muted_session_id = ?
        WHERE queue_row_id = ?
      `).run(
        nowIso, actor, state.launch_attempt_id, state.process_start_identity,
        state.pid, state.session_id, state.queue_row_id,
      );
    }
    const updated = db.prepare(`SELECT * FROM runtime_reviews WHERE id = ?`).get(reviewId);
    const eventType = normalizedAction === 'continue' ? 'continue_authorized'
      : normalizedAction === 'continue_unmonitored' ? 'continue_unmonitored_authorized'
        : 'stop_authorized';
    appendEvent(db, reviewId, eventType, {
      decisionRevision: updated.decision_revision,
      operatorId: actor,
      authorizationResult: 'authorized',
      now,
      evidence: {
        priorDecisionRevision: revision,
        nextReviewAt: continueLike ? nextDue : null,
        cumulativeRuntimeMs: updated.cumulative_runtime_ms,
        exactProcessIdentityReverified: true,
        processControlAuthorized: normalizedAction === 'stop',
        ...(normalizedAction === 'continue_unmonitored' ? { mutedBy: actor, mutedAt: nowIso } : {}),
      },
    }, key);
    return { ok: true, action: normalizedAction, state: publicState(updated, db) };
  });
}

export function recordRuntimeReviewTerminationOutcome(db, {
  id,
  outcome,
  evidence = null,
  recoveryAction = null,
  now = Date.now(),
} = {}) {
  ensureRuntimeReviewSchema(db);
  const reviewId = positiveInteger(id);
  const normalizedOutcome = text(outcome);
  if (!reviewId || !normalizedOutcome) return { ok: false, reason: 'runtime-review-termination-outcome-invalid' };
  const nextStatus = normalizedOutcome === 'stopped'
    ? RUNTIME_REVIEW_STATES.STOPPED
    : normalizedOutcome === 'process_exited'
      ? RUNTIME_REVIEW_STATES.PROCESS_EXITED
      : normalizedOutcome === 'signal_accepted_pending_exit'
        ? RUNTIME_REVIEW_STATES.STOP_REQUESTED
        : RUNTIME_REVIEW_STATES.TERMINATION_UNCONFIRMED;
  const nowIso = iso(now);
  const result = db.prepare(`
    UPDATE runtime_reviews SET status = ?, termination_outcome = ?,
      termination_evidence_json = ?, recovery_action = ?,
      decision_revision = decision_revision + 1, updated_at = ?
    WHERE id = ? AND status IN ('stop_requested','termination_unconfirmed')
  `).run(nextStatus, normalizedOutcome, JSON.stringify(evidence || {}), text(recoveryAction) || null, nowIso, reviewId);
  const state = db.prepare(`SELECT * FROM runtime_reviews WHERE id = ?`).get(reviewId);
  if (result.changes) {
    appendEvent(db, reviewId, `termination_${normalizedOutcome}`, {
      decisionRevision: state.decision_revision,
      now,
      evidence: { ...(evidence || {}), recoveryAction: text(recoveryAction) || null },
    }, `termination:${reviewId}:${normalizedOutcome}:${state.decision_revision}`);
  }
  return { ok: true, changed: result.changes === 1, state: publicState(state, db) };
}

export function runtimeReviewHistory(db, id) {
  ensureRuntimeReviewSchema(db);
  const reviewId = positiveInteger(id);
  if (!reviewId) return [];
  return db.prepare(`SELECT * FROM runtime_review_events WHERE runtime_review_id = ? ORDER BY id`).all(reviewId).map(row => ({
    id: row.id,
    eventKey: row.event_key,
    eventType: row.event_type,
    decisionRevision: row.decision_revision,
    operatorId: row.operator_id,
    authorizationResult: row.authorization_result,
    evidence: (() => { try { return JSON.parse(row.evidence_json || '{}'); } catch { return {}; } })(),
    createdAt: row.created_at,
  }));
}
