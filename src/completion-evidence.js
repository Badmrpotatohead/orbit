import { createHash } from 'node:crypto';

const clean = value => value == null ? '' : String(value).trim();

/**
 * Canned STATUS text, never a summary.
 *
 * These strings describe an outcome; they do not describe the work. Stored as a
 * summary they outlive the outcome they were written for: sivants-api q11234
 * exited before its commit was attributed, this text was recorded, the commit
 * was verified ninety seconds later and the row corrected to shipped -- and the
 * card still read "Session ended unexpectedly - needs re-run" over committed
 * work. server.js already refuses to treat them as summaries when it builds
 * completion-log notes (BLC #931, Orbit #4773/#4765); this is the same rule at
 * the point of write, so nothing downstream can read the lie. The status field
 * already carries everything these strings say.
 */
const CANNED_STATUS_SUMMARY = /(session ended unexpectedly|recovered stalled running row|needs re-?run)/i;

export function isCannedStatusSummary(value) {
  const text = clean(value);
  return text.length > 0 && CANNED_STATUS_SUMMARY.test(text);
}

export const TERMINAL_COMPLETION_SEMANTICS = Object.freeze([
  'shipped',
  'failed',
  'partial',
  'superseded',
  'cancelled',
  'commitless-success',
  'external',
]);

function terminalIdentity(record = {}) {
  const attempt = clean(record.launchAttemptId) || 'initial';
  return `${clean(record.project).toLowerCase()}:q${Number(record.queueRowId)}:attempt:${attempt}`;
}

function terminalSemantic(record = {}) {
  const status = clean(record.status).toLowerCase();
  const source = clean(record.source).toLowerCase();
  const expectedOutcome = clean(record.expectedOutcome ?? record.evidence?.expectedOutcome).toLowerCase();
  if (source.includes('external')) return 'external';
  if (status === 'superseded') return 'superseded';
  if (status === 'cancelled' || status === 'applied_cancelled') return 'cancelled';
  if (status === 'failed') return 'failed';
  if (status === 'partial') return 'partial';
  if (status === 'completed' && expectedOutcome && expectedOutcome !== 'commit') return 'commitless-success';
  return 'shipped';
}

export function ensureCompletionEvidenceSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_completion_evidence (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER NOT NULL,
      project TEXT NOT NULL,
      prompt_number TEXT,
      launch_attempt_id TEXT,
      status TEXT NOT NULL,
      commit_hash TEXT,
      summary TEXT,
      final_state TEXT,
      source TEXT NOT NULL,
      evidence_json TEXT NOT NULL DEFAULT '{}',
      idempotency_key TEXT NOT NULL UNIQUE,
      recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY(queue_row_id) REFERENCES prompts(id)
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_completion_evidence_row
      ON prompt_completion_evidence(queue_row_id, id);
    CREATE INDEX IF NOT EXISTS idx_prompt_completion_evidence_project
      ON prompt_completion_evidence(project, prompt_number, id);
    CREATE TABLE IF NOT EXISTS prompt_terminal_records (
      identity_key TEXT PRIMARY KEY,
      queue_row_id INTEGER NOT NULL,
      project TEXT NOT NULL,
      prompt_number TEXT,
      launch_attempt_id TEXT,
      status TEXT NOT NULL,
      semantic TEXT NOT NULL,
      commit_hash TEXT,
      summary TEXT,
      final_state TEXT,
      source TEXT NOT NULL,
      evidence_json TEXT NOT NULL DEFAULT '{}',
      revision INTEGER NOT NULL DEFAULT 1,
      recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY(queue_row_id) REFERENCES prompts(id)
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_terminal_records_project
      ON prompt_terminal_records(project, prompt_number, queue_row_id);
    CREATE TABLE IF NOT EXISTS prompt_terminal_conflicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      identity_key TEXT NOT NULL,
      queue_row_id INTEGER NOT NULL,
      project TEXT NOT NULL,
      prior_semantic TEXT,
      proposed_semantic TEXT,
      source TEXT,
      proposed_json TEXT NOT NULL DEFAULT '{}',
      recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY(queue_row_id) REFERENCES prompts(id)
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_terminal_conflicts_identity
      ON prompt_terminal_conflicts(identity_key, id);
  `);
}

export function completionEvidenceKey(record = {}) {
  return createHash('sha256').update([
    Number(record.queueRowId),
    clean(record.project).toLowerCase(),
    clean(record.promptNumber).toLowerCase(),
    clean(record.launchAttemptId),
    clean(record.status).toLowerCase(),
    clean(record.commitHash).toLowerCase() || 'none',
    clean(record.finalState),
    clean(record.source) || 'canonical-finalization',
  ].join('\u001f')).digest('hex');
}

export function recordCompletionEvidence(db, record = {}) {
  const queueRowId = Number(record.queueRowId);
  const project = clean(record.project).toLowerCase();
  const status = clean(record.status).toLowerCase();
  if (!Number.isInteger(queueRowId) || queueRowId <= 0) throw new Error('queueRowId must be a positive integer');
  if (!project) throw new Error('project is required');
  if (!['completed', 'partial', 'failed', 'cancelled', 'applied_cancelled', 'superseded'].includes(status)) {
    throw new Error(`invalid completion evidence status: ${status || '(missing)'}`);
  }
  ensureCompletionEvidenceSchema(db);
  const normalized = {
    queueRowId,
    project,
    promptNumber: clean(record.promptNumber).replace(/^#/, '').toLowerCase() || null,
    launchAttemptId: clean(record.launchAttemptId) || null,
    status,
    commitHash: clean(record.commitHash).toLowerCase() || 'none',
    summary: isCannedStatusSummary(record.summary) ? null : (clean(record.summary) || null),
    finalState: clean(record.finalState) || null,
    source: clean(record.source) || 'canonical-finalization',
    evidenceJson: JSON.stringify(record.evidence || {}),
    expectedOutcome: clean(record.expectedOutcome ?? record.evidence?.expectedOutcome).toLowerCase() || null,
  };
  const key = record.idempotencyKey || completionEvidenceKey(normalized);
  const identityKey = terminalIdentity(normalized);
  const semantic = terminalSemantic(normalized);
  let inserted;
  let terminalRecord;
  const write = () => {
    const prior = db.prepare('SELECT * FROM prompt_terminal_records WHERE identity_key = ?').get(identityKey);
    if (prior && prior.semantic !== semantic && record.explicitlySupersedes !== identityKey) {
      const error = new Error(`Conflicting terminal record for ${identityKey}: ${prior.semantic} cannot be replaced by ${semantic} without explicit supersession.`);
      error.code = 'COMPLETION_TERMINAL_CONFLICT';
      throw error;
    }
    if (!prior) {
      db.prepare(`
        INSERT INTO prompt_terminal_records (
          identity_key, queue_row_id, project, prompt_number, launch_attempt_id,
          status, semantic, commit_hash, summary, final_state, source, evidence_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        identityKey, normalized.queueRowId, normalized.project, normalized.promptNumber,
        normalized.launchAttemptId, normalized.status, semantic, normalized.commitHash,
        normalized.summary, normalized.finalState, normalized.source, normalized.evidenceJson,
      );
    } else if (record.explicitlySupersedes === identityKey
        || clean(prior.status) !== normalized.status
        || clean(prior.semantic) !== semantic
        || clean(prior.commit_hash) !== normalized.commitHash
        || clean(prior.summary) !== clean(normalized.summary)
        || clean(prior.final_state) !== clean(normalized.finalState)
        || clean(prior.source) !== normalized.source
        || clean(prior.evidence_json) !== normalized.evidenceJson) {
      db.prepare(`
        UPDATE prompt_terminal_records
           SET status = ?, semantic = ?, commit_hash = ?, summary = ?, final_state = ?,
               source = ?, evidence_json = ?, revision = revision + 1,
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE identity_key = ?
      `).run(
        normalized.status, semantic, normalized.commitHash, normalized.summary,
        normalized.finalState, normalized.source, normalized.evidenceJson, identityKey,
      );
    }
    inserted = db.prepare(`
      INSERT OR IGNORE INTO prompt_completion_evidence (
        queue_row_id, project, prompt_number, launch_attempt_id, status,
        commit_hash, summary, final_state, source, evidence_json, idempotency_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      normalized.queueRowId, normalized.project, normalized.promptNumber,
      normalized.launchAttemptId, normalized.status, normalized.commitHash,
      normalized.summary, normalized.finalState, normalized.source,
      normalized.evidenceJson, key,
    );
    terminalRecord = db.prepare('SELECT * FROM prompt_terminal_records WHERE identity_key = ?').get(identityKey);
  };
  if (typeof db.transaction === 'function') {
    db.transaction(write).immediate();
  } else {
    db.exec('BEGIN IMMEDIATE');
    try {
      write();
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  }
  const row = db.prepare('SELECT * FROM prompt_completion_evidence WHERE idempotency_key = ?').get(key);
  return { recorded: Number(inserted.changes || 0) === 1, row, terminalRecord };
}

/**
 * Finalizer-safe terminal evidence writer. Contradictory late projections are
 * diagnostic observations, not permission to replace the canonical record and
 * not exceptions that may escape an async process-exit/finalization chain.
 */
export function recordCompletionEvidenceSafely(db, record = {}, { onConflict = null } = {}) {
  try {
    return recordCompletionEvidence(db, record);
  } catch (error) {
    if (error?.code !== 'COMPLETION_TERMINAL_CONFLICT') throw error;
    ensureCompletionEvidenceSchema(db);
    const normalizedIdentity = terminalIdentity(record);
    const prior = db.prepare('SELECT * FROM prompt_terminal_records WHERE identity_key = ?').get(normalizedIdentity) || null;
    const proposedSemantic = terminalSemantic(record);
    const diagnostic = {
      code: error.code,
      identityKey: normalizedIdentity,
      queueRowId: Number(record.queueRowId),
      project: clean(record.project).toLowerCase(),
      priorSemantic: prior?.semantic || null,
      proposedSemantic,
      source: clean(record.source) || 'canonical-finalization',
      message: error.message,
    };
    db.prepare(`
      INSERT INTO prompt_terminal_conflicts (
        identity_key, queue_row_id, project, prior_semantic,
        proposed_semantic, source, proposed_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      normalizedIdentity,
      diagnostic.queueRowId,
      diagnostic.project,
      diagnostic.priorSemantic,
      diagnostic.proposedSemantic,
      diagnostic.source,
      JSON.stringify({
        status: clean(record.status).toLowerCase() || null,
        commitHash: clean(record.commitHash).toLowerCase() || 'none',
        summary: clean(record.summary) || null,
        finalState: clean(record.finalState) || null,
        evidence: record.evidence || {},
      }),
    );
    try { onConflict?.(diagnostic); } catch { /* diagnostics must not break finalization */ }
    return {
      recorded: false,
      conflict: true,
      preserved: true,
      diagnostic,
      row: null,
      terminalRecord: prior,
    };
  }
}

function parseEvidenceJson(value) {
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function completionEvidenceDefersToLaterVerifiedCommit(record = {}, row = {}) {
  // The compatibility escape hatch below applies only to legacy append-only
  // evidence. A stable terminal record is the verdict; later commit discovery
  // may enrich its evidence but cannot silently change its semantics.
  if (record.identity_key || record.semantic) return false;
  const status = clean(record.status).toLowerCase();
  const verifiedCommit = clean(row.commit_verified_hash ?? row.commitVerifiedHash).toLowerCase();
  const reportStatus = clean(row.report_status ?? row.reportStatus).toLowerCase();
  return ['failed', 'partial'].includes(status)
    && /^[a-f0-9]{7,64}$/i.test(verifiedCommit)
    && ['shipped', 'completed', 'complete'].includes(reportStatus);
}

export function resolveCompletionEvidenceForRow(db, row = {}) {
  const queueRowId = Number(row.id ?? row.queueRowId);
  if (!Number.isInteger(queueRowId) || queueRowId <= 0) {
    return { authoritative: false, conflict: false, reason: 'invalid-queue-row' };
  }
  ensureCompletionEvidenceSchema(db);
  const project = clean(row.project).toLowerCase();
  const promptNumber = clean(row.authoritative_prompt_number ?? row.prompt_number ?? row.promptNumber)
    .replace(/^#/, '')
    .toLowerCase();
  const launchAttemptId = clean(row.launch_attempt_id ?? row.launchAttemptId);
  const authoritative = db.prepare('SELECT * FROM prompt_terminal_records WHERE identity_key = ?')
    .get(terminalIdentity({
      queueRowId,
      project,
      launchAttemptId,
    }));
  if (authoritative) {
    return {
      authoritative: true,
      conflict: false,
      reason: 'authoritative-terminal-record',
      record: { ...authoritative, evidence: parseEvidenceJson(authoritative.evidence_json) },
      records: [authoritative],
    };
  }
  const allRecords = db.prepare(`
    SELECT *
      FROM prompt_completion_evidence
     WHERE queue_row_id = ?
     ORDER BY id ASC
  `).all(queueRowId);
  const records = allRecords.filter((record) => {
    if (project && clean(record.project).toLowerCase() !== project) return false;
    if (promptNumber && clean(record.prompt_number).replace(/^#/, '').toLowerCase() !== promptNumber) return false;
    return clean(record.launch_attempt_id) === launchAttemptId;
  });
  if (records.length === 0) {
    const staleAttemptEvidence = allRecords.some((record) => {
      if (project && clean(record.project).toLowerCase() !== project) return false;
      if (promptNumber && clean(record.prompt_number).replace(/^#/, '').toLowerCase() !== promptNumber) return false;
      return clean(record.launch_attempt_id) !== launchAttemptId;
    });
    return {
      authoritative: false,
      conflict: false,
      reason: staleAttemptEvidence ? 'attempt-attribution-mismatch' : 'no-exact-run-evidence',
    };
  }
  const outcomes = new Set(records.map(record => [
    clean(record.status).toLowerCase(),
    clean(record.commit_hash).toLowerCase() || 'none',
    clean(record.final_state).toUpperCase(),
  ].join('\u001f')));
  if (outcomes.size !== 1) {
    return {
      authoritative: false,
      conflict: true,
      reason: 'conflicting-exact-run-evidence',
      records,
    };
  }
  const record = records[records.length - 1];
  return {
    authoritative: true,
    conflict: false,
    reason: 'exact-run-evidence',
    record: {
      ...record,
      evidence: parseEvidenceJson(record.evidence_json),
    },
    records,
  };
}

export function importLegacyCompletionEvidence(db, records = []) {
  let imported = 0;
  for (const record of records) {
    if (recordCompletionEvidence(db, {
      ...record,
      source: record.source || 'legacy-markdown-import',
    }).recorded) imported += 1;
  }
  return { imported, checked: records.length };
}

export function overlayAuthoritativeTerminalRecords(db, rows = [], project = null) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='prompt_terminal_records'").get();
  if (!exists) return rows;
  const records = db.prepare(`
    SELECT * FROM prompt_terminal_records
     WHERE project = ?
     ORDER BY queue_row_id, revision DESC
  `).all(clean(project).toLowerCase());
  const byIdentity = new Map(records.map(record => [
    terminalIdentity({
      queueRowId: record.queue_row_id,
      project: record.project,
      launchAttemptId: record.launch_attempt_id,
    }),
    record,
  ]));
  return (rows || []).map(row => {
    const record = byIdentity.get(terminalIdentity({
      queueRowId: row.id,
      project,
      launchAttemptId: row.launch_attempt_id ?? row.launchAttemptId,
    }));
    if (!record) return row;
    let metadata = {};
    try { metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata || '{}') : (row.metadata || {}); } catch { metadata = {}; }
    const state = clean(record.final_state).toUpperCase()
      || String(record.semantic || record.status).toUpperCase().replace(/-/g, '_');
    return {
      ...row,
      status: record.status,
      report_status: record.semantic === 'shipped' ? 'Shipped' : record.status,
      report_summary: record.summary || row.report_summary,
      reported_commit_hash: record.commit_hash && record.commit_hash !== 'none' ? record.commit_hash : null,
      commit_verified_hash: record.semantic === 'shipped' && record.commit_hash !== 'none' ? record.commit_hash : null,
      has_verified_owned_task_commit: record.semantic === 'shipped' && record.commit_hash !== 'none' ? 1 : 0,
      terminal_reason: JSON.stringify({
        state,
        headline: record.summary || `${record.semantic} — authoritative terminal record`,
        source: 'prompt-terminal-record',
        evidence: parseEvidenceJson(record.evidence_json),
      }),
      metadata: JSON.stringify({
        ...metadata,
        authoritative_terminal_record: {
          identityKey: record.identity_key,
          semantic: record.semantic,
          revision: record.revision,
          source: record.source,
        },
      }),
    };
  });
}

export function renderCompletionEvidenceMarkdown(records = [], { title = 'Completion History Export' } = {}) {
  const ordered = [...records].sort((a, b) =>
    Number(b.queue_row_id ?? b.queueRowId) - Number(a.queue_row_id ?? a.queueRowId)
    || Number(b.id || 0) - Number(a.id || 0));
  const lines = [`# ${title}`, '', '<!-- Generated explicitly from canonical DB evidence. -->', ''];
  for (const row of ordered) {
    const number = clean(row.prompt_number ?? row.promptNumber) || `q${row.queue_row_id ?? row.queueRowId}`;
    lines.push(
      `## PROMPT #${number}`,
      `**Status:** ${clean(row.status)}`,
      `**Commit:** ${clean(row.commit_hash ?? row.commitHash) || 'none'}`,
      `**Queue Row ID:** q${row.queue_row_id ?? row.queueRowId}`,
      `**Notes:** ${clean(row.summary) || 'No summary recorded.'}`,
      '',
      '---',
      '',
    );
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}
