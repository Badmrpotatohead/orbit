// ============================================================================
// Benchmark run engine — per-run persistence (#4429)
// ----------------------------------------------------------------------------
// benchmark_runs: one row per (config × sample) run of a benchmark job. Rows
// are created up-front as 'queued' so the run monitor can render the full
// fan-out immediately, then transition live as the executor works.
//
// SQLite discipline: this module NEVER imports a SQLite driver. It receives a
// better-sqlite3 handle (queue.getDb()) from its callers, and the table
// migration is resolved lazily inside each function — never at module load.
// Migrations are additive only (CREATE TABLE IF NOT EXISTS / guarded ALTER).
// ============================================================================

import { runStatusForFailureMode } from './benchmark-runresult.js';

const _tablesEnsured = new WeakSet();

function ensureColumn(db, cols, name, ddl) {
  if (cols.has(name)) return;
  try { db.exec(`ALTER TABLE benchmark_runs ADD COLUMN ${ddl}`); }
  catch (err) { console.warn(`[benchmark] add run column ${name} skipped:`, err.message); }
}

/** Additive, idempotent, lazy — called at the top of every public function. */
export function ensureBenchmarkRunsTable(db) {
  if (_tablesEnsured.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS benchmark_runs (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id        INTEGER NOT NULL REFERENCES benchmark_jobs(id),
      config_label  TEXT NOT NULL,
      provider      TEXT,
      model         TEXT,
      sample_index  INTEGER NOT NULL,
      status        TEXT NOT NULL DEFAULT 'queued',
      failure_mode  TEXT,
      worktree_path TEXT,
      det           TEXT,
      error         TEXT,
      created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      started_at    DATETIME,
      finished_at   DATETIME
    );
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_benchmark_runs_job ON benchmark_runs(job_id);`);
  const cols = new Set(db.prepare(`PRAGMA table_info(benchmark_runs)`).all().map((c) => c.name));
  ensureColumn(db, cols, 'claimed', 'claimed TEXT');
  ensureColumn(db, cols, 'sec', 'sec TEXT');
  ensureColumn(db, cols, 'context_mode', 'context_mode TEXT');
  ensureColumn(db, cols, 'memtrace_condition', "memtrace_condition TEXT DEFAULT 'unknown'");
  ensureColumn(db, cols, 'response_format', "response_format TEXT DEFAULT 'diff'");
  ensureColumn(db, cols, 'config_index', 'config_index INTEGER');
  ensureColumn(db, cols, 'task_id', 'task_id TEXT');
  ensureColumn(db, cols, 'model_key', 'model_key TEXT');
  ensureColumn(db, cols, 'adapter_provider', 'adapter_provider TEXT');
  ensureColumn(db, cols, 'curated_roles', 'curated_roles TEXT');
  ensureColumn(db, cols, 'curated_membership', 'curated_membership INTEGER');
  ensureColumn(db, cols, 'catalog_availability', 'catalog_availability INTEGER');
  ensureColumn(db, cols, 'benchmark_support', 'benchmark_support TEXT');
  ensureColumn(db, cols, 'vision_capability', 'vision_capability TEXT');
  ensureColumn(db, cols, 'pricing_availability', 'pricing_availability TEXT');
  ensureColumn(db, cols, 'lifecycle', 'lifecycle TEXT');
  ensureColumn(db, cols, 'run_status', 'run_status TEXT');
  ensureColumn(db, cols, 'run_reason', 'run_reason TEXT');
  ensureColumn(db, cols, 'cost_status', 'cost_status TEXT');
  ensureColumn(db, cols, 'artifacts', 'artifacts TEXT');
  ensureColumn(db, cols, 'conformance', 'conformance TEXT');
  ensureColumn(db, cols, 'media_health', 'media_health TEXT');
  _tablesEnsured.add(db);
}

/** Live run states, in creation order. status: queued|running|verifying|done|failed|abandoned. */
export const RUN_STATUSES = Object.freeze(['queued', 'running', 'verifying', 'done', 'failed', 'abandoned']);

function parseJson(v, fallback) {
  if (v == null) return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
}

function rowToRun(row) {
  if (!row) return null;
  const terminal = normalizeStoredRunStatus(row);
  const det = parseJson(row.det, null);
  return {
    id: row.id,
    jobId: row.job_id,
    configLabel: row.config_label,
    provider: row.provider,
    model: row.model,
    configIndex: row.config_index,
    taskId: row.task_id,
    modelKey: row.model_key || ((row.provider && row.model) ? `${row.provider}:${row.model}` : null),
    adapterProvider: row.adapter_provider || row.provider,
    curatedRoles: parseJson(row.curated_roles, []),
    curatedMembership: row.curated_membership == null ? false : row.curated_membership === 1,
    catalogAvailability: row.catalog_availability == null ? null : row.catalog_availability === 1,
    benchmarkSupport: row.benchmark_support || 'unknown',
    visionCapability: parseJson(row.vision_capability, {
      model: 'unknown', adapter: 'unknown', requestPath: 'unknown', effective: 'unknown',
    }),
    pricingAvailability: parseJson(row.pricing_availability, {
      inputUsdPerToken: null, outputUsdPerToken: null, source: 'missing',
    }),
    lifecycle: row.lifecycle || 'current',
    sampleIndex: row.sample_index,
    status: row.status,
    runStatus: terminal.runStatus,
    runReason: terminal.runReason,
    costStatus: terminal.costStatus,
    failureMode: row.failure_mode,
    worktreePath: row.worktree_path,
    det,
    artifacts: parseJson(row.artifacts, null),
    conformance: parseJson(row.conformance, null),
    mediaHealth: parseJson(row.media_health, null),
    ...(typeof det?.effortRequestApplied === 'boolean' ? {
      effortRequestApplied: det.effortRequestApplied,
      ...(det.effortRequested ? { effortRequested: det.effortRequested } : {}),
      ...(det.effortRequestParams ? { effortRequestParams: det.effortRequestParams } : {}),
      ...(det.effortSkipReason ? { effortSkipReason: det.effortSkipReason } : {}),
    } : {}),
    claimed: parseJson(row.claimed, null),
    sec: parseJson(row.sec, null),
    contextMode: row.context_mode || null,
    memtraceCondition: row.memtrace_condition || 'unknown',
    responseFormat: row.response_format || 'diff',
    error: row.error,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function inferLegacyRunReason(row) {
  const message = String(row.error || '').toLowerCase();
  if (/cannot read images|incompatible-model|no vision/.test(message)) return 'no_vision';
  if (/no api key|unauthori[sz]ed|forbidden|http 401|http 403/.test(message)) return 'auth_error';
  if (/unsupported provider|no egress path|model.*(not found|unknown)|http 404/.test(message)) return 'unknown_model';
  if (/unsupported input|image message format/.test(message)) return 'unsupported_input';
  return row.status === 'failed' ? 'provider_error' : null;
}

function normalizeStoredRunStatus(row) {
  let runStatus = row.run_status || null;
  if (!runStatus) {
    if (row.status === 'done') runStatus = 'completed';
    else if (row.status === 'failed') runStatus = 'failed';
    else if (row.status === 'abandoned') runStatus = 'skipped';
  }
  const runReason = row.run_reason || (runStatus === 'completed' ? null : inferLegacyRunReason(row));
  let costStatus = row.cost_status || null;
  if (!costStatus && runStatus) {
    const det = parseJson(row.det, null);
    costStatus = det?.imputedUSD != null || det?.reportedCostUSD != null ? 'available' : 'unavailable';
  }
  return { runStatus, runReason, costStatus };
}

/**
 * Create the full queued fan-out for a job: one row per config × sample.
 * @param {object} db
 * @param {number} jobId
 * @param {Array<{label:string, provider:string, model:string}>} configs
 * @param {number} runsPerModel
 * @returns {number[]} inserted run row ids, in (config, sample) order
 */
export function createRunRows(db, jobId, configs, runsPerModel, { contextMode = null, memtraceCondition = 'unknown', responseFormat = 'diff', tasks = [{ id: 'task-1' }] } = {}) {
  ensureBenchmarkRunsTable(db);
  const stmt = db.prepare(`
    INSERT INTO benchmark_runs (
      job_id, config_label, provider, model, sample_index, status,
      context_mode, memtrace_condition, response_format, config_index,
      model_key, adapter_provider, curated_roles, curated_membership,
      catalog_availability, benchmark_support, vision_capability,
      pricing_availability, lifecycle, task_id
    )
    VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const ids = [];
  const insertAll = db.transaction(() => {
    for (let configIndex = 0; configIndex < configs.length; configIndex++) {
      const c = configs[configIndex];
      const label = c.label || c.model;
      for (const task of tasks) for (let s = 0; s < runsPerModel; s++) {
        const info = stmt.run(
          jobId, label, c.provider || null, c.model || null, s,
          contextMode, memtraceCondition, responseFormat, configIndex,
          c.modelKey || null, c.adapterProvider || c.provider || null,
          JSON.stringify(Array.isArray(c.curatedRoles) ? c.curatedRoles : []),
          c.curatedMembership ? 1 : 0,
          c.catalogAvailability == null ? null : (c.catalogAvailability ? 1 : 0),
          c.benchmarkSupport || 'unknown',
          JSON.stringify(c.visionCapability || {
            model: 'unknown', adapter: 'unknown', requestPath: 'unknown', effective: 'unknown',
          }),
          JSON.stringify(c.pricingAvailability || {
            inputUsdPerToken: null, outputUsdPerToken: null, source: 'missing',
          }),
          c.lifecycle || 'current', task.id,
        );
        ids.push(Number(info.lastInsertRowid));
      }
    }
  });
  insertAll();
  return ids;
}

export function markRunStarted(db, runId, owner = null) {
  ensureBenchmarkRunsTable(db);
  const ownership = owner == null ? '' : `AND EXISTS (
    SELECT 1 FROM benchmark_jobs j WHERE j.id = benchmark_runs.job_id
    AND j.status = 'running' AND j.cancel_requested = 0 AND j.execution_owner = ?)`;
  return db.prepare(`UPDATE benchmark_runs SET status = 'running', started_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status = 'queued' ${ownership}`)
    .run(runId, ...(owner == null ? [] : [owner])).changes > 0;
}

export function markRunVerifying(db, runId) {
  ensureBenchmarkRunsTable(db);
  return db.prepare(`UPDATE benchmark_runs SET status = 'verifying' WHERE id = ? AND status = 'running'`).run(runId).changes > 0;
}

/**
 * Terminal transition for a run.
 * @param {object} db
 * @param {number} runId
 * @param {{ status:string, failureMode:string, worktreePath?:string|null,
 *           det?:object|null, claimed?:object|null, sec?:object|null,
 *           error?:string|null }} patch
 */
export function markRunFinished(db, runId, {
  status, failureMode, worktreePath = null, det = null, claimed = null, sec = null,
  artifacts = null, conformance = null, mediaHealth = null,
  error = null, runStatus = null, runReason = null, costStatus = null,
  owner = null,
} = {}) {
  ensureBenchmarkRunsTable(db);
  if (!['done', 'failed', 'abandoned'].includes(status)) throw new Error('invalid terminal benchmark run status');
  const ownership = owner == null ? '' : `AND EXISTS (SELECT 1 FROM benchmark_jobs j WHERE j.id = benchmark_runs.job_id
    AND j.status = 'running' AND j.execution_owner = ?)`;
  const info = db.prepare(`
    UPDATE benchmark_runs
    SET status = ?, failure_mode = ?, worktree_path = COALESCE(?, worktree_path),
        det = ?, claimed = ?, sec = ?, error = ?, artifacts = ?, conformance = ?, media_health = ?,
        run_status = ?, run_reason = ?, cost_status = ?, finished_at = CURRENT_TIMESTAMP
    WHERE id = ? AND (status IN ('running', 'verifying') OR (status = 'queued' AND ? = 'abandoned'))
      ${ownership}
  `).run(
    status, failureMode, worktreePath,
    det == null ? null : JSON.stringify(det),
    claimed == null ? null : JSON.stringify(claimed),
    sec == null ? null : JSON.stringify(sec),
    error == null ? null : String(error).slice(0, 4000),
    JSON.stringify(artifacts), JSON.stringify(conformance), JSON.stringify(mediaHealth),
    runStatus, runReason, costStatus,
    runId, status, ...(owner == null ? [] : [owner]),
  );
  return info.changes > 0;
}

/** Replace only the verdict fields of a finished run, retaining each earlier check. */
export function recordBenchmarkRunReverification(db, runId, after, { originalFixCommit = null } = {}) {
  ensureBenchmarkRunsTable(db);
  db.transaction(() => {
    const stored = db.prepare("SELECT * FROM benchmark_runs WHERE id = ? AND status IN ('done', 'failed')").get(runId);
    if (!stored) throw new Error('Run is no longer eligible for re-verification');
    const run = rowToRun(stored);
    if (run.failureMode === 'stalled_timeout' || run.det?.verify?.timedOut) {
      throw new Error('Run timed out');
    }
    const { benchScore, verify, verifyHistory = [], ...det } = run.det || {};
    const originalOutput = run.artifacts?.find(artifact => artifact.kind === 'verification-output');
    const previous = {
      ran: false, passed: null, timedOut: false, exitCode: null,
      outputTail: originalOutput?.lines ?? [],
      error: originalOutput?.error ?? null,
      fixCommit: originalFixCommit,
      reverifiedAt: null,
      reason: null,
      ...(benchScore ? { benchScore } : {}),
      ...verify,
      status: run.status,
      failureMode: run.failureMode,
    };
    const failureMode = after.timedOut ? 'stalled_timeout'
      : after.passed ? 'clean_completion' : 'verification_failed';
    const status = runStatusForFailureMode(failureMode);
    const runStatus = status === 'done' ? 'completed' : 'failed';
    const error = after.timedOut ? 'The re-verification command timed out.'
      : after.passed ? null : 'The re-verification command failed.';
    const nextDet = {
      ...det, verify: after, verifyHistory: [...verifyHistory, previous],
      ...(after.benchScore ? { benchScore: after.benchScore } : {}),
    };
    db.prepare(`UPDATE benchmark_runs SET status = ?, failure_mode = ?, det = ?,
      error = ?, run_status = ?, run_reason = ? WHERE id = ?`)
      .run(status, failureMode, JSON.stringify(nextDet), error, runStatus, error ? failureMode : null, runId);
  }).immediate();
}

/**
 * #4447 — persist the post-run Memtrace structural block onto a run's det JSON.
 * `memtrace` is either { blastRadius, dups, structuralBasis } or null (analysis
 * unavailable/timed out/unsupported — never estimated). When the run has no det
 * block at all (e.g. abandoned before egress) and memtrace is null, the row is
 * left untouched: det stays null, which downstream already treats as no-data.
 */
export function setRunDetMemtrace(db, runId, memtrace) {
  ensureBenchmarkRunsTable(db);
  const row = db.prepare(`SELECT det FROM benchmark_runs WHERE id = ?`).get(runId);
  if (!row) return { updated: false };
  const det = parseJson(row.det, null);
  if (det == null && memtrace == null) return { updated: false };
  const next = { ...(det || {}), memtrace: memtrace == null ? null : memtrace };
  db.prepare(`UPDATE benchmark_runs SET det = ? WHERE id = ?`).run(JSON.stringify(next), runId);
  return { updated: true };
}

/**
 * Sweep fidelity layer — persist the post-run det.sweep block (see
 * benchmark-sweep.js). Unlike memtrace, a failed measurement is still an
 * object ({ fidelity: null, reason }) so the UI can say why a build was not
 * scored; a run with no det block is only created when there is data.
 */
export function setRunDetSweep(db, runId, sweep) {
  ensureBenchmarkRunsTable(db);
  const row = db.prepare(`SELECT det FROM benchmark_runs WHERE id = ?`).get(runId);
  if (!row) return { updated: false };
  const det = parseJson(row.det, null);
  if (det == null && sweep == null) return { updated: false };
  const next = { ...(det || {}), sweep: sweep == null ? null : sweep };
  db.prepare(`UPDATE benchmark_runs SET det = ? WHERE id = ?`).run(JSON.stringify(next), runId);
  return { updated: true };
}

/** All runs for a job, ordered by config then sample — the run monitor feed. */
export function listJobRuns(db, jobId) {
  ensureBenchmarkRunsTable(db);
  return db.prepare(`
    SELECT * FROM benchmark_runs WHERE job_id = ? ORDER BY config_label, sample_index
  `).all(jobId).map(rowToRun);
}

export function summarizeBenchmarkRuns(runs = []) {
  const counts = { requested: runs.length, attempted: 0, completed: 0, skipped: 0, failed: 0 };
  for (const run of runs) {
    if (run.runStatus === 'completed') {
      counts.attempted++;
      counts.completed++;
    } else if (run.runStatus === 'failed') {
      counts.attempted++;
      counts.failed++;
    } else if (run.runStatus === 'skipped') {
      counts.skipped++;
    }
  }
  return counts;
}

function tableHasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  } catch {
    return false;
  }
}

function toMs(value) {
  if (value == null || value === '') return null;
  if (Number.isFinite(Number(value))) return Number(value);
  const text = String(value).trim();
  const parsed = Date.parse(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(text) ? `${text.replace(' ', 'T')}Z` : text);
  return Number.isFinite(parsed) ? parsed : null;
}

export function listBenchmarkProxyUsage(db, { runId, model, startedAt, finishedAt } = {}) {
  if (!tableHasColumn(db, 'api_usage', 'id')) return [];
  const hasRunId = tableHasColumn(db, 'api_usage', 'benchmark_run_id');
  const rows = [];
  if (hasRunId && runId != null) {
    rows.push(...db.prepare(`
      SELECT ts, model, prompt_tokens, completion_tokens, cost_usd, benchmark_run_id
      FROM api_usage
      WHERE call_type = 'capture_proxy' AND benchmark_run_id = ?
      ORDER BY ts ASC
    `).all(String(runId)));
    if (rows.length) return rows;
  }

  const start = toMs(startedAt);
  const end = toMs(finishedAt);
  if (start == null || end == null || !model) return [];
  const paddedStart = Math.max(0, start - 1000);
  const paddedEnd = end + 1000;
  const runIdClause = hasRunId ? 'AND (benchmark_run_id IS NULL OR benchmark_run_id = \'\')' : '';
  return db.prepare(`
    SELECT ts, model, prompt_tokens, completion_tokens, cost_usd${hasRunId ? ', benchmark_run_id' : ''}
    FROM api_usage
    WHERE call_type = 'capture_proxy'
      AND model = ?
      AND ts >= ?
      AND ts <= ?
      ${runIdClause}
    ORDER BY ts ASC
  `).all(String(model), paddedStart, paddedEnd);
}

/** Abandon every still-queued run for a job (cancel / cap stop). */
export function abandonQueuedRuns(db, jobId, reason) {
  ensureBenchmarkRunsTable(db);
  const info = db.prepare(`
    UPDATE benchmark_runs
    SET status = 'abandoned', failure_mode = 'abandoned', error = ?,
        run_status = 'skipped', run_reason = COALESCE(run_reason, 'provider_error'),
        cost_status = COALESCE(cost_status, 'unavailable'), finished_at = CURRENT_TIMESTAMP
    WHERE job_id = ? AND status = 'queued'
  `).run(reason ? String(reason).slice(0, 400) : null, jobId);
  return { abandoned: info.changes };
}

/** A job that failed has no authority to keep outstanding units active. */
export function abandonUnfinishedRuns(db, jobId, owner, reason) {
  ensureBenchmarkRunsTable(db);
  return db.prepare(`UPDATE benchmark_runs SET status = 'abandoned', failure_mode = 'abandoned',
    error = ?, run_status = 'skipped', finished_at = CURRENT_TIMESTAMP
    WHERE job_id = ? AND status IN ('queued', 'running', 'verifying')
    AND EXISTS (SELECT 1 FROM benchmark_jobs WHERE id = ? AND execution_owner = ?
      AND status IN ('failed', 'cancelled'))`).run(reason, jobId, jobId, owner).changes;
}
