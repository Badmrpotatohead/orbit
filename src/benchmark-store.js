import { getBenchmarkDataset } from './benchmark-dataset-store.js';
import { normalizeMediaRubric } from './benchmark-media-rubric.js';
import { normalizeReplay } from './benchmark-replay.js';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
// ============================================================================
// Benchmark Mode Phase 1 — benchmark_jobs store (#3862)
// ----------------------------------------------------------------------------
// CRUD over the benchmark_jobs table created in S1 (#3837). S1 did not include
// columns for the job config or captured run records, so this module adds them
// ADDITIVELY at runtime (ALTER TABLE ADD COLUMN, guarded + idempotent) — never
// dropping or altering existing columns. queue.js / initQueue() is left
// untouched to avoid collision churn on that file.
// ============================================================================

import {
  BENCHMARK_JOB_TYPE,
  isWarmContextLoad,
  normalizeBenchmarkRubric, normalizeBenchmarkMedia, MEDIA_MAX_PARALLEL, validateMediaBenchmarkAxes,
  resolveBenchmarkResponseFormat,
  resolveBenchmarkType,
} from './benchmark-schema.js';
import { resolveBenchmarkConfigs } from './benchmark-model-resolver.js';
import { normalizeSweepFidelityConfig } from './benchmark-sweep-fidelity.js';

const _columnsEnsured = new WeakSet();

/** Additive, idempotent: add config + runs columns if missing. */
export function ensureBenchmarkRunColumns(db) {
  if (_columnsEnsured.has(db)) return;
  const cols = new Set(db.prepare(`PRAGMA table_info(benchmark_jobs)`).all().map((c) => c.name));
  db.exec(`CREATE TABLE IF NOT EXISTS benchmark_suites (
    id INTEGER PRIMARY KEY, request_key TEXT NOT NULL UNIQUE, request TEXT NOT NULL,
    status TEXT NOT NULL, state TEXT NOT NULL)`);
  const additive = [
    ['suite_id', 'suite_id INTEGER REFERENCES benchmark_suites(id)'],
    ['config', 'config TEXT'],
    ['runs', 'runs TEXT'],
    // #4429 run-engine columns — builder-shaped job fields. All nullable so
    // legacy Phase-1 rows stay valid. configs is the JSON model-config array;
    // config (above) remains the legacy whole-config blob.
    ['mode', "mode TEXT DEFAULT 'api'"],
    ['prompt', 'prompt TEXT'],
    ['verification_cmd', 'verification_cmd TEXT'],
    ['configs', 'configs TEXT'],
    ['runs_per_model', 'runs_per_model INTEGER'],
    ['exec_mode', 'exec_mode TEXT'],
    ['cap_usd', 'cap_usd REAL'],
    ['cancel_requested', 'cancel_requested INTEGER DEFAULT 0'],
    ['goals', 'goals TEXT'],
    ['context_mode', "context_mode TEXT DEFAULT 'workspace'"],
    ['memtrace_condition', "memtrace_condition TEXT DEFAULT 'unknown'"],
    ['response_format', "response_format TEXT DEFAULT 'diff'"],
    ['benchmark_type', "benchmark_type TEXT DEFAULT 'code'"],
    ['rubric', 'rubric TEXT'],
    // #4724 — Apply Winner audit trail (actor/when/runId/outcome per apply).
    ['apply_events', 'apply_events TEXT'],
    ['execution_owner', 'execution_owner TEXT'],
    ['request_key', 'request_key TEXT'],
    ['request_payload', 'request_payload TEXT'],
    ['request_ready', 'request_ready INTEGER NOT NULL DEFAULT 1'],
  ];
  for (const [name, ddl] of additive) {
    if (!cols.has(name)) {
      try { db.exec(`ALTER TABLE benchmark_jobs ADD COLUMN ${ddl}`); }
      catch (err) { console.warn(`[benchmark] add column ${name} skipped:`, err.message); }
    }
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_benchmark_request_identity
    ON benchmark_jobs(project, request_key) WHERE request_key IS NOT NULL`);
  _columnsEnsured.add(db);
}

function parseJson(v, fallback) {
  if (v == null) return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
}

const AGENTIC_RUNNER_BY_AGENT = Object.freeze({
  'claude-code': 'claude',
  claude: 'claude',
  'codex-cli': 'codex',
  codex: 'codex',
  opencode: 'opencode',
  grok: 'grok',
  agy: 'agy',
});

const AGENTIC_TIER_VALUES = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

function normalizeText(value) {
  return String(value ?? '').trim();
}

function validateBenchmarkConfigRows(mode, configs, { allowInternalStub = false } = {}) {
  if (!Array.isArray(configs) || !configs.length) {
    throw new Error('createBenchmarkJobV2: configs array is required');
  }
  if (mode === 'api') {
    for (let i = 0; i < configs.length; i++) {
      const c = configs[i];
      if (!c || !normalizeText(c.provider) || !normalizeText(c.model)) {
        throw new Error(`createBenchmarkJobV2: config ${i + 1} needs provider and model for api mode`);
      }
    }
    return;
  }
  if (mode !== 'agentic') {
    throw new Error(`createBenchmarkJobV2: mode '${mode}' is not supported`);
  }
  for (let i = 0; i < configs.length; i++) {
    const c = configs[i] || {};
    const agent = normalizeText(c.agent || c.runner || c.provider).toLowerCase();
    const model = normalizeText(c.model);
    const tier = normalizeText(c.tier || c.effort).toLowerCase();
    if (!agent) throw new Error(`createBenchmarkJobV2: agentic config ${i + 1} needs an agent`);
    if (!model) throw new Error(`createBenchmarkJobV2: agentic config ${i + 1} needs a model`);
    if (!tier || tier === '—' || tier === '-') throw new Error(`createBenchmarkJobV2: agentic config ${i + 1} needs a tier`);
    if (!AGENTIC_TIER_VALUES.has(tier)) {
      throw new Error(`createBenchmarkJobV2: agentic config ${i + 1} has unsupported tier '${tier}'`);
    }
    if (agent === 'stub') {
      if (!allowInternalStub) throw new Error('createBenchmarkJobV2: agentic config uses unsupported agent \'stub\'');
      continue;
    }
    if (!Object.hasOwn(AGENTIC_RUNNER_BY_AGENT, agent)) {
      throw new Error(`createBenchmarkJobV2: agentic config ${i + 1} uses unsupported agent '${agent}'`);
    }
  }
}

function normalizeOptionalText(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

function agenticParallelism(mode, input) {
  if (mode !== 'agentic') return {};
  const raw = input.maxParallel === undefined ? input.agentic_max_parallel : input.maxParallel;
  if (raw === undefined || raw === null || raw === '') return {};
  const value = coerceWholeNumber(raw);
  if (!Number.isInteger(value) || value < 1 || value > 16) {
    throw new Error(`maxParallel must be a whole number from 1 to 16 (got ${JSON.stringify(raw)})`);
  }
  return { agentic_max_parallel: value };
}

function agenticTimeout(mode, input) {
  if (mode !== 'agentic') return {};
  const raw = input.agenticTimeoutMinutes === undefined ? input.agentic_timeout_ms : input.agenticTimeoutMinutes;
  if (raw === undefined || raw === null || raw === '') return {};
  const value = coerceWholeNumber(raw);
  if (!Number.isInteger(value) || value < 1 || value > 60) {
    throw new Error(`agenticTimeoutMinutes must be a whole number from 1 to 60 (got ${JSON.stringify(raw)})`);
  }
  return { agentic_timeout_ms: value * 60_000 };
}

/** #8670 — MCP clients may send numbers as strings ("4"). Accept plain digits only. */
export function coerceWholeNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^\s*\d+\s*$/.test(value)) return Number(value.trim());
  return value;
}

/** #8670 — preflight choices for agentic jobs: { runPassingRows } (skip is internal only). */
function agenticPreflightOptions(mode, input) {
  if (mode !== 'agentic') return {};
  const runPassingRows = input.runPassingRows === true || input.run_passing_rows === true
    || input.preflight?.runPassingRows === true;
  return runPassingRows ? { preflight: { runPassingRows: true } } : {};
}

/** #8670 — the agentic rows a preflight would check, normalized exactly as a job stores them. */
export function normalizeAgenticPreflightConfigs(configs, { allowInternalStub = false } = {}) {
  validateBenchmarkConfigRows('agentic', configs, { allowInternalStub });
  return normalizeBenchmarkConfigRows('agentic', configs, { allowInternalStub });
}

function normalizeMaxTokens(value, label = 'maxTokens') {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > 1_000_000) {
    throw new Error(`createBenchmarkJobV2: ${label} must be an integer from 1 to 1000000`);
  }
  return number;
}

function normalizeOutputSchema(value, label = 'outputSchema') {
  if (value == null || value === '') return null;
  let schema = value;
  if (typeof schema === 'string') {
    try { schema = JSON.parse(schema); }
    catch { throw new Error(`createBenchmarkJobV2: ${label} must be valid JSON`); }
  }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error(`createBenchmarkJobV2: ${label} must be a JSON object`);
  }
  return schema;
}

function normalizeBenchmarkConfigRows(mode, configs, { authMode, contextLoad, systemPrompt = null, maxTokens = null, outputSchema = null, allowInternalStub = false } = {}) {
  if (mode === 'agentic') {
    return configs.map((c) => {
      const agent = normalizeText(c.agent || c.runner || c.provider).toLowerCase();
      const tier = normalizeText(c.tier || c.effort).toLowerCase();
      const row = {
        label: c.label || `${agent} ${c.model}`,
        provider: agent,
        agent,
        runner: agent === 'stub' ? 'stub' : AGENTIC_RUNNER_BY_AGENT[agent],
        model: c.model,
        tier,
        effort: tier === 'none' ? undefined : tier,
        authMode: 'sub',
        contextLoad: c.contextLoad ?? c.context_load ?? contextLoad,
        ...(normalizeOptionalText(c.systemPrompt ?? c.system_prompt ?? systemPrompt) ? { systemPrompt: normalizeOptionalText(c.systemPrompt ?? c.system_prompt ?? systemPrompt) } : {}),
        ...(normalizeMaxTokens(c.maxTokens ?? c.max_tokens ?? maxTokens, `config ${agent || 'agentic'} maxTokens`) != null ? { maxTokens: normalizeMaxTokens(c.maxTokens ?? c.max_tokens ?? maxTokens, `config ${agent || 'agentic'} maxTokens`) } : {}),
        ...(normalizeOutputSchema(c.outputSchema ?? c.output_schema ?? c.structuredOutputSchema ?? c.structured_output_schema ?? outputSchema, `config ${agent || 'agentic'} outputSchema`) ? { outputSchema: normalizeOutputSchema(c.outputSchema ?? c.output_schema ?? c.structuredOutputSchema ?? c.structured_output_schema ?? outputSchema, `config ${agent || 'agentic'} outputSchema`) } : {}),
      };
      if (agent === 'stub' && allowInternalStub) {
        row.command = c.command;
        row.agentArgs = c.agentArgs;
        row.agentEnv = c.agentEnv;
      }
      return row;
    });
  }
  return configs.map((c) => ({
    ...c,
    label: c.label || c.model,
    provider: c.provider,
    model: c.model,
    effort: c.effort,
    authMode: c.authMode ?? c.auth_mode ?? authMode,
    contextLoad: c.contextLoad ?? c.context_load ?? contextLoad,
    expectedProxied: !!(c.expectedProxied ?? c.expected_proxied ?? c.captureProxy ?? c.capture_proxy ?? c.proxied ?? c.useCaptureProxy ?? c.use_capture_proxy),
    baseUrl: c.baseUrl ?? c.base_url,
    ...(normalizeOptionalText(c.systemPrompt ?? c.system_prompt ?? systemPrompt) ? { systemPrompt: normalizeOptionalText(c.systemPrompt ?? c.system_prompt ?? systemPrompt) } : {}),
    ...(normalizeMaxTokens(c.maxTokens ?? c.max_tokens ?? maxTokens, `config ${c.model || 'API'} maxTokens`) != null ? { maxTokens: normalizeMaxTokens(c.maxTokens ?? c.max_tokens ?? maxTokens, `config ${c.model || 'API'} maxTokens`) } : {}),
    ...(normalizeOutputSchema(c.outputSchema ?? c.output_schema ?? c.structuredOutputSchema ?? c.structured_output_schema ?? outputSchema, `config ${c.model || 'API'} outputSchema`) ? { outputSchema: normalizeOutputSchema(c.outputSchema ?? c.output_schema ?? c.structuredOutputSchema ?? c.structured_output_schema ?? outputSchema, `config ${c.model || 'API'} outputSchema`) } : {}),
  }));
}

export function normalizeBenchmarkContextMode(value) {
  const mode = String(value || 'workspace').trim().toLowerCase();
  return mode === 'clean' ? 'clean' : 'workspace';
}

export function normalizeBenchmarkMemtraceCondition(value, fallback = 'unknown') {
  const condition = String(value ?? fallback ?? 'unknown').trim().toLowerCase();
  if (condition === 'on' || condition === 'off') return condition;
  return 'unknown';
}

function rowToJob(row) {
  if (!row) return null;
  const config = parseJson(row.config, null);
  const isAgentic = row.mode === 'agentic' || config?.mode === 'agentic';
  const type = row.benchmark_type ?? config?.type ?? 'code';
  return {
    id: row.id,
    ...(row.suite_id != null ? { suiteId: row.suite_id } : {}),
    project: row.project,
    jobType: row.job_type,
    status: row.status,
    model: row.model,
    dataset: row.dataset,
    worktreePath: row.worktree_path,
    config,
    runs: parseJson(row.runs, null),
    results: parseJson(row.results, null),
    promptId: row.prompt_id,
    error: row.error,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    // #4429 run-engine fields (null on legacy rows)
    mode: row.mode ?? null,
    prompt: row.prompt ?? null,
    verificationCmd: row.verification_cmd ?? null,
    configs: parseJson(row.configs, null),
    runsPerModel: row.runs_per_model ?? null,
    execMode: row.exec_mode ?? null,
    capUsd: row.cap_usd ?? null,
    cancelRequested: !!row.cancel_requested,
    executionOwner: parseJson(row.execution_owner, null),
    goals: parseJson(row.goals, null),
    type,
    rubric: parseJson(row.rubric, config?.rubric ?? []),
    contextMode: isAgentic ? normalizeBenchmarkContextMode(row.context_mode) : null,
    memtraceCondition: isAgentic ? normalizeBenchmarkMemtraceCondition(row.memtrace_condition, 'unknown') : null,
    responseFormat: type !== 'code' ? 'raw' : (row.response_format ?? config?.responseFormat ?? 'diff'),
    ...(config?.secondEvaluatorEnabled === true ? { secondEvaluatorEnabled: true } : {}),
    sweepFidelity: config?.sweepFidelity?.enabled === true ? config.sweepFidelity : null,
    applyEvents: parseJson(row.apply_events, null),
  };
}

/**
 * Create a benchmark job row.
 * @param {object} db  better-sqlite3 handle (from queue.getDb())
 * @param {{ project:string, config:object, dataset?:string, promptId?:number }} input
 * @returns {{ id:number }}
 */
export function createBenchmarkJob(db, { project, config, dataset, promptId } = {}) {
  ensureBenchmarkRunColumns(db);
  if (!project) throw new Error('createBenchmarkJob: project is required');
  if (!config || typeof config !== 'object') throw new Error('createBenchmarkJob: config object is required');
  config = { ...config, ...agenticParallelism(config.mode, config), ...agenticTimeout(config.mode, config) };
  const type = resolveBenchmarkType(config.type ?? config.benchmarkType ?? config.benchmark_type, {
    provided: Object.hasOwn(config, 'type') || Object.hasOwn(config, 'benchmarkType') || Object.hasOwn(config, 'benchmark_type'),
  });
  if (type === 'dataset') {
    if ((config.mode || 'api') !== 'api') throw new Error('dataset benchmarks require api mode');
    if (config.attachments?.length) throw new Error('dataset images must be imported with the dataset');
    if ((config.contextLoad || config.context_load || 'cold') !== 'cold' || config.configs?.some(c => (c.contextLoad || c.context_load || 'cold') !== 'cold')) throw new Error('dataset benchmarks require cold context');
    const count = Number(config.runs_per_model ?? config.runsPerModel ?? 1);
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('dataset runs_per_model must be a positive integer');
    const saved = getBenchmarkDataset(config.datasetId);
    config = { ...config, tasks: saved.cases.map(c => ({ ...c, caseId: c.id, id: JSON.stringify([c.task, c.id]) })) };
  }
  const responseFormat = type !== 'code' ? 'raw' : resolveBenchmarkResponseFormat(config.responseFormat ?? config.response_format, {
    provided: Object.hasOwn(config, 'responseFormat') || Object.hasOwn(config, 'response_format'),
  });
  const rubric = type === 'media' ? normalizeMediaRubric(config.rubric, { mediaKind: config.media?.mediaKind || config.mediaKind }) : type !== 'code'
    ? normalizeBenchmarkRubric(config.rubric, { provided: Object.hasOwn(config, 'rubric') })
    : [];
  if (type === 'media' && (config.mode || 'api') !== 'api') throw new Error('media benchmarks require api mode');
  if (type === 'media') validateMediaBenchmarkAxes(config);
  const storedConfig = {
    ...config,
    ...(type === 'media' ? { media: normalizeBenchmarkMedia({ ...(config.media || config), prompt: config.prompt || config.media?.prompt }), maxParallel: MEDIA_MAX_PARALLEL } : {}),
    type,
    responseFormat,
    rubric,
    ...(config.secondEvaluatorEnabled === true || config.second_evaluator_enabled === true ? { secondEvaluatorEnabled: true } : {}),
    ...(type !== 'code' ? { goals: null, verification: null } : {}),
  };
  const ds = dataset || config.dataset || config.name || 'adhoc';
  const info = db.prepare(`
    INSERT INTO benchmark_jobs (project, job_type, status, dataset, config, prompt_id, response_format, benchmark_type, rubric)
    VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?)
  `).run(project, BENCHMARK_JOB_TYPE, ds, JSON.stringify(storedConfig), promptId ?? null, responseFormat, type, JSON.stringify(rubric));
  return { id: Number(info.lastInsertRowid) };
}

export function getBenchmarkJob(db, id) {
  ensureBenchmarkRunColumns(db);
  return rowToJob(db.prepare(`SELECT * FROM benchmark_jobs WHERE id = ?`).get(id));
}

export function listBenchmarkJobs(db, { project, limit = 50 } = {}) {
  ensureBenchmarkRunColumns(db);
  const rows = project
    ? db.prepare(`SELECT * FROM benchmark_jobs WHERE project = ? ORDER BY id DESC LIMIT ?`).all(project, limit)
    : db.prepare(`SELECT * FROM benchmark_jobs ORDER BY id DESC LIMIT ?`).all(limit);
  return rows.map(rowToJob);
}

export function claimBenchmarkJob(db, id) {
  ensureBenchmarkRunColumns(db);
  const owner = JSON.stringify({ token: randomUUID(), pid: process.pid, host: hostname() });
  const info = db.prepare(`UPDATE benchmark_jobs SET status = 'running', execution_owner = ?,
    started_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending' AND cancel_requested = 0 AND request_ready = 1`)
    .run(owner, id);
  return info.changes ? owner : null;
}

// Kept for callers using the old store API; starting is now conditional.
export const markJobStarted = claimBenchmarkJob;

export function ownsBenchmarkExecution(db, id, owner) {
  ensureBenchmarkRunColumns(db);
  return !!owner && !!db.prepare(`SELECT 1 FROM benchmark_jobs
    WHERE id = ? AND status = 'running' AND execution_owner = ?`).get(id, owner);
}

/** Look up (without a callback), or serialize keyed insertion before asynchronous preparation. */
export function createBenchmarkRequest(db, project, key, payload, create) {
  ensureBenchmarkRunColumns(db);
  if (key == null) return create ? { ...create(), replayed: false } : null;
  if (typeof key !== 'string' || !key.trim()) throw Object.assign(new Error('idempotencyKey must be a nonempty string'), { statusCode: 400 });
  const canonical = (value) => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).sort().map(name => [name, canonical(value[name])])) : value;
  const identity = JSON.stringify(canonical(payload));
  return db.transaction(() => {
    const existing = db.prepare('SELECT id, request_payload FROM benchmark_jobs WHERE project = ? AND request_key = ?').get(project, key);
    if (existing) {
      if (existing.request_payload !== identity) throw Object.assign(new Error('idempotencyKey payload conflict'), { statusCode: 409 });
      return { id: existing.id, replayed: true };
    }
    if (!create) return null;
    const result = create();
    db.prepare('UPDATE benchmark_jobs SET request_key = ?, request_payload = ? WHERE id = ?').run(key, identity, result.id);
    return { ...result, replayed: false };
  }).immediate();
}

/** Reserve preparation before yielding; /run cannot launch incomplete uploads/goals. */
export function prepareBenchmarkRequest(db, id) {
  ensureBenchmarkRunColumns(db);
  const owner = JSON.stringify({ token: randomUUID(), pid: process.pid, host: hostname() });
  db.prepare("UPDATE benchmark_jobs SET request_ready = 0, execution_owner = ? WHERE id = ? AND status = 'pending'").run(owner, id);
}

export function finishBenchmarkRequest(db, id, goals) {
  ensureBenchmarkRunColumns(db);
  const job = getBenchmarkJob(db, id);
  const config = { ...job.config, goals };
  return db.prepare(`UPDATE benchmark_jobs SET request_ready = 1, config = ?, goals = ?
    WHERE id = ? AND status = 'pending' AND request_ready = 0`)
    .run(JSON.stringify(config), goals == null ? null : JSON.stringify(goals), id).changes > 0;
}

export function markJobFailed(db, id, error, owner = null) {
  ensureBenchmarkRunColumns(db);
  return db.prepare(`UPDATE benchmark_jobs SET status = CASE WHEN cancel_requested = 1 THEN 'cancelled' ELSE 'failed' END,
    error = ?, completed_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('pending', 'running')
    AND (? IS NULL OR execution_owner = ?)`)
    .run(String(error || 'unknown error').slice(0, 4000), id, owner, owner).changes > 0;
}

/** Persist the raw per-run records (immutable run data). */
export function saveJobRuns(db, id, runs, owner = null) {
  ensureBenchmarkRunColumns(db);
  return db.prepare(`UPDATE benchmark_jobs SET runs = ? WHERE id = ? AND status = 'running'
    AND (? IS NULL OR execution_owner = ?)`).run(JSON.stringify(runs), id, owner, owner).changes > 0;
}

/**
 * Create a benchmark job from the builder's config shape (#4429).
 * Persists explicit columns AND a synthesized legacy config blob so the
 * Phase-1 normalizeConfig() path drives execution unchanged.
 * @param {object} db
 * @param {{ project:string, prompt:string, verification_cmd?:string|null,
 *           configs:Array<{label?,provider,model,effort?,authMode?,contextLoad?}>, runs_per_model?:number,
 *           exec_mode?:string, cap_usd?:number|null, mode?:string, contextMode?:string, memtraceCondition?:string,
 *           goals?:string[]|null, promptId?:number, authMode?:string, contextLoad?:string }} input
 * @returns {{ id:number }}
 */
export function createBenchmarkJobV2(db, input = {}) {
  ensureBenchmarkRunColumns(db);
  const replay = normalizeReplay(input);
  const {
    project, verification_cmd = null, configs,
    runs_per_model = 1, exec_mode = 'background', cap_usd = null, goals = null,
    mode = 'api', promptId = null, authMode = null, contextLoad = 'cold',
    systemPrompt = null, maxTokens = null, outputSchema = null,
  } = input;
  const normalizedMode = String(mode || 'api').trim().toLowerCase();
  const datasetJob = (input.type ?? input.benchmarkType ?? input.benchmark_type) === 'dataset';
  const savedDataset = datasetJob ? getBenchmarkDataset(input.datasetId) : null;
  const prompt = input.prompt || (savedDataset ? savedDataset.name : '');
  if (datasetJob && normalizedMode !== 'api') throw new Error('dataset benchmarks require api mode');
  if (datasetJob && input.attachments?.length) throw new Error('dataset images must be imported with the dataset');
  if (datasetJob && !Number.isSafeInteger(Number(runs_per_model))) throw new Error('dataset runs_per_model must be a positive integer');
  if (datasetJob && Number(runs_per_model) < 1) throw new Error('dataset runs_per_model must be positive');
  const type = resolveBenchmarkType(input.type ?? input.benchmarkType ?? input.benchmark_type, {
    provided: Object.hasOwn(input, 'type') || Object.hasOwn(input, 'benchmarkType') || Object.hasOwn(input, 'benchmark_type'),
  });
  if (replay && (normalizedMode !== 'agentic' || type !== 'code')) throw new TypeError('Replay requires agentic code mode');
  const responseFormat = type !== 'code' ? 'raw' : resolveBenchmarkResponseFormat(input.responseFormat ?? input.response_format, {
    provided: Object.hasOwn(input, 'responseFormat') || Object.hasOwn(input, 'response_format'),
  });
  const rubric = type === 'media' ? normalizeMediaRubric(input.rubric, { mediaKind: input.media?.mediaKind || input.mediaKind }) : type !== 'code'
    ? normalizeBenchmarkRubric(input.rubric, { provided: Object.hasOwn(input, 'rubric') })
    : [];
  if (type === 'media') validateMediaBenchmarkAxes(input);
  if (type === 'media' && normalizedMode !== 'api') {
    throw new Error(`createBenchmarkJobV2: type '${type}' is only supported in api mode`);
  }
  if (normalizedMode === 'agentic' && type === 'code' && responseFormat === 'raw') {
    throw new Error("createBenchmarkJobV2: responseFormat 'raw' is only supported in api mode");
  }
  const contextMode = normalizedMode === 'agentic'
    ? (type === 'prose' ? 'clean' : normalizeBenchmarkContextMode(input.contextMode ?? input.context_mode))
    : 'workspace';
  const memtraceCondition = normalizedMode === 'agentic'
    ? (type === 'prose' ? 'off' : normalizeBenchmarkMemtraceCondition(input.memtraceCondition ?? input.memtrace_condition, 'on'))
    : 'unknown';
  const effectiveAuthMode = normalizedMode === 'agentic' ? 'sub' : (authMode ?? 'api');
  // Sweep fidelity checks the build a code run leaves in its worktree; raw
  // responses never keep one, and prose/media have no UI build to check.
  const sweepFidelity = normalizeSweepFidelityConfig(input.sweepFidelity ?? input.sweep_fidelity ?? null);
  if (sweepFidelity && type !== 'code') {
    throw new Error(`createBenchmarkJobV2: sweepFidelity is only supported for code benchmarks`);
  }
  if (sweepFidelity && responseFormat === 'raw') {
    throw new Error("createBenchmarkJobV2: sweepFidelity is not supported with responseFormat 'raw' (no build is kept to check)");
  }
  if (!project) throw new Error('createBenchmarkJobV2: project is required');
  if (!prompt || !String(prompt).trim()) throw new Error('createBenchmarkJobV2: prompt is required');
  validateBenchmarkConfigRows(normalizedMode, configs, { allowInternalStub: input.__internalAgenticTestPath === true });
  // Warm loads are real preloads (benchmark-warm-context.js), built only by the
  // API-mode executor. Anywhere else a warm label would be a cold run misnamed.
  const requestedLoads = [contextLoad, ...(Array.isArray(configs) ? configs.map((row) => row?.contextLoad ?? row?.context_load) : [])]
    .filter((load) => load != null);
  for (const load of requestedLoads) {
    const normalizedLoad = String(load).trim().toLowerCase();
    if (normalizedLoad !== 'cold' && !isWarmContextLoad(normalizedLoad)) {
      throw new Error(`createBenchmarkJobV2: unknown context load '${load}' (cold, 50k, 200k, 500k)`);
    }
    if (isWarmContextLoad(normalizedLoad) && (normalizedMode !== 'api' || ['media', 'dataset'].includes(type))) {
      throw new Error('createBenchmarkJobV2: warm context loads are supported only for API-mode code and prose benchmarks');
    }
  }

  const runsPerModel = Math.max(1, Number(runs_per_model) || 1);
  const capUsd = cap_usd == null ? null : Math.max(0, Number(cap_usd) || 0);
  const normalizedConfigs = normalizeBenchmarkConfigRows(normalizedMode, configs, {
    authMode: effectiveAuthMode,
    contextLoad,
    systemPrompt: normalizeOptionalText(systemPrompt ?? input.system_prompt),
    maxTokens: normalizeMaxTokens(maxTokens ?? input.max_tokens, 'maxTokens'),
    outputSchema: normalizeOutputSchema(outputSchema ?? input.output_schema ?? input.structuredOutputSchema ?? input.structured_output_schema, 'outputSchema'),
    allowInternalStub: input.__internalAgenticTestPath === true,
  });
  const resolvedConfigs = normalizedMode === 'api'
    ? resolveBenchmarkConfigs(normalizedConfigs, input.catalogConfig || {})
    : normalizedConfigs;
  // Legacy config blob so runBenchmarkJob/normalizeConfig work unchanged.
  // verify timeout: spec 10 minutes when a verification command is present.
  const config = {
    mode: normalizedMode,
    ...agenticParallelism(normalizedMode, input),
    ...agenticTimeout(normalizedMode, input),
    ...agenticPreflightOptions(normalizedMode, input),
    ...(replay || {}),
    ...(type === 'media' ? { media: normalizeBenchmarkMedia({ ...(input.media || input), prompt }), maxParallel: MEDIA_MAX_PARALLEL } : {}),
    type,
    ...(savedDataset ? { datasetId: savedDataset.id, tasks: savedDataset.cases.map(c => ({ ...c, caseId: c.id, id: JSON.stringify([c.task, c.id]) })) } : {}),
    execution_mode: exec_mode,
    authMode: effectiveAuthMode,
    contextLoad,
    contextMode: replay ? 'clean' : contextMode,
    memtraceCondition: replay ? 'off' : memtraceCondition,
    responseFormat,
    configs: resolvedConfigs,
    prompt,
    ...(normalizeOptionalText(systemPrompt ?? input.system_prompt) ? { systemPrompt: normalizeOptionalText(systemPrompt ?? input.system_prompt) } : {}),
    ...(normalizeMaxTokens(maxTokens ?? input.max_tokens, 'maxTokens') != null ? { maxTokens: normalizeMaxTokens(maxTokens ?? input.max_tokens, 'maxTokens') } : {}),
    ...(normalizeOutputSchema(outputSchema ?? input.output_schema ?? input.structuredOutputSchema ?? input.structured_output_schema, 'outputSchema') ? { outputSchema: normalizeOutputSchema(outputSchema ?? input.output_schema ?? input.structuredOutputSchema ?? input.structured_output_schema, 'outputSchema') } : {}),
    verification: type !== 'code' ? null : (replay?.verify_command || verification_cmd || null),
    runs_per_model: runsPerModel,
    cap_usd: capUsd,
    goals: type !== 'code' ? null : goals,
    rubric,
    ...(input.secondEvaluatorEnabled === true || input.second_evaluator_enabled === true ? { secondEvaluatorEnabled: true } : {}),
    ...(sweepFidelity ? { sweepFidelity } : {}),
    verify_timeout_ms: 600_000,
  };
  const info = db.prepare(`
    INSERT INTO benchmark_jobs (project, job_type, status, dataset, config,
      mode, prompt, verification_cmd, configs, runs_per_model, exec_mode, cap_usd, goals, prompt_id, context_mode, memtrace_condition, response_format, benchmark_type, rubric)
    VALUES (?, ?, 'pending', 'adhoc', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    project, BENCHMARK_JOB_TYPE, JSON.stringify(config),
    normalizedMode, String(prompt), type !== 'code' ? null : (replay?.verify_command || verification_cmd || null), JSON.stringify(config.configs),
    runsPerModel, exec_mode, capUsd, type !== 'code' || goals == null ? null : JSON.stringify(goals), promptId, replay ? 'clean' : contextMode, replay ? 'off' : memtraceCondition, responseFormat, type, JSON.stringify(rubric),
  );
  return { id: Number(info.lastInsertRowid) };
}

/**
 * Persist immutable, job-relative image metadata after route-level ingestion.
 * File contents and host paths never enter SQLite.
 */
export function saveBenchmarkJobAttachments(db, id, attachments) {
  ensureBenchmarkRunColumns(db);
  if (!Array.isArray(attachments)) throw new Error('saveBenchmarkJobAttachments: attachments array is required');
  const row = db.prepare(`SELECT config FROM benchmark_jobs WHERE id = ?`).get(id);
  if (!row) throw new Error(`benchmark job #${id} not found`);
  const config = parseJson(row.config, {});
  config.attachments = attachments.map((attachment) => ({
    name: attachment.name,
    names: Array.isArray(attachment.names) ? attachment.names : [attachment.name],
    path: attachment.path,
    mediaType: attachment.mediaType,
    sha256: attachment.sha256,
    rawBytes: attachment.rawBytes,
    encodedBytes: attachment.encodedBytes,
  }));
  db.prepare(`UPDATE benchmark_jobs SET config = ? WHERE id = ?`).run(JSON.stringify(config), id);
}

/** Flag a job for cancellation. In-flight runs finish; queued runs abandon. */
export function requestJobCancel(db, id) {
  ensureBenchmarkRunColumns(db);
  const info = db.prepare(`
    UPDATE benchmark_jobs SET cancel_requested = 1
    WHERE id = ? AND status IN ('pending', 'running')
  `).run(id);
  return { changed: info.changes > 0 };
}

export function isJobCancelRequested(db, id) {
  ensureBenchmarkRunColumns(db);
  const row = db.prepare(`SELECT cancel_requested FROM benchmark_jobs WHERE id = ?`).get(id);
  return !!(row && row.cancel_requested);
}

/** Terminal state for a user-cancelled job. Completed run rows are kept. */
export function markJobCancelled(db, id, owner = null) {
  ensureBenchmarkRunColumns(db);
  return db.prepare(`UPDATE benchmark_jobs SET status = 'cancelled', completed_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status IN ('pending', 'running') AND (? IS NULL OR execution_owner = ?)`)
    .run(id, owner, owner).changes > 0;
}

/** Persist the assembled results + mark complete. */
export function completeJob(db, id, results, { model, owner = null, cancelled = false } = {}) {
  ensureBenchmarkRunColumns(db);
  return db.prepare(`
    UPDATE benchmark_jobs
    SET status = CASE WHEN cancel_requested = 1 OR ? = 1 THEN 'cancelled' ELSE 'completed' END,
      results = ?, model = COALESCE(?, model), completed_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status = 'running' AND (? IS NULL OR execution_owner = ?)
  `).run(cancelled ? 1 : 0, JSON.stringify(results), model ?? null, id, owner, owner).changes > 0;
}
