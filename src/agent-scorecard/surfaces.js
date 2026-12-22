// #8590 — Agent Scorecard: one-line surfaces that read the scorecard from
// #8586 (agent_run_scorecard, agent_tool_calls) and show it where work happens.
//
//   pickerLine / sessionContext / completionLine / dailyScorecard — one line each
//   evaluateSuggestion / offerSuggestion / dismissSuggestion      — "Run a benchmark…"
//
// THE FLOOR (read this first). A line is shown only when there is enough data
// to be honest: every model a line names must have at least SCORECARD_RUN_FLOOR
// runs in that task category on this project, counting a failure only when its
// fault is 'agent' (shipped runs + agent-fault runs — summarizeRuns().attributed).
// Orbit-fault, external-fault and unknown-fault runs never count toward the
// floor or against a model. Below the floor a surface returns null and shows
// nothing — never a placeholder.
//
// Every function is read-only except the suggestion state, never calls a model
// and never throws into its caller's path.

import { classifyPromptCategory } from '../benchmark-corpus-classifier.js';
import {
  SCORECARD_RUN_FLOOR, computeToolHealth, detectStuck, forEachSession, stuckInput, summarizeRuns,
} from './activity.js';
import { ensureAgentScorecardSchemaOnce } from './record.js';
import { recordSurfaceEvent } from './usage-sender.js';

export const SURFACE_PICKER = 'model-picker';
export const SURFACE_COMPLETION = 'completion-card';
export const SURFACE_SESSION_CONTEXT = 'session-context';
export const SURFACE_DAILY_SUMMARY = 'daily-summary';
export const SURFACE_DISCORD_DIGEST = 'discord-digest';
export const SURFACE_SUGGESTION = 'benchmark-suggestion';

export const SUGGESTION_MIN_RUNS = 10;
export const SUGGESTION_CLOSE_POINTS = 10;
export const SUGGESTION_AGENT_FAILURE_RATE = 0.4;
export const SUGGESTION_INTERVAL_MS = 7 * 86_400_000;
export const SUGGESTION_DISMISS_MS = 30 * 86_400_000;
export const STALL_LOOKBACK_MS = 30 * 86_400_000;
export const STALL_CALL_SCAN_LIMIT = 5000;
export const WORST_TOOL_MIN_CALLS = SCORECARD_RUN_FLOOR;
export const DAILY_SCORECARD_RANGE_MS = 7 * 86_400_000;
export const DAILY_SCORECARD_MAX_MODELS = 3;

function lower(value) {
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null;
}

function percent(value) {
  return Math.round(value * 100);
}

function ordinal(n) {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th'}`;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

function fail(label, error) {
  void label; void error; // surfaces are fail-open: a read problem shows nothing
  return null;
}

// ── the floor ────────────────────────────────────────────────────────────

/** Scored runs on a project, optionally one category and a recorded-at lower bound. */
function scoredRuns(db, { project, category = null, sinceMs = null }) {
  ensureAgentScorecardSchemaOnce(db);
  const where = ['project = ?', 'model IS NOT NULL'];
  const params = [project];
  if (category) { where.push('task_category = ?'); params.push(category); }
  if (sinceMs != null) { where.push('recorded_at >= ?'); params.push(new Date(sinceMs).toISOString()); }
  return db.prepare(`SELECT run_id, provider, harness, model, task_category, outcome, fault
    FROM agent_run_scorecard WHERE ${where.join(' AND ')}`).all(...params);
}

/** Per-model summaries. `enough` is the floor: attributed runs (agent faults only) >= SCORECARD_RUN_FLOOR. */
export function summarizeByModel(rows) {
  const byModel = new Map();
  for (const row of rows) {
    if (!byModel.has(row.model)) byModel.set(row.model, []);
    byModel.get(row.model).push({ outcome: row.outcome, fault: row.fault });
  }
  return [...byModel.entries()].map(([model, runs]) => {
    const summary = summarizeRuns(runs);
    return { model, summary, enough: summary.attributed >= SCORECARD_RUN_FLOOR };
  });
}

const byAttributed = (a, b) => b.summary.attributed - a.summary.attributed || a.model.localeCompare(b.model);

function shippedPhrase(entry) {
  return `${entry.model} shipped ${entry.summary.shipped} of ${entry.summary.attributed}`;
}

// ── 1. model picker ──────────────────────────────────────────────────────

/**
 * "On this project, <category>: <A> shipped X of Y, <B> shipped X of Y."
 * Names the two best-evidenced models in the prompt's category; both must clear
 * the floor, else null. Informs only: it returns text and never a model choice.
 */
export function pickerLine(db, { project, content = '', category = null, selectedModel = null } = {}) {
  try {
    const slug = lower(project);
    if (!slug) return null;
    const cat = category || classifyPromptCategory(content);
    const enough = summarizeByModel(scoredRuns(db, { project: slug, category: cat })).filter((entry) => entry.enough).sort(byAttributed);
    if (enough.length < 2) return null;
    const selected = enough.findIndex((entry) => entry.model === selectedModel);
    const named = (selected > 0 ? [enough[selected], ...enough.filter((_, i) => i !== selected)] : enough).slice(0, 2);
    return {
      category: cat,
      models: named.map((entry) => ({ model: entry.model, shipped: entry.summary.shipped, of: entry.summary.attributed })),
      line: `On this project, ${cat}: ${named.map(shippedPhrase).join(', ')}.`,
    };
  } catch (error) { return fail('picker', error); }
}

// ── 2. completion card ───────────────────────────────────────────────────

function humanReason(reason) {
  const code = String(reason || '').split(':').pop();
  return code && code !== 'none' ? code.replace(/[_-]+/g, ' ').toLowerCase() : 'no failure code recorded';
}

function countStuckLoops(db, runId) {
  const rows = db.prepare(`SELECT session_id, tool, arg_keys, result, started_at FROM agent_tool_calls
    WHERE run_id = ? ORDER BY session_id, id`).all(Number(runId));
  let loops = 0;
  forEachSession(rows, (_sessionId, calls) => { loops += detectStuck(calls.map(stuckInput)).stretches.length; });
  return loops;
}

/**
 * "<Model>'s Nth run here; S% shipped. This run: <outcome>, <n> stuck loops."
 * plus "Not counted against <Model>: <reason>." when the run failed with fault
 * 'orbit' or 'external'. Needs the floor on the model's runs in this project;
 * below it nothing is shown (not even the fault note).
 */
export function completionLine(db, { runId = null, project = null, promptNumber = null } = {}) {
  try {
    ensureAgentScorecardSchemaOnce(db);
    let id = runId == null ? null : Number(runId);
    if (id == null) {
      const slug = lower(project);
      if (!slug || promptNumber == null) return null;
      id = db.prepare('SELECT id FROM prompts WHERE project = ? AND prompt_number = ? ORDER BY id DESC LIMIT 1')
        .get(slug, String(promptNumber).replace(/^#/, ''))?.id ?? null;
    }
    if (!Number.isSafeInteger(id)) return null;
    const run = db.prepare('SELECT run_id, project, model, outcome, fault, fault_reason FROM agent_run_scorecard WHERE run_id = ?').get(id);
    if (!run || !run.model || !run.project) return null;
    const history = scoredRuns(db, { project: run.project }).filter((row) => row.model === run.model);
    const summary = summarizeRuns(history);
    if (summary.attributed < SCORECARD_RUN_FLOOR) return null;
    const nth = history.filter((row) => Number(row.run_id) <= id).length;
    let line = `${run.model}'s ${ordinal(nth)} run here; ${percent(summary.shippedPct)}% shipped. `
      + `This run: ${run.outcome}, ${plural(countStuckLoops(db, id), 'stuck loop', 'stuck loops')}.`;
    let notCounted = null;
    if (run.outcome !== 'shipped' && (run.fault === 'orbit' || run.fault === 'external')) {
      notCounted = `Not counted against ${run.model}: ${run.fault === 'orbit' ? 'Orbit failed' : 'the provider failed'} (${humanReason(run.fault_reason)}).`;
      line += ` ${notCounted}`;
    }
    return { runId: id, model: run.model, nth, shippedPct: summary.shippedPct, outcome: run.outcome, fault: run.fault, notCounted, line };
  } catch (error) { return fail('completion', error); }
}

// ── 3. agent session context ─────────────────────────────────────────────

function mostRecentStall(db, { project, model, now }) {
  const rows = db.prepare(`SELECT session_id, tool, arg_keys, result, started_at FROM agent_tool_calls
    WHERE project = ? AND model = ? AND session_id IS NOT NULL AND started_at >= ?
    ORDER BY started_at DESC LIMIT ?`).all(project, model, new Date(now - STALL_LOOKBACK_MS).toISOString(), STALL_CALL_SCAN_LIMIT);
  rows.sort((a, b) => (a.session_id < b.session_id ? -1 : a.session_id > b.session_id ? 1 : 0)
    || (Date.parse(a.started_at) - Date.parse(b.started_at)));
  let latest = null;
  forEachSession(rows, (_sessionId, calls) => {
    const inputs = calls.map(stuckInput);
    for (const stretch of detectStuck(inputs).stretches) {
      const at = inputs[stretch.to].startedMs;
      if (Number.isFinite(at) && (!latest || at > latest.at)) latest = { tool: calls[stretch.to].tool, at };
    }
  });
  return latest;
}

/**
 * The two lines Orbit adds to an agent's session context: its shipped rate on
 * this project for the task category (floor applies), and the tool it stalled
 * on most recently, if any. Returns { lines, block } or null when neither line
 * has anything honest to say.
 */
export function sessionContext(db, { project, model, content = '', category = null, now = Date.now() } = {}) {
  try {
    const slug = lower(project);
    if (!slug || !model) return null;
    const cat = category || classifyPromptCategory(content);
    const lines = [];
    const mine = summarizeByModel(scoredRuns(db, { project: slug, category: cat })).find((entry) => entry.model === model);
    if (mine?.enough) {
      lines.push(`On this project you (${model}) shipped ${mine.summary.shipped} of ${mine.summary.attributed} ${cat} runs `
        + `(${percent(mine.summary.shippedPct)}%).`);
    }
    const stall = mostRecentStall(db, { project: slug, model, now });
    if (stall) lines.push(`The tool you stalled on most recently on this project: ${stall.tool} (${new Date(stall.at).toISOString().slice(0, 10)}).`);
    if (!lines.length) return null;
    return { category: cat, lines, block: `## Orbit scorecard\n\n${lines.join('\n')}` };
  } catch (error) { return fail('session-context', error); }
}

// ── 4. daily summary and the Discord digest ──────────────────────────────

/**
 * { scorecardLine, worstToolLine, lines } for the last seven days across every
 * project: the best-evidenced models that clear the floor, and the tool with
 * the highest failure rate (at least WORST_TOOL_MIN_CALLS calls). Each line is
 * null when it has nothing honest to say.
 */
export function dailyScorecard(db, { now = Date.now() } = {}) {
  try {
    ensureAgentScorecardSchemaOnce(db);
    const rows = db.prepare(`SELECT run_id, provider, harness, model, task_category, outcome, fault FROM agent_run_scorecard
      WHERE model IS NOT NULL AND recorded_at >= ?`).all(new Date(now - DAILY_SCORECARD_RANGE_MS).toISOString());
    const named = summarizeByModel(rows).filter((entry) => entry.enough).sort(byAttributed).slice(0, DAILY_SCORECARD_MAX_MODELS);
    const scorecardLine = named.length ? `Agent scorecard, last 7 days: ${named.map(shippedPhrase).join(', ')}.` : null;
    const tools = computeToolHealth(db, { range: '7d' }, { now }).tools
      .filter((tool) => tool.calls >= WORST_TOOL_MIN_CALLS && tool.errors > 0)
      .sort((a, b) => b.errorRate - a.errorRate || b.errors - a.errors || b.calls - a.calls || a.tool.localeCompare(b.tool));
    const worst = tools[0];
    const worstToolLine = worst ? `Worst tool this week: ${worst.tool}, ${worst.errors} of ${worst.calls} calls failed.` : null;
    const lines = [scorecardLine, worstToolLine].filter(Boolean);
    return { scorecardLine, worstToolLine, lines };
  } catch (error) {
    fail('daily', error);
    return { scorecardLine: null, worstToolLine: null, lines: [] };
  }
}

// ── 5. benchmark suggestion ──────────────────────────────────────────────

function ensureSuggestionState(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_scorecard_suggestion_state (
    project TEXT PRIMARY KEY, last_shown_at INTEGER, dismissed_until INTEGER)`);
}

/**
 * Should a benchmark be suggested for this project, and for which category?
 *   close   — two models within SUGGESTION_CLOSE_POINTS points of shipped rate,
 *             each with SUGGESTION_MIN_RUNS or more attributed runs;
 *   failing — one model whose agent-fault failure rate is above 40% (it must
 *             clear the run floor).
 * Pure read. The category with the most attributed runs wins.
 */
export function evaluateSuggestion(db, { project } = {}) {
  try {
    const slug = lower(project);
    if (!slug) return null;
    const categories = new Map();
    for (const row of scoredRuns(db, { project: slug })) {
      const key = row.task_category || 'other';
      if (!categories.has(key)) categories.set(key, []);
      categories.get(key).push(row);
    }
    const found = [];
    for (const [category, rows] of categories) {
      const models = summarizeByModel(rows).filter((entry) => entry.enough);
      const failing = models.find((entry) => (entry.summary.partialAgent + entry.summary.failedAgent) / entry.summary.attributed
        > SUGGESTION_AGENT_FAILURE_RATE);
      const seasoned = models.filter((entry) => entry.summary.attributed >= SUGGESTION_MIN_RUNS).sort(byAttributed);
      let close = null;
      for (let i = 0; i < seasoned.length && !close; i++) {
        for (let j = i + 1; j < seasoned.length && !close; j++) {
          const gap = Math.abs(seasoned[i].summary.shippedPct - seasoned[j].summary.shippedPct) * 100;
          if (gap <= SUGGESTION_CLOSE_POINTS + 1e-9) close = [seasoned[i], seasoned[j]];
        }
      }
      if (!close && !failing) continue;
      const named = close || [failing];
      found.push({
        category,
        reason: close ? 'close' : 'failing',
        models: named.map((entry) => entry.model),
        attributed: models.reduce((sum, entry) => sum + entry.summary.attributed, 0),
      });
    }
    found.sort((a, b) => b.attributed - a.attributed || a.category.localeCompare(b.category));
    const best = found[0];
    if (!best) return null;
    return { project: slug, category: best.category, reason: best.reason, models: best.models,
      text: `Run a benchmark on your next ${best.category} prompt?` };
  } catch (error) { return fail('suggestion', error); }
}

/**
 * Offer the suggestion at most once a week per project, and not at all for 30
 * days after it was dismissed. Offering records the time, so it is the only
 * call a surface makes to ask. Reports the surface as shown.
 */
export function offerSuggestion(db, { project, now = Date.now() } = {}) {
  try {
    const slug = lower(project);
    if (!slug) return null;
    ensureSuggestionState(db);
    const state = db.prepare('SELECT last_shown_at, dismissed_until FROM agent_scorecard_suggestion_state WHERE project = ?').get(slug);
    if (state?.dismissed_until != null && now < state.dismissed_until) return null;
    if (state?.last_shown_at != null && now - state.last_shown_at < SUGGESTION_INTERVAL_MS) return null;
    const suggestion = evaluateSuggestion(db, { project: slug });
    if (!suggestion) return null;
    db.prepare(`INSERT INTO agent_scorecard_suggestion_state (project, last_shown_at) VALUES (?, ?)
      ON CONFLICT(project) DO UPDATE SET last_shown_at = excluded.last_shown_at`).run(slug, now);
    recordSurfaceEvent(SURFACE_SUGGESTION, 'shown');
    return suggestion;
  } catch (error) { return fail('offer', error); }
}

/** Hide the suggestion for 30 days. */
export function dismissSuggestion(db, { project, now = Date.now() } = {}) {
  try {
    const slug = lower(project);
    if (!slug) return false;
    ensureSuggestionState(db);
    db.prepare(`INSERT INTO agent_scorecard_suggestion_state (project, dismissed_until) VALUES (?, ?)
      ON CONFLICT(project) DO UPDATE SET dismissed_until = excluded.dismissed_until`).run(slug, now + SUGGESTION_DISMISS_MS);
    recordSurfaceEvent(SURFACE_SUGGESTION, 'dismissed');
    return true;
  } catch (error) { return Boolean(fail('dismiss', error)); }
}
