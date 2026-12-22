// Benchmark Mode Phase 1 — canonical schema definitions for benchmark jobs.
// These are the authoritative shapes imported by queue.js and any future
// benchmark runner.

import { BENCHMARK_VERIFIED_VISION_MODELS } from './model-registry.js';
import { resolveVisionCapability } from './benchmark-model-resolver.js';

/** The string literal used as the job_type column value for benchmark rows. */
export const BENCHMARK_JOB_TYPE = 'benchmark';

/** Warm context loads and their token budgets (benchmark-warm-context.js). */
export const WARM_CONTEXT_LEVELS = Object.freeze({ '50k': 50_000, '200k': 200_000, '500k': 500_000 });

/** True for a context load that needs a real preload (anything but cold). */
export function isWarmContextLoad(contextLoad) {
  return Object.hasOwn(WARM_CONTEXT_LEVELS, String(contextLoad || '').trim().toLowerCase());
}

/** User-facing benchmark kinds. Code remains the backwards-compatible default. */
export const BENCHMARK_TYPES = Object.freeze(['code', 'prose', 'media', 'dataset']);

// Image Studio currently shares a module-level cancellation flag across requests.
export const MEDIA_MAX_PARALLEL = 1;

export function validateMediaBenchmarkAxes(config) {
  if (Object.hasOwn(config, 'variationCount')) throw new Error('Use runsPerModel for media variations');
  if (Array.isArray(config.tasks) && config.tasks.length > 1) throw new Error('media benchmarks accept one prompt; use runsPerModel for samples');
  const count = config.runs_per_model ?? config.runsPerModel;
  if (count !== undefined && (!Number.isSafeInteger(Number(count)) || Number(count) < 1)) throw new Error('media runsPerModel must be a positive integer');
  if (config.attachments?.length) throw new Error('media benchmark input attachments are not supported by this generation adapter');
}

export function normalizeBenchmarkMedia(value = {}) {
  const { mediaKind, prompt, aspectRatio, resolution, durationSec } = value;
  if (mediaKind !== 'image' && mediaKind !== 'video') throw new Error('mediaKind must be image or video');
  if (Object.hasOwn(value, 'variationCount')) throw new Error('Use runsPerModel for media variations');
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('media prompt is required');
  const ratio = /^(\d+):(\d+)$/.exec(String(aspectRatio || ''));
  if (!ratio || Number(ratio[1]) <= 0 || Number(ratio[2]) <= 0) throw new Error('media aspectRatio must be W:H');
  let dimensions = resolution;
  if (typeof resolution === 'string') {
    const pixels = /^(\d+)x(\d+)$/.exec(resolution);
    const tier = /^(480|720|1080|1440|2160)p$/.exec(resolution);
    if (pixels) dimensions = { width: Number(pixels[1]), height: Number(pixels[2]) };
    else if (tier) {
      const short = Number(tier[1]);
      const ar = Number(ratio[1]) / Number(ratio[2]);
      dimensions = ar >= 1 ? { width: Math.round(short * ar), height: short } : { width: short, height: Math.round(short / ar) };
    }
  }
  if (!Number.isSafeInteger(dimensions?.width) || !Number.isSafeInteger(dimensions?.height)
      || dimensions.width <= 0 || dimensions.height <= 0) throw new Error('media resolution needs positive pixel width and height');
  if (mediaKind === 'video' && (!Number.isFinite(durationSec) || durationSec <= 0)) throw new Error('video durationSec must be positive');
  return {
    mediaKind, prompt, aspectRatio,
    resolution: { width: dimensions.width, height: dimensions.height },
    generatorResolution: value.generatorResolution || (typeof resolution === 'string' ? resolution : `${dimensions.width}x${dimensions.height}`),
    durationSec: mediaKind === 'video' ? durationSec : null,
    container: value.container ?? null,
  };
}

export function resolveBenchmarkType(value, { provided = value !== undefined } = {}) {
  if (!provided) return 'code';
  if (BENCHMARK_TYPES.includes(value)) return value;
  throw new Error("type must be exactly 'code', 'prose', 'media', or 'dataset'");
}

/**
 * Validate and normalize the ordered rubric authored for a prose benchmark.
 * An omitted/empty rubric is intentionally allowed so callers can persist the
 * job with a warning; Orbit must never invent criteria on the user's behalf.
 */
export function normalizeBenchmarkRubric(value, { provided = value !== undefined } = {}) {
  if (!provided || value == null) return [];
  if (!Array.isArray(value)) throw new Error('rubric must be an array of criteria');
  return value.map((criterion, index) => {
    if (!criterion || typeof criterion !== 'object' || Array.isArray(criterion)) {
      throw new Error(`rubric criterion ${index + 1} must be an object`);
    }
    const label = String(criterion.label ?? '').trim();
    const passCondition = String(criterion.passCondition ?? criterion.pass_condition ?? criterion.condition ?? '').trim();
    if (!label) throw new Error(`rubric criterion ${index + 1} needs a label`);
    if (!passCondition) throw new Error(`rubric criterion ${index + 1} needs a pass condition`);
    return { label: label.slice(0, 120), passCondition: passCondition.slice(0, 2000) };
  });
}

/** How an API benchmark response is consumed after egress. */
export const BENCHMARK_RESPONSE_FORMATS = Object.freeze(['diff', 'raw']);

/**
 * Resolve the job-level response format without coercing invalid values.
 * Callers must pass `provided: false` only when the field was truly omitted.
 */
export function resolveBenchmarkResponseFormat(value, { provided = value !== undefined } = {}) {
  if (!provided) return 'diff';
  if (value === 'diff' || value === 'raw') return value;
  throw new Error("responseFormat must be exactly 'diff' or 'raw'");
}

/**
 * Required keys on a passAtK entry.
 * Shape: { k: number, value: number }
 *   k     — the k parameter (positive integer; typical: 1, 5, 10, 100)
 *   value — pass@k score in the closed interval [0.0, 1.0]
 */
export const PASS_AT_K_KEYS = Object.freeze(['k', 'value']);

/**
 * Required keys on the static{} results object stored in benchmark_jobs.results.
 *   model        — model identifier that was benchmarked
 *   dataset      — benchmark dataset name (e.g. "humaneval", "mbpp", "swebench")
 *   num_problems — total number of problems in the evaluated split (non-negative integer)
 *   pass_at_k    — Array<{ k: number, value: number }>, one entry per k value
 *   timestamp    — ISO 8601 string recording when the benchmark run completed
 */
export const STATIC_RESULT_KEYS = Object.freeze([
  'model',
  'dataset',
  'num_problems',
  'pass_at_k',
  'timestamp',
]);

/**
 * Validate a single passAtK entry.
 * @param {unknown} entry
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validatePassAtK(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { valid: false, errors: ['passAtK entry must be a non-null object'] };
  }
  const errors = [];
  if (typeof entry.k !== 'number' || !Number.isInteger(entry.k) || entry.k < 1) {
    errors.push('k must be a positive integer');
  }
  if (typeof entry.value !== 'number' || entry.value < 0 || entry.value > 1) {
    errors.push('value must be a number in [0.0, 1.0]');
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate a static results object against STATIC_RESULT_KEYS.
 * @param {unknown} results
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateStaticResults(results) {
  if (!results || typeof results !== 'object' || Array.isArray(results)) {
    return { valid: false, errors: ['static results must be a non-null object'] };
  }
  const errors = [];
  for (const key of STATIC_RESULT_KEYS) {
    if (!(key in results)) errors.push(`missing required key: ${key}`);
  }
  if (typeof results.model !== 'string' || !results.model.trim()) {
    errors.push('model must be a non-empty string');
  }
  if (typeof results.dataset !== 'string' || !results.dataset.trim()) {
    errors.push('dataset must be a non-empty string');
  }
  if (
    typeof results.num_problems !== 'number' ||
    !Number.isInteger(results.num_problems) ||
    results.num_problems < 0
  ) {
    errors.push('num_problems must be a non-negative integer');
  }
  if (!Array.isArray(results.pass_at_k)) {
    errors.push('pass_at_k must be an array');
  } else {
    for (let i = 0; i < results.pass_at_k.length; i++) {
      const { errors: entryErrors } = validatePassAtK(results.pass_at_k[i]);
      for (const e of entryErrors) errors.push(`pass_at_k[${i}]: ${e}`);
    }
  }
  if (typeof results.timestamp !== 'string' || !results.timestamp.trim()) {
    errors.push('timestamp must be a non-empty ISO 8601 string');
  }
  return { valid: errors.length === 0, errors };
}

// ===========================================================================
// Phase 1 API-mode execution additions (#3862)
// ---------------------------------------------------------------------------
// IMPORTANT naming note: STATIC_RESULT_KEYS above is the *aggregated results*
// object (model / dataset / num_problems / pass_at_k / timestamp) — the
// immutable per-model record assembled in S6. It is NOT the spec's "Layer 2
// Static Health" metrics. Those mechanical diff metrics get their own additive
// constant below (STATIC_HEALTH_KEYS) so the two concepts never collide.
// Everything here is additive: the S1 exports above are untouched.
// ===========================================================================

/** Benchmark methodology version this code implements. */
export const BENCHMARK_METHODOLOGY_VERSION = 'v1.0-api';

/** Phase-1 supported providers (spec §"Two Modes" config shape). */
export const PHASE1_PROVIDERS = Object.freeze([
  'anthropic', 'openai', 'gemini', 'deepseek', 'xai', 'ollama',
]);

/**
 * Vision capability inventory for the model ids exposed by Orbit's API-mode
 * provider adapters/catalog. Unknown ids fail closed. Anthropic and Gemini
 * adapters are multimodal families; OpenAI is kept explicit because its model
 * catalog can also contain text-only entries. DeepSeek and Ollama's benchmark
 * paths are currently text-only OpenAI-compatible adapters.
 */
export const BENCHMARK_VISION_MODELS = Object.freeze({
  ...BENCHMARK_VERIFIED_VISION_MODELS,
  gemini: BENCHMARK_VERIFIED_VISION_MODELS.google,
  deepseek: Object.freeze([]),
  ollama: Object.freeze([]),
});

export function benchmarkModelSupportsImages(config = {}) {
  return resolveVisionCapability(config).effective === 'supported';
}

/**
 * FROZEN output-format wrapper appended to every benchmark task prompt.
 * Defines the apply contract: the model returns EITHER a unified diff OR
 * full-file replacement blocks, nothing else. Frozen — changing it changes
 * results comparability, so treat edits as a methodology bump.
 */
export const BENCHMARK_OUTPUT_FORMAT = [
  '=== OUTPUT FORMAT (required — read carefully) ===',
  'Return ONLY your code changes, in ONE of these two formats. No prose, no',
  'explanation, no markdown outside the blocks described below.',
  '',
  'FORMAT A — Unified diff (preferred for edits to existing files).',
  'Emit a single git-apply-compatible unified diff inside a fenced block:',
  '```diff',
  'diff --git a/path/to/file b/path/to/file',
  '--- a/path/to/file',
  '+++ b/path/to/file',
  '@@ -start,len +start,len @@',
  ' unchanged context line',
  '-removed line',
  '+added line',
  '```',
  '',
  'FORMAT B — Full-file replacement (preferred for new files or full rewrites).',
  'For each file you create or replace, emit exactly:',
  '*** BEGIN FILE: relative/path/to/file ***',
  '<the entire file contents>',
  '*** END FILE ***',
  'Repeat the block for each additional file.',
  '',
  'Rules:',
  '- Use repository-relative paths with forward slashes.',
  '- Pick ONE format for your whole answer. Do not mix A and B.',
  '- Output nothing except the diff block (A) or the file blocks (B).',
].join('\n');

/**
 * Layer 2 — Static Health metric keys (spec §"Layer 2 — Static Health").
 * Purely mechanical, computed from the applied worktree diff. NO LLM.
 */
export const STATIC_HEALTH_KEYS = Object.freeze([
  'files_modified',        // count of files changed by the run
  'lines_added',           // raw added line count
  'lines_removed',         // raw removed line count
  'lines_changed',         // added + removed
  'new_dependencies',      // count of new entries added to dependency manifests
  'out_of_scope_files',    // files modified that were not mentioned in the prompt
  'in_scope_files',        // files modified that WERE mentioned in the prompt
  'lint_ran',              // boolean — was a linter available/run
  'lint_passed',           // boolean|null — lint exit status (null when not run)
  'lint_violations',       // number|null — violation count when parseable
]);

/** A zeroed Static Health object with every STATIC_HEALTH_KEYS key present. */
export function emptyStaticHealth() {
  return {
    files_modified: 0,
    lines_added: 0,
    lines_removed: 0,
    lines_changed: 0,
    new_dependencies: 0,
    out_of_scope_files: 0,
    in_scope_files: 0,
    lint_ran: false,
    lint_passed: null,
    lint_violations: null,
  };
}

/**
 * Failure Mode Classification (spec §"Failure Mode Classification").
 * The agentic-only states (tool_loop_exhaustion, completion_with_retries) are
 * produced ONLY by the internal agentic executor path (#4471) — the API-mode
 * Phase 1 executor never emits them.
 */
export const RUN_OUTCOMES = Object.freeze({
  CLEAN_COMPLETION: 'clean_completion',                 // ran, verification passed
  CLEAN_COMPLETION_NO_VERIFY: 'clean_completion_no_verify', // ran, no verification cmd
  PARTIAL_COMPLETION: 'partial_completion',             // output but apply incomplete
  VERIFICATION_FAILED: 'verification_failed',           // applied, verification failed
  HARNESS_FAILURE: 'harness_failure',                   // apply/parse failed
  API_ERROR: 'api_error',                               // egress returned an error
  STALLED_TIMEOUT: 'stalled_timeout',                   // verification timed out
  ABANDONED: 'abandoned',                               // cancelled
  HARD_CRASH: 'hard_crash',                             // spec taxonomy: nothing usable produced/applied
  // ── agentic-only states (#4471, internal executor path) ──
  TOOL_LOOP_EXHAUSTION: 'tool_loop_exhaustion',         // agent hit its max tool-call turns
  COMPLETION_WITH_RETRIES: 'completion_with_retries',   // agent finished, but only after retrying
});

/** The agentic-only subset of RUN_OUTCOMES (#4471). */
export const AGENTIC_RUN_OUTCOMES = Object.freeze([
  RUN_OUTCOMES.TOOL_LOOP_EXHAUSTION,
  RUN_OUTCOMES.COMPLETION_WITH_RETRIES,
]);

// ── Spec failure-mode taxonomy (#4429) ─────────────────────────────────────
// The frozen 7-state terminal taxonomy every benchmark run must land in
// exactly once. Internal RUN_OUTCOMES are finer-grained; toSpecFailureMode()
// collapses them onto this set for the benchmark_runs.failure_mode column.
export const SPEC_FAILURE_MODES = Object.freeze([
  'clean_completion',
  'clean_completion_no_verify',
  'verification_failed',
  'api_error',
  'hard_crash',
  'stalled_timeout',
  'abandoned',
]);

/** Collapse an internal RUN_OUTCOMES value onto the 7-state spec taxonomy. */
export function toSpecFailureMode(outcome) {
  switch (outcome) {
    case RUN_OUTCOMES.CLEAN_COMPLETION:
    case RUN_OUTCOMES.CLEAN_COMPLETION_NO_VERIFY:
    case RUN_OUTCOMES.VERIFICATION_FAILED:
    case RUN_OUTCOMES.API_ERROR:
    case RUN_OUTCOMES.STALLED_TIMEOUT:
    case RUN_OUTCOMES.ABANDONED:
    case RUN_OUTCOMES.HARD_CRASH:
      return outcome;
    // Parse/apply failures produced no usable applied change — hard_crash.
    case RUN_OUTCOMES.PARTIAL_COMPLETION:
    case RUN_OUTCOMES.HARNESS_FAILURE:
      return RUN_OUTCOMES.HARD_CRASH;
    // Agentic-only states (#4471) collapse onto the frozen 7-state taxonomy:
    // a tool-loop exhaustion is a stall; a retried completion still completed.
    case RUN_OUTCOMES.TOOL_LOOP_EXHAUSTION:
      return RUN_OUTCOMES.STALLED_TIMEOUT;
    case RUN_OUTCOMES.COMPLETION_WITH_RETRIES:
      return RUN_OUTCOMES.CLEAN_COMPLETION;
    default:
      return RUN_OUTCOMES.HARD_CRASH;
  }
}

const _SUCCESS_OUTCOMES = new Set([
  RUN_OUTCOMES.CLEAN_COMPLETION,
  RUN_OUTCOMES.CLEAN_COMPLETION_NO_VERIFY,
  RUN_OUTCOMES.COMPLETION_WITH_RETRIES, // agentic-only (#4471): finished after retries
]);

/** True when an outcome counts as a "pass" for pass@k aggregation. */
export function isPassingOutcome(outcome) {
  return _SUCCESS_OUTCOMES.has(outcome);
}

/** Canonical run-record key set (one per model x task x run iteration). */
export const RUN_RECORD_KEYS = Object.freeze([
  'model', 'label', 'provider', 'taskId', 'runIndex',
  'egress', 'apply', 'verification', 'staticHealth',
  'outcome', 'timingMs', 'error',
]);

// ── Pass@k estimation ─────────────────────────────────────────────────────

/** log(n!) via lgamma — stable for the binomial ratio below. */
function _lgamma(z) {
  // Lanczos approximation (g=7, n=9) — accurate to ~1e-13 for z>0.
  const g = 7;
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    // reflection
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - _lgamma(1 - z);
  }
  z -= 1;
  let x = c[0];
  for (let i = 1; i < g + 2; i++) x += c[i] / (z + i);
  const t = z + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
}

function _logBinom(n, k) {
  if (k < 0 || k > n) return -Infinity;
  return _lgamma(n + 1) - _lgamma(k + 1) - _lgamma(n - k + 1);
}

/**
 * Unbiased pass@k point estimate (Chen et al. 2021, the field-standard
 * HumanEval estimator): pass@k = 1 - C(n-c, k) / C(n, k).
 *   n — total samples for the problem
 *   c — number of correct samples
 *   k — k parameter (clamped to n)
 * For k=1 this collapses to c/n. Returns a number in [0,1].
 */
export function computePassAtK(n, c, k) {
  n = Math.max(0, Math.floor(n));
  c = Math.min(n, Math.max(0, Math.floor(c)));
  k = Math.max(1, Math.floor(k));
  if (n === 0) return 0;
  if (k >= n) return c > 0 ? 1 : 0;
  if (n - c < k) return 1; // not enough failures to fill k slots -> guaranteed hit
  // 1 - C(n-c,k)/C(n,k), computed in log space for stability.
  const logRatio = _logBinom(n - c, k) - _logBinom(n, k);
  return 1 - Math.exp(logRatio);
}

// ── Beta-binomial posterior (spec §"Beta-binomial Pass@k") ────────────────

/**
 * Regularized incomplete beta I_x(a,b) via Lentz continued fraction
 * (Numerical Recipes betai). Used for Beta-distribution CDF / quantiles.
 */
function _betacf(x, a, b) {
  const FPMIN = 1e-300, EPS = 1e-12, MAXIT = 200;
  const qab = a + b, qap = a + 1, qam = a - 1;
  let c = 1, d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAXIT; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d; h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c; h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

/** Beta CDF: I_x(a,b). Returns probability in [0,1]. */
export function betaCdf(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const lbeta = _lgamma(a + b) - _lgamma(a) - _lgamma(b);
  const front = Math.exp(lbeta + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) return (front * _betacf(x, a, b)) / a;
  return 1 - (front * _betacf(1 - x, b, a)) / b;
}

/** Beta quantile (inverse CDF) via bisection. */
export function betaQuantile(p, a, b) {
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  let lo = 0, hi = 1;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (betaCdf(mid, a, b) < p) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Beta-binomial pass@k for a single k value. Couples the unbiased point
 * estimate (value) with a Bayesian credible interval from the Beta(c+1,
 * n-c+1) posterior over the per-sample success rate — the spec's
 * "beta-binomial Pass@k estimation with proper confidence intervals".
 * Returns the authoritative { k, value } shape plus informational fields.
 */
export function passAtKBetaBinomial(n, c, k, ciLevel = 0.90) {
  const value = computePassAtK(n, c, k);
  const a = c + 1, b = (n - c) + 1; // Beta posterior on success rate (uniform prior)
  const tail = (1 - ciLevel) / 2;
  const pLow = betaQuantile(tail, a, b);
  const pHigh = betaQuantile(1 - tail, a, b);
  // Map the rate CI through the pass@k transform (monotonic in success rate).
  const ciLow = computePassAtK(n, Math.round(pLow * n), k);
  const ciHigh = computePassAtK(n, Math.round(pHigh * n), k);
  return {
    k,
    value: Number(value.toFixed(6)),
    n,
    c,
    ciLow: Number(ciLow.toFixed(6)),
    ciHigh: Number(ciHigh.toFixed(6)),
    ciLevel,
    posteriorMean: Number((a / (a + b)).toFixed(6)),
  };
}

/**
 * Build the pass_at_k array (authoritative {k,value} entries) for a problem,
 * one entry per requested k. ks default to [1].
 */
export function buildPassAtKEntries(n, c, ks = [1]) {
  const uniq = [...new Set(ks.map((k) => Math.max(1, Math.floor(k))))].sort((x, y) => x - y);
  return uniq.map((k) => passAtKBetaBinomial(n, c, k));
}
