// #8585 — Agent Scorecard: one additive row per run with its fault, task
// category and complexity (agent_run_scorecard). The prompts table is not
// altered. Category comes from the corpus classifier so the scorecard and the
// leaderboards use the same categories.
//
// No backfill: a run created before the scorecard's records_started_at marker
// never gets a row, so historical runs are never assigned a fault.

import { classifyPromptCategory } from '../benchmark-corpus-classifier.js';
import { classifyRunFault } from './fault.js';
import { ensureAgentScorecardSchemaOnce } from './record.js';

const MAX_CLASSIFIED_CONTENT_CHARS = 65_536;

function parseJson(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function text(value, max = 200) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

// SQLite CURRENT_TIMESTAMP is UTC without a zone suffix.
function timestampMs(value) {
  const raw = String(value || '').trim();
  if (!raw) return NaN;
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : raw.replace(' ', 'T') + 'Z';
  return Date.parse(iso);
}

export function parseRunComplexity(content) {
  const match = String(content || '').match(/^\s*complexity\s*:\s*(\w+)/im);
  return match ? match[1].toLowerCase().slice(0, 32) : null;
}

export function scorecardRecordsStartedAt(db) {
  ensureAgentScorecardSchemaOnce(db);
  return db.prepare("SELECT value FROM agent_scorecard_meta WHERE key = 'records_started_at'").get()?.value || null;
}

/** The scorecard row for a finished run, or null when there is none to write. */
export function buildRunScorecard(row, { recordsStartedAt = null } = {}) {
  if (!row || row.id == null) return null;
  if (row.entry_type && row.entry_type !== 'prompt') return null;
  const { outcome, fault, reason } = classifyRunFault(row);
  if (!outcome) return null;
  const started = timestampMs(recordsStartedAt);
  const created = timestampMs(row.created_at);
  if (!Number.isFinite(started) || !Number.isFinite(created) || created < started) return null;
  const metadata = parseJson(row.metadata);
  const content = String(row.content || '').slice(0, MAX_CLASSIFIED_CONTENT_CHARS);
  return {
    run_id: Number(row.id),
    project: text(row.project),
    outcome,
    fault,
    fault_reason: reason,
    task_category: classifyPromptCategory(content),
    complexity: (text(metadata.requestedComplexity, 32) || text(metadata.complexity, 32))?.toLowerCase()
      || parseRunComplexity(content),
    provider: text(metadata.resolvedProvider) || text(metadata.provider),
    model: text(metadata.resolvedModel) || text(row.model),
    harness: text(metadata.resolvedRunner) || text(metadata.runner),
  };
}

export function upsertRunScorecard(db, record, { now = Date.now() } = {}) {
  if (!record) return false;
  ensureAgentScorecardSchemaOnce(db);
  const at = new Date(now).toISOString();
  db.prepare(`
    INSERT INTO agent_run_scorecard (run_id, project, outcome, fault, fault_reason, task_category, complexity,
      provider, model, harness, recorded_at, updated_at)
    VALUES (@run_id, @project, @outcome, @fault, @fault_reason, @task_category, @complexity,
      @provider, @model, @harness, @at, @at)
    ON CONFLICT(run_id) DO UPDATE SET
      project = excluded.project, outcome = excluded.outcome, fault = excluded.fault,
      fault_reason = excluded.fault_reason, task_category = excluded.task_category,
      complexity = excluded.complexity, provider = excluded.provider, model = excluded.model,
      harness = excluded.harness, updated_at = excluded.updated_at
  `).run({ ...record, at });
  return true;
}

/**
 * Read one queue row and record its scorecard when the run has ended.
 * `onRecorded(row, record)` runs after a successful write (#8587 uses it for the
 * consented everyday corpus row); it never affects the return value.
 */
export function recordRunScorecardForRow(db, runId, { now = Date.now(), onRecorded = null } = {}) {
  ensureAgentScorecardSchemaOnce(db);
  const row = db.prepare(`
    SELECT id, project, status, verdict, terminal_reason, metadata, model, created_at, entry_type,
      substr(content, 1, ${MAX_CLASSIFIED_CONTENT_CHARS}) AS content
    FROM prompts WHERE id = ?`).get(Number(runId));
  const record = buildRunScorecard(row, { recordsStartedAt: scorecardRecordsStartedAt(db) });
  const written = upsertRunScorecard(db, record, { now });
  if (written && typeof onRecorded === 'function') {
    try {
      const times = db.prepare('SELECT started_at, completed_at FROM prompts WHERE id = ?').get(Number(runId)) || {};
      const { content: _promptText, ...rowWithoutPrompt } = row; // the prompt never leaves this function
      onRecorded({ ...rowWithoutPrompt, ...times }, record);
    } catch { /* a corpus failure must not fail the scorecard */ }
  }
  return written;
}

/**
 * Collect run ids from queue mutations and record their scorecards after the
 * mutation returns. Never throws into the mutation path.
 */
export function createRunScorecardRecorder({ getDb, schedule = (fn) => setImmediate(fn), log = () => {}, onRecorded = null } = {}) {
  const ids = new Set();
  let scheduled = false;
  let loggedFailure = false;
  const flush = () => {
    scheduled = false;
    const batch = [...ids];
    ids.clear();
    for (const id of batch) {
      try {
        recordRunScorecardForRow(getDb(), id, { onRecorded });
      } catch (error) {
        if (!loggedFailure) {
          loggedFailure = true;
          try { log(`[agent-scorecard] run scorecard write failed: ${error?.message || error}`); } catch { /* ignore */ }
        }
      }
    }
    return batch.length;
  };
  const note = (rowIds) => {
    try {
      for (const id of rowIds || []) if (Number.isSafeInteger(Number(id))) ids.add(Number(id));
      if (!ids.size || scheduled) return;
      scheduled = true;
      schedule(flush);
    } catch { scheduled = false; }
  };
  return { note, flush };
}
