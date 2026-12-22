import { datasetMessages } from './benchmark-dataset-store.js';
import { gradeDatasetReply } from './benchmark-dataset-grade.js';
import { assembleDatasetResults } from './benchmark-dataset-results.js';
// ============================================================================
// Benchmark Mode Phase 1 — API-mode Executor (#3862, S3)
// ----------------------------------------------------------------------------
// Run loop for an API-mode benchmark_jobs row. For each model x task x N runs:
//   1. Build the task prompt + FROZEN output-format wrapper (apply contract)
//   2. Call egress (S2)
//   3. Parse the response into an applyResult (diff | full-file blocks)
//   4. Apply INSIDE a per-run worktree (createBenchmarkWorktree) — never main
//   5. Run verification (S4) + compute static health (S5) against that worktree
//   6. Capture the run record; clean the worktree on success AND failure
// Then group by model, aggregate (S6) and persist results. Respects the spec's
// concurrency limits (max_parallel_runs / max_parallel_per_provider).
// ============================================================================

import { mkdtemp, rm, unlink } from 'node:fs/promises';
import { callGenerator } from './benchmark-media-egress.js';
import { mediaBillingSource, reconcileMediaGenerationCharge } from './benchmark-media-cost.js';
import { createMediaRunDirectory, archiveMediaArtifact } from './benchmark-media-artifacts.js';
import { probeMediaArtifact, computeMediaConformance, computeMediaHealth, isMediaArtifactAcceptable } from './benchmark-media-verify.js';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from './instrumented-child-process.js';
import {
  chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { benchmarkRawResponsesDir } from './paths.js';
import { createBenchmarkWorktree, cleanupBenchmarkWorktree } from './queue.js';
import { callModel } from './benchmark-egress.js';
import { buildTaskPrompt, parseModelOutput, applyToWorktree } from './benchmark-apply.js';
import { runVerification, classifyRunOutcome, recordVerificationEvidence } from './benchmark-verify.js';
import { computeStaticHealth } from './benchmark-static.js';
import { assembleResults } from './benchmark-results.js';
import {
  emptyStaticHealth, RUN_OUTCOMES, toSpecFailureMode, normalizeBenchmarkMedia, MEDIA_MAX_PARALLEL, validateMediaBenchmarkAxes,
} from './benchmark-schema.js';
import {
  classifyBenchmarkRunReason,
  resolveBenchmarkModel,
} from './benchmark-model-resolver.js';
import { capAllowsLaunch, estimateImputedCostUSD } from './benchmark-runresult.js';
import { projectMediaCostUSD } from './benchmark-media-pricing.js';
import { getBenchmarkEffortRequestMetadata } from './provider-message-format.js';
import {
  parseBenchmarkClaimBlock, scanBenchmarkDiffForSecrets, scanBenchmarkTextForSecrets,
} from './benchmark-review-foundation.js';
import { loadBenchmarkImageArtifacts } from './benchmark-artifacts.js';
import { stageCompletedRunForCorpus } from './benchmark-corpus-consent.js';
import {
  buildWarmContext, isWarmContextLoad, warmContextSummary, withWarmContext,
} from './benchmark-warm-context.js';
import {
  getBenchmarkJob, ownsBenchmarkExecution, markJobFailed, saveJobRuns, completeJob,
  isJobCancelRequested,
} from './benchmark-store.js';

const DEFAULT_RUNS_PER_MODEL = 3;
const DEFAULT_MAX_PARALLEL = 3;
const HARD_MAX_PARALLEL = 12; // spec hard upper limit
export const RAW_RESPONSE_FILENAME = 'model-response.raw';
export const RAW_RESPONSE_MAX_BYTES = 5 * 1024 * 1024;
// #7495 retention — measured 2026-09-14, not guessed:
// - tavern-v3 dogfood fixture in tests/benchmark-raw-response.test.mjs is
//   Buffer.byteLength('{"objects":["archway"]}', 'utf8') === 23 bytes.
// - The SQLite archive (BENCHMARK_STORED_RESPONSE_MAX_BYTES) already truncates
//   at 256 KiB; that cap is why a July scorer fix could not re-score real
//   prior outputs once the worktree was gone.
// - Per-file write cap is RAW_RESPONSE_MAX_BYTES = 5 MiB (already shipped).
// Protected-run cleanup deletes terminal/unowned artifacts; completed
// benchmark jobs are the KEEP set (the whole point of this store), so that
// liveness model does not fit. Age + total-size with an active-key exception
// does: 14 days covers the mid-session/week rescoring window from the July
// incident; 256 MiB holds 1000 files at the 256 KiB truncation threshold this
// store exists to survive, or 51 worst-case 5 MiB files. Evict oldest
// non-active first; never evict activeKeys even if that leaves the store
// briefly over the size cap.
export const DURABLE_RAW_RESPONSE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const DURABLE_RAW_RESPONSE_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

// ── #7252 forward cost projection (text units) ──────────────────────────────
// A rough, deliberately conservative input-token estimate (chars/token varies
// by tokenizer; 4 is a standard cross-provider approximation) paired with a
// worst-case output-token ceiling, so the PRE-LAUNCH reservation never
// undercounts what the real response could cost. 8096 matches the one output
// cap this codebase actually issues on a benchmark request today (Anthropic,
// provider-message-format.js); other providers/egress calls issue no explicit
// cap, so this same ceiling is used everywhere as a conservative approximation
// until a real per-model max-output-token registry exists.
const PROJECTED_INPUT_CHARS_PER_TOKEN = 4;
const PROJECTED_OUTPUT_TOKENS_CEILING = 8096;

function estimateProjectedInputTokens(promptText) {
  return Math.max(1, Math.ceil(String(promptText || '').length / PROJECTED_INPUT_CHARS_PER_TOKEN));
}

/** Forward, pre-launch text-unit cost projection: tokens × public rate, using a
 *  worst-case (never-observed) output-token ceiling. Never fabricates a $0 cost
 *  for a model with no public rate — that case is reported 'unavailable'. */
export function projectTextCostUSD({ model, promptText, priceTable, maxOutputTokens = PROJECTED_OUTPUT_TOKENS_CEILING } = {}) {
  const tokIn = estimateProjectedInputTokens(promptText);
  const usd = estimateImputedCostUSD({
    model, tokIn, tokOut: maxOutputTokens,
    ...(priceTable ? { priceTable } : {}),
  });
  return usd == null
    ? { usd: null, source: 'unavailable', detail: `no public rate for ${model}` }
    : { usd, source: 'rate_card', detail: { tokIn, tokOut: maxOutputTokens } };
}

/**
 * Forward, pre-launch per-unit cost projection — the single entry point the
 * spend-cap gate reserves against. Routes to the media rate card for a media
 * task (#7252), the per-token text estimate otherwise.
 */
async function projectUnitCostUSD(unit, { priceTable, norm, mediaPricingOpts } = {}) {
  const { config, task } = unit;
  if (task?.media?.mediaKind) {
    return projectMediaCostUSD({
      provider: config.provider,
      model: config.model,
      mediaKind: task.media.mediaKind,
      durationSec: task.media.durationSec,
      resolution: task.media.generatorResolution || task.media.resolution,
    }, mediaPricingOpts);
  }
  const promptText = norm?.type === 'dataset' ? task.datasetCase.system + JSON.stringify(datasetMessages(task.datasetCase, task.datasetId)) : norm?.responseFormat === 'raw'
    ? String(task?.prompt ?? task?.task ?? task?.body ?? '')
    : buildTaskPrompt(task);
  // A warm run's preload is input the provider bills; the cap must see it.
  return projectTextCostUSD({ model: config.model, promptText: (unit.preload?.text || '') + promptText, priceTable,
    ...(norm?.type === 'dataset' ? { maxOutputTokens: config.maxTokens ?? task.datasetCase.max_tokens } : {}) });
}

/** Write the decoded egress string exactly once as UTF-8 and return its audit facts. */
export function writeRawResponseArtifact(worktreePath, text, { maxBytes = RAW_RESPONSE_MAX_BYTES } = {}) {
  const target = join(worktreePath, RAW_RESPONSE_FILENAME);
  try {
    lstatSync(target);
    throw new Error(`this project already has a file named ${RAW_RESPONSE_FILENAME}; raw-mode benchmarks can't use this project as-is`);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (typeof text !== 'string') throw new Error('raw-mode benchmark response must be a string');
  const content = Buffer.from(text, 'utf8');
  if (content.byteLength > maxBytes) {
    throw new Error(`raw-mode benchmark response exceeds the ${maxBytes}-byte limit`);
  }
  writeFileSync(target, content, { flag: 'wx', mode: 0o644 });
  chmodSync(target, 0o644);
  return {
    byteLength: content.byteLength,
    sha256: createHash('sha256').update(content).digest('hex'),
  };
}

function sanitizeDurableRawResponseKey(key) {
  const safe = String(key ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 180);
  if (!safe) throw new Error('durable raw-response key is empty');
  return safe;
}

export function durableRawResponseKey(unit = {}) {
  if (unit.benchmarkRunId != null && String(unit.benchmarkRunId).trim() !== '') {
    return sanitizeDurableRawResponseKey(`run-${unit.benchmarkRunId}`);
  }
  return sanitizeDurableRawResponseKey(`job-${unit.jobId}-${unit.modelIndex}-${unit.task?.id ?? 'task'}-${unit.runIndex}`);
}

function durableRawResponseTarget(dir, key, ext) {
  const safe = sanitizeDurableRawResponseKey(key);
  const base = resolve(dir);
  const target = resolve(base, `${safe}${ext}`);
  const rel = relative(base, target);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('durable raw-response path escaped its storage directory');
  }
  return { safe, base, target, relativePath: rel.split(sep).join('/') };
}

function writeDurableFileAtomic(target, bytes, mode = 0o644) {
  mkdirSync(resolve(target, '..'), { recursive: true });
  const partial = `${target}.${process.pid}.${randomUUID()}.partial`;
  let fd = null;
  try {
    fd = openSync(partial, 'wx', mode);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    if (existsSync(target)) rmSync(target, { force: true });
    renameSync(partial, target);
    chmodSync(target, mode);
  } catch (err) {
    if (fd != null) { try { closeSync(fd); } catch { /* best effort */ } }
    try { rmSync(partial, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}

function listDurableRawResponseEntries(dir) {
  if (!existsSync(dir)) return [];
  const entries = [];
  for (const name of readdirSync(dir)) {
    if (name.endsWith('.partial')) {
      entries.push({ kind: 'partial', name, path: join(dir, name) });
      continue;
    }
    if (!name.endsWith('.raw')) continue;
    const key = name.slice(0, -4);
    const rawPath = join(dir, name);
    const metaPath = join(dir, `${key}.meta.json`);
    let meta = null;
    try { meta = JSON.parse(readFileSync(metaPath, 'utf8')); } catch { /* fall back to stat */ }
    let byteLength = Number(meta?.byteLength);
    let createdAtMs = Date.parse(meta?.createdAt);
    try {
      const st = statSync(rawPath);
      if (!Number.isFinite(byteLength)) byteLength = st.size;
      if (!Number.isFinite(createdAtMs)) createdAtMs = st.mtimeMs;
    } catch { continue; }
    entries.push({
      kind: 'artifact',
      key,
      rawPath,
      metaPath,
      byteLength: Number.isFinite(byteLength) ? byteLength : 0,
      createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : 0,
    });
  }
  return entries;
}

/** Persist the exact UTF-8 bytes of a raw-mode response outside the worktree. */
export function writeDurableRawResponseArtifact(dir, text, {
  key, jobId = null, runId = null, now = Date.now(),
  maxBytes = RAW_RESPONSE_MAX_BYTES,
  maxAgeMs = DURABLE_RAW_RESPONSE_MAX_AGE_MS,
  maxTotalBytes = DURABLE_RAW_RESPONSE_MAX_TOTAL_BYTES,
} = {}) {
  if (!dir) throw new Error('durable raw-response directory is required');
  if (typeof text !== 'string') throw new Error('raw-mode benchmark response must be a string');
  const content = Buffer.from(text, 'utf8');
  if (content.byteLength > maxBytes) {
    throw new Error(`raw-mode benchmark response exceeds the ${maxBytes}-byte limit`);
  }
  const resolvedKey = sanitizeDurableRawResponseKey(key);
  const raw = durableRawResponseTarget(dir, resolvedKey, '.raw');
  const meta = durableRawResponseTarget(dir, resolvedKey, '.meta.json');
  const sha256 = createHash('sha256').update(content).digest('hex');
  const createdAt = new Date(now).toISOString();
  mkdirSync(raw.base, { recursive: true });
  writeDurableFileAtomic(raw.target, content, 0o644);
  writeDurableFileAtomic(meta.target, Buffer.from(JSON.stringify({
    key: resolvedKey, jobId, runId, byteLength: content.byteLength, sha256, createdAt,
  }), 'utf8'), 0o644);
  cleanupDurableRawResponses({
    dir, now, maxAgeMs, maxTotalBytes, activeKeys: [resolvedKey],
  });
  return {
    key: resolvedKey,
    relativePath: raw.relativePath,
    byteLength: content.byteLength,
    sha256,
  };
}

/** Read a durable raw-mode response by the key stored on the run record. */
export function readDurableRawResponse(key, dir = benchmarkRawResponsesDir) {
  const raw = durableRawResponseTarget(dir, key, '.raw');
  if (!existsSync(raw.target)) {
    throw Object.assign(new Error(`durable raw-response ${raw.safe} is missing`), { code: 'DURABLE_RAW_RESPONSE_MISSING' });
  }
  const bytes = readFileSync(raw.target);
  let meta = null;
  try { meta = JSON.parse(readFileSync(join(raw.base, `${raw.safe}.meta.json`), 'utf8')); } catch { /* meta is advisory */ }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (meta?.sha256 && meta.sha256 !== sha256) {
    throw Object.assign(new Error(`durable raw-response ${raw.safe} failed integrity validation`), { code: 'DURABLE_RAW_RESPONSE_CORRUPT' });
  }
  return {
    key: raw.safe,
    relativePath: raw.relativePath,
    bytes,
    byteLength: bytes.byteLength,
    sha256,
    meta,
  };
}

/**
 * Age + total-size retention for benchmark raw responses.
 * Active keys are never removed. Inactive files older than maxAgeMs go first;
 * if the store is still over maxTotalBytes, oldest remaining inactive files
 * are evicted next.
 */
export function cleanupDurableRawResponses({
  dir = benchmarkRawResponsesDir,
  now = Date.now(),
  maxAgeMs = DURABLE_RAW_RESPONSE_MAX_AGE_MS,
  maxTotalBytes = DURABLE_RAW_RESPONSE_MAX_TOTAL_BYTES,
  activeKeys = [],
} = {}) {
  if (!dir || !existsSync(dir)) return { removed: [], preserved: [] };
  const active = new Set([...activeKeys].map((value) => sanitizeDurableRawResponseKey(value)));
  const removed = [];
  const preserved = [];
  const artifacts = [];
  for (const entry of listDurableRawResponseEntries(dir)) {
    if (entry.kind === 'partial') {
      try { rmSync(entry.path, { force: true }); } catch { /* best effort */ }
      removed.push(entry.name);
      continue;
    }
    artifacts.push(entry);
  }
  const staleCutoff = now - maxAgeMs;
  for (const entry of artifacts) {
    if (active.has(entry.key)) {
      preserved.push(entry.key);
      continue;
    }
    if (entry.createdAtMs <= staleCutoff) {
      rmSync(entry.rawPath, { force: true });
      rmSync(entry.metaPath, { force: true });
      removed.push(entry.key);
    } else {
      preserved.push(entry.key);
    }
  }
  const remaining = artifacts.filter((entry) => !removed.includes(entry.key));
  let totalBytes = remaining.reduce((sum, entry) => sum + entry.byteLength, 0);
  if (totalBytes > maxTotalBytes) {
    const evictable = remaining
      .filter((entry) => !active.has(entry.key))
      .sort((a, b) => a.createdAtMs - b.createdAtMs || a.key.localeCompare(b.key));
    for (const entry of evictable) {
      if (totalBytes <= maxTotalBytes) break;
      rmSync(entry.rawPath, { force: true });
      rmSync(entry.metaPath, { force: true });
      removed.push(entry.key);
      const idx = preserved.indexOf(entry.key);
      if (idx >= 0) preserved.splice(idx, 1);
      totalBytes -= entry.byteLength;
    }
  }
  return { removed, preserved };
}

function nowIso(clock) {
  // Date.now() is unavailable in some sandboxed runtimes; allow injection.
  return typeof clock === 'function' ? clock() : new Date().toISOString();
}

/** Normalize a job config into { configs, tasks, runsPerModel, ks, ... }. */
export function normalizeConfig(config) {
  const c = config || {};
  const type = ['media', 'prose', 'dataset'].includes(c.type) ? c.type : 'code';
  if (type === 'dataset' && (c.mode || 'api') !== 'api') throw new Error('dataset benchmarks require api mode');
  if (type === 'media' && (c.mode || 'api') !== 'api') throw new Error('media benchmarks require api mode');
  if (type === 'media') validateMediaBenchmarkAxes(c);
  const configs = Array.isArray(c.configs) && c.configs.length
    ? c.configs
    : (c.provider && c.model ? [{ label: c.label || c.model, provider: c.provider, model: c.model, effort: c.effort }] : []);
  const defaultAuthMode = c.authMode ?? c.auth_mode ?? 'api';
  const defaultContextLoad = c.contextLoad ?? c.context_load ?? 'cold';

  let tasks = Array.isArray(c.tasks) && c.tasks.length ? c.tasks : null;
  if (!tasks) {
    const prompt = c.prompt || (type === 'media' ? c.media?.prompt : null) || c.task || c.body;
    if (prompt) {
      tasks = [{
        id: c.taskId || 'task-1',
        prompt,
        verification: c.verification || null,
        files: c.files || c.promptFiles || [],
      }];
    } else {
      tasks = [];
    }
  }
  tasks = tasks.map((t, i) => ({
    ...(type === 'dataset' ? { datasetCase: { ...t, id: t.caseId }, datasetId: c.datasetId } : {}),
    id: t.id || `task-${i + 1}`,
    prompt: t.prompt || t.task || t.body || '',
    base_commit: t.base_commit ?? c.base_commit ?? c.baseCommit ?? null,
    fix_commit: t.fix_commit ?? c.fix_commit ?? c.fixCommit ?? null,
    hidden_tests: t.hidden_tests ?? c.hidden_tests ?? c.hiddenTests ?? [],
    verify_env: t.verify_env ?? c.verify_env ?? c.verifyEnv ?? {},
    replay_id: t.replay_id ?? c.replay_id ?? null,
    verification: type !== 'code' ? null : (t.verify_command || t.verification || c.verify_command || c.verification || null),
    files: t.files || t.promptFiles || [],
    goals: type !== 'code' ? null : (Array.isArray(c.goals) ? c.goals : null),
    rubric: type !== 'code' && Array.isArray(c.rubric) ? c.rubric : [],
    // #7252 — media benchmark descriptor. Absent for ordinary text/code tasks.
    // A media task carries its own generation parameters (a task represents
    // one artifact) so the forward cost gate can route it to the media rate
    // card instead of the per-token text estimate.
    media: type === 'media' ? normalizeBenchmarkMedia({ ...(c.media || c), ...(t.media || {}), prompt: t.media?.prompt || t.prompt }) : (t.media && typeof t.media === 'object')
      ? {
          mediaKind: t.media.mediaKind ?? t.media.media_kind ?? null,
          durationSec: t.media.durationSec ?? t.media.duration_sec ?? null,
          resolution: t.media.resolution ?? null,
        }
      : null,
  }));

  return {
    mode: c.mode || 'api',
    type,
    rubric: type !== 'code' && Array.isArray(c.rubric) ? c.rubric : [],
    responseFormat: ['prose', 'dataset'].includes(type) || c.responseFormat === 'raw' ? 'raw' : 'diff',
    executionMode: c.execution_mode || c.executionMode || 'background',
    configs: configs.map((cfg) => ({
      ...(cfg.modelKey ? cfg : resolveBenchmarkModel(cfg)),
      authMode: cfg.authMode ?? cfg.auth_mode ?? defaultAuthMode,
      contextLoad: cfg.contextLoad ?? cfg.context_load ?? defaultContextLoad,
      expectedProxied: !!(cfg.expectedProxied ?? cfg.expected_proxied ?? cfg.captureProxy ?? cfg.capture_proxy ?? cfg.proxied ?? cfg.useCaptureProxy ?? cfg.use_capture_proxy),
      systemPrompt: cfg.systemPrompt ?? cfg.system_prompt ?? c.systemPrompt ?? c.system_prompt ?? null,
      maxTokens: cfg.maxTokens ?? cfg.max_tokens ?? c.maxTokens ?? c.max_tokens ?? null,
      outputSchema: cfg.outputSchema ?? cfg.output_schema ?? cfg.structuredOutputSchema ?? c.outputSchema ?? c.output_schema ?? c.structuredOutputSchema ?? null,
    })),
    tasks,
    attachments: Array.isArray(c.attachments) ? c.attachments : [],
    runsPerModel: Math.max(1, Number(c.runs_per_model ?? c.runsPerModel ?? DEFAULT_RUNS_PER_MODEL)),
    ks: Array.isArray(c.ks) && c.ks.length ? c.ks : (Array.isArray(c.pass_at_k) ? c.pass_at_k : [1]),
    maxParallel: type === 'media' ? MEDIA_MAX_PARALLEL : Math.min(HARD_MAX_PARALLEL, Math.max(1, Number(c.max_parallel_runs ?? c.maxParallel ?? DEFAULT_MAX_PARALLEL))),
    maxPerProvider: Math.max(1, Number(c.max_parallel_per_provider ?? c.maxPerProvider ?? DEFAULT_MAX_PARALLEL)),
    capUsd: (c.cap_usd ?? c.capUsd) == null ? null : Number(c.cap_usd ?? c.capUsd),
    systemPrompt: c.system_prompt || c.systemPrompt || null,
    verifyTimeoutMs: Number(c.verify_timeout_ms ?? c.verifyTimeoutMs ?? 120_000),
    egressTimeoutMs: Number(c.egress_timeout_ms ?? c.egressTimeoutMs ?? 120_000),
  };
}

/**
 * Benchmark multimodal convention: prompt text is always the first content
 * part, followed by job-owned images in ingestion order for every provider.
 * The chat adapter translates these canonical parts to each provider's wire
 * shape. The no-image branch deliberately preserves the legacy string byte for
 * byte.
 */
export async function buildBenchmarkMessages({
  jobId,
  fullPrompt,
  attachments,
  artifactBaseDir,
} = {}) {
  if (!Array.isArray(attachments) || !attachments.length) {
    return [{ role: 'user', content: fullPrompt }];
  }
  const images = await loadBenchmarkImageArtifacts({ jobId, attachments, artifactBaseDir });
  return [{
    role: 'user',
    content: [
      { type: 'text', text: fullPrompt },
      ...images.map((image) => ({
        type: 'image',
        data: image.data,
        mimeType: image.mediaType,
      })),
    ],
  }];
}

function getWorktreeDiff(worktreePath) {
  const r = spawnSync('git', ['diff', '--unified=0', '--no-ext-diff'], {
    cwd: worktreePath,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: process.platform === 'win32',
  });
  if (r.status !== 0) return '';
  return r.stdout || '';
}

// Correct, deadlock-free scheduler: global concurrency cap + per-provider cap.
function scheduleRuns(units, { maxParallel, maxPerProvider }, worker) {
  const results = new Array(units.length).fill(null);
  const pending = units.map((u, i) => ({ u, i }));
  const providerInflight = new Map();
  let active = 0;
  let resolveAll;
  const done = new Promise((r) => { resolveAll = r; });

  const pump = () => {
    if (!pending.length && active === 0) { resolveAll(results); return; }
    for (let p = 0; p < pending.length;) {
      if (active >= maxParallel) break;
      const { u, i } = pending[p];
      const prov = u.config.provider || 'unknown';
      const inf = providerInflight.get(prov) || 0;
      if (inf >= maxPerProvider) { p++; continue; } // provider saturated — try next
      pending.splice(p, 1);
      active++;
      providerInflight.set(prov, inf + 1);
      Promise.resolve(worker(u, i))
        .then((res) => { results[i] = res; })
        .catch((err) => { results[i] = { _error: String(err?.message || err) }; })
        .finally(() => {
          active--;
          providerInflight.set(prov, (providerInflight.get(prov) || 1) - 1);
          pump();
        });
    }
  };
  pump();
  return done;
}

/**
 * Execute a single (model x task x run) unit: egress -> apply -> verify ->
 * static, inside a freshly created per-run worktree that is ALWAYS cleaned up.
 */
async function executeUnit(unit, deps) {
  const { config, task, runIndex } = unit;
  const { projectRoot, getApiKey, dryRun, dryRunResponder, clock, norm } = deps;
  const t0 = Date.now();
  const timingMs = { egress: 0, apply: 0, verify: 0, static: 0, total: 0 };

  const effortMetadata = getBenchmarkEffortRequestMetadata(config.provider, {
    model: config.model,
    effort: config.effort,
  });
  const record = {
    model: config.model,
    configIndex: unit.modelIndex,
    label: config.label || config.model,
    provider: config.provider,
    modelKey: config.modelKey || null,
    adapterProvider: config.adapterProvider || config.provider,
    curatedRoles: config.curatedRoles || [],
    curatedMembership: !!config.curatedMembership,
    catalogAvailability: config.catalogAvailability ?? null,
    benchmarkSupport: config.benchmarkSupport || 'unknown',
    visionCapability: config.visionCapability || null,
    pricingAvailability: config.pricingAvailability || null,
    lifecycle: config.lifecycle || 'current',
    authMode: config.authMode || 'api',
    contextLoad: config.contextLoad || 'cold',
    // What was actually loaded (estimate, file count, digest) — never the text.
    contextPreload: warmContextSummary(unit.preload),
    expectedProxied: !!config.expectedProxied,
    benchmarkRunId: unit.benchmarkRunId ?? null,
    taskId: task.id,
    runIndex,
    egress: null,
    apply: null,
    verification: null,
    staticHealth: emptyStaticHealth(),
    claimed: null,
    sec: scanBenchmarkDiffForSecrets(''),
    outcome: RUN_OUTCOMES.HARNESS_FAILURE,
    timingMs,
    error: null,
    runStatus: null,
    runReason: null,
    costStatus: config.pricingAvailability?.source === 'missing' ? 'unavailable' : 'available',
    worktreePath: null,
    type: norm.type,
    ...effortMetadata,
  };

  if (norm.type === 'media') return executeMediaUnit(unit, deps, record);
  if (norm.type === 'dataset') return executeDatasetUnit(unit, deps, record);

  // 1. Build prompt + frozen wrapper
  const fullPrompt = norm.responseFormat === 'raw'
    ? String(task?.prompt ?? task?.task ?? task?.body ?? '')
    : buildTaskPrompt(task);
  let messages;
  try {
    messages = await buildBenchmarkMessages({
      jobId: unit.jobId,
      fullPrompt,
      attachments: norm.attachments,
      artifactBaseDir: deps.artifactBaseDir,
    });
    messages = withWarmContext(messages, unit.preload);
  } catch (err) {
    record.outcome = RUN_OUTCOMES.HARNESS_FAILURE;
    record.error = err?.message || String(err);
    timingMs.total = Date.now() - t0;
    return record;
  }

  // 2. Egress
  const eStart = Date.now();
  const egress = await callModel({
    provider: config.provider,
    model: config.model,
    messages,
    systemPrompt: norm.systemPrompt || undefined,
    getApiKey,
    // Reading a large preload takes real time; allow ~1s per 1k preloaded tokens.
    timeoutMs: unit.preload
      ? Math.max(norm.egressTimeoutMs || 120_000, 120_000 + unit.preload.estimatedTokens)
      : norm.egressTimeoutMs,
    temperature: config.temperature,
    baseUrl: config.baseUrl,
    effort: config.effort,
    benchmarkRunId: unit.benchmarkRunId ?? null,
    dryRun,
    dryRunResponder,
    benchmarkType: norm.type,
    // context passed through to dryRunResponder (ignored by real providers):
    task,
    benchConfig: config,
  });
  timingMs.egress = Date.now() - eStart;
  record.egress = {
    ok: egress.ok,
    usage: egress.usage,
    costUSD: egress.costUSD,
    costStatus: egress.costStatus,
    pricingAvailability: egress.pricingAvailability,
    textPreview: String(egress.text || '').slice(0, 500),
    error: egress.error,
    effortRequestApplied: egress.effortRequestApplied,
    stopReason: egress.stopReason || null,
    refusal: egress.refusal === true,
    ...(egress.effortRequested ? { effortRequested: egress.effortRequested } : {}),
    ...(egress.effortRequestParams ? { effortRequestParams: egress.effortRequestParams } : {}),
    ...(egress.effortSkipReason ? { effortSkipReason: egress.effortSkipReason } : {}),
  };
  record.effortRequestApplied = egress.effortRequestApplied;
  record.stopReason = egress.stopReason || null;
  record.refusal = egress.refusal === true;
  if (egress.effortRequested) record.effortRequested = egress.effortRequested;
  if (egress.effortRequestParams) record.effortRequestParams = egress.effortRequestParams;
  if (egress.effortSkipReason) record.effortSkipReason = egress.effortSkipReason;
  // Transient only: the runner archives this before its worktree is cleaned.
  if (egress.ok) record._responseText = String(egress.text ?? '');
  record.claimed = norm.responseFormat === 'raw'
    ? null
    : parseBenchmarkClaimBlock(egress.text, Array.isArray(task.goals) ? task.goals.length : null);

  if (!egress.ok) {
    record.outcome = classifyRunOutcome({ egress, apply: null, verification: null });
    record.error = egress.error;
    record.runStatus = 'failed';
    record.runReason = classifyBenchmarkRunReason(egress.error);
    record.costStatus = egress.costStatus || record.costStatus;
    timingMs.total = Date.now() - t0;
    return record;
  }

  // Raw API responses and prose never modify project files. They use an OS
  // temp directory solely when a scorer needs the response artifact; creating
  // a full git checkout here was the source of the benchmark disk incident.
  const usesTemporaryDirectory = norm.mode === 'api' && (norm.responseFormat === 'raw' || norm.type === 'prose');
  let worktreePath;
  if (usesTemporaryDirectory) {
    try {
      const createTemporaryDirectory = deps.createTemporaryDirectory
        || (() => mkdtemp(join(tmpdir(), 'orbit-benchmark-response-')));
      worktreePath = await createTemporaryDirectory();
      if (!worktreePath || typeof worktreePath !== 'string') throw new Error('temporary response directory provider returned no path');
    } catch (err) {
      record.outcome = RUN_OUTCOMES.HARNESS_FAILURE;
      record.error = `temporary response directory creation failed: ${err?.message || err}`;
      timingMs.total = Date.now() - t0;
      return record;
    }
  } else {
    // Code/diff runs still need isolation for apply, verification, and review.
    const createWorktree = deps.createWorktree || createBenchmarkWorktree;
    const wt = await createWorktree(projectRoot, `${unit.jobId}-${unit.modelIndex}-${task.id}-${runIndex}`);
    if (!wt.ok) {
      record.outcome = RUN_OUTCOMES.HARNESS_FAILURE;
      record.error = `worktree creation failed: ${wt.error}`;
      timingMs.total = Date.now() - t0;
      return record;
    }
    worktreePath = wt.path;
    record.worktreePath = worktreePath;
  }

  try {
    if (norm.responseFormat === 'raw') {
      record.responseFormat = 'raw';
      record.apply = { ok: null, kind: 'not_applicable', filesChanged: [], error: null };
      record.sec = { tier: 'none', disqualify: false, findings: [], scanned: false, method: 'text' };
      try {
        const writeArtifact = deps.writeRawArtifact || writeRawResponseArtifact;
        record.rawResponse = writeArtifact(worktreePath, egress.text);
        const scanText = deps.scanRawText || scanBenchmarkTextForSecrets;
        record.sec = { ...scanText(egress.text, RAW_RESPONSE_FILENAME), scanned: true, method: 'text' };
      } catch (err) {
        record.outcome = RUN_OUTCOMES.HARNESS_FAILURE;
        record.error = err?.message || String(err);
        return record;
      }
    } else {
      const parseOutput = deps.parseModelOutput || parseModelOutput;
      const applyOutput = deps.applyToWorktree || applyToWorktree;
      const applyResult = parseOutput(egress.text);
      const aStart = Date.now();
      const apply = applyOutput(worktreePath, applyResult);
      timingMs.apply = Date.now() - aStart;
      record.apply = { ok: apply.ok, kind: apply.kind, filesChanged: apply.filesChanged, error: apply.error };

      if (!apply.ok) {
        record.outcome = classifyRunOutcome({ egress, apply, verification: null });
        record.error = apply.error;
        return record;
      }

      record.sec = scanBenchmarkDiffForSecrets(getWorktreeDiff(worktreePath));
    }

    // 5a. Verification (Layer 1)
    if (typeof deps.onPhase === 'function') {
      try { deps.onPhase(unit, 'verifying'); } catch { /* non-fatal */ }
    }
    const vStart = Date.now();
    let verification;
    try {
      const verify = deps.runVerification || runVerification;
      verification = await verify(worktreePath, task.verification, {
        captureEvidence: true,
        timeoutMs: norm.verifyTimeoutMs,
        runId: unit.benchmarkRunId,
      });
    } catch (err) {
      if (norm.responseFormat !== 'raw') throw err;
      record.outcome = RUN_OUTCOMES.HARNESS_FAILURE;
      record.error = err?.message || String(err);
      return record;
    }
    timingMs.verify = Date.now() - vStart;
    recordVerificationEvidence(record, verification);
    record.verification = {
      ran: verification.ran,
      passed: verification.passed,
      exitCode: verification.exitCode,
      timedOut: verification.timedOut,
      durationMs: verification.durationMs,
      stdoutPreview: String(verification.stdout || '').slice(0, 500),
      stderrPreview: String(verification.stderr || '').slice(0, 500),
      error: verification.error,
    };
    if (verification.gradedScore !== undefined) record.gradedScore = verification.gradedScore;

    // 5b. Static health (Layer 2, mechanical, no LLM)
    if (norm.responseFormat !== 'raw') {
      const sStart = Date.now();
      record.staticHealth = computeStaticHealth(worktreePath, {
        promptFiles: task.files,
        runLint: !!norm.runLint,
      });
      timingMs.static = Date.now() - sStart;
    }

    record.outcome = classifyRunOutcome({ egress, apply: record.apply, verification });
    record.runStatus = record.outcome === RUN_OUTCOMES.CLEAN_COMPLETION
      || record.outcome === RUN_OUTCOMES.CLEAN_COMPLETION_NO_VERIFY
      ? 'completed'
      : 'failed';
    record.runReason = record.runStatus === 'completed' ? null : 'provider_error';
    return record;
  } finally {
    if (usesTemporaryDirectory) {
      try {
        await rm(worktreePath, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
      } catch (err) {
        record.cleanup = { attempted: true, ok: false, kind: 'temporary-response-directory', error: String(err?.message || err) };
      }
    } else if (deps.keepWorktrees && norm.responseFormat !== 'raw') {
      // #4429: worktrees are KEPT so the run monitor / judge phase can inspect
      // them; worktree_path is recorded on the benchmark_runs row and the
      // terminal benchmark sweep reclaims clean code trees after seven days.
    } else {
      // Legacy behavior — clean up the worktree, success or failure.
      try {
        const cleanupWorktree = deps.cleanupWorktree || cleanupBenchmarkWorktree;
        const cu = await cleanupWorktree(projectRoot, worktreePath);
        record.cleanup = { attempted: true, ok: !!cu.ok, kind: 'benchmark-worktree', error: cu.ok ? null : (cu.error || 'benchmark worktree cleanup failed') };
      } catch (err) {
        record.cleanup = { attempted: true, ok: false, kind: 'benchmark-worktree', error: String(err?.message || err) };
      }
    }
    timingMs.total = Date.now() - t0;
  }
}

async function executeDatasetUnit(unit, deps, record) {
  const c = unit.task.datasetCase;
  record.datasetTask = c.task;
  record.datasetCaseId = c.id;
  record.responseFormat = 'raw';
  record.staticHealth = null;
  record.sec = null;
  const start = Date.now();
  try {
    const messages = datasetMessages(c, unit.task.datasetId);
    const egress = await (deps.callDatasetModel || callModel)({
      provider: unit.config.provider, model: unit.config.model, messages,
      systemPrompt: c.system, maxTokens: unit.config.maxTokens ?? c.max_tokens,
      outputSchema: unit.config.outputSchema, effort: unit.config.effort, baseUrl: unit.config.baseUrl,
      getApiKey: deps.getApiKey, timeoutMs: deps.norm.egressTimeoutMs,
      dryRun: deps.dryRun, dryRunResponder: deps.dryRunResponder,
      benchmarkRunId: unit.benchmarkRunId, benchmarkType: 'dataset', task: c, benchConfig: unit.config,
    });
    record.timingMs.egress = Date.now() - start;
    record.egress = { ...egress, text: undefined, raw: undefined };
    record._responseText = String(egress.text ?? '');
    record.sec = { ...scanBenchmarkTextForSecrets(record._responseText, RAW_RESPONSE_FILENAME), scanned: true, method: 'text' };
    deps.onPhase?.(unit, 'verifying');
    record.datasetGrade = gradeDatasetReply({ text: egress.text, error: egress.ok ? null : egress.error,
      stop: egress.refusal ? 'refusal' : egress.stopReason }, c);
    record.verification = { ran: record.datasetGrade.score != null, passed: record.datasetGrade.valid && record.datasetGrade.score === 1 };
    record.outcome = !egress.ok ? RUN_OUTCOMES.API_ERROR : record.datasetGrade.score == null ? RUN_OUTCOMES.CLEAN_COMPLETION_NO_VERIFY : record.verification.passed ? RUN_OUTCOMES.CLEAN_COMPLETION : RUN_OUTCOMES.VERIFICATION_FAILED;
    record.runStatus = egress.ok ? 'completed' : 'failed';
    record.error = egress.error || null;
    record.costStatus = egress.costStatus;
  } catch (err) {
    record.error = String(err.message);
    record.datasetGrade = { valid: false, score: 0, grader: c.grader };
    record.outcome = RUN_OUTCOMES.HARNESS_FAILURE;
    record.runStatus = 'failed';
  }
  record.timingMs.total = Date.now() - start;
  return record;
}

async function executeMediaUnit(unit, deps, record) {
  const started = Date.now();
  const cancelled = () => !!(deps.isCancelled?.() || deps.isRunAbandoned?.(unit));
  let archived;
  record.staticHealth = null;
  record.sec = null;
  record.artifacts = [];
  record.conformance = null;
  record.mediaHealth = null;
  try {
    if (deps.dryRun) throw new Error('media dry-run requires a fixture generator; live generation was not attempted');
    const directories = await createMediaRunDirectory(unit.jobId, deps.artifactBaseDir);
    const generated = await (deps.callGenerator || callGenerator)({
      provider: unit.config.provider, model: unit.config.model, media: unit.task.media,
      ...directories, projectId: `benchmark-${unit.jobId}`,
      timeoutMs: deps.norm.egressTimeoutMs, isCancelled: cancelled,
      onProgress: (progress) => deps.onProgress?.({ jobId: unit.jobId, runId: unit.benchmarkRunId,
        type: 'benchmark:media-progress', phase: 'generation', progress }),
      ...(deps.mediaEgressOpts || {}),
    });
    record.egress = { ok: generated.ok, error: generated.error || null,
      diagnostics: generated.diagnostics, costUSD: null, usage: null,
      submitted: generated.submitted !== false,
      requestId: generated.requestId || null,
      identifiers: Array.isArray(generated.identifiers) ? generated.identifiers : (generated.requestId ? [generated.requestId] : []),
      billingSource: mediaBillingSource(unit.config) };
    // Cost is reconciled immediately after a provider submission and before
    // cancellation/artifact checks. A bad file or cancelled stream does not
    // establish that the provider did not charge for the generation.
    record.egress.charge = record.egress.billingSource === 'sivants'
      ? await (deps.reconcileMediaCharge || reconcileMediaGenerationCharge)({
          identifiers: record.egress.identifiers,
          ...(deps.mediaEgressOpts || {}),
        })
      : { actualCostUSD: null, usageSource: 'estimate', reconciled: false, reason: 'unreconciled: BYOK provider charge record unavailable' };
    record.egress.costUSD = record.egress.charge.actualCostUSD;
    if (cancelled()) throw new Error('media run cancelled; late artifacts discarded');
    if (!generated.ok) throw new Error(generated.error);
    archived = await archiveMediaArtifact({ jobId: unit.jobId, sourcePath: generated.filePath,
      ...directories, artifactBaseDir: deps.artifactBaseDir, isCancelled: cancelled });
    deps.onPhase?.(unit, 'verifying');
    const probe = await probeMediaArtifact(archived.filePath);
    record.conformance = computeMediaConformance(probe, unit.task.media);
    record.mediaHealth = { ...await computeMediaHealth(probe), probe };
    if (cancelled()) throw new Error('media run cancelled; late artifacts discarded');
    record.artifacts = [archived];
    if (!isMediaArtifactAcceptable(probe) || archived.kind !== unit.task.media.mediaKind) {
      record.outcome = RUN_OUTCOMES.VERIFICATION_FAILED;
      throw new Error(probe.probeError || 'media artifact is not acceptable for the requested kind');
    }
    record.outcome = RUN_OUTCOMES.CLEAN_COMPLETION;
    record.runStatus = 'completed';
    record.runReason = null;
  } catch (err) {
    if (cancelled()) {
      if (archived) await unlink(archived.filePath).catch(() => {});
      record.artifacts = [];
      record.mediaHealth = null;
      record.conformance = null;
      record.outcome = RUN_OUTCOMES.ABANDONED;
      record.runStatus = 'skipped';
    } else {
      if (record.outcome !== RUN_OUTCOMES.VERIFICATION_FAILED) record.outcome = RUN_OUTCOMES.API_ERROR;
      record.runStatus = 'failed';
    }
    record.error = String(err.message).slice(0, 2000);
    record.runReason = 'provider_error';
  }
  record.costStatus = unit.projectedUSD == null ? 'unavailable' : 'available';
  record.timingMs.total = Date.now() - started;
  return record;
}

/**
 * Run an entire API-mode benchmark job.
 * @param {number} jobId
 * @param {object} deps
 * @param {object}  deps.db          queue DB handle (getDb())
 * @param {string}  deps.projectRoot absolute repo root for worktrees
 * @param {Function}[deps.getApiKey] (provider)=>key for real egress
 * @param {boolean} [deps.dryRun]
 * @param {Function}[deps.dryRunResponder]
 * @param {Function}[deps.clock]     ()=>ISO string (Date.now fallback injection)
 * @param {Function}[deps.onProgress]
 * @param {boolean} [deps.keepWorktrees]  #4429 — keep per-run worktrees (path recorded per run)
 * @param {number}  [deps.capUsd]         #4429 — spend cap; overrides config cap_usd
 * @param {Function}[deps.isCancelled]    #4429 — ()=>boolean, checked before each launch
 * @param {object}  [deps.track]          #4429 — { onLaunch(unit), onPhase(unit,phase), onFinish(unit,record), onSkip(unit,reason,record) }
 * @param {object}  [deps.priceTable]     #4429 — pricing-table override (tests)
 * @returns {Promise<{ ok, jobId, results?, error?, cancelled?, capStopped? }>}
 */
export async function runBenchmarkJob(jobId, deps = {}) {
  const { db, projectRoot } = deps;
  if (!db) return { ok: false, jobId, error: 'db handle required' };
  if (!projectRoot) return { ok: false, jobId, error: 'projectRoot required' };

  if (!deps.executionOwner) {
    const { launchBenchmarkJob } = await import('./benchmark-runner.js');
    return launchBenchmarkJob({ ...deps, db, jobId, projectRoot, executorDeps: { ...deps, keepWorktrees: deps.keepWorktrees ?? false } });
  }
  if (!ownsBenchmarkExecution(db, jobId, deps.executionOwner)) return { ok: false, jobId, accepted: false, error: 'execution claim rejected' };
  const requestedCancel = deps.isCancelled;
  deps = { ...deps, isCancelled: () => isJobCancelRequested(db, jobId)
    || !ownsBenchmarkExecution(db, jobId, deps.executionOwner) || !!requestedCancel?.() };

  const job = getBenchmarkJob(db, jobId);
  if (!job) return { ok: false, jobId, error: `benchmark job #${jobId} not found` };

  const norm = normalizeConfig(job.config);
  if (!norm.configs.length) { markJobFailed(db, jobId, 'no model configs', deps.executionOwner); return { ok: false, jobId, error: 'no model configs in job config' }; }
  if (!norm.tasks.length) { markJobFailed(db, jobId, 'no tasks', deps.executionOwner); return { ok: false, jobId, error: 'no tasks in job config' }; }


  // Warm context: one preload per distinct load, built once and shared by
  // every run at that load (identical prefix across the fan-out). A repo that
  // cannot fill the load fails the job here rather than mislabeling it.
  const preloads = new Map();
  if (!['media', 'dataset'].includes(norm.type)) {
    const taskFiles = [...new Set(norm.tasks.flatMap((task) => (Array.isArray(task.files) ? task.files : [])))];
    const levels = [...new Set(norm.configs.map((config) => config.contextLoad).filter(isWarmContextLoad))];
    try {
      for (const level of levels) {
        preloads.set(level, await (deps.buildWarmContext || buildWarmContext)({ projectRoot, contextLoad: level, taskFiles }));
      }
    } catch (err) {
      markJobFailed(db, jobId, err.message, deps.executionOwner);
      return { ok: false, jobId, error: err.message };
    }
  }

  // Build the flat unit list: model x task x run.
  const units = [];
  norm.configs.forEach((config, modelIndex) => {
    norm.tasks.forEach((task) => {
      for (let runIndex = 0; runIndex < norm.runsPerModel; runIndex++) {
        units.push({ jobId, modelIndex, config, task, runIndex, preload: preloads.get(config.contextLoad) || null });
      }
    });
  });

  // ── #4429/#7252 launch gates: user cancel + spend cap ──
  // Cap math runs on IMPUTED cost (tokens × public rate for text units, live
  // rate-card cost for media units — benchmark-media-pricing.js). The gate is
  // an atomic RESERVATION, not a read: every unit's cost is PROJECTED and
  // reserved BEFORE launch (never observed after the fact), so the very first
  // wave of concurrent launches is gated exactly like every later one. Runs
  // already in flight always finish; their reservation is released and their
  // actual/imputed cost settles into accruedUsd once they return.
  //
  // gateChain serializes the check-then-reserve step across concurrent
  // launches even though projecting a media unit's cost is itself async (a
  // network call to Image Studio) — each launch's projection + cap check +
  // reservation runs to completion before the next one starts, so no two
  // launches can ever read the same pre-reservation total.
  const track = deps.track || {};
  const capUsd = deps.capUsd ?? norm.capUsd ?? null;
  let accruedUsd = 0;   // settled cost of runs that have already returned
  let reservedUsd = 0;  // projected cost committed to runs still in flight
  let gateChain = Promise.resolve();
  let capStopped = false;
  let sawCancel = false;

  /** Atomically project this unit's cost, check the cap against everything
   *  already committed (settled + reserved), and reserve on success — all as
   *  one step no other launch can interleave with. */
  function reserveLaunchSlot(unit) {
    const attempt = gateChain.then(async () => {
      if (norm.type !== 'media' && (capUsd == null || !Number.isFinite(Number(capUsd)))) {
        return { allowed: true, reservation: 0 };
      }
      const projected = await projectUnitCostUSD(unit, {
        priceTable: deps.priceTable, norm, mediaPricingOpts: deps.mediaPricingOpts,
      });
      if (projected.usd == null && capUsd == null) return { allowed: true, reservation: 0 };
      if (projected.usd == null) {
        return {
          allowed: false,
          reason: `projected cost unavailable for ${unit.config.model} under spend cap $${capUsd} (${projected.source}: ${projected.detail || 'no rate'})`,
        };
      }
      if (!capAllowsLaunch({ capUsd, accruedUsd: accruedUsd + reservedUsd, projectedNextUsd: projected.usd })) {
        return {
          allowed: false,
          reason: `spend cap $${capUsd} reached (committed $${(accruedUsd + reservedUsd).toFixed(4)}, projected next $${projected.usd.toFixed(4)})`,
        };
      }
      reservedUsd += projected.usd;
      return { allowed: true, reservation: projected.usd };
    });
    // Never let one failed/rejected attempt break the chain for later launches.
    gateChain = attempt.catch(() => {});
    return attempt;
  }

  const skippedRecord = (unit, reason, runReason = 'provider_error') => ({
    model: unit.config.model,
    configIndex: unit.modelIndex,
    label: unit.config.label || unit.config.model,
    provider: unit.config.provider,
    modelKey: unit.config.modelKey || null,
    adapterProvider: unit.config.adapterProvider || unit.config.provider,
    curatedRoles: unit.config.curatedRoles || [],
    curatedMembership: !!unit.config.curatedMembership,
    catalogAvailability: unit.config.catalogAvailability ?? null,
    benchmarkSupport: unit.config.benchmarkSupport || 'unknown',
    visionCapability: unit.config.visionCapability || null,
    pricingAvailability: unit.config.pricingAvailability || null,
    lifecycle: unit.config.lifecycle || 'current',
    ...(norm.type === 'dataset' ? { datasetTask: unit.task.datasetCase.task, datasetCaseId: unit.task.datasetCase.id } : {}),
    taskId: unit.task.id,
    runIndex: unit.runIndex,
    egress: null,
    apply: null,
    verification: null,
    staticHealth: emptyStaticHealth(),
    claimed: null,
    sec: scanBenchmarkDiffForSecrets(''),
    outcome: RUN_OUTCOMES.ABANDONED,
    failureMode: toSpecFailureMode(RUN_OUTCOMES.ABANDONED),
    timingMs: { egress: 0, apply: 0, verify: 0, static: 0, total: 0 },
    error: reason,
    runStatus: 'skipped',
    runReason,
    costStatus: 'unavailable',
    worktreePath: null,
    ...getBenchmarkEffortRequestMetadata(unit.config.provider, {
      model: unit.config.model,
      effort: unit.config.effort,
    }),
  });

  const worker = async (unit) => {
    if (norm.type !== 'media' && unit.config.benchmarkSupport === 'unsupported') {
      const reason = `${unit.config.model} has no benchmark request adapter`;
      const rec = skippedRecord(unit, reason, 'unknown_model');
      try { track.onSkip?.(unit, 'unsupported-model', rec); } catch { /* non-fatal */ }
      return rec;
    }
    if ((norm.attachments.length || unit.task.datasetCase?.messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image'))) && unit.config.visionCapability?.effective === 'unsupported') {
      const reason = `${unit.config.model} cannot read images and was skipped`;
      const rec = skippedRecord(unit, reason, 'no_vision');
      try { track.onSkip?.(unit, 'incompatible-model', rec); } catch { /* non-fatal */ }
      return rec;
    }
    if (typeof deps.isCancelled === 'function' && deps.isCancelled()) {
      sawCancel = true;
      const rec = skippedRecord(unit, 'cancelled by user', 'provider_error');
      try { track.onSkip?.(unit, 'cancelled', rec); } catch { /* non-fatal */ }
      return rec;
    }
    const launch = await reserveLaunchSlot(unit);
    if (!launch.allowed) {
      capStopped = true;
      const rec = skippedRecord(unit, launch.reason, 'provider_error');
      try { track.onSkip?.(unit, 'cap', rec); } catch { /* non-fatal */ }
      return rec;
    }
    if (deps.isCancelled?.()) {
      reservedUsd -= launch.reservation;
      sawCancel = true;
      const rec = skippedRecord(unit, 'cancelled by user');
      track.onSkip?.(unit, 'cancelled', rec);
      return rec;
    }
    unit.projectedUSD = launch.reservation || null;
    const launchMeta = track.onLaunch?.(unit);
    if (launchMeta?.accepted !== true) return skippedRecord(unit, 'run claim rejected');
    unit.benchmarkRunId = launchMeta.runId;
    const record = await executeUnit(unit, {
      ...deps,
      projectRoot, getApiKey: deps.getApiKey, dryRun: deps.dryRun,
      dryRunResponder: deps.dryRunResponder, clock: deps.clock, norm,
      keepWorktrees: deps.keepWorktrees, onPhase: track.onPhase,
      artifactBaseDir: deps.artifactBaseDir,
      parseModelOutput: deps.parseModelOutput,
      applyToWorktree: deps.applyToWorktree,
      writeRawArtifact: deps.writeRawArtifact,
      scanRawText: deps.scanRawText,
      runVerification: deps.runVerification,
      createWorktree: deps.createWorktree,
      cleanupWorktree: deps.cleanupWorktree,
    });
    // Exactly one spec failure mode per run, stamped on the record.
    record.failureMode = toSpecFailureMode(record.outcome);
    const usage = record.egress?.usage || { input: 0, output: 0 };
    const imputed = norm.type === 'dataset' ? record.egress?.costUSD : norm.type === 'media' ? unit.projectedUSD : estimateImputedCostUSD({
      model: unit.config.model, tokIn: usage.input, tokOut: usage.output, tokCached: usage.cached,
      ...(deps.priceTable ? { priceTable: deps.priceTable } : {}),
    });
    record.imputedUSD = imputed;
    const runCost = imputed ?? record.egress?.costUSD ?? 0;
    accruedUsd += runCost;
    reservedUsd -= launch.reservation;
    const finishAccepted = track.onFinish?.(unit, record) === true;
    if (!finishAccepted) return null;
    // Corpus Phase 1 (#6754): the only executor integration point. The hook
    // receives raw derivation inputs in memory, constructs a fresh allowlisted
    // object, and stages only that validated object for the post-run choice.
    const corpusHook = deps.onCorpusRunCompleted || stageCompletedRunForCorpus;
    // Warm runs stay out of the corpus: contributions have no field for the
    // context load, so a 500k run would be compared against cold peers.
    if (deps.dryRun !== true && norm.type !== 'media' && !unit.preload) corpusHook(record, {
      consentKey: String(jobId),
      // Local only (never part of the contribution): lets the later review
      // attach its outcome to this run's contribution (schema v2).
      runId: unit.benchmarkRunId ?? record.benchmarkRunId ?? null,
      prompt: unit.task.prompt,
      fileNames: unit.task.files?.length ? unit.task.files : record.apply?.filesChanged,
      mode: norm.mode,
      contextMode: job.contextMode ?? job.config?.contextMode ?? job.config?.context_mode,
      modelConfigs: [{
        provider: unit.config.provider,
        model: unit.config.model,
        effort: unit.config.effort ?? record.effortRequested ?? null,
        contextMode: job.contextMode ?? job.config?.contextMode ?? job.config?.context_mode,
      }],
      verificationProvided: norm.type === 'dataset' ? record.datasetGrade?.score != null : Boolean(unit.task.verification),
    });
    return record;
  };

  let runRecords;
  try {
    runRecords = await scheduleRuns(
      units,
      { maxParallel: norm.maxParallel, maxPerProvider: norm.maxPerProvider },
      worker,
    );
  } catch (err) {
    markJobFailed(db, jobId, err.message, deps.executionOwner);
    return { ok: false, jobId, error: err.message };
  }

  runRecords = runRecords.filter(Boolean);
  const workerError = runRecords.find(record => record._error)?._error;
  if (workerError) {
    markJobFailed(db, jobId, workerError, deps.executionOwner);
    return { ok: false, jobId, error: workerError };
  }
  // The archive callback receives this transient value before this point. Keep
  // the historical runs[] result shape and never serialize response text there.
  for (const record of runRecords) {
    if (typeof record._responseText === 'string') record.visibleChars = Array.from(record._responseText).length;
    delete record._responseText;
  }
  saveJobRuns(db, jobId, runRecords, deps.executionOwner);

  // Group records by model config (modelIndex preserves label/effort identity).
  const modelGroups = norm.configs.map((config, modelIndex) => {
    const recs = runRecords.filter((r) => r && r.configIndex === modelIndex);
    const tasks = norm.tasks.map((task) => ({
      taskId: task.id,
      runs: recs.filter((r) => r.taskId === task.id),
    }));
    return {
      ...config,
      model: config.model,
      label: config.label || config.model,
      provider: config.provider,
      dataset: job.dataset,
      tasks,
    };
  });

  const timestamp = nowIso(deps.clock);
  const results = assembleResults(job, modelGroups, {
    type: norm.type,
    rubric: norm.rubric,
    mode: norm.mode,
    executionMode: norm.executionMode,
    runsPerModel: norm.runsPerModel,
    ks: norm.ks,
    concurrency: { maxParallel: norm.maxParallel, maxPerProvider: norm.maxPerProvider },
    timestamp,
  });

  if (norm.type === 'dataset') results.dataset = assembleDatasetResults(runRecords);

  const primaryModel = results.verdict?.picks?.bestOverall?.model || norm.configs[0]?.model || null;
  const cancelled = sawCancel || deps.isCancelled();
  const accepted = completeJob(db, jobId, results, { model: primaryModel, owner: deps.executionOwner, cancelled });

  if (accepted && typeof deps.onProgress === 'function') {
    try { deps.onProgress({ jobId, phase: 'complete', results, cancelled, capStopped }); } catch { /* non-fatal */ }
  }
  return { ok: true, accepted, jobId, results, cancelled, capStopped };
}
