import { randomUUID } from 'node:crypto';

export const RECOVERY_BLOCKED_ESCALATION_ATTEMPT = 3;
export const RECOVERY_BLOCKED_ESCALATION_MIN_ELAPSED_MS = 5 * 60 * 1000;

const RECOVERY_COLUMNS = Object.freeze([
  ['recovery_blocked_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['recovery_blocked_first_at', 'TEXT'],
  ['recovery_blocked_last_at', 'TEXT'],
  ['recovery_blocked_reason', 'TEXT'],
  ['recovery_escalation_attempted_at', 'TEXT'],
]);

const TERMINAL_STATUSES = new Set([
  'completed', 'partial', 'failed', 'cancelled', 'evidence_incomplete',
  'evidence_conflict', 'superseded', 'timeout', 'stuck',
]);

function clockNow(clock) {
  const value = typeof clock === 'function' ? clock() : new Date();
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new TypeError('Recovery coordinator clock returned an invalid value');
  return { iso: parsed.toISOString(), ms: parsed.getTime() };
}

function rowIsTerminal(row) {
  return !!row?.verdict || TERMINAL_STATUSES.has(String(row?.status || '').trim().toLowerCase());
}

export function sanitizeRecoveryDiagnostic(value) {
  const raw = String(value?.message || value || '').split(/\r?\n/, 1)[0].trim();
  if (!raw) return null;
  return raw
    .replace(/\b[A-Za-z]:[\\/][^\s"'`]+/g, '[local path]')
    .replace(/\b(?:file:\/\/|\\\\)[^\s"'`]+/gi, '[local path]')
    .slice(0, 500);
}

export function ensureRecoveryBlockedSchema(db) {
  if (!db?.prepare || !db?.exec) throw new TypeError('A SQLite database is required');
  const columns = new Set(db.prepare('PRAGMA table_info(prompts)').all().map(column => column.name));
  for (const [name, type] of RECOVERY_COLUMNS) {
    if (!columns.has(name)) db.exec(`ALTER TABLE prompts ADD COLUMN ${name} ${type}`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_recovery_blocked_attempts (
      queue_row_id INTEGER NOT NULL,
      recovery_epoch TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      PRIMARY KEY (queue_row_id, recovery_epoch, attempt_id)
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_recovery_blocked_attempts_row
      ON prompt_recovery_blocked_attempts(queue_row_id, recovery_epoch);
  `);
}

export function createRecoveryBlockedFinalizationCoordinator({
  getDb,
  beginFinalization,
  clock = () => new Date(),
  createAttemptId = randomUUID,
  threshold = RECOVERY_BLOCKED_ESCALATION_ATTEMPT,
} = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof beginFinalization !== 'function') throw new TypeError('beginFinalization is required');
  const escalationThreshold = Math.max(1, Number(threshold) || RECOVERY_BLOCKED_ESCALATION_ATTEMPT);

  const dbForUse = () => {
    const db = getDb();
    ensureRecoveryBlockedSchema(db);
    return db;
  };

  function reset(rowId, { ingestionSucceeded = false } = {}) {
    const db = dbForUse();
    const row = db.prepare('SELECT id, status, verdict FROM prompts WHERE id = ?').get(rowId);
    if (!row || (!ingestionSucceeded && !rowIsTerminal(row))) {
      return { changed: false, reason: row ? 'reset-boundary-not-reached' : 'row-not-found' };
    }
    const result = db.transaction(() => {
      const write = db.prepare(`
        UPDATE prompts
           SET recovery_blocked_count = 0,
               recovery_blocked_first_at = NULL,
               recovery_blocked_last_at = NULL,
               recovery_blocked_reason = NULL,
               recovery_escalation_attempted_at = NULL
         WHERE id = ?
      `).run(rowId);
      db.prepare('DELETE FROM prompt_recovery_blocked_attempts WHERE queue_row_id = ?').run(rowId);
      return write;
    })();
    return { changed: result.changes === 1, reason: ingestionSucceeded ? 'ingestion-succeeded' : 'terminal-verdict' };
  }

  function recordAttempt({ rowId, attemptId, reason, liveness = { verdict: 'unknown' } }) {
    const db = dbForUse();
    const now = clockNow(clock);
    const safeAttemptId = String(attemptId || createAttemptId()).trim();
    if (!safeAttemptId) throw new TypeError('attempt_id is required');
    return db.transaction(() => {
      let row = db.prepare(`
        SELECT id, status, verdict, recovery_blocked_count, recovery_blocked_first_at,
               recovery_blocked_last_at, recovery_blocked_reason, recovery_escalation_attempted_at
          FROM prompts WHERE id = ?
      `).get(rowId);
      if (!row) return { kind: 'row-missing', terminal: true, attemptId: safeAttemptId };
      if (rowIsTerminal(row)) {
        reset(rowId);
        return { kind: 'already-terminal', terminal: true, attemptId: safeAttemptId, row };
      }

      // recovery_blocked_* timestamps are stored as ISO-8601 TEXT. Eligibility
      // parses recovery_blocked_first_at to epoch milliseconds before comparing
      // it with the injected clock; missing, malformed, or future values fail
      // closed and never make escalation immediate.
      const epoch = row.recovery_blocked_first_at || now.iso;
      if (!row.recovery_blocked_first_at) {
        db.prepare(`
          UPDATE prompts
             SET recovery_blocked_first_at = ?,
                 recovery_blocked_reason = ?,
                 recovery_blocked_last_at = ?
           WHERE id = ? AND verdict IS NULL AND recovery_blocked_first_at IS NULL
        `).run(now.iso, sanitizeRecoveryDiagnostic(reason), now.iso, rowId);
      }
      const inserted = db.prepare(`
        INSERT OR IGNORE INTO prompt_recovery_blocked_attempts
          (queue_row_id, recovery_epoch, attempt_id, observed_at)
        VALUES (?, ?, ?, ?)
      `).run(rowId, epoch, safeAttemptId, now.iso);
      if (inserted.changes === 0) {
        row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(rowId);
        return {
          kind: 'recovery-blocked',
          duplicate: true,
          escalate: false,
          attemptId: safeAttemptId,
          blockedAttempts: Number(row?.recovery_blocked_count || 0),
          recoveryEpoch: row?.recovery_blocked_first_at || epoch,
        };
      }

      db.prepare(`
        UPDATE prompts
           SET recovery_blocked_count = COALESCE(recovery_blocked_count, 0) + 1,
               recovery_blocked_first_at = COALESCE(recovery_blocked_first_at, ?),
               recovery_blocked_last_at = ?,
               recovery_blocked_reason = ?
         WHERE id = ? AND verdict IS NULL
      `).run(epoch, now.iso, sanitizeRecoveryDiagnostic(reason), rowId);
      row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(rowId);
      const blockedAttempts = Number(row?.recovery_blocked_count || 0);
      const terminalReason = JSON.stringify({
        state: 'RECOVERY_BLOCKED',
        headline: 'Finalizing — recovering the saved agent report',
        evidence: {
          source: 'recovery_blocked_finalization_coordinator',
          blockedAttempts,
          reason: sanitizeRecoveryDiagnostic(reason),
        },
      });
      const finalization = beginFinalization(rowId, {
        processEnded: true,
        startedAt: now.iso,
      });
      if (finalization?.rejected && finalization.reason !== 'already-terminal') {
        throw new Error(`canonical finalization rejected recovery-blocked row ${rowId}: ${finalization.reason || 'unknown reason'}`);
      }
      db.prepare(`
        UPDATE prompts
           SET terminal_reason = ?
         WHERE id = ? AND status = 'finalizing' AND verdict IS NULL
      `).run(terminalReason, rowId);
      const firstAtMs = Date.parse(String(row?.recovery_blocked_first_at || ''));
      const elapsedMs = now.ms - firstAtMs;
      const escalationEligible = blockedAttempts >= escalationThreshold
        && Number.isFinite(firstAtMs)
        && elapsedMs >= RECOVERY_BLOCKED_ESCALATION_MIN_ELAPSED_MS
        && liveness?.verdict !== 'alive';
      let escalationOwner = false;
      if (escalationEligible && !row?.recovery_escalation_attempted_at) {
        const claimed = db.prepare(`
          UPDATE prompts
             SET recovery_escalation_attempted_at = ?
           WHERE id = ? AND verdict IS NULL AND recovery_escalation_attempted_at IS NULL
        `).run(now.iso, rowId);
        escalationOwner = claimed.changes === 1;
      }
      return {
        kind: 'recovery-blocked',
        duplicate: false,
        escalate: escalationOwner,
        escalationEligible,
        escalationAlreadyAttempted: escalationEligible && !!row?.recovery_escalation_attempted_at && !escalationOwner,
        attemptId: safeAttemptId,
        blockedAttempts,
        recoveryEpoch: row?.recovery_blocked_first_at || epoch,
        escalationAttemptedAt: escalationOwner ? now.iso : row?.recovery_escalation_attempted_at || null,
        livenessVerdict: liveness?.verdict || 'unknown',
      };
    })();
  }

  async function invoke({
    rowId,
    attemptId = null,
    reason = 'completion-report-persist-failed',
    originalError = null,
    liveness = { verdict: 'unknown' },
    escalate,
    terminalizeEvidenceIncomplete,
  } = {}) {
    const id = Number(rowId);
    if (!Number.isInteger(id) || id <= 0) {
      return { kind: 'invalid-row', resolved: false, allowTerminalWriter: false };
    }
    const attempt = recordAttempt({ rowId: id, attemptId, reason, liveness });
    if (attempt.terminal) return { ...attempt, resolved: true, allowTerminalWriter: false };
    if (!attempt.escalate && !attempt.escalationAlreadyAttempted) {
      return { ...attempt, resolved: true, allowTerminalWriter: false };
    }

    if (attempt.escalationAlreadyAttempted) {
      let recovered = null;
      let recoveryError = null;
      try {
        recovered = await terminalizeEvidenceIncomplete?.({
          rowId: id,
          blockedAttempts: attempt.blockedAttempts,
          originalError: sanitizeRecoveryDiagnostic(originalError),
          escalationError: 'A prior result-file escalation did not reach a terminal verdict',
        });
      } catch (error) {
        recoveryError = sanitizeRecoveryDiagnostic(error);
      }
      if (recovered?.terminalized === true) reset(id);
      return {
        ...attempt,
        kind: recovered?.terminalized === true ? 'evidence-incomplete' : 'recovery-blocked',
        resolved: true,
        allowTerminalWriter: false,
        terminalized: recovered?.terminalized === true,
        outcome: recovered,
        escalationError: recoveryError,
      };
    }

    let escalationError = null;
    let outcome = null;
    try {
      outcome = await escalate?.({
        rowId: id,
        attemptId: attempt.attemptId,
        blockedAttempts: attempt.blockedAttempts,
        recoveryEpoch: attempt.recoveryEpoch,
        originalError: sanitizeRecoveryDiagnostic(originalError),
      });
    } catch (error) {
      escalationError = sanitizeRecoveryDiagnostic(error);
    }
    if (outcome?.terminalized !== true) {
      try {
        outcome = await terminalizeEvidenceIncomplete?.({
          rowId: id,
          blockedAttempts: attempt.blockedAttempts,
          originalError: sanitizeRecoveryDiagnostic(originalError),
          escalationError: escalationError || sanitizeRecoveryDiagnostic(outcome?.error) || 'result-file recovery did not terminalize',
        });
      } catch (error) {
        escalationError = sanitizeRecoveryDiagnostic(error);
      }
    }
    if (outcome?.terminalized === true) reset(id);
    return {
      ...attempt,
      kind: outcome?.terminalized === true ? 'result-file-recovered' : 'recovery-blocked',
      resolved: true,
      allowTerminalWriter: false,
      terminalized: outcome?.terminalized === true,
      outcome: outcome || null,
      escalationError,
    };
  }

  return { invoke, recordAttempt, reset, nextAttemptId: () => String(createAttemptId()) };
}
