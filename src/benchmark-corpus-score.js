// Community-comparison request bridge (#7541). Classification stays shared
// with contribution extraction, while the renderer supplies only the raw
// axis inputs it already presents for the selected model configuration.

import { classifyLanguage, classifyPromptCategory } from './benchmark-corpus-classifier.js';
import { getCorpusContributionState } from './benchmark-corpus-consent.js';
import { getSecret } from './vault.js';
import { CORPUS_LANGUAGES, CORPUS_PROMPT_CATEGORIES } from './benchmark-corpus-schema.js';

const DEFAULT_API_BASE_URL = 'https://api.sivants.com';
const REQUEST_TIMEOUT_MS = 10_000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function nullableNonNegativeNumber(value, path) {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new TypeError(`${path} must be a non-negative number or null`);
  return number;
}

function nullableBoundedNumber(value, max, path) {
  const number = nullableNonNegativeNumber(value, path);
  if (number !== null && number > max) throw new TypeError(`${path} must be at most ${max}`);
  return number;
}

function comparisonTask(job = {}) {
  const config = job.config && typeof job.config === 'object' ? job.config : {};
  const tasks = Array.isArray(config.tasks) ? config.tasks : [];
  const task = tasks[0] || {};
  const fileNames = Array.isArray(task.files) ? task.files
    : Array.isArray(task.promptFiles) ? task.promptFiles
      : Array.isArray(config.files) ? config.files
        : Array.isArray(config.promptFiles) ? config.promptFiles : [];
  return {
    prompt: task.prompt ?? job.prompt ?? config.prompt ?? config.task ?? config.body ?? '',
    fileNames,
  };
}

export function buildCorpusScoreRequest(job, input = {}) {
  if (!job || typeof job !== 'object') throw new TypeError('benchmark job is required');
  const model = String(input.model || '').trim();
  if (!model || model.length > 200) throw new TypeError('model must be a non-empty short string');
  const task = comparisonTask(job);
  const classified = ['api', 'agentic'].includes(input.mode)
    && CORPUS_LANGUAGES.includes(input.language)
    && CORPUS_PROMPT_CATEGORIES.includes(input.category)
    ? { mode: input.mode, language: input.language, category: input.category }
    : {
        mode: String(job.mode || job.config?.mode || '').trim().toLowerCase() === 'agentic' ? 'agentic' : 'api',
        language: classifyLanguage(task.fileNames),
        category: classifyPromptCategory(task.prompt),
      };
  let footprint = null;
  if (input.footprint !== null && input.footprint !== undefined) {
    const blastRadius = nullableNonNegativeNumber(input.footprint?.blastRadius, 'footprint.blastRadius');
    const duplicateFunctions = nullableNonNegativeNumber(input.footprint?.duplicateFunctions, 'footprint.duplicateFunctions');
    if (!Number.isInteger(blastRadius) || !Number.isInteger(duplicateFunctions)) {
      throw new TypeError('footprint values must be non-negative integers');
    }
    footprint = { blastRadius, duplicateFunctions };
  }
  const request = {
    mode: classified.mode,
    model,
    language: classified.language,
    category: classified.category,
    speedTotalMs: nullableNonNegativeNumber(input.speedTotalMs, 'speedTotalMs'),
    costUSD: nullableNonNegativeNumber(input.costUSD, 'costUSD'),
    footprint,
  };
  // goals.verified / goals.total and judge.quality exist only once the run is
  // reviewed; the server compares them to reviewed peers only. Omitted (not
  // null) when absent so an unreviewed request stays valid for an API that
  // predates schema v2.
  const completeness = nullableBoundedNumber(input.completeness, 1, 'completeness');
  const quality = nullableBoundedNumber(input.quality, 100, 'quality');
  if (completeness !== null) request.completeness = completeness;
  if (quality !== null) request.quality = quality;
  if (input.excludeContributionId !== null && input.excludeContributionId !== undefined) {
    const id = String(input.excludeContributionId);
    if (!UUID_V4.test(id)) throw new TypeError('excludeContributionId must be an opaque UUID v4');
    request.excludeContributionId = id;
  }
  return request;
}

export async function fetchCorpusScoreForJob({
  job,
  input,
  fetchImpl = globalThis.fetch,
  getSecretFn = getSecret,
  getContributionState = getCorpusContributionState,
  apiBaseUrl = DEFAULT_API_BASE_URL,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  // Defense in depth: the renderer performs the same gate before calling the
  // localhost route, but the process that owns the credential enforces it too.
  if (getContributionState().contributionDefault !== true) {
    return { statusCode: 403, body: { error: 'corpus_sharing_disabled' } };
  }
  const request = buildCorpusScoreRequest(job, input);
  let apiKey = null;
  try { apiKey = getSecretFn('sivants-api-key') || null; } catch { /* reported as unavailable */ }
  if (!apiKey || !apiKey.startsWith('sk_')) {
    return { statusCode: 503, body: { error: 'community_comparison_unavailable' } };
  }
  const options = {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  };
  if (typeof AbortSignal?.timeout === 'function') options.signal = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetchImpl(`${apiBaseUrl}/api/benchmark/corpus/score`, options);
  } catch {
    return { statusCode: 502, body: { error: 'community_comparison_unavailable' } };
  }
  let body = null;
  try { body = await response.json(); } catch { /* quiet protocol failure below */ }
  // Own-run percentile is contributor-tier: the account's first shared run
  // may simply not have landed yet. That is not an outage.
  if (response.status === 403 && body?.error === 'contributor_tier_required') {
    return { statusCode: 403, body: { error: 'contributor_tier_required' } };
  }
  if (!response.ok || !body || typeof body !== 'object' || Array.isArray(body)) {
    return { statusCode: 502, body: { error: 'community_comparison_unavailable' } };
  }
  return { statusCode: 200, body };
}
