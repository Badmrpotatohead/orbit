// #8586 — Agent Scorecard: the everyday view over the local records #8585
// keeps (agent_run_scorecard and agent_tool_calls). Read only, local only, no
// model call anywhere.
//
//   computeScorecard     — one row per provider and model.
//   listActivitySessions — sessions, newest first, with "probably stuck".
//   getActivitySession   — one session's calls on a timeline, stuck stretches marked.
//   computeToolHealth    — per tool and server, split by provider and model,
//                          compared with the previous equal period.
//   computeGaps          — intents that did not get done, grouped by word overlap.
//
// Fault rule (the one most likely to be got wrong): a failure counts against
// an agent only when its fault is 'agent'. Runs whose fault is 'orbit' or
// 'external' leave the shipped / partial / failed percentages entirely and are
// counted as "not the agent's fault"; 'unknown' leaves them too and its share
// of all runs is shown. The percentage base is therefore shipped runs plus runs
// the agent is at fault for.

import { runOutcome } from './fault.js';
import { ensureAgentScorecardSchemaOnce } from './record.js';
import { SESSION_ABANDONED_AFTER_MS } from './read.js';

export const SCORECARD_RUN_FLOOR = 5;
export const UNKNOWN_SHARE_NOTE_THRESHOLD = 0.2;
export const STUCK_REPEAT_MIN = 4;
export const STUCK_ERROR_COUNT = 3;
export const STUCK_ERROR_WINDOW_MS = 2 * 60 * 1000;
export const TOOL_REGRESSION_THRESHOLD = 0.2;
export const GAP_JACCARD_MIN = 0.5;
export const GAP_EXAMPLE_COUNT = 3;
export const ACTIVITY_SESSION_PAGE_DEFAULT = 50;
export const ACTIVITY_SESSION_PAGE_MAX = 200;
export const ACTIVITY_RANGES = Object.freeze({
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
  '90d': 90 * 86_400_000,
  all: null,
});
export const DEFAULT_ACTIVITY_RANGE = '30d';
export const ACTIVITY_VIEWS = Object.freeze(['scorecard', 'sessions', 'tool_health', 'gaps']);
export const INTENT_FIELD_HINT = 'Turn on the intent field to see gaps: set the project setting toolIntentField to true '
  + '(orbit_set_project_setting, or POST /projects/<slug>/settings { "settings": { "toolIntentField": true } }).';

const ERROR_RESULTS = new Set(['error', 'timeout']);
const PROVIDER_LABELS = Object.freeze({
  anthropic: 'Anthropic', openai: 'OpenAI', google: 'Google', xai: 'xAI', deepseek: 'DeepSeek',
  codex: 'Codex', 'codex-cli': 'Codex', 'claude-code': 'Claude Code', claude: 'Claude Code',
  antigravity: 'Antigravity', grok: 'Grok', opencode: 'OpenCode', aider: 'Aider', ollama: 'Ollama',
});

// ── filters ───────────────────────────────────────────────────────────────

function text(value, max = 200) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

function isoOrNull(value) {
  if (value == null || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Normalize the shared filters: project, category, complexity and a time range
 * (a named range, or explicit since / until). Explicit bounds win over range.
 */
export function resolveActivityFilters(input = {}, { now = Date.now() } = {}) {
  const range = Object.prototype.hasOwnProperty.call(ACTIVITY_RANGES, input.range) ? input.range : DEFAULT_ACTIVITY_RANGE;
  let since = isoOrNull(input.since);
  let until = isoOrNull(input.until);
  if (!since && !until && ACTIVITY_RANGES[range] != null) {
    since = new Date(now - ACTIVITY_RANGES[range]).toISOString();
    until = new Date(now).toISOString();
  }
  return {
    project: text(input.project)?.toLowerCase() || null,
    category: text(input.category, 64),
    complexity: text(input.complexity, 32)?.toLowerCase() || null,
    range: since || until ? (input.since || input.until ? 'custom' : range) : 'all',
    since,
    until,
  };
}

/** The window immediately before [since, until) with the same length, or null. */
export function previousPeriod(filters) {
  const since = Date.parse(filters?.since || '');
  const until = Date.parse(filters?.until || '');
  if (!Number.isFinite(since) || !Number.isFinite(until) || until <= since) return null;
  return { since: new Date(since - (until - since)).toISOString(), until: new Date(since).toISOString() };
}

function runWhere(filters, alias = 's') {
  const where = [];
  const params = [];
  if (filters.project) { where.push(`${alias}.project = ?`); params.push(filters.project); }
  if (filters.category) { where.push(`${alias}.task_category = ?`); params.push(filters.category); }
  if (filters.complexity) { where.push(`${alias}.complexity = ?`); params.push(filters.complexity); }
  if (filters.since) { where.push(`${alias}.recorded_at >= ?`); params.push(filters.since); }
  if (filters.until) { where.push(`${alias}.recorded_at < ?`); params.push(filters.until); }
  return { where, params };
}

// Calls in the time range for the project. A category or complexity filter is
// a run attribute, so it limits calls to runs with that attribute.
function callWhere(filters, { since = filters.since, until = filters.until } = {}) {
  const where = [];
  const params = [];
  if (filters.project) { where.push('c.project = ?'); params.push(filters.project); }
  if (since) { where.push('c.started_at >= ?'); params.push(since); }
  if (until) { where.push('c.started_at < ?'); params.push(until); }
  if (filters.category || filters.complexity) {
    const sub = [];
    if (filters.category) { sub.push('r.task_category = ?'); params.push(filters.category); }
    if (filters.complexity) { sub.push('r.complexity = ?'); params.push(filters.complexity); }
    where.push(`c.run_id IN (SELECT r.run_id FROM agent_run_scorecard r WHERE ${sub.join(' AND ')})`);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

// ── small pure helpers ────────────────────────────────────────────────────

export function providerLabel(provider) {
  const key = String(provider || '').trim().toLowerCase();
  if (!key) return 'Unknown';
  return PROVIDER_LABELS[key] || String(provider).trim();
}

export function agentKey(provider, model) {
  return `${provider || ''}\u0000${model || ''}`;
}

export function agentLabel(provider, model) {
  return `${providerLabel(provider)} · ${model || 'unknown model'}`;
}

function ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

/** Nearest-rank percentile of a numeric array (sorted in place). */
export function percentile(values, p) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * values.length);
  return values[Math.min(values.length, Math.max(1, rank)) - 1];
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function sortedArgKeys(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  try {
    const keys = JSON.parse(raw);
    return Array.isArray(keys) ? keys.map(String).sort().join(',') : '';
  } catch {
    return '';
  }
}

// SQLite CURRENT_TIMESTAMP is UTC without a zone suffix.
function timestampMs(value) {
  const raw = String(value || '').trim();
  if (!raw) return NaN;
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : raw.replace(' ', 'T') + 'Z';
  return Date.parse(iso);
}

function chunks(values, size = 500) {
  const out = [];
  for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size));
  return out;
}

// ── stuck rules ───────────────────────────────────────────────────────────

/**
 * A session is "probably stuck" when one tool is called STUCK_REPEAT_MIN or
 * more times in a row with the same argument names, or when STUCK_ERROR_COUNT
 * errors land within STUCK_ERROR_WINDOW_MS. `calls` are in session order:
 * { tool, argKeys (sorted, joined), result, startedMs }.
 * Returns { stuck, rules, stretches: [{ from, to, rule }] } with call indexes.
 */
export function detectStuck(calls) {
  const stretches = [];
  let runStart = 0;
  for (let i = 1; i <= calls.length; i++) {
    const same = i < calls.length
      && calls[i].tool === calls[runStart].tool
      && calls[i].argKeys === calls[runStart].argKeys;
    if (same) continue;
    if (i - runStart >= STUCK_REPEAT_MIN) stretches.push({ from: runStart, to: i - 1, rule: 'repeat' });
    runStart = i;
  }
  const errors = [];
  for (let i = 0; i < calls.length; i++) if (ERROR_RESULTS.has(calls[i].result)) errors.push(i);
  let open = null;
  for (let k = 0; k + STUCK_ERROR_COUNT - 1 < errors.length; k++) {
    const first = errors[k];
    const last = errors[k + STUCK_ERROR_COUNT - 1];
    const span = calls[last].startedMs - calls[first].startedMs;
    if (!(Number.isFinite(span) && span <= STUCK_ERROR_WINDOW_MS)) continue;
    if (open && first <= open.to) open.to = Math.max(open.to, last);
    else { open = { from: first, to: last, rule: 'errors' }; stretches.push(open); }
  }
  stretches.sort((a, b) => a.from - b.from || a.to - b.to);
  const rules = [...new Set(stretches.map((s) => s.rule))];
  return { stuck: stretches.length > 0, rules, stretches };
}

// ── run summaries ─────────────────────────────────────────────────────────

/**
 * Count one row's runs. Each run: { outcome, fault, durationMs?, costUsd? }.
 * shipped / partial / failed percentages are over shipped runs plus runs whose
 * fault is 'agent'; orbit / external runs are "not the agent's fault"; unknown
 * runs are excluded and their share of all runs reported.
 */
export function summarizeRuns(runs) {
  const c = { runs: 0, shipped: 0, partialAgent: 0, failedAgent: 0, notAgentFault: 0, unknown: 0,
    orbitFault: 0, externalFault: 0 };
  const shipDurations = [];
  let costTotal = 0;
  let costRuns = 0;
  let costShipped = 0;
  for (const run of runs) {
    c.runs += 1;
    const cost = Number(run.costUsd);
    const hasCost = run.costUsd != null && Number.isFinite(cost) && cost >= 0;
    if (hasCost) { costTotal += cost; costRuns += 1; }
    if (run.outcome === 'shipped') {
      c.shipped += 1;
      if (hasCost) costShipped += 1;
      if (Number.isFinite(run.durationMs) && run.durationMs >= 0) shipDurations.push(run.durationMs);
      continue;
    }
    if (run.fault === 'orbit') { c.notAgentFault += 1; c.orbitFault += 1; continue; }
    if (run.fault === 'external') { c.notAgentFault += 1; c.externalFault += 1; continue; }
    if (run.fault !== 'agent') { c.unknown += 1; continue; }
    if (run.outcome === 'partial') c.partialAgent += 1;
    else c.failedAgent += 1;
  }
  const base = c.shipped + c.partialAgent + c.failedAgent;
  return {
    ...c,
    attributed: base,
    shippedPct: ratio(c.shipped, base),
    partialPct: ratio(c.partialAgent, base),
    failedPct: ratio(c.failedAgent, base),
    unknownShare: ratio(c.unknown, c.runs),
    medianTimeToShipMs: median(shipDurations),
    costPerShippedRunUsd: costShipped > 0 ? costTotal / costShipped : null,
    costReportedRuns: costRuns,
  };
}

// ── scorecard ─────────────────────────────────────────────────────────────

const COST_PATHS = ['$.costUsd', '$.costUSD', '$.cost_usd', '$.totalCostUsd', '$.usage.costUsd', '$.usage.cost_usd'];

function runRowsFor(db, filters) {
  const { where, params } = runWhere(filters);
  const costExpr = `COALESCE(${COST_PATHS.map((path) => `json_extract(p.metadata, '${path}')`).join(', ')})`;
  let rows;
  try {
    rows = db.prepare(`SELECT s.run_id, s.provider, s.harness, s.model, s.outcome, s.fault,
        p.started_at AS started_at, p.completed_at AS completed_at,
        CASE WHEN json_valid(p.metadata) THEN ${costExpr} END AS cost_usd
      FROM agent_run_scorecard s LEFT JOIN prompts p ON p.id = s.run_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`).all(...params);
  } catch {
    // No prompts table (a bare scorecard database): counts without durations or cost.
    rows = db.prepare(`SELECT s.run_id, s.provider, s.harness, s.model, s.outcome, s.fault
      FROM agent_run_scorecard s ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`).all(...params);
  }
  return rows;
}

/**
 * Walk calls grouped by session (rows ordered by session_id, id) and hand each
 * finished session to `onSession(sessionId, calls)`.
 */
export function forEachSession(rows, onSession) {
  let current = null;
  let calls = [];
  for (const row of rows) {
    if (row.session_id !== current) {
      if (current != null && calls.length) onSession(current, calls);
      current = row.session_id;
      calls = [];
    }
    calls.push(row);
  }
  if (current != null && calls.length) onSession(current, calls);
}

export function stuckInput(row) {
  return { tool: row.tool, argKeys: sortedArgKeys(row.arg_keys), result: row.result, startedMs: Date.parse(row.started_at) };
}

export function computeScorecard(db, rawFilters = {}, { now = Date.now() } = {}) {
  ensureAgentScorecardSchemaOnce(db);
  const filters = resolveActivityFilters(rawFilters, { now });
  const runs = runRowsFor(db, filters);
  const byAgent = new Map();
  const runAgent = new Map();
  for (const row of runs) {
    const provider = row.provider || row.harness || null;
    const key = agentKey(provider, row.model);
    if (!byAgent.has(key)) byAgent.set(key, { provider, model: row.model || null, runs: [], toolErrors: 0, sessions: 0, stuckSessions: 0 });
    const started = timestampMs(row.started_at);
    const completed = timestampMs(row.completed_at);
    byAgent.get(key).runs.push({
      outcome: row.outcome,
      fault: row.fault,
      durationMs: Number.isFinite(started) && Number.isFinite(completed) ? completed - started : null,
      costUsd: row.cost_usd == null ? null : Number(row.cost_usd),
    });
    runAgent.set(Number(row.run_id), key);
  }

  if (runAgent.size) {
    // Calls of the scored runs: tool errors per run, and stuck sessions.
    const { where, params } = runWhere(filters, 'r');
    const rows = db.prepare(`SELECT c.session_id, c.run_id, c.tool, c.arg_keys, c.result, c.started_at
      FROM agent_tool_calls c
      WHERE c.run_id IN (SELECT r.run_id FROM agent_run_scorecard r ${where.length ? 'WHERE ' + where.join(' AND ') : ''})
      ORDER BY c.session_id, c.id`).all(...params);
    forEachSession(rows, (sessionId, calls) => {
      const agent = byAgent.get(runAgent.get(Number(calls[0].run_id)));
      if (!agent) return;
      let errors = 0;
      for (const call of calls) if (ERROR_RESULTS.has(call.result)) errors += 1;
      agent.toolErrors += errors;
      agent.sessions += 1;
      if (detectStuck(calls.map(stuckInput)).stuck) agent.stuckSessions += 1;
    });
  }

  const rows = [...byAgent.values()].map((agent) => {
    const summary = summarizeRuns(agent.runs);
    const enough = summary.runs >= SCORECARD_RUN_FLOOR;
    const unknownNote = summary.unknownShare != null && summary.unknownShare > UNKNOWN_SHARE_NOTE_THRESHOLD;
    return {
      provider: agent.provider,
      model: agent.model,
      label: agentLabel(agent.provider, agent.model),
      ...summary,
      sessions: agent.sessions,
      stuckSessions: agent.stuckSessions,
      stuckPct: ratio(agent.stuckSessions, agent.sessions),
      toolErrors: agent.toolErrors,
      toolErrorsPerRun: ratio(agent.toolErrors, summary.runs),
      enoughRuns: enough,
      notice: enough ? null : 'not enough runs yet',
      unknownNote: unknownNote ? 'Fault attribution needs attention: over 20% of these runs have an unknown fault.' : null,
    };
  }).sort((a, b) => (b.enoughRuns - a.enoughRuns) || (b.runs - a.runs) || a.label.localeCompare(b.label));
  return { filters, rows, runFloor: SCORECARD_RUN_FLOOR, unknownNoteThreshold: UNKNOWN_SHARE_NOTE_THRESHOLD };
}

// ── sessions ──────────────────────────────────────────────────────────────

function runOutcomes(db, runIds) {
  const out = new Map();
  const ids = [...new Set(runIds.filter((id) => Number.isSafeInteger(id)))];
  for (const part of chunks(ids)) {
    try {
      const rows = db.prepare(`SELECT id, status, verdict FROM prompts WHERE id IN (${part.map(() => '?').join(',')})`).all(...part);
      for (const row of rows) out.set(Number(row.id), runOutcome(row));
    } catch { /* no prompts table */ }
  }
  return out;
}

function runFaults(db, runIds) {
  const out = new Map();
  const ids = [...new Set(runIds.filter((id) => Number.isSafeInteger(id)))];
  for (const part of chunks(ids)) {
    const rows = db.prepare(`SELECT run_id, outcome, fault FROM agent_run_scorecard WHERE run_id IN (${part.map(() => '?').join(',')})`).all(...part);
    for (const row of rows) out.set(Number(row.run_id), { outcome: row.outcome, fault: row.fault });
  }
  return out;
}

function outcomeFor(runId, lastAt, outcomes, faults, now) {
  const scored = faults.get(runId)?.outcome || null;
  const outcome = scored || outcomes.get(runId) || null;
  if (outcome === 'shipped' || outcome === 'partial' || outcome === 'failed') return outcome;
  const last = Date.parse(String(lastAt || ''));
  if (Number.isFinite(last) && now - last >= SESSION_ABANDONED_AFTER_MS) return 'abandoned';
  return 'unknown';
}

const SESSION_CALL_COLUMNS = `c.id, c.session_id, c.run_id, c.client_name, c.provider, c.model, c.harness,
  c.tool, c.arg_keys, c.result, c.started_at, c.finished_at`;

export function listActivitySessions(db, rawFilters = {}, { now = Date.now(), limit, offset } = {}) {
  ensureAgentScorecardSchemaOnce(db);
  const filters = resolveActivityFilters(rawFilters, { now });
  const { sql, params } = callWhere(filters);
  const rows = db.prepare(`SELECT ${SESSION_CALL_COLUMNS} FROM agent_tool_calls c
    ${sql ? sql + ' AND' : 'WHERE'} c.session_id IS NOT NULL
    ORDER BY c.session_id, c.id`).all(...params);
  const sessions = [];
  forEachSession(rows, (sessionId, calls) => {
    let errors = 0;
    let runId = null;
    let provider = null;
    let model = null;
    let client = null;
    for (const call of calls) {
      if (ERROR_RESULTS.has(call.result)) errors += 1;
      if (call.run_id != null) runId = Number(call.run_id);
      provider = provider || call.provider || call.harness || null;
      model = model || call.model || null;
      client = client || call.client_name || null;
    }
    const stuck = detectStuck(calls.map(stuckInput));
    const first = calls[0];
    const last = calls[calls.length - 1];
    const startedMs = Date.parse(first.started_at);
    const finishedMs = Date.parse(last.finished_at);
    sessions.push({
      sessionId,
      client,
      provider,
      model,
      label: provider || model ? agentLabel(provider, model) : null,
      runId,
      startedAt: first.started_at,
      lastCallAt: last.started_at,
      calls: calls.length,
      errors,
      durationMs: Number.isFinite(startedMs) && Number.isFinite(finishedMs) ? Math.max(0, finishedMs - startedMs) : null,
      probablyStuck: stuck.stuck,
      stuckRules: stuck.rules,
    });
  });
  sessions.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : (a.sessionId < b.sessionId ? 1 : -1)));
  const size = Math.min(ACTIVITY_SESSION_PAGE_MAX, Math.max(1, Math.floor(Number(limit) || ACTIVITY_SESSION_PAGE_DEFAULT)));
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const page = sessions.slice(start, start + size);
  const runIds = page.map((s) => s.runId).filter((id) => id != null);
  const outcomes = runOutcomes(db, runIds);
  const faults = runFaults(db, runIds);
  for (const session of page) session.outcome = outcomeFor(session.runId, session.lastCallAt, outcomes, faults, now);
  return {
    filters,
    total: sessions.length,
    stuckTotal: sessions.reduce((n, s) => n + (s.probablyStuck ? 1 : 0), 0),
    offset: start,
    sessions: page,
    nextOffset: start + size < sessions.length ? start + size : null,
  };
}

/**
 * One session's calls in order, with stuck stretches. `project`, when given,
 * scopes the read: a session from another project is not returned.
 */
export function getActivitySession(db, sessionId, { project = null, now = Date.now(), limit = 2000 } = {}) {
  ensureAgentScorecardSchemaOnce(db);
  const id = text(sessionId, 400);
  if (!id) return null;
  const cap = Math.min(5000, Math.max(1, Math.floor(Number(limit) || 2000)));
  const scope = text(project)?.toLowerCase() || null;
  const rows = db.prepare(`SELECT id, session_id, run_id, project, client_name, provider, model, harness, server, tool,
      arg_keys, result, error_code, intent, started_at, finished_at, duration_ms
    FROM agent_tool_calls WHERE session_id = ? ${scope ? 'AND project = ?' : ''} ORDER BY id ASC LIMIT ?`)
    .all(...(scope ? [id, scope, cap] : [id, cap]));
  if (!rows.length) return null;
  const stuck = detectStuck(rows.map(stuckInput));
  const inStretch = new Map();
  for (const stretch of stuck.stretches) for (let i = stretch.from; i <= stretch.to; i++) inStretch.set(i, stretch.rule);
  const first = rows[0];
  const last = rows[rows.length - 1];
  const runId = rows.find((row) => row.run_id != null)?.run_id ?? null;
  const ids = runId == null ? [] : [Number(runId)];
  const outcomes = runOutcomes(db, ids);
  const faults = runFaults(db, ids);
  const provider = rows.find((row) => row.provider || row.harness);
  const model = rows.find((row) => row.model)?.model || null;
  const startedMs = Date.parse(first.started_at);
  return {
    sessionId: id,
    project: first.project,
    client: rows.find((row) => row.client_name)?.client_name || null,
    provider: provider ? provider.provider || provider.harness : null,
    model,
    label: provider || model ? agentLabel(provider ? provider.provider || provider.harness : null, model) : null,
    runId: runId == null ? null : Number(runId),
    outcome: outcomeFor(runId == null ? null : Number(runId), last.started_at, outcomes, faults, now),
    fault: runId == null ? null : faults.get(Number(runId))?.fault ?? null,
    startedAt: first.started_at,
    durationMs: Math.max(0, Date.parse(last.finished_at) - startedMs) || 0,
    probablyStuck: stuck.stuck,
    stuckRules: stuck.rules,
    stuckStretches: stuck.stretches,
    truncated: rows.length >= cap,
    timeline: rows.map((row, index) => ({
      index,
      tool: row.tool,
      server: row.server,
      result: row.result,
      errorCode: row.error_code,
      durationMs: row.duration_ms,
      intent: row.intent,
      startedAt: row.started_at,
      offsetMs: Math.max(0, Date.parse(row.started_at) - startedMs) || 0,
      stuck: inStretch.get(index) || null,
    })),
  };
}

// ── tool health ───────────────────────────────────────────────────────────

function newToolStat() {
  return { calls: 0, errors: 0, refused: 0, durations: [], lastBeforeAgentFailure: 0 };
}

function finishToolStat(stat) {
  return {
    calls: stat.calls,
    errors: stat.errors,
    refused: stat.refused,
    errorRate: ratio(stat.errors, stat.calls),
    p50Ms: percentile(stat.durations, 50),
    p95Ms: percentile(stat.durations, 95),
    lastBeforeAgentFailure: stat.lastBeforeAgentFailure,
  };
}

/**
 * Is the current period more than TOOL_REGRESSION_THRESHOLD worse than the
 * previous one? Worse means a higher error rate (any errors after a period
 * with none) or a slower p95. Needs calls in both periods.
 */
export function toolRegression(current, previous, threshold = TOOL_REGRESSION_THRESHOLD) {
  if (!current?.calls || !previous?.calls) return [];
  const worse = [];
  const cur = current.errorRate || 0;
  const prev = previous.errorRate || 0;
  if (cur > prev && cur > prev * (1 + threshold)) worse.push('error rate');
  if (previous.p95Ms > 0 && current.p95Ms > previous.p95Ms * (1 + threshold)) worse.push('p95 duration');
  return worse;
}

function toolStats(db, filters, window) {
  const { sql, params } = callWhere(filters, window);
  const rows = db.prepare(`SELECT c.server, c.tool, c.provider, c.harness, c.model, c.result, c.duration_ms
    FROM agent_tool_calls c ${sql}`).raw().all(...params);
  const tools = new Map();
  for (const [server, tool, provider, harness, model, result, durationMs] of rows) {
    const toolKey = `${server}\u0000${tool}`;
    let entry = tools.get(toolKey);
    if (!entry) { entry = { server, tool, total: newToolStat(), byAgent: new Map() }; tools.set(toolKey, entry); }
    const who = provider || harness || null;
    const aKey = agentKey(who, model);
    let split = entry.byAgent.get(aKey);
    if (!split) { split = { provider: who, model: model || null, stat: newToolStat() }; entry.byAgent.set(aKey, split); }
    for (const stat of [entry.total, split.stat]) {
      stat.calls += 1;
      if (ERROR_RESULTS.has(result)) stat.errors += 1;
      if (result === 'refused') stat.refused += 1;
      if (Number.isFinite(durationMs)) stat.durations.push(durationMs);
    }
  }
  return tools;
}

export function computeToolHealth(db, rawFilters = {}, { now = Date.now() } = {}) {
  ensureAgentScorecardSchemaOnce(db);
  const filters = resolveActivityFilters(rawFilters, { now });
  const tools = toolStats(db, filters, {});

  // The last call of each run that failed with the agent at fault.
  const { where, params } = runWhere(filters, 'r');
  where.push("r.outcome = 'failed'", "r.fault = 'agent'");
  const lastCalls = db.prepare(`SELECT c.server, c.tool, c.provider, c.harness, c.model FROM agent_tool_calls c
    JOIN (SELECT run_id, MAX(id) AS last_id FROM agent_tool_calls
          WHERE run_id IN (SELECT r.run_id FROM agent_run_scorecard r WHERE ${where.join(' AND ')})
          GROUP BY run_id) l ON l.last_id = c.id`).all(...params);
  for (const call of lastCalls) {
    const entry = tools.get(`${call.server}\u0000${call.tool}`);
    if (!entry) continue;
    entry.total.lastBeforeAgentFailure += 1;
    const split = entry.byAgent.get(agentKey(call.provider || call.harness || null, call.model));
    if (split) split.stat.lastBeforeAgentFailure += 1;
  }

  const prevWindow = previousPeriod(filters);
  const previous = prevWindow ? toolStats(db, filters, prevWindow) : new Map();
  const out = [...tools.entries()].map(([key, entry]) => {
    const current = finishToolStat(entry.total);
    const prevEntry = previous.get(key);
    const prev = prevEntry ? finishToolStat(prevEntry.total) : null;
    const worseOn = toolRegression(current, prev);
    return {
      server: entry.server,
      tool: entry.tool,
      ...current,
      previous: prev ? { calls: prev.calls, errorRate: prev.errorRate, p95Ms: prev.p95Ms } : null,
      worse: worseOn.length > 0,
      worseOn,
      byAgent: [...entry.byAgent.values()].map((split) => ({
        provider: split.provider,
        model: split.model,
        label: agentLabel(split.provider, split.model),
        ...finishToolStat(split.stat),
      })).sort((a, b) => b.calls - a.calls || a.label.localeCompare(b.label)),
    };
  }).sort((a, b) => (b.worse - a.worse) || b.calls - a.calls || a.tool.localeCompare(b.tool));
  return { filters, previousPeriod: prevWindow, regressionThreshold: TOOL_REGRESSION_THRESHOLD, tools: out };
}

// ── gaps ──────────────────────────────────────────────────────────────────

export const GAP_STOP_WORDS = new Set(`a about above after again against all am an and any are as at be because been before
being below between both but by can could did do does doing down during each few for from further had has have having he her
here hers him his how i if in into is it its itself just let me more most my no nor not now of off on once only or other our
ours out over own same she should so some such than that the their theirs them then there these they this those through to
too under until up very was we were what when where which while who whom why will with would you your yours try trying want
wanting need needs see check get make use using`.split(/\s+/).filter(Boolean));

/** Lowercase words, stop words dropped. */
export function intentTokens(intent) {
  const words = String(intent || '').toLowerCase().split(/[^a-z0-9]+/).filter((word) => word && !GAP_STOP_WORDS.has(word));
  return new Set(words);
}

export function jaccard(a, b) {
  if (!a.size && !b.size) return 1;
  let common = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const word of small) if (large.has(word)) common += 1;
  return common / (a.size + b.size - common);
}

/**
 * Group gap intents by word overlap. Each entry: { intent, tool }. Distinct
 * word sets are taken most frequent first; each joins the existing group whose
 * first word set has the highest Jaccard (>= GAP_JACCARD_MIN), else starts a
 * group. Groups are returned largest first with up to three example intents
 * (most frequent first) and the tools tried.
 */
export function groupGapIntents(entries, { threshold = GAP_JACCARD_MIN, examples = GAP_EXAMPLE_COUNT } = {}) {
  const byKey = new Map();
  for (const entry of entries) {
    const tokens = intentTokens(entry.intent);
    if (!tokens.size) continue;
    const key = [...tokens].sort().join(' ');
    let bucket = byKey.get(key);
    if (!bucket) { bucket = { key, tokens, count: 0, texts: new Map(), tools: new Map() }; byKey.set(key, bucket); }
    bucket.count += 1;
    const intentText = String(entry.intent).trim();
    bucket.texts.set(intentText, (bucket.texts.get(intentText) || 0) + 1);
    if (entry.tool) bucket.tools.set(entry.tool, (bucket.tools.get(entry.tool) || 0) + 1);
  }
  const buckets = [...byKey.values()].sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1));
  const groups = [];
  const index = new Map(); // word -> group indexes whose first word set has it
  for (const bucket of buckets) {
    const candidates = new Set();
    for (const word of bucket.tokens) for (const g of index.get(word) || []) candidates.add(g);
    let best = -1;
    let bestScore = -1;
    for (const g of [...candidates].sort((a, b) => a - b)) {
      const score = jaccard(bucket.tokens, groups[g].tokens);
      if (score >= threshold && score > bestScore) { best = g; bestScore = score; }
    }
    if (best === -1) {
      best = groups.length;
      groups.push({ tokens: bucket.tokens, members: [] });
      for (const word of bucket.tokens) {
        if (!index.has(word)) index.set(word, []);
        index.get(word).push(best);
      }
    }
    groups[best].members.push(bucket);
  }
  return groups.map((group) => {
    const texts = new Map();
    const tools = new Map();
    let count = 0;
    for (const member of group.members) {
      count += member.count;
      for (const [t, n] of member.texts) texts.set(t, (texts.get(t) || 0) + n);
      for (const [t, n] of member.tools) tools.set(t, (tools.get(t) || 0) + n);
    }
    const ranked = (map) => [...map.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([t]) => t);
    return { count, words: [...group.tokens].sort(), examples: ranked(texts).slice(0, examples), toolsTried: ranked(tools) };
  }).sort((a, b) => b.count - a.count || (a.words.join(' ') < b.words.join(' ') ? -1 : 1));
}

export function computeGaps(db, rawFilters = {}, { now = Date.now(), intentFieldOn = null, limit = 50 } = {}) {
  ensureAgentScorecardSchemaOnce(db);
  const filters = resolveActivityFilters(rawFilters, { now });
  const { sql, params } = callWhere(filters);
  // Only sessions that carry an intent matter; their other calls decide
  // whether a later call succeeded.
  const rows = db.prepare(`SELECT c.session_id, c.run_id, c.tool, c.result, c.intent, c.started_at
    FROM agent_tool_calls c
    WHERE c.session_id IN (SELECT DISTINCT c.session_id FROM agent_tool_calls c
      ${sql ? sql + ' AND' : 'WHERE'} c.intent IS NOT NULL AND c.session_id IS NOT NULL)
    ${sql ? sql.replace(/^WHERE/, 'AND') : ''}
    ORDER BY c.session_id, c.id`).all(...params, ...params);
  const sessions = [];
  const runIds = [];
  forEachSession(rows, (sessionId, calls) => {
    const runId = calls.find((call) => call.run_id != null)?.run_id;
    if (runId != null) runIds.push(Number(runId));
    sessions.push({ calls, runId: runId == null ? null : Number(runId) });
  });
  const outcomes = runOutcomes(db, runIds);
  const faults = runFaults(db, runIds);
  const entries = [];
  let intents = 0;
  for (const session of sessions) {
    const { calls, runId } = session;
    const fault = runId == null ? null : faults.get(runId);
    const outcome = outcomeFor(runId, calls[calls.length - 1].started_at, outcomes, faults, now);
    const sessionGap = (outcome === 'failed' && fault?.fault === 'agent') || outcome === 'abandoned';
    let okAtOrAfter = false;
    for (let i = calls.length - 1; i >= 0; i--) {
      const call = calls[i];
      if (call.result === 'ok') okAtOrAfter = true;
      if (!call.intent) continue;
      intents += 1;
      if (sessionGap || !okAtOrAfter) entries.push({ intent: call.intent, tool: call.tool });
    }
  }
  const groups = groupGapIntents(entries);
  const on = typeof intentFieldOn === 'boolean' ? intentFieldOn : null;
  return {
    filters,
    intents,
    gapIntents: entries.length,
    groups: groups.slice(0, Math.max(1, Math.floor(Number(limit) || 50))),
    totalGroups: groups.length,
    intentField: { on, hint: on === false ? INTENT_FIELD_HINT : null },
  };
}

// ── everything at once (orbit_agent_activity) ─────────────────────────────

export function buildAgentActivity(db, rawFilters = {}, { now = Date.now(), views = ACTIVITY_VIEWS, intentFieldOn = null, sessionLimit, sessionOffset } = {}) {
  const want = new Set(views);
  const filters = resolveActivityFilters(rawFilters, { now });
  const out = { filters };
  if (want.has('scorecard')) out.scorecard = computeScorecard(db, filters, { now }).rows;
  if (want.has('sessions')) {
    const listed = listActivitySessions(db, filters, { now, limit: sessionLimit, offset: sessionOffset });
    out.sessions = { total: listed.total, stuckTotal: listed.stuckTotal, offset: listed.offset, nextOffset: listed.nextOffset, sessions: listed.sessions };
  }
  if (want.has('tool_health')) {
    const health = computeToolHealth(db, filters, { now });
    out.toolHealth = { previousPeriod: health.previousPeriod, tools: health.tools };
  }
  if (want.has('gaps')) {
    const gaps = computeGaps(db, filters, { now, intentFieldOn });
    out.gaps = { intents: gaps.intents, gapIntents: gaps.gapIntents, totalGroups: gaps.totalGroups, groups: gaps.groups, intentField: gaps.intentField };
  }
  return out;
}
