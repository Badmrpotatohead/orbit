import { randomUUID } from 'node:crypto';

export const LAUNCH_ATTEMPT_ABANDON_TIMEOUT_MS = 10 * 60_000;
export const LAUNCH_ATTEMPT_FINAL_STATES = Object.freeze([
  'launch_succeeded',
  'launch_released',
  'launch_abandoned',
]);
export const LAUNCH_ATTEMPT_STATES = Object.freeze([
  'claimed',
  'settling',
  ...LAUNCH_ATTEMPT_FINAL_STATES,
]);
export const LAUNCH_ATTEMPT_APPLICATION_STATES = Object.freeze([
  'pending',
  'applied',
  'superseded',
]);
export const LAUNCH_ATTEMPT_AUTHORITY_STATES = Object.freeze([
  'CLAIMED',
  'SPAWNED_UNGRANTED',
  'GRANT_PENDING',
  'RECONCILING',
  'RUNNING_REGISTERED',
  'TERMINATING',
  'DEAD_RETRYABLE',
  'TERMINAL_FAILED',
]);

const AUTHORITY_TRANSITIONS = Object.freeze({
  CLAIMED: new Set(['SPAWNED_UNGRANTED', 'TERMINAL_FAILED']),
  SPAWNED_UNGRANTED: new Set(['GRANT_PENDING', 'DEAD_RETRYABLE']),
  GRANT_PENDING: new Set(['RUNNING_REGISTERED', 'RECONCILING']),
  RECONCILING: new Set(['RUNNING_REGISTERED', 'TERMINATING', 'DEAD_RETRYABLE']),
  RUNNING_REGISTERED: new Set(['TERMINATING']),
  TERMINATING: new Set(['DEAD_RETRYABLE']),
  DEAD_RETRYABLE: new Set(),
  TERMINAL_FAILED: new Set(),
});

const FINAL_STATE_SET = new Set(LAUNCH_ATTEMPT_FINAL_STATES);
const PROCESS_BOOT_ID = String(process.env.ORBIT_BOOT_ID || `queue-boot-${randomUUID()}`);
const SCHEMA_READY = new WeakSet();

export function currentLaunchAttemptBootId() {
  return PROCESS_BOOT_ID;
}

// Read the existing attempt/lifecycle authorities; this is evidence for the
// physical release owner, never a second outcome writer or a liveness verdict.
export function launchAttemptCleanupEvidence(db, marker) {
  if (!db || !marker?.runToken || !marker?.queueRowId) return null;
  try {
    const lifecycle = db.prepare('SELECT * FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(Number(marker.queueRowId));
    const ownership = JSON.parse(lifecycle?.ownership_json || 'null');
    if (!ownership?.launchAttemptId || ownership.runToken !== marker.runToken
        || Number(ownership.queueRowId) !== Number(marker.queueRowId)
        || Number(ownership.slotId || 0) !== Number(marker.slotId || 0)
        || (marker.launchAttemptId && marker.launchAttemptId !== ownership.launchAttemptId)) return null;
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(marker.queueRowId));
    if (!row || (row.launch_attempt_id && row.launch_attempt_id !== ownership.launchAttemptId)) return null;
    const attempt = db.prepare('SELECT * FROM prompt_launch_attempts WHERE queue_row_id = ? AND launch_attempt_id = ?')
      .get(Number(marker.queueRowId), ownership.launchAttemptId);
    if (!attempt?.outcome_recorded_at || !['launch_released', 'launch_succeeded'].includes(attempt.state)) return null;
    if (db.prepare(`SELECT 1 FROM prompt_launch_attempts WHERE queue_row_id = ?
      AND launch_attempt_id <> ? AND (id > ? OR state IN ('claimed', 'settling')) LIMIT 1`)
      .get(Number(marker.queueRowId), ownership.launchAttemptId, attempt.id)) return null;
    const payload = JSON.parse(attempt.application_payload || '{}');
    // The original timeout writer awaited operation/child exit before writing
    // operationSettled at these pre-spawn stages. Preserve that durable legacy
    // evidence without amending an immutable outcome. An explicit false from
    // a new writer, an unsettled operation, or another stage never qualifies.
    const legacyPreSpawnExit = !Object.hasOwn(payload, 'childExitConfirmed')
      && payload.failureClass === 'stage_timeout'
      && ['runner_selected', 'session_bootstrap'].includes(attempt.failure_stage);
    if (attempt.state === 'launch_released'
        && (payload.operationSettled !== true || (payload.childExitConfirmed !== true && !legacyPreSpawnExit))) return null;
    return { attempt, ownership, lifecycle, row };
  } catch { return null; } // Legacy/missing/invalid evidence never grants cleanup.
}

// #8630 — the settlement proof for a release that happened before any agent
// existed. The attempt row itself shows whether one could have: authority_state
// leaves CLAIMED the moment a child is spawned, and the runner pid, broker
// session and control request are written with it. An attempt that never left
// CLAIMED with none of those has no child to wait for and no operation in
// flight, so its release is the same finished-without-work evidence the
// readers above already accept (operationSettled + childExitConfirmed). Any
// attempt that may have started anything gets no proof and stays protected.
export function preSpawnReleaseSettlement(attempt) {
  if (!attempt || attempt.state !== 'claimed' || attempt.authority_state !== 'CLAIMED') return {};
  if (attempt.runner_pid || attempt.broker_session_id || attempt.control_request_id
      || attempt.broker_generation != null) return {};
  return { operationSettled: true, childExitConfirmed: true, agentStarted: false };
}

export function ensureLaunchAttemptSchema(db) {
  if (SCHEMA_READY.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_launch_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER NOT NULL,
      launch_attempt_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('claimed', 'settling', 'launch_succeeded', 'launch_released', 'launch_abandoned')),
      intended_outcome TEXT CHECK (intended_outcome IS NULL OR intended_outcome IN ('launch_succeeded', 'launch_released', 'launch_abandoned')),
      outcome_recorded_at TEXT,
      row_application_state TEXT NOT NULL DEFAULT 'pending' CHECK (row_application_state IN ('pending', 'applied', 'superseded')),
      row_applied_at TEXT,
      failure_counter_applied INTEGER NOT NULL DEFAULT 0 CHECK (failure_counter_applied IN (0, 1)),
      settled_timeout_at_cap_applied INTEGER NOT NULL DEFAULT 0 CHECK (settled_timeout_at_cap_applied IN (0, 1)),
      timeout_policy_qualified INTEGER NOT NULL DEFAULT 0 CHECK (timeout_policy_qualified IN (0, 1)),
      owner_pid INTEGER,
      owner_boot_id TEXT NOT NULL,
      failure_reason TEXT,
      failure_stage TEXT,
      application_payload TEXT,
      authority_state TEXT NOT NULL DEFAULT 'CLAIMED' CHECK (authority_state IN ('CLAIMED', 'SPAWNED_UNGRANTED', 'GRANT_PENDING', 'RECONCILING', 'RUNNING_REGISTERED', 'TERMINATING', 'DEAD_RETRYABLE', 'TERMINAL_FAILED')),
      authority_revision INTEGER NOT NULL DEFAULT 0,
      broker_session_id TEXT,
      broker_generation INTEGER,
      control_request_id TEXT,
      control_payload_hash TEXT,
      runner_pid INTEGER,
      process_start_identity_result TEXT,
      run_token_fingerprint TEXT,
      grant_fingerprint TEXT,
      authority_reason_code TEXT,
      reconciliation_attempt INTEGER NOT NULL DEFAULT 0,
      reconciliation_condition TEXT,
      settlement_result TEXT,
      authority_updated_at TEXT,
      claimed_at TEXT NOT NULL,
      last_transition_at TEXT NOT NULL,
      UNIQUE (queue_row_id, launch_attempt_id)
    );

    CREATE INDEX IF NOT EXISTS idx_prompt_launch_attempts_id
      ON prompt_launch_attempts(launch_attempt_id);
    CREATE INDEX IF NOT EXISTS idx_prompt_launch_attempts_active
      ON prompt_launch_attempts(queue_row_id, state, last_transition_at);
    CREATE INDEX IF NOT EXISTS idx_prompt_launch_attempts_pending_application
      ON prompt_launch_attempts(row_application_state, state, queue_row_id);

    CREATE TABLE IF NOT EXISTS prompt_launch_attempt_conflicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER NOT NULL,
      launch_attempt_id TEXT NOT NULL,
      existing_outcome TEXT NOT NULL,
      conflicting_outcome TEXT NOT NULL,
      conflict_reason TEXT,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_launch_attempt_conflicts_attempt
      ON prompt_launch_attempt_conflicts(queue_row_id, launch_attempt_id, recorded_at);

    CREATE TRIGGER IF NOT EXISTS trg_prompt_launch_attempt_starts_claimed
    BEFORE INSERT ON prompt_launch_attempts
    WHEN NEW.state <> 'claimed'
    BEGIN
      SELECT RAISE(ABORT, 'prompt launch attempt must start claimed');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_prompt_launch_attempt_legal_transition
    BEFORE UPDATE OF state ON prompt_launch_attempts
    WHEN NEW.state <> OLD.state
      AND NOT (
        (OLD.state = 'claimed' AND NEW.state = 'settling')
        OR (OLD.state = 'claimed' AND NEW.state = 'launch_abandoned')
        OR (OLD.state = 'settling' AND NEW.state IN ('launch_succeeded', 'launch_released', 'launch_abandoned'))
      )
    BEGIN
      SELECT RAISE(ABORT, 'illegal prompt launch attempt transition');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_prompt_launch_attempt_final_immutable
    BEFORE UPDATE ON prompt_launch_attempts
    WHEN OLD.state IN ('launch_succeeded', 'launch_released', 'launch_abandoned')
      AND (
        NEW.state <> OLD.state
        OR COALESCE(NEW.outcome_recorded_at, '') <> COALESCE(OLD.outcome_recorded_at, '')
        OR COALESCE(NEW.intended_outcome, '') <> COALESCE(OLD.intended_outcome, '')
        OR COALESCE(NEW.failure_reason, '') <> COALESCE(OLD.failure_reason, '')
        OR COALESCE(NEW.failure_stage, '') <> COALESCE(OLD.failure_stage, '')
        OR COALESCE(NEW.application_payload, '') <> COALESCE(OLD.application_payload, '')
        OR COALESCE(NEW.owner_pid, -1) <> COALESCE(OLD.owner_pid, -1)
        OR COALESCE(NEW.owner_boot_id, '') <> COALESCE(OLD.owner_boot_id, '')
      )
    BEGIN
      SELECT RAISE(ABORT, 'prompt launch attempt final outcome is immutable');
    END;
  `);
  const attemptColumns = new Set(db.prepare(`PRAGMA table_info(prompt_launch_attempts)`).all().map(row => row.name));
  if (!attemptColumns.has('settled_timeout_at_cap_applied')) {
    db.exec(`ALTER TABLE prompt_launch_attempts ADD COLUMN settled_timeout_at_cap_applied INTEGER NOT NULL DEFAULT 0 CHECK (settled_timeout_at_cap_applied IN (0, 1))`);
  }
  if (!attemptColumns.has('timeout_policy_qualified')) {
    db.exec(`ALTER TABLE prompt_launch_attempts ADD COLUMN timeout_policy_qualified INTEGER NOT NULL DEFAULT 0 CHECK (timeout_policy_qualified IN (0, 1))`);
  }
  const additiveAuthorityColumns = [
    ['authority_state', "TEXT NOT NULL DEFAULT 'CLAIMED' CHECK (authority_state IN ('CLAIMED', 'SPAWNED_UNGRANTED', 'GRANT_PENDING', 'RECONCILING', 'RUNNING_REGISTERED', 'TERMINATING', 'DEAD_RETRYABLE', 'TERMINAL_FAILED'))"],
    ['authority_revision', 'INTEGER NOT NULL DEFAULT 0'],
    ['broker_session_id', 'TEXT'],
    ['broker_generation', 'INTEGER'],
    ['control_request_id', 'TEXT'],
    ['control_payload_hash', 'TEXT'],
    ['runner_pid', 'INTEGER'],
    ['process_start_identity_result', 'TEXT'],
    ['run_token_fingerprint', 'TEXT'],
    ['grant_fingerprint', 'TEXT'],
    ['authority_reason_code', 'TEXT'],
    ['reconciliation_attempt', 'INTEGER NOT NULL DEFAULT 0'],
    ['reconciliation_condition', 'TEXT'],
    ['settlement_result', 'TEXT'],
    ['authority_updated_at', 'TEXT'],
  ];
  for (const [name, declaration] of additiveAuthorityColumns) {
    if (!attemptColumns.has(name)) db.exec(`ALTER TABLE prompt_launch_attempts ADD COLUMN ${name} ${declaration}`);
  }
  SCHEMA_READY.add(db);
}

function normalizeIdentity(queueRowId, launchAttemptId) {
  const rowId = Number(queueRowId);
  const attemptId = String(launchAttemptId || '').trim();
  if (!Number.isSafeInteger(rowId) || rowId <= 0 || !attemptId) return null;
  return { rowId, attemptId };
}

function iso(value = new Date()) {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

export function getLaunchAttempt(db, queueRowId, launchAttemptId) {
  const identity = normalizeIdentity(queueRowId, launchAttemptId);
  if (!identity) return null;
  ensureLaunchAttemptSchema(db);
  return db.prepare(`
    SELECT * FROM prompt_launch_attempts
     WHERE queue_row_id = ? AND launch_attempt_id = ?
  `).get(identity.rowId, identity.attemptId) || null;
}

export function insertClaimedLaunchAttempt(db, {
  queueRowId,
  launchAttemptId,
  ownerPid = process.pid,
  ownerBootId = currentLaunchAttemptBootId(),
  now = new Date(),
} = {}) {
  const identity = normalizeIdentity(queueRowId, launchAttemptId);
  if (!identity) throw new Error('launch attempt claim requires queue_row_id and launch_attempt_id');
  const bootId = String(ownerBootId || '').trim();
  if (!bootId) throw new Error('launch attempt claim requires owner_boot_id');
  ensureLaunchAttemptSchema(db);
  const recordedAt = iso(now);
  db.prepare(`
    INSERT INTO prompt_launch_attempts (
      queue_row_id, launch_attempt_id, state, owner_pid, owner_boot_id,
      claimed_at, last_transition_at, authority_updated_at
    ) VALUES (?, ?, 'claimed', ?, ?, ?, ?, ?)
  `).run(
    identity.rowId,
    identity.attemptId,
    Number.isSafeInteger(Number(ownerPid)) ? Number(ownerPid) : null,
    bootId,
    recordedAt,
    recordedAt,
    recordedAt,
  );
  return getLaunchAttempt(db, identity.rowId, identity.attemptId);
}

function authorityTelemetry(row, priorState, nextState, reasonCode, settlementResult = null) {
  return Object.freeze({
    event: 'launch-attempt-authority-transition',
    launchAttemptId: row.launch_attempt_id,
    queueRowId: row.queue_row_id,
    brokerSessionId: row.broker_session_id || null,
    brokerGeneration: row.broker_generation ?? null,
    requestId: row.control_request_id || null,
    canonicalPayloadHash: row.control_payload_hash || null,
    pid: row.runner_pid || null,
    processStartIdentityResult: row.process_start_identity_result || null,
    runTokenFingerprint: row.run_token_fingerprint || null,
    grantFingerprint: row.grant_fingerprint || null,
    priorState,
    nextState,
    reasonCode,
    reconciliationAttempt: Number(row.reconciliation_attempt || 0),
    settlementResult: settlementResult || row.settlement_result || null,
  });
}

/**
 * Advance the sole durable authority for a launch attempt. All broker,
 * ownership, worktree, slot, timer, and in-memory state is derived from this
 * record and must reconcile toward it.
 */
export function transitionLaunchAttemptAuthority(db, {
  queueRowId,
  launchAttemptId,
  expectedState,
  nextState,
  brokerSessionId,
  brokerGeneration,
  requestId,
  payloadHash,
  pid,
  processStartIdentityResult,
  runTokenFingerprint,
  grantFingerprint,
  reasonCode,
  reconciliationAttempt,
  reconciliationCondition,
  settlementResult,
  now = new Date(),
  emit = null,
} = {}) {
  const identity = normalizeIdentity(queueRowId, launchAttemptId);
  const expected = String(expectedState || '').trim().toUpperCase();
  const next = String(nextState || '').trim().toUpperCase();
  const stableReason = String(reasonCode || '').trim();
  if (!identity || !LAUNCH_ATTEMPT_AUTHORITY_STATES.includes(expected)
    || !LAUNCH_ATTEMPT_AUTHORITY_STATES.includes(next) || !stableReason) {
    return { ok: false, rejected: true, reason: 'invalid-authority-transition', attempt: null };
  }
  if (!AUTHORITY_TRANSITIONS[expected]?.has(next)) {
    return { ok: false, rejected: true, reason: 'illegal-authority-transition', attempt: getLaunchAttempt(db, identity.rowId, identity.attemptId) };
  }
  ensureLaunchAttemptSchema(db);
  const changedAt = iso(now);
  const info = db.prepare(`
    UPDATE prompt_launch_attempts
       SET authority_state = ?, authority_revision = authority_revision + 1,
           broker_session_id = COALESCE(?, broker_session_id),
           broker_generation = COALESCE(?, broker_generation),
           control_request_id = COALESCE(?, control_request_id),
           control_payload_hash = COALESCE(?, control_payload_hash),
           runner_pid = COALESCE(?, runner_pid),
           process_start_identity_result = COALESCE(?, process_start_identity_result),
           run_token_fingerprint = COALESCE(?, run_token_fingerprint),
           grant_fingerprint = COALESCE(?, grant_fingerprint),
           authority_reason_code = ?,
           reconciliation_attempt = COALESCE(?, reconciliation_attempt),
           reconciliation_condition = ?, settlement_result = COALESCE(?, settlement_result),
           authority_updated_at = ?, last_transition_at = ?
     WHERE queue_row_id = ? AND launch_attempt_id = ? AND authority_state = ?
  `).run(
    next,
    brokerSessionId == null ? null : String(brokerSessionId),
    Number.isSafeInteger(Number(brokerGeneration)) ? Number(brokerGeneration) : null,
    requestId == null ? null : String(requestId),
    payloadHash == null ? null : String(payloadHash),
    Number.isSafeInteger(Number(pid)) && Number(pid) > 0 ? Number(pid) : null,
    processStartIdentityResult == null ? null : String(processStartIdentityResult),
    runTokenFingerprint == null ? null : String(runTokenFingerprint),
    grantFingerprint == null ? null : String(grantFingerprint),
    stableReason,
    Number.isSafeInteger(Number(reconciliationAttempt)) ? Number(reconciliationAttempt) : null,
    reconciliationCondition == null ? null : String(reconciliationCondition),
    settlementResult == null ? null : String(settlementResult),
    changedAt,
    changedAt,
    identity.rowId,
    identity.attemptId,
    expected,
  );
  const attempt = getLaunchAttempt(db, identity.rowId, identity.attemptId);
  if (info.changes !== 1) {
    return { ok: false, rejected: true, reason: 'authority-transition-race', attempt };
  }
  const evidence = authorityTelemetry(attempt, expected, next, stableReason, settlementResult);
  if (typeof emit === 'function') emit(evidence);
  return { ok: true, rejected: false, reason: stableReason, attempt, evidence };
}

export function markLaunchAttemptReconciliationBlocked(db, {
  queueRowId,
  launchAttemptId,
  reasonCode,
  reconciliationAttempt,
  now = new Date(),
  emit = null,
} = {}) {
  const identity = normalizeIdentity(queueRowId, launchAttemptId);
  if (!identity || !String(reasonCode || '').trim()) return { ok: false, reason: 'invalid-reconciliation-block' };
  ensureLaunchAttemptSchema(db);
  const changedAt = iso(now);
  const info = db.prepare(`
    UPDATE prompt_launch_attempts
       SET reconciliation_condition = 'RECONCILING_BLOCKED', authority_reason_code = ?,
           reconciliation_attempt = ?, authority_revision = authority_revision + 1,
           authority_updated_at = ?, last_transition_at = ?
     WHERE queue_row_id = ? AND launch_attempt_id = ? AND authority_state = 'RECONCILING'
  `).run(
    String(reasonCode),
    Math.max(1, Number(reconciliationAttempt) || 1),
    changedAt,
    changedAt,
    identity.rowId,
    identity.attemptId,
  );
  const attempt = getLaunchAttempt(db, identity.rowId, identity.attemptId);
  const evidence = attempt
    ? authorityTelemetry(attempt, 'RECONCILING', 'RECONCILING', String(reasonCode), 'RECONCILING_BLOCKED')
    : null;
  if (info.changes === 1 && typeof emit === 'function') emit(evidence);
  return { ok: info.changes === 1, reason: info.changes === 1 ? 'reconciliation-blocked-recorded' : 'attempt-not-reconciling', attempt, evidence };
}

export function beginLaunchAttemptSettlement(db, {
  queueRowId,
  launchAttemptId,
  outcome,
  failureReason = null,
  failureStage = null,
  applicationPayload = null,
  ownerPid = null,
  now = new Date(),
} = {}) {
  const identity = normalizeIdentity(queueRowId, launchAttemptId);
  const normalizedOutcome = String(outcome || '').trim();
  if (!identity || !FINAL_STATE_SET.has(normalizedOutcome) || normalizedOutcome === 'launch_abandoned') {
    return { ok: false, rejected: true, reason: 'invalid-settlement-request', attempt: null };
  }
  ensureLaunchAttemptSchema(db);
  const existing = getLaunchAttempt(db, identity.rowId, identity.attemptId);
  if (!existing) return { ok: false, rejected: true, reason: 'attempt-not-found', attempt: null };
  if (FINAL_STATE_SET.has(existing.state)) {
    return existing.state === normalizedOutcome
      ? { ok: true, replayed: true, reason: 'attempt-outcome-replayed', attempt: existing }
      : _recordOutcomeConflict(db, existing, normalizedOutcome, failureReason, now);
  }
  if (existing.state === 'settling') {
    if (existing.intended_outcome !== normalizedOutcome) {
      return _recordOutcomeConflict(db, existing, normalizedOutcome, failureReason, now);
    }
    return { ok: true, replayed: true, reason: 'settlement-already-started', attempt: existing };
  }
  const transitionedAt = iso(now);
  const info = db.prepare(`
    UPDATE prompt_launch_attempts
       SET state = 'settling', intended_outcome = ?, failure_reason = ?,
           failure_stage = ?, application_payload = ?, last_transition_at = ?,
           owner_pid = COALESCE(?, owner_pid)
     WHERE queue_row_id = ? AND launch_attempt_id = ? AND state = 'claimed'
  `).run(
    normalizedOutcome,
    failureReason == null ? null : String(failureReason),
    failureStage == null ? null : String(failureStage),
    applicationPayload == null ? null : JSON.stringify(applicationPayload),
    transitionedAt,
    Number.isSafeInteger(Number(ownerPid)) ? Number(ownerPid) : null,
    identity.rowId,
    identity.attemptId,
  );
  return {
    ok: info.changes === 1,
    replayed: false,
    rejected: info.changes !== 1,
    reason: info.changes === 1 ? 'settlement-started' : 'attempt-transition-race',
    attempt: getLaunchAttempt(db, identity.rowId, identity.attemptId),
  };
}

export function finalizeLaunchAttemptOutcome(db, {
  queueRowId,
  launchAttemptId,
  outcome = null,
  now = new Date(),
} = {}) {
  const identity = normalizeIdentity(queueRowId, launchAttemptId);
  if (!identity) return { ok: false, rejected: true, reason: 'invalid-attempt-identity', attempt: null };
  ensureLaunchAttemptSchema(db);
  const existing = getLaunchAttempt(db, identity.rowId, identity.attemptId);
  if (!existing) return { ok: false, rejected: true, reason: 'attempt-not-found', attempt: null };
  const normalizedOutcome = String(outcome || existing.intended_outcome || '').trim();
  if (!FINAL_STATE_SET.has(normalizedOutcome) || normalizedOutcome === 'launch_abandoned') {
    return { ok: false, rejected: true, reason: 'invalid-final-outcome', attempt: existing };
  }
  if (FINAL_STATE_SET.has(existing.state)) {
    return existing.state === normalizedOutcome
      ? { ok: true, replayed: true, reason: 'attempt-outcome-replayed', attempt: existing }
      : _recordOutcomeConflict(db, existing, normalizedOutcome, null, now);
  }
  if (existing.state !== 'settling' || existing.intended_outcome !== normalizedOutcome) {
    return { ok: false, rejected: true, reason: 'attempt-not-settling-for-outcome', attempt: existing };
  }
  const recordedAt = iso(now);
  const info = db.prepare(`
    UPDATE prompt_launch_attempts
       SET state = ?, outcome_recorded_at = ?, last_transition_at = ?
     WHERE queue_row_id = ? AND launch_attempt_id = ?
       AND state = 'settling' AND intended_outcome = ?
  `).run(normalizedOutcome, recordedAt, recordedAt, identity.rowId, identity.attemptId, normalizedOutcome);
  return {
    ok: info.changes === 1,
    replayed: false,
    rejected: info.changes !== 1,
    reason: info.changes === 1 ? 'attempt-outcome-recorded' : 'attempt-transition-race',
    attempt: getLaunchAttempt(db, identity.rowId, identity.attemptId),
  };
}

export function recordLaunchAttemptOutcome(db, options = {}) {
  const normalizedOutcome = String(options.outcome || '').trim();
  if (normalizedOutcome === 'launch_abandoned') {
    const identity = normalizeIdentity(options.queueRowId, options.launchAttemptId);
    if (!identity) return { ok: false, rejected: true, reason: 'invalid-attempt-identity', attempt: null };
    ensureLaunchAttemptSchema(db);
    const existing = getLaunchAttempt(db, identity.rowId, identity.attemptId);
    if (!existing) return { ok: false, rejected: true, reason: 'attempt-not-found', attempt: null };
    if (FINAL_STATE_SET.has(existing.state)) {
      return existing.state === normalizedOutcome
        ? { ok: true, replayed: true, reason: 'attempt-outcome-replayed', attempt: existing }
        : _recordOutcomeConflict(db, existing, normalizedOutcome, options.failureReason, options.now);
    }
    const recordedAt = iso(options.now);
    const info = db.prepare(`
      UPDATE prompt_launch_attempts
         SET state = 'launch_abandoned', intended_outcome = 'launch_abandoned',
             failure_reason = COALESCE(failure_reason, ?),
             failure_stage = COALESCE(failure_stage, ?),
             application_payload = COALESCE(application_payload, ?),
             outcome_recorded_at = ?, last_transition_at = ?
       WHERE queue_row_id = ? AND launch_attempt_id = ? AND state IN ('claimed', 'settling')
    `).run(
      options.failureReason == null ? null : String(options.failureReason),
      options.failureStage == null ? 'abandoned_recovery' : String(options.failureStage),
      options.applicationPayload == null ? null : JSON.stringify(options.applicationPayload),
      recordedAt,
      recordedAt,
      identity.rowId,
      identity.attemptId,
    );
    return {
      ok: info.changes === 1,
      replayed: false,
      rejected: info.changes !== 1,
      reason: info.changes === 1 ? 'attempt-outcome-recorded' : 'attempt-transition-race',
      attempt: getLaunchAttempt(db, identity.rowId, identity.attemptId),
    };
  }
  const begun = beginLaunchAttemptSettlement(db, options);
  if (!begun.ok || FINAL_STATE_SET.has(begun.attempt?.state)) return begun;
  return finalizeLaunchAttemptOutcome(db, options);
}

function _recordOutcomeConflict(db, existing, conflictingOutcome, reason, now = new Date()) {
  db.prepare(`
    INSERT INTO prompt_launch_attempt_conflicts (
      queue_row_id, launch_attempt_id, existing_outcome,
      conflicting_outcome, conflict_reason, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    existing.queue_row_id,
    existing.launch_attempt_id,
    FINAL_STATE_SET.has(existing.state) ? existing.state : existing.intended_outcome || existing.state,
    conflictingOutcome,
    reason == null ? null : String(reason),
    iso(now),
  );
  return { ok: false, rejected: true, conflict: true, reason: 'conflicting-attempt-outcome', attempt: existing };
}

export function markLaunchAttemptApplication(db, {
  queueRowId,
  launchAttemptId,
  state,
  failureCounterApplied = false,
  settledTimeoutAtCapApplied = false,
  timeoutPolicyQualified = false,
  now = new Date(),
} = {}) {
  ensureLaunchAttemptSchema(db);
  const identity = normalizeIdentity(queueRowId, launchAttemptId);
  const applicationState = String(state || '').trim();
  if (!identity || !['applied', 'superseded'].includes(applicationState)) {
    return { changed: false, reason: 'invalid-application-marker' };
  }
  const info = db.prepare(`
    UPDATE prompt_launch_attempts
       SET row_application_state = ?, row_applied_at = ?, failure_counter_applied = ?,
           settled_timeout_at_cap_applied = ?, timeout_policy_qualified = ?
     WHERE queue_row_id = ? AND launch_attempt_id = ?
       AND state IN ('launch_succeeded', 'launch_released', 'launch_abandoned')
       AND row_application_state = 'pending'
  `).run(
    applicationState,
    iso(now),
    failureCounterApplied ? 1 : 0,
    settledTimeoutAtCapApplied ? 1 : 0,
    timeoutPolicyQualified ? 1 : 0,
    identity.rowId,
    identity.attemptId,
  );
  return { changed: info.changes === 1, reason: info.changes === 1 ? applicationState : 'already-applied' };
}

export function hasUnsettledLaunchAttempt(db, queueRowId) {
  ensureLaunchAttemptSchema(db);
  return Boolean(db.prepare(`
    SELECT 1 FROM prompt_launch_attempts
     WHERE queue_row_id = ? AND state IN ('claimed', 'settling') LIMIT 1
  `).get(Number(queueRowId)));
}

export function listRecoverableLaunchAttempts(db) {
  ensureLaunchAttemptSchema(db);
  return db.prepare(`
    SELECT * FROM prompt_launch_attempts
     WHERE state IN ('claimed', 'settling')
     ORDER BY queue_row_id ASC, id ASC
  `).all();
}

export function listPendingLaunchAttemptApplications(db) {
  ensureLaunchAttemptSchema(db);
  return db.prepare(`
    SELECT * FROM prompt_launch_attempts
     WHERE row_application_state = 'pending'
       AND state IN ('launch_succeeded', 'launch_released', 'launch_abandoned')
     ORDER BY queue_row_id ASC, id ASC
  `).all();
}

// Read the recorded attempts at projection time, without copying history into
// prompt metadata or deriving it from retry counters or filesystem contents.
export function attachLaunchAttemptHistory(db, rows) {
  const byId = new Map();
  for (const row of rows) {
    row.launchAttempts = [];
    const id = Number(row.queueRowId ?? row.id);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(row);
  }
  if (!byId.size || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'prompt_launch_attempts'").get()) return rows;
  const ids = [...byId.keys()];
  // SQLite's variable limit applies per statement, including retained history.
  for (let offset = 0; offset < ids.length; offset += 400) {
    const batch = ids.slice(offset, offset + 400);
    const attempts = db.prepare(`SELECT queue_row_id, launch_attempt_id, state, failure_reason, failure_stage
      FROM prompt_launch_attempts WHERE queue_row_id IN (${batch.map(() => '?').join(',')}) ORDER BY id`).all(...batch);
    for (const attempt of attempts) {
      const value = { attemptId: attempt.launch_attempt_id, state: attempt.state,
        reason: attempt.failure_reason || null, stage: attempt.failure_stage || null };
      for (const row of byId.get(Number(attempt.queue_row_id)) || []) row.launchAttempts.push(value);
    }
  }
  return rows;
}
