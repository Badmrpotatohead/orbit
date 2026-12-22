// Retention/cap for the raw sample tables below. These tables remain live
// (server diagnostics and the launch controller still record into them); only
// the p95 calibration that used to READ them back into a budget is gone —
// #7310 removed resolveLaunchStageHistoryBudget's calibration because it
// always returned source: 'fixed-base' regardless of what it computed, so the
// computation was dead weight that could never widen a timeout.
export const LAUNCH_STAGE_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const LAUNCH_STAGE_HISTORY_MAX_SAMPLES = 100;
export const SETTLED_TIMEOUT_AT_CAP_REPETITION_THRESHOLD = 2;
export const LAUNCH_STAGE_PATHOLOGY_RESET_KEY = 'ungovern-launch-git-2026-08-12-v1';
export const LAUNCH_STAGE_PATHOLOGY_RESET_STAGES = Object.freeze([
  'marker_scan',
  'worktree_preparation',
]);

const SCHEMA_READY = new WeakSet();

function iso(value = new Date()) {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function normalizedText(value) {
  return String(value || '').trim();
}

function normalizeProjectRoot(value) {
  const root = normalizedText(value).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? root.toLowerCase() : root;
}

function normalizeKey(input = {}) {
  const key = {
    nodeId: normalizedText(input.nodeId),
    projectId: normalizedText(input.projectId),
    projectRoot: normalizeProjectRoot(input.projectRoot),
    filesystemClass: normalizedText(input.filesystemClass) || 'project-root',
    stage: normalizedText(input.stage),
  };
  if (!key.nodeId || !key.projectId || !key.projectRoot || !key.stage) return null;
  return key;
}

function identity(input = {}) {
  const queueRowId = Number(input.queueRowId);
  const launchAttemptId = normalizedText(input.launchAttemptId);
  if (!Number.isSafeInteger(queueRowId) || queueRowId <= 0 || !launchAttemptId) return null;
  return { queueRowId, launchAttemptId };
}

export function ensureLaunchStageHistorySchema(db) {
  if (SCHEMA_READY.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS launch_stage_latency_samples (
      observation_id TEXT PRIMARY KEY,
      node_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      project_root TEXT NOT NULL,
      filesystem_class TEXT NOT NULL,
      stage TEXT NOT NULL,
      duration_ms INTEGER NOT NULL CHECK (duration_ms > 0),
      event_loop_hold_ms REAL NOT NULL DEFAULT 0 CHECK (event_loop_hold_ms >= 0),
      -- Retired diagnostics: 0 means not collected; these columns remain for compatibility.
      event_loop_starved_ms REAL NOT NULL DEFAULT 0 CHECK (event_loop_starved_ms >= 0),
      work_time_ms REAL NOT NULL DEFAULT 0 CHECK (work_time_ms >= 0),
      queue_row_id INTEGER NOT NULL,
      launch_attempt_id TEXT NOT NULL,
      measured_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_launch_stage_latency_profile
      ON launch_stage_latency_samples(
        node_id, project_id, project_root, filesystem_class, stage, measured_at DESC
      );

    CREATE TABLE IF NOT EXISTS launch_stage_timeout_observations (
      observation_id TEXT PRIMARY KEY,
      node_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      project_root TEXT NOT NULL,
      filesystem_class TEXT NOT NULL,
      stage TEXT NOT NULL,
      budget_ms INTEGER NOT NULL CHECK (budget_ms > 0),
      hard_cap_ms INTEGER NOT NULL CHECK (hard_cap_ms > 0),
      queue_row_id INTEGER NOT NULL,
      launch_attempt_id TEXT NOT NULL,
      timed_out_at TEXT NOT NULL,
      settled_at TEXT,
      operation_settled INTEGER NOT NULL DEFAULT 0 CHECK (operation_settled IN (0, 1)),
      at_calibrated_cap INTEGER NOT NULL DEFAULT 0 CHECK (at_calibrated_cap IN (0, 1)),
      hard_failure_signal INTEGER NOT NULL DEFAULT 0 CHECK (hard_failure_signal IN (0, 1)),
      policy_qualified INTEGER NOT NULL DEFAULT 0 CHECK (policy_qualified IN (0, 1)),
      UNIQUE(queue_row_id, launch_attempt_id)
    );
    CREATE INDEX IF NOT EXISTS idx_launch_stage_timeout_profile
      ON launch_stage_timeout_observations(
        node_id, project_id, project_root, filesystem_class, stage, operation_settled, timed_out_at DESC
      );
    CREATE TABLE IF NOT EXISTS launch_stage_history_resets (
      reset_key TEXT PRIMARY KEY,
      stages_json TEXT NOT NULL,
      latency_samples_deleted INTEGER NOT NULL,
      timeout_observations_deleted INTEGER NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
  const timeoutColumns = db.prepare('PRAGMA table_info(launch_stage_timeout_observations)').all();
  for (const column of ['elapsed_ms', 'event_loop_hold_ms', 'event_loop_starved_ms', 'work_time_ms']) {
    if (!timeoutColumns.some(value => value.name === column)) {
      db.exec(`ALTER TABLE launch_stage_timeout_observations ADD COLUMN ${column} REAL`);
    }
  }
  const latencyColumns = db.prepare('PRAGMA table_info(launch_stage_latency_samples)').all();
  if (!latencyColumns.some(column => column.name === 'event_loop_hold_ms')) {
    db.exec('ALTER TABLE launch_stage_latency_samples ADD COLUMN event_loop_hold_ms REAL NOT NULL DEFAULT 0');
  }
  if (!latencyColumns.some(column => column.name === 'event_loop_starved_ms')) {
    db.exec('ALTER TABLE launch_stage_latency_samples ADD COLUMN event_loop_starved_ms REAL NOT NULL DEFAULT 0');
  }
  if (!latencyColumns.some(column => column.name === 'work_time_ms')) {
    db.exec('ALTER TABLE launch_stage_latency_samples ADD COLUMN work_time_ms REAL NOT NULL DEFAULT 0');
  }
  // #7185 — invalidation is recorded BESIDE the raw observation, never by
  // deleting or rewriting it. duration_ms keeps whatever the machine actually
  // measured; these two columns are the only thing that decides whether the
  // sample may calibrate a future budget.
  if (!latencyColumns.some(column => column.name === 'invalidated_at')) {
    db.exec('ALTER TABLE launch_stage_latency_samples ADD COLUMN invalidated_at TEXT');
  }
  if (!latencyColumns.some(column => column.name === 'invalidation_reason')) {
    db.exec('ALTER TABLE launch_stage_latency_samples ADD COLUMN invalidation_reason TEXT');
  }
  resetLaunchStageHistoryPathologyOnceInSchema(db);
  SCHEMA_READY.add(db);
}

function resetLaunchStageHistoryPathologyOnceInSchema(db, {
  resetKey = LAUNCH_STAGE_PATHOLOGY_RESET_KEY,
  stages = LAUNCH_STAGE_PATHOLOGY_RESET_STAGES,
  now = new Date(),
} = {}) {
  const normalizedStages = [...new Set((Array.isArray(stages) ? stages : []).map(normalizedText).filter(Boolean))];
  if (!normalizedText(resetKey) || normalizedStages.length === 0) {
    return { changed: false, reason: 'invalid-reset-profile', latencySamplesDeleted: 0, timeoutObservationsDeleted: 0 };
  }
  const apply = () => {
    const existing = db.prepare('SELECT * FROM launch_stage_history_resets WHERE reset_key = ?').get(resetKey);
    if (existing) {
      return {
        changed: false,
        reason: 'already-applied',
        latencySamplesDeleted: Number(existing.latency_samples_deleted || 0),
        timeoutObservationsDeleted: Number(existing.timeout_observations_deleted || 0),
      };
    }
    const placeholders = normalizedStages.map(() => '?').join(',');
    const latency = db.prepare(`DELETE FROM launch_stage_latency_samples WHERE stage IN (${placeholders})`)
      .run(...normalizedStages);
    const timeouts = db.prepare(`DELETE FROM launch_stage_timeout_observations WHERE stage IN (${placeholders})`)
      .run(...normalizedStages);
    db.prepare(`INSERT INTO launch_stage_history_resets
      (reset_key, stages_json, latency_samples_deleted, timeout_observations_deleted, applied_at)
      VALUES (?, ?, ?, ?, ?)`)
      .run(resetKey, JSON.stringify(normalizedStages), Number(latency.changes || 0), Number(timeouts.changes || 0), iso(now));
    return {
      changed: true,
      reason: 'pathological-history-reset',
      latencySamplesDeleted: Number(latency.changes || 0),
      timeoutObservationsDeleted: Number(timeouts.changes || 0),
    };
  };
  if (typeof db.transaction === 'function') return db.transaction(apply).immediate();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = apply();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
    throw error;
  }
}

export function resetLaunchStageHistoryPathologyOnce(db, options = {}) {
  const resetKey = options.resetKey || LAUNCH_STAGE_PATHOLOGY_RESET_KEY;
  let existedBefore = false;
  try {
    existedBefore = Boolean(db.prepare('SELECT 1 FROM launch_stage_history_resets WHERE reset_key = ?').get(resetKey));
  } catch { /* ensureLaunchStageHistorySchema creates the marker table below */ }
  ensureLaunchStageHistorySchema(db);
  if (!existedBefore) {
    const applied = db.prepare('SELECT * FROM launch_stage_history_resets WHERE reset_key = ?').get(resetKey);
    if (applied) {
      return {
        changed: true,
        reason: 'pathological-history-reset',
        latencySamplesDeleted: Number(applied.latency_samples_deleted || 0),
        timeoutObservationsDeleted: Number(applied.timeout_observations_deleted || 0),
      };
    }
  }
  return resetLaunchStageHistoryPathologyOnceInSchema(db, options);
}

function pruneProfile(db, table, key, timestampColumn, now) {
  const cutoff = new Date(new Date(now).getTime() - LAUNCH_STAGE_HISTORY_RETENTION_MS).toISOString();
  const params = [key.nodeId, key.projectId, key.projectRoot, key.filesystemClass, key.stage];
  db.prepare(`
    DELETE FROM ${table}
     WHERE node_id = ? AND project_id = ? AND project_root = ?
       AND filesystem_class = ? AND stage = ? AND ${timestampColumn} < ?
  `).run(...params, cutoff);
  db.prepare(`
    DELETE FROM ${table}
     WHERE node_id = ? AND project_id = ? AND project_root = ?
       AND filesystem_class = ? AND stage = ?
       AND observation_id NOT IN (
         SELECT observation_id FROM ${table}
          WHERE node_id = ? AND project_id = ? AND project_root = ?
            AND filesystem_class = ? AND stage = ?
          ORDER BY ${timestampColumn} DESC, observation_id DESC
          LIMIT ?
       )
  `).run(...params, ...params, LAUNCH_STAGE_HISTORY_MAX_SAMPLES);
}

export function recordSuccessfulLaunchStageDuration(db, input = {}) {
  const key = normalizeKey(input);
  const attempt = identity(input);
  const durationMs = Math.round(Number(input.durationMs));
  const eventLoopHoldMs = Number(input.eventLoopHoldMs ?? 0);
  const observationId = normalizedText(input.observationId);
  if (!key || !attempt || !observationId || !Number.isSafeInteger(durationMs) || durationMs <= 0) {
    return { changed: false, reason: 'invalid-successful-stage-sample' };
  }
  if (!Number.isFinite(eventLoopHoldMs) || eventLoopHoldMs < 0) {
    return { changed: false, reason: 'invalid-event-loop-hold-sample' };
  }
  ensureLaunchStageHistorySchema(db);
  const measuredAt = iso(input.measuredAt);
  const info = db.prepare(`
    INSERT OR IGNORE INTO launch_stage_latency_samples (
      observation_id, node_id, project_id, project_root, filesystem_class,
      stage, duration_ms, event_loop_hold_ms,
      queue_row_id, launch_attempt_id, measured_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    observationId, key.nodeId, key.projectId, key.projectRoot, key.filesystemClass,
    key.stage, durationMs, eventLoopHoldMs,
    attempt.queueRowId, attempt.launchAttemptId, measuredAt,
  );
  pruneProfile(db, 'launch_stage_latency_samples', key, 'measured_at', measuredAt);
  return { changed: info.changes === 1, reason: info.changes === 1 ? 'sample-recorded' : 'sample-replayed' };
}

/**
 * Record a stage duration that was measured under an attempt which had already
 * been invalidated, and mark every sample this attempt ever wrote as
 * invalidated too.
 *
 * The raw duration is stored exactly as measured — an invalidated attempt is
 * still evidence about how long the machine took, and #7185 forbids deleting
 * historical evidence. The invalidation is a separate fact recorded alongside
 * it, and it is that fact, not the duration, which removes the sample from
 * budget calibration.
 */
export function recordInvalidatedLaunchStageDuration(db, input = {}) {
  const key = normalizeKey(input);
  const attempt = identity(input);
  const durationMs = Math.round(Number(input.durationMs));
  const eventLoopHoldMs = Number(input.eventLoopHoldMs ?? 0);
  const observationId = normalizedText(input.observationId);
  if (!key || !attempt || !observationId || !Number.isSafeInteger(durationMs) || durationMs <= 0) {
    return { changed: false, reason: 'invalid-invalidated-stage-sample', invalidatedSamples: 0 };
  }
  ensureLaunchStageHistorySchema(db);
  const measuredAt = iso(input.measuredAt);
  const invalidatedAt = iso(input.invalidatedAt ?? input.measuredAt);
  const reason = normalizedText(input.reason) || 'attempt-invalidated';
  const info = db.prepare(`
    INSERT OR IGNORE INTO launch_stage_latency_samples (
      observation_id, node_id, project_id, project_root, filesystem_class,
      stage, duration_ms, event_loop_hold_ms,
      queue_row_id, launch_attempt_id, measured_at,
      invalidated_at, invalidation_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    observationId, key.nodeId, key.projectId, key.projectRoot, key.filesystemClass,
    key.stage, durationMs, Number.isFinite(eventLoopHoldMs) && eventLoopHoldMs >= 0 ? eventLoopHoldMs : 0,
    attempt.queueRowId, attempt.launchAttemptId, measuredAt, invalidatedAt, reason,
  );
  const swept = invalidateLaunchStageSamplesForAttempt(db, {
    queueRowId: attempt.queueRowId,
    launchAttemptId: attempt.launchAttemptId,
    reason,
    invalidatedAt,
  });
  pruneProfile(db, 'launch_stage_latency_samples', key, 'measured_at', measuredAt);
  return {
    changed: info.changes === 1,
    reason: info.changes === 1 ? 'invalidated-sample-recorded' : 'invalidated-sample-replayed',
    invalidatedSamples: swept.invalidatedSamples,
  };
}

/**
 * Mark every latency sample belonging to one attempt as invalidated, including
 * samples written earlier in that attempt's own stage sequence. Those earlier
 * stages measured real work, but they measured it inside an attempt whose
 * outcome was thrown away — keeping them would let a discarded launch teach the
 * budget model.
 */
export function invalidateLaunchStageSamplesForAttempt(db, input = {}) {
  const attempt = identity(input);
  if (!attempt) return { changed: false, reason: 'missing-attempt-identity', invalidatedSamples: 0 };
  ensureLaunchStageHistorySchema(db);
  const invalidatedAt = iso(input.invalidatedAt);
  const reason = normalizedText(input.reason) || 'attempt-invalidated';
  const info = db.prepare(`
    UPDATE launch_stage_latency_samples
       SET invalidated_at = ?, invalidation_reason = ?
     WHERE queue_row_id = ? AND launch_attempt_id = ? AND invalidated_at IS NULL
  `).run(invalidatedAt, reason, attempt.queueRowId, attempt.launchAttemptId);
  return {
    changed: info.changes > 0,
    reason: info.changes > 0 ? 'samples-invalidated' : 'no-live-samples',
    invalidatedSamples: info.changes,
  };
}

export function recordLaunchStageTimeoutObservation(db, input = {}) {
  const key = normalizeKey(input);
  const attempt = identity(input);
  const budgetMs = Math.round(Number(input.budgetMs));
  const hardCapMs = Math.round(Number(input.hardCapMs));
  const observationId = normalizedText(input.observationId);
  if (!key || !attempt || !observationId || !Number.isSafeInteger(budgetMs) || budgetMs <= 0
      || !Number.isSafeInteger(hardCapMs) || hardCapMs <= 0) {
    return { changed: false, reason: 'invalid-timeout-observation' };
  }
  ensureLaunchStageHistorySchema(db);
  const timedOutAt = iso(input.timedOutAt);
  const info = db.prepare(`
    INSERT OR IGNORE INTO launch_stage_timeout_observations (
      observation_id, node_id, project_id, project_root, filesystem_class,
      stage, budget_ms, hard_cap_ms, queue_row_id, launch_attempt_id, timed_out_at,
      elapsed_ms, event_loop_hold_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    observationId, key.nodeId, key.projectId, key.projectRoot, key.filesystemClass,
    key.stage, budgetMs, hardCapMs, attempt.queueRowId, attempt.launchAttemptId, timedOutAt,
    Number.isFinite(input.elapsedMs) ? Math.max(0, input.elapsedMs) : null,
    Number.isFinite(input.eventLoopHoldMs) ? Math.max(0, input.eventLoopHoldMs) : null,
  );
  pruneProfile(db, 'launch_stage_timeout_observations', key, 'timed_out_at', timedOutAt);
  return { changed: info.changes === 1, reason: info.changes === 1 ? 'timeout-recorded' : 'timeout-replayed' };
}

export function settleLaunchStageTimeoutObservation(db, input = {}) {
  const attempt = identity(input);
  if (!attempt || input.operationSettled !== true) {
    return { changed: false, qualified: false, reason: 'timeout-not-safely-settled', observation: null };
  }
  ensureLaunchStageHistorySchema(db);
  const existing = db.prepare(`
    SELECT * FROM launch_stage_timeout_observations
     WHERE queue_row_id = ? AND launch_attempt_id = ?
  `).get(attempt.queueRowId, attempt.launchAttemptId);
  if (!existing) return { changed: false, qualified: false, reason: 'timeout-observation-not-found', observation: null };
  if (existing.operation_settled === 1) {
    return {
      changed: false,
      replayed: true,
      qualified: existing.policy_qualified === 1,
      reason: 'timeout-settlement-replayed',
      observation: existing,
    };
  }
  const atCap = Number(existing.budget_ms) >= Number(existing.hard_cap_ms);
  const hardFailureSignal = input.hardFailureSignal === true;
  const settledAt = iso(input.settledAt);
  const info = db.prepare(`
    UPDATE launch_stage_timeout_observations
       SET settled_at = ?, operation_settled = 1, at_calibrated_cap = ?, hard_failure_signal = ?
     WHERE queue_row_id = ? AND launch_attempt_id = ? AND operation_settled = 0
  `).run(settledAt, atCap ? 1 : 0, hardFailureSignal ? 1 : 0, attempt.queueRowId, attempt.launchAttemptId);
  const observation = db.prepare(`
    SELECT * FROM launch_stage_timeout_observations
     WHERE queue_row_id = ? AND launch_attempt_id = ?
  `).get(attempt.queueRowId, attempt.launchAttemptId);
  return {
    changed: info.changes === 1,
    replayed: info.changes !== 1,
    qualified: false,
    reason: info.changes === 1 ? 'timeout-settled' : 'timeout-settlement-replayed',
    observation,
  };
}

export function markLaunchStageTimeoutPolicyQualified(db, input = {}) {
  const attempt = identity(input);
  if (!attempt) return { changed: false, reason: 'invalid-timeout-attempt' };
  ensureLaunchStageHistorySchema(db);
  const info = db.prepare(`
    UPDATE launch_stage_timeout_observations
       SET policy_qualified = 1
     WHERE queue_row_id = ? AND launch_attempt_id = ?
       AND operation_settled = 1 AND policy_qualified = 0
  `).run(attempt.queueRowId, attempt.launchAttemptId);
  return { changed: info.changes === 1, reason: info.changes === 1 ? 'policy-qualified' : 'policy-qualification-replayed' };
}

/**
 * #7310 — history is not authoritative for launch-stage budgets. This used to
 * query launch_stage_latency_samples, compute a p95, and hand back
 * { percentileMs, trusted, sampleCount, retentionMs, maxSamples,
 * minimumSamples } alongside timeoutMs — but timeoutMs was always baseMs
 * regardless of what the calibration computed (source was hardcoded to
 * 'fixed-base'), so nothing ever read the calibration fields and no caller
 * could act on them. Either history drives the budget or it does not; it
 * doesn't, so this is just an identity function over baseMs now. The samples
 * themselves are still recorded (see recordSuccessfulLaunchStageDuration /
 * recordLaunchStageTimeoutObservation below) because server diagnostics still
 * read the raw tables — only the dead calibration path is gone.
 */
export function resolveLaunchStageHistoryBudget(db, input = {}) {
  const baseMs = Math.max(1, Math.floor(Number(input.baseMs) || 1));
  return { timeoutMs: baseMs, source: 'fixed-base' };
}
