// #8585 — Agent Scorecard: the local read API over agent_tool_calls.
//
//   listToolCalls   — calls, newest first, filtered by session, tool, result,
//                     client, provider, model, project and time; cursor paged.
//   listToolCallSessions / getToolCallSession — calls grouped by session, in
//                     order, with the session outcome:
//                       shipped | partial | failed  from the session's run;
//                       'abandoned' when there is no run outcome and no call
//                                   for 30 minutes;
//                       'unknown'   otherwise.

import { runOutcome } from './fault.js';
import { ensureAgentScorecardSchemaOnce } from './record.js';

export const TOOL_CALL_PAGE_DEFAULT = 50;
export const TOOL_CALL_PAGE_MAX = 200;
export const SESSION_ABANDONED_AFTER_MS = 30 * 60 * 1000;

function pageSize(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return TOOL_CALL_PAGE_DEFAULT;
  return Math.min(TOOL_CALL_PAGE_MAX, Math.floor(n));
}

function iso(value) {
  if (value == null || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function filterText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function presentToolCall(row) {
  if (!row) return null;
  let argKeys = [];
  try { argKeys = JSON.parse(row.arg_keys || '[]'); } catch { argKeys = []; }
  return {
    id: row.id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    project: row.project,
    sessionId: row.session_id,
    client: { name: row.client_name, version: row.client_version },
    server: row.server,
    transport: row.transport,
    provider: row.provider,
    model: row.model,
    harness: row.harness,
    runId: row.run_id,
    agentSessionId: row.agent_session_id,
    tool: row.tool,
    result: row.result,
    errorCode: row.error_code,
    argKeys,
    argBytes: row.arg_bytes,
    resultBytes: row.result_bytes,
    intent: row.intent,
    logging: row.logging,
    ...(row.logging === 'full' ? { argsValue: row.args_value, resultValue: row.result_value } : {}),
  };
}

export function listToolCalls(db, filters = {}) {
  ensureAgentScorecardSchemaOnce(db);
  const where = [];
  const params = [];
  const exact = [
    ['session_id', filters.session], ['tool', filters.tool], ['result', filters.result],
    ['client_name', filters.client], ['provider', filters.provider], ['model', filters.model],
    ['project', filters.project],
  ];
  for (const [column, value] of exact) {
    const text = filterText(value);
    if (text) { where.push(`${column} = ?`); params.push(text); }
  }
  const since = iso(filters.since);
  if (since) { where.push('started_at >= ?'); params.push(since); }
  const until = iso(filters.until);
  if (until) { where.push('started_at < ?'); params.push(until); }
  const cursor = Number(filters.cursor);
  if (Number.isSafeInteger(cursor) && cursor > 0) { where.push('id < ?'); params.push(cursor); }
  const limit = pageSize(filters.limit);
  const rows = db.prepare(`SELECT * FROM agent_tool_calls
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY id DESC LIMIT ?`).all(...params, limit + 1);
  const page = rows.slice(0, limit);
  return {
    calls: page.map(presentToolCall),
    nextCursor: rows.length > limit ? String(page[page.length - 1].id) : null,
  };
}

function runOutcomeFor(db, runId) {
  if (runId == null) return null;
  try {
    const row = db.prepare('SELECT status, verdict FROM prompts WHERE id = ?').get(Number(runId));
    return row ? runOutcome(row) : null;
  } catch {
    return null;
  }
}

export function sessionOutcome({ runOutcome: outcome = null, lastCallAt = null, now = Date.now() } = {}) {
  if (outcome === 'shipped' || outcome === 'partial' || outcome === 'failed') return outcome;
  const last = Date.parse(String(lastCallAt || ''));
  if (Number.isFinite(last) && now - last >= SESSION_ABANDONED_AFTER_MS) return 'abandoned';
  return 'unknown';
}

function presentSession(db, summary, now) {
  const runOutcome = runOutcomeFor(db, summary.run_id);
  return {
    sessionId: summary.session_id,
    project: summary.project,
    clientName: summary.client_name,
    runId: summary.run_id,
    calls: summary.calls,
    firstCallAt: summary.first_at,
    lastCallAt: summary.last_at,
    outcome: sessionOutcome({ runOutcome, lastCallAt: summary.last_at, now }),
  };
}

const SESSION_SUMMARY_SQL = `SELECT session_id, COUNT(*) AS calls, MIN(started_at) AS first_at, MAX(started_at) AS last_at,
    MAX(run_id) AS run_id, MAX(project) AS project, MAX(client_name) AS client_name
  FROM agent_tool_calls`;

export function listToolCallSessions(db, filters = {}, { now = Date.now() } = {}) {
  ensureAgentScorecardSchemaOnce(db);
  const where = ['session_id IS NOT NULL'];
  const params = [];
  const project = filterText(filters.project);
  if (project) { where.push('project = ?'); params.push(project); }
  const since = iso(filters.since);
  if (since) { where.push('started_at >= ?'); params.push(since); }
  const having = [];
  const havingParams = [];
  const cursor = filterText(filters.cursor);
  if (cursor) {
    const split = cursor.indexOf('|');
    if (split > 0) {
      having.push('(MAX(started_at) < ? OR (MAX(started_at) = ? AND session_id < ?))');
      havingParams.push(cursor.slice(0, split), cursor.slice(0, split), cursor.slice(split + 1));
    }
  }
  const limit = pageSize(filters.limit);
  const rows = db.prepare(`${SESSION_SUMMARY_SQL}
    WHERE ${where.join(' AND ')}
    GROUP BY session_id
    ${having.length ? 'HAVING ' + having.join(' AND ') : ''}
    ORDER BY last_at DESC, session_id DESC LIMIT ?`).all(...params, ...havingParams, limit + 1);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    sessions: page.map((row) => presentSession(db, row, now)),
    nextCursor: rows.length > limit && last ? `${last.last_at}|${last.session_id}` : null,
  };
}

export function getToolCallSession(db, sessionId, { now = Date.now(), limit = 1000 } = {}) {
  ensureAgentScorecardSchemaOnce(db);
  const id = filterText(sessionId);
  if (!id) return null;
  const summary = db.prepare(`${SESSION_SUMMARY_SQL} WHERE session_id = ? GROUP BY session_id`).get(id);
  if (!summary) return null;
  const cap = Math.min(5000, Math.max(1, Math.floor(Number(limit) || 1000)));
  const calls = db.prepare('SELECT * FROM agent_tool_calls WHERE session_id = ? ORDER BY id ASC LIMIT ?').all(id, cap);
  return { ...presentSession(db, summary, now), callsInOrder: calls.map(presentToolCall), truncated: summary.calls > calls.length };
}
