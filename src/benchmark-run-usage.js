// #8678 — token use for subscription CLI benchmark runs.
//
// Agentic runs on a subscription login go through the real CLI in a terminal,
// so the harness sees no usage events and det.tokIn/tokOut were 0. Orbit's
// existing subscription ingesters (claude, codex, grok) already write every
// call into api_usage, but with benchmark_run_id NULL, so nothing joined them
// to a run. This module is that join:
//
//   * each run registers its own worktree (and, for Grok, its session ids);
//   * the server's usage recorder stamps benchmark_run_id on an ingested row
//     whose cwd is inside a registered worktree, or whose session id is known;
//   * at the end of the run, before cleanup, the run's own logs are ingested
//     now (the shared ingesters are ticked; a replay's private CODEX_HOME,
//     which the global Codex ingester never sees and the sandbox cleanup
//     deletes, is read by a one-shot Codex tailer; OpenCode, which has no
//     ingester, is read from its session totals);
//   * the run's det reads the attributed rows.
//
// It replaces nothing: before this, subscription PTY runs had no usage source.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { createCodexSubscriptionTailer, tickCodexSubscriptionIngestNow } from './codex-subscription-ingest.js';
import { tickClaudeSubscriptionIngestNow } from './claude-subscription-ingest.js';
import { tickGrokSubscriptionIngestNow } from './grok-subscription-ingest.js';
import { benchmarkRunnerPriceProvider, calculateResolvedBenchmarkCost, resolveBenchmarkRate } from './benchmark-model-resolver.js';

const INGEST_TICK_TIMEOUT_MS = 60_000;
const AGY_CONVERSATION_ID = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';

/** The per-process log identifies the new conversation even when others are active. */
export async function readAgyBenchmarkConversationId(logPath) {
  const log = await fs.promises.readFile(logPath, 'utf8');
  const created = new RegExp(`^I\\d{4} [0-9:.]+\\s+\\d+ server\\.go:\\d+\\] Created conversation (${AGY_CONVERSATION_ID}) \\(backend=`, 'gm');
  const ids = new Set(Array.from(log.matchAll(created), (match) => match[1]));
  return ids.size === 1 ? ids.values().next().value : null;
}

function readAgyTranscriptUsage(home, sessionId) {
  if (!new RegExp(`^${AGY_CONVERSATION_ID}$`).test(sessionId)) return [];
  const brain = fs.realpathSync.native(path.join(home, '.gemini', 'antigravity-cli', 'brain'));
  const transcript = path.join(brain, sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
  // Refuse redirects to another conversation, even one under the same brain directory.
  if (path.relative(transcript, fs.realpathSync.native(transcript)) || !fs.statSync(transcript).isFile()) return [];

  const totals = new Map();
  const count = (value) => Number.isSafeInteger(value) && value > 0 ? value : 0;
  for (const line of fs.readFileSync(transcript, 'utf8').split('\n')) {
    let step;
    try { step = JSON.parse(line); } catch { continue; } // The last step may be incomplete on exit.
    if (typeof step?.model !== 'string' || !step.model.trim()) continue;
    const cacheRead = count(step.cache_read_tokens);
    const input = count(step.input_tokens);
    const output = count(step.output_tokens);
    if (!input && !output && !cacheRead) continue;
    const row = totals.get(step.model) || { model: step.model, promptTokens: 0, completionTokens: 0, cacheReadInputTokens: 0 };
    // agy reports uncached input separately; api_usage includes cache reads in prompt_tokens.
    row.promptTokens += input + cacheRead;
    row.completionTokens += output;
    row.cacheReadInputTokens += cacheRead;
    totals.set(step.model, row);
  }
  return totals.values();
}

function decodeBenchmarkUsagePath(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  try { return decodeURIComponent(text); } catch { return text; }
}

/**
 * Normalize paths before comparing them across subscription ingesters.
 * Windows mount points can give the same folder different drive spellings,
 * so lexical normalization alone is not sufficient here.
 */
export function benchmarkUsagePathKey(value, {
  realpath = fs.realpathSync.native,
  resolvePath = path.resolve,
  platform = process.platform,
} = {}) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const decoded = decodeBenchmarkUsagePath(value);
  if (!decoded) return null;
  let resolved;
  try { resolved = realpath(decoded); } catch { resolved = resolvePath(decoded); }
  const key = String(resolved).replaceAll('\\', '/').replace(/\/+$/, '');
  return platform === 'win32' ? key.toLowerCase() : key;
}

export function ensureBenchmarkRunUsageTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS benchmark_run_workspaces (
      run_id INTEGER PRIMARY KEY,
      path_key TEXT NOT NULL,
      runner TEXT,
      registered_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_benchmark_run_workspaces_path ON benchmark_run_workspaces(path_key);
    CREATE TABLE IF NOT EXISTS benchmark_run_sessions (
      session_id TEXT PRIMARY KEY,
      run_id INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_benchmark_run_sessions_run ON benchmark_run_sessions(run_id);
  `);
}

export function registerBenchmarkRunWorkspace(db, runId, worktreePath, runner = null, { now = Date.now, ...pathOptions } = {}) {
  const key = benchmarkUsagePathKey(worktreePath, pathOptions);
  if (runId == null || !key) return false;
  ensureBenchmarkRunUsageTables(db);
  db.prepare(`INSERT OR REPLACE INTO benchmark_run_workspaces (run_id, path_key, runner, registered_at)
    VALUES (?, ?, ?, ?)`).run(Number(runId), key, runner ? String(runner) : null, now());
  return true;
}

export function registerBenchmarkRunSessions(db, runId, sessionIds = []) {
  if (runId == null) return 0;
  ensureBenchmarkRunUsageTables(db);
  const insert = db.prepare('INSERT OR IGNORE INTO benchmark_run_sessions (session_id, run_id) VALUES (?, ?)');
  let added = 0;
  for (const id of sessionIds) {
    if (typeof id === 'string' && id) added += insert.run(id, Number(runId)).changes;
  }
  return added;
}

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/** The run a usage row belongs to, from its session id or its working folder. */
export function resolveBenchmarkRunForUsage(db, { sessionId = null, cwd = null, pathOptions = {} } = {}) {
  if (!tableExists(db, 'benchmark_run_workspaces')) return null;
  if (sessionId) {
    const row = db.prepare('SELECT run_id FROM benchmark_run_sessions WHERE session_id = ?').get(String(sessionId));
    if (row) return Number(row.run_id);
  }
  const key = benchmarkUsagePathKey(cwd, pathOptions);
  if (!key) return null;
  const row = db.prepare(`SELECT run_id FROM benchmark_run_workspaces
    WHERE path_key = ? OR substr(?, 1, length(path_key) + 1) = path_key || '/'
    ORDER BY registered_at DESC LIMIT 1`).get(key, key);
  return row ? Number(row.run_id) : null;
}

/**
 * Called by the server's usage recorder for every ingested row. Returns the
 * args with benchmarkRunId set when the row belongs to a registered run, and
 * remembers the session so later rows of that session match without a cwd.
 */
export function attributeBenchmarkUsageArgs(db, args, { pathOptions = {} } = {}) {
  if (!args || typeof args !== 'object' || args.benchmarkRunId != null) return args;
  if (!args.cwd && !args.sessionId) return args;
  const runId = resolveBenchmarkRunForUsage(db, { sessionId: args.sessionId, cwd: args.cwd, pathOptions });
  if (runId == null) return args;
  if (args.sessionId) registerBenchmarkRunSessions(db, runId, [String(args.sessionId)]);
  return { ...args, benchmarkRunId: String(runId) };
}

/** Stamp rows already ingested for the run's sessions (ingested before the session was known). */
export function backfillBenchmarkRunUsage(db, runId) {
  if (runId == null || !tableExists(db, 'benchmark_run_sessions') || !tableExists(db, 'api_usage')) return 0;
  return db.prepare(`UPDATE api_usage SET benchmark_run_id = ?
    WHERE (benchmark_run_id IS NULL OR benchmark_run_id = '')
      AND session_id IN (SELECT session_id FROM benchmark_run_sessions WHERE run_id = ?)`)
    .run(String(runId), Number(runId)).changes;
}

/** Token and cost totals of the subscription rows attributed to one run. */
export function summarizeBenchmarkRunUsage(db, runId, callType = null) {
  if (runId == null || !tableExists(db, 'api_usage')) return null;
  const row = db.prepare(`SELECT COUNT(*) AS calls,
      COALESCE(SUM(prompt_tokens), 0) AS input, COALESCE(SUM(completion_tokens), 0) AS output,
      COALESCE(SUM(cache_read_input_tokens), 0) AS cacheRead,
      SUM(imputed_usd) AS imputedUSD, SUM(CASE WHEN imputed_usd IS NULL THEN 1 ELSE 0 END) AS unpriced,
      GROUP_CONCAT(DISTINCT call_type) AS callTypes
    FROM api_usage WHERE benchmark_run_id = ? AND call_type <> 'capture_proxy' AND (? IS NULL OR call_type = ?)`)
    .get(String(runId), callType, callType);
  if (!row || !row.calls) return null;
  return {
    calls: row.calls, input: row.input, output: row.output, cacheRead: row.cacheRead,
    // A partly priced total would understate the cost; report none instead.
    imputedUSD: row.unpriced ? null : row.imputedUSD,
    callTypes: String(row.callTypes || '').split(',').filter(Boolean),
  };
}

/** Grok keeps one folder per working directory (URL-encoded), one subfolder per session. */
export function grokSessionIdsForWorkspace(worktreePath, { home = os.homedir(), pathOptions = {} } = {}) {
  const key = benchmarkUsagePathKey(worktreePath, pathOptions);
  const root = path.join(home, '.grok', 'sessions');
  if (!key) return [];
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  const ids = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let decoded;
    try { decoded = decodeURIComponent(entry.name); } catch { continue; }
    if (benchmarkUsagePathKey(decoded, pathOptions) !== key) continue;
    try {
      for (const child of fs.readdirSync(path.join(root, entry.name), { withFileTypes: true })) {
        if (child.isDirectory()) ids.push(child.name);
      }
    } catch { /* folder vanished */ }
  }
  return ids;
}

function parseOpenCodeModel(value) {
  try {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === 'object') return { model: parsed.id || null, provider: parsed.providerID || null };
  } catch { /* plain model id */ }
  return { model: typeof value === 'string' && value ? value : null, provider: null };
}

/**
 * OpenCode has no Orbit ingester. Its database keeps per-session totals and
 * the session's directory (131 sessions here, lookup 0.2 ms, measured
 * 2026-12-04), so the run's own sessions are read once at the end of the run.
 * tokens_input excludes cache reads and writes; prompt_tokens holds the whole
 * input so cache_read stays a subset of it, as the cost calculator expects.
 */
export function readOpenCodeSessionUsage(worktreePath, {
  dbPath = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db'),
  Database = null,
  ...pathOptions
} = {}) {
  const key = benchmarkUsagePathKey(worktreePath, pathOptions);
  if (!key || !fs.existsSync(dbPath)) return [];
  const Sqlite = Database || createRequire(import.meta.url)('better-sqlite3');
  const db = new Sqlite(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare(`SELECT id, directory, model, tokens_input, tokens_output, tokens_reasoning,
        tokens_cache_read, tokens_cache_write, time_updated FROM session`).all();
    return rows.filter((row) => benchmarkUsagePathKey(row.directory, pathOptions) === key).map((row) => {
      const { model, provider } = parseOpenCodeModel(row.model);
      const cacheRead = Number(row.tokens_cache_read) || 0;
      return {
        sessionId: row.id,
        model,
        provider: provider || 'opencode',
        promptTokens: (Number(row.tokens_input) || 0) + cacheRead + (Number(row.tokens_cache_write) || 0),
        completionTokens: (Number(row.tokens_output) || 0) + (Number(row.tokens_reasoning) || 0),
        cacheReadInputTokens: cacheRead,
        ts: Number(row.time_updated) || null,
      };
    });
  } finally {
    db.close();
  }
}

async function withTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

const DEFAULT_TICKERS = {
  claude: tickClaudeSubscriptionIngestNow,
  codex: tickCodexSubscriptionIngestNow,
  grok: tickGrokSubscriptionIngestNow,
};

/**
 * Ingest one run's usage now, before its worktree and sandbox are removed.
 * Never throws: a usage failure must not fail the run.
 */
export async function captureBenchmarkRunUsage({
  db, runId, runner, worktreePath, codexHome = null, agyConversationId = null, agyHome = null, recordUsage = null,
  home = os.homedir(), openCodeDbPath, pathOptions = {}, tickers = DEFAULT_TICKERS, tickTimeoutMs = INGEST_TICK_TIMEOUT_MS, log = () => {},
} = {}) {
  const report = { runId, runner, sessions: 0, sandboxRows: 0, openCodeRows: 0, agyRows: 0, ticked: false, backfilled: 0, errors: [] };
  if (!db || runId == null) return report;
  const note = (step, err) => { report.errors.push(`${step}: ${String(err?.message || err).slice(0, 200)}`); };
  const stamped = (args) => recordUsage({ ...args, benchmarkRunId: String(runId) });
  try {
    if (runner === 'grok') report.sessions = registerBenchmarkRunSessions(db, runId, grokSessionIdsForWorkspace(worktreePath, { home, pathOptions }));
  } catch (err) { note('grok sessions', err); }

  if (codexHome && typeof recordUsage === 'function') {
    try {
      const tailer = createCodexSubscriptionTailer({
        rootDir: path.join(codexHome, 'sessions'),
        cursorPath: path.join(codexHome, 'orbit-benchmark-usage-cursor.json'),
        maxFileAgeMs: 0,
        log,
        recordFn: (args) => { stamped(args); report.sandboxRows += 1; },
      });
      await tailer.tick();
    } catch (err) { note('codex sandbox', err); }
  }

  if (runner === 'opencode' && typeof recordUsage === 'function') {
    try {
      const seen = db.prepare("SELECT 1 FROM api_usage WHERE session_id = ? AND call_type = 'opencode_subscription' LIMIT 1");
      for (const row of readOpenCodeSessionUsage(worktreePath, { ...(openCodeDbPath ? { dbPath: openCodeDbPath } : {}), ...pathOptions })) {
        if (!row.model || seen.get(row.sessionId)) continue;
        stamped({ billingSource: 'subscription', provider: row.provider, model: row.model,
          promptTokens: row.promptTokens, completionTokens: row.completionTokens, cacheReadInputTokens: row.cacheReadInputTokens,
          callType: 'opencode_subscription', agent: 'opencode', usageSource: 'opencode-session', sessionId: row.sessionId, ts: row.ts });
        report.openCodeRows += 1;
      }
    } catch (err) { note('opencode', err); }
  }

  if (runner === 'agy' && agyConversationId && agyHome && typeof recordUsage === 'function') {
    try {
      const existing = db.prepare(`SELECT model, benchmark_run_id FROM api_usage
        WHERE session_id = ? AND usage_source = 'agy-transcript'`).all(agyConversationId);
      if (!existing.some((row) => row.benchmark_run_id !== String(runId))) {
        const seen = new Set(existing.map((row) => row.model));
        for (const row of readAgyTranscriptUsage(agyHome, agyConversationId)) {
          if (seen.has(row.model)) continue;
          stamped({ ...row, billingSource: 'subscription', provider: 'google',
            callType: 'agy_subscription', agent: 'agy', usageSource: 'agy-transcript', sessionId: agyConversationId });
          report.agyRows += 1;
        }
      }
    } catch (err) { note('agy transcript', err); }
  }

  // The shared ingesters stamp the run through the recorder (cwd or session).
  // Two passes: the first may only join a scan that began before the run's
  // last lines were written.
  const tick = tickers?.[runner];
  if (typeof tick === 'function') {
    try {
      const result = await withTimeout((async () => { await tick(); await tick(); })(), tickTimeoutMs);
      report.ticked = result !== 'timeout';
      if (!report.ticked) note('ingest', `timed out after ${tickTimeoutMs} ms`);
    } catch (err) { note('ingest', err); }
  }

  try { report.backfilled = backfillBenchmarkRunUsage(db, runId); } catch (err) { note('backfill', err); }
  return report;
}

/** Replace a run's transcript-only usage with its attributed subscription rows. */
export function applyBenchmarkRunUsage(db, runId, record, config = {}) {
  const priceProvider = benchmarkRunnerPriceProvider(config);
  const callType = priceProvider ? `${config.provider}_subscription` : null;
  let summary = null;
  try { summary = summarizeBenchmarkRunUsage(db, runId, callType); } catch { summary = null; }
  if (!summary || !record) return null;
  record.egress = {
    ...(record.egress || {}),
    usage: { input: summary.input, output: summary.output, cacheRead: summary.cacheRead },
    usageSource: 'subscription-ingest',
    usageCalls: summary.calls,
  };
  if (priceProvider) {
    let cost = null;
    try {
      if (resolveBenchmarkRate(config).source !== 'missing') {
        const rows = db.prepare(`SELECT provider, model, prompt_tokens, completion_tokens, cache_read_input_tokens
          FROM api_usage WHERE benchmark_run_id = ? AND call_type = ?`).all(String(runId), callType);
        const costs = rows.map((row) => {
          if (row.provider !== priceProvider) return null;
          const model = config.provider === 'opencode' ? `${priceProvider}/${row.model}` : row.model;
          // The stored CLI totals cannot establish whether a single call crossed the long-context threshold.
          return calculateResolvedBenchmarkCost(resolveBenchmarkRate({ provider: config.provider, model }),
            row.prompt_tokens, row.completion_tokens, row.cache_read_input_tokens, { useLongContextTier: false });
        });
        if (costs.every((value) => value != null)) cost = costs.reduce((sum, value) => sum + value, 0);
      }
    } catch { /* keep captured tokens and report cost as unavailable */ }
    record.imputedUSD = cost;
    record.costStatus = cost == null ? 'unavailable' : 'available';
  } else if (record.imputedUSD == null && summary.imputedUSD != null) {
    record.imputedUSD = summary.imputedUSD;
  }
  return summary;
}
