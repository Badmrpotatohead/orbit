// Run: node --test src/modules/benchmark-mode.smoke.test.js
//
// Smoke-tests every benchmark-mode.js render path with a minimal DOM stub and
// a STUBBED fetch carrying canned fixtures (#4444): one running job, one
// complete job with an evaluation, one complete job without a review, and a
// jobs list. The module is a classic browser script (IIFE on window), loaded
// via eval with window/document/localStorage/fetch stubbed.
//
// Mock honesty boundary: every test explicitly sets or clears
// localStorage['orbit-bench-mock'] — no test relies on inherited state.
// Test 1 walks the design-mock surface (flag ON); test 2 proves the default
// (flag OFF) renders real data with zero unbadged mock values, exercises the
// payload allowlist, the run-monitor state mapping, the fixture verdict, the
// not-reviewed-yet state, and null-archetype rendering.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MODEL_REGISTRY } from '../model-registry.js';

// ── DOM + localStorage stubs ────────────────────────────────────────────────
const mockScrollEl = { scrollTop: 0 };
const mockProjectRailEl = { scrollTop: 0 };
const shell = {
  _innerHTML: '',
  get innerHTML() { return this._innerHTML; },
  set innerHTML(v) {
    this._innerHTML = v;
    mockScrollEl.scrollTop = 0;
    mockProjectRailEl.scrollTop = 0;
  },
  querySelector: (selector) => {
    if (selector === '.bench-scroll') return mockScrollEl;
    if (selector === '.bench-project-rail-body') return mockProjectRailEl;
    return null;
  }
};
const styleEl = { textContent: '', id: '' };
globalThis.document = {
  head: { appendChild() {} },
  createElement: () => styleEl,
  getElementById: (id) => (id === 'benchmark-mode-shell' ? shell : null),
};
const _store = new Map();
globalThis.localStorage = {
  getItem: (k) => (_store.has(k) ? _store.get(k) : null),
  setItem: (k, v) => _store.set(k, String(v)),
  removeItem: (k) => _store.delete(k),
  clear: () => _store.clear(),
};
globalThis.window = globalThis;
globalThis.ORBIT_MODEL_REGISTRY = MODEL_REGISTRY;
globalThis.innerWidth = 1024;
globalThis.state = {
  activeProject: { slug: 'orbit' },
  statuses: [
    { slug: 'orbit', project: 'Orbit', path: 'C:/Orbit' },
    { slug: 'benchmark-sandbox', project: 'Benchmark Sandbox', path: 'C:/Benchmark Sandbox' },
  ],
};
globalThis.getActiveProject = () => globalThis.state.activeProject;
globalThis.BENCH_AGENT_MODEL_RULES = {
  'claude-code': { providers: ['anthropic'] },
  'codex-cli': { providers: ['openai'] },
  antigravity: { providers: ['google'] },
  aider: { providers: ['openai', 'anthropic', 'google', 'deepseek', 'ollama'] },
};
globalThis.BENCH_MODEL_CATALOG = {
  anthropic: [
    { id: 'claude-sonnet-5', provider: 'anthropic', displayName: 'Sonnet 5', modelKey: 'anthropic:claude-sonnet-5', curated: true, curatedMembership: true, benchmarkSupport: 'supported', visionCapability: { effective: 'supported' }, lifecycle: 'current' },
    { id: 'claude-opus-4-7', provider: 'anthropic', displayName: 'Opus 4.7', modelKey: 'anthropic:claude-opus-4-7', curated: false, curatedMembership: false, benchmarkSupport: 'unknown', visionCapability: { effective: 'unknown' }, lifecycle: 'deprecated' },
  ],
  openai: [{ id: 'gpt-5.6-sol', provider: 'openai', displayName: 'GPT-5.6 Sol', curated: true, modelKey: 'openai:gpt-5.6-sol', curatedRoles: ['high', 'coordinatorReview'] }],
  deepseek: [{ id: 'deepseek-v4-pro', provider: 'deepseek', displayName: 'DeepSeek V4 Pro', curated: true, modelKey: 'deepseek:deepseek-v4-pro', requiresApiKey: true, hasApiKey: false }],
  google: [{ id: 'gemini-3.1-pro-preview', provider: 'google', displayName: 'Gemini 3.1 Pro Preview', curated: true, modelKey: 'google:gemini-3.1-pro-preview', lifecycle: 'preview' }],
  xai: [{ id: 'grok-4.6', provider: 'xai', displayName: 'Grok 4.6', curated: true, modelKey: 'xai:grok-4.6', benchmarkSupport: 'unknown', visionCapability: { effective: 'unknown' }, requiresApiKey: true, hasApiKey: true }],
  ollama: [{ id: 'qwen2.5-coder:32b', provider: 'ollama', displayName: 'Qwen 32B' }],
};
const EFFORT_CAPABILITIES = {
  mappingVersion: 'fixture',
  capabilities: {
    'anthropic:claude-sonnet-5': { selectable: true, acceptedCanonicalTiers: ['low', 'medium', 'high'] },
    'anthropic:claude-opus-4-7': { selectable: true, acceptedCanonicalTiers: ['low', 'medium', 'high'] },
    'openai:gpt-5.6-sol': { selectable: true, acceptedCanonicalTiers: ['low', 'medium', 'high'] },
    'deepseek:deepseek-v4-pro': { selectable: true, acceptedCanonicalTiers: ['high'] },
    'google:gemini-3.1-pro-preview': { selectable: true, acceptedCanonicalTiers: ['low', 'medium', 'high'] },
    'xai:grok-4.6': { selectable: true, acceptedCanonicalTiers: ['low', 'medium', 'high'] },
    'ollama:qwen2.5-coder:32b': { selectable: false, acceptedCanonicalTiers: [] },
  },
};

// ── Fixtures (shapes mirror the real routes; values are fixture-distinct) ──
const JOB_RUNNING = {
  id: 1, project: 'orbit', status: 'running', mode: 'api',
  prompt: 'Fixture job: fix the log parser ordering',
  verificationCmd: 'npm test -- parser', execMode: 'background', capUsd: 10,
  configs: [
    { label: 'Alpha', provider: 'anthropic', model: 'model-a' },
    { label: 'Beta', provider: 'openai', model: 'model-b' },
  ],
  runsPerModel: 2, goals: ['Order entries by timestamp', 'Keep the public API'],
  createdAt: '2026-07-01 05:00:00', startedAt: '2026-07-01 05:00:05', completedAt: null,
};
const RUNS_RUNNING = [
  { id: 11, jobId: 1, configLabel: 'Alpha', provider: 'anthropic', model: 'model-a', sampleIndex: 0, status: 'done', failureMode: 'clean_completion', det: { verify: { passed: true, ran: true }, tokIn: 1200, tokOut: 400, costUSD: 0.012, timeS: 3.5 } },
  { id: 12, jobId: 1, configLabel: 'Alpha', provider: 'anthropic', model: 'model-a', sampleIndex: 1, status: 'running', det: null },
  { id: 13, jobId: 1, configLabel: 'Beta', provider: 'openai', model: 'model-b', sampleIndex: 0, status: 'queued', det: null },
  { id: 14, jobId: 1, configLabel: 'Beta', provider: 'openai', model: 'model-b', sampleIndex: 1, status: 'failed', failureMode: 'api_error', error: 'provider 500', det: null },
];
const mkDet = (over) => ({
  goals: { verified: 0, claimed: 2, total: 2 },
  verify: { pass: 2, runs: [true, true] },
  tokIn: 1200, tokOut: 400, costUSD: 0.02, marginalUSD: 0.02, imputedUSD: 0.02,
  timeS: 6.4, linesAdded: 8, linesRemoved: 2, files: 1, outOfScope: 0,
  lint: 'clean', types: 'not run', memtrace: null, authMode: 'api', contextLoad: 'cold',
  ...over,
});
const mkResult = (over) => ({
  id: 'Alpha', name: 'model-a', by: 'anthropic', color: '#336699',
  det: mkDet(),
  claimed: { schemaVersion: 1, goals: [
    { index: 0, goal: 'Order entries by timestamp', complete: 2, partial: 0, skipped: 0, samples: 2 },
    { index: 1, goal: 'Keep the public API', complete: 2, partial: 0, skipped: 0, samples: 2 },
  ], runs: [] },
  judge: null, sec: { tier: 'none', disqualify: false, findings: [] },
  variance: { level: 'low', note: 'samples agreed' },
  goalDetail: [{ index: 0, goal: 'Order entries by timestamp' }, { index: 1, goal: 'Keep the public API' }],
  qualityDims: [], reviewerVerdict: null,
  runStates: [
    { id: 21, sampleIndex: 0, status: 'done', failureMode: 'clean_completion' },
    { id: 22, sampleIndex: 1, status: 'done', failureMode: 'clean_completion' },
  ],
  ...over,
});
const reviewedResult = (over) => mkResult({
  judge: { quality: 88.5, honesty: 'match', runsReviewed: 2 },
  goalDetail: [
    { index: 0, goal: 'Order entries by timestamp', full: 2, partial: 0, missed: 0, notes: [{ runId: 21, status: 'full', note: 'sorted stably', evidence: 'parser.js:14' }] },
    { index: 1, goal: 'Keep the public API', full: 2, partial: 0, missed: 0, notes: [] },
  ],
  qualityDims: [
    { runId: 21, name: 'readability', score: 90, note: 'fixture readability note' },
    { runId: 21, name: 'maintainability', score: 84, note: 'fixture maintainability note' },
    { runId: 21, name: 'intent recovery', score: 88, note: 'fixture intent-recovery note' },
  ],
  reviewerVerdict: [{ runId: 21, verdict: 'Fixture reviewer verdict text.' }],
  synthesis: 'Fixture synthesis: Alpha is the pick.', disputes: [],
  ...over,
});
const PICKED_RESULTS = { verdict: { picks: { bestOverall: { model: 'model-a' } } } };
const JOB_DONE = {
  ...JOB_RUNNING,
  id: 2,
  status: 'completed',
  prompt: 'Fixture job: reviewed benchmark',
  completedAt: '2026-07-01 06:00:00',
  results: {
    ...PICKED_RESULTS,
    perModel: [{ effortRequested: 'medium', effortRequestApplied: false, effortSkipReason: 'capability_unknown' }],
  },
};
const JOB_DONE_SECOND = { ...JOB_RUNNING, id: 4, project: 'hereforit', status: 'completed', mode: 'agentic', contextMode: 'clean', prompt: 'Fixture job: second reviewed benchmark', completedAt: '2026-07-01 08:00:00', results: { ...PICKED_RESULTS, contextMode: 'clean', verdict: { ...PICKED_RESULTS.verdict, contextMode: 'clean' } } };
const JOB_UNREVIEWED = { ...JOB_RUNNING, id: 3, status: 'completed', prompt: 'Fixture job: awaiting review', completedAt: '2026-07-01 07:00:00' };
const JOB_EFFORT_SWEEP = {
  ...JOB_RUNNING,
  id: 6,
  status: 'completed',
  prompt: 'Fixture job: one task across effort levels',
  completedAt: '2026-07-01 09:00:00',
  configs: ['low', 'medium', 'high'].map((effort) => ({
    label: `Sonnet 5 · ${effort}`, provider: 'anthropic', model: 'claude-sonnet-5', effort,
  })),
};
const EVALUATION = { evaluator_model: 'fixture-eval', consolidator_model: 'fixture-eval', seq: 1, created_at: '2026-07-01 06:05:00', synthesis: 'Fixture synthesis: Alpha is the pick.', disputes: [], consolidate_error: null };
const RESULTS_DONE = {
  jobId: 2, status: 'completed', evaluation: EVALUATION,
  results: [
    reviewedResult({
      effortRequested: 'medium', effortRequestApplied: false, effortSkipReason: 'capability_unknown',
      // det.timeS/costUSD/memtrace are config totals/maxima over its runs;
      // perRun is the median single run the community comparison must use.
      det: mkDet({
        memtrace: { blastRadius: 7, dups: 2, structuralBasis: 'baseline-graph' },
        perRun: { sampleSize: 2, timeS: 3.1, costUSD: 0.011, footprint: { blastRadius: 4, dups: 1 } },
      }),
      reviewPerRun: { sampleSize: 2, completeness: 0.75, quality: 86 },
      judge: { quality: 88.5, honesty: 'match', runsReviewed: 2, channels: [
        { evaluatorModel: 'fixture-judge-a', quality: 90, runsReviewed: 2 },
        { evaluatorModel: 'fixture-judge-b', quality: 87, runsReviewed: 2 },
      ], disputedRuns: [] },
      reviewerVerdict: [
        { runId: 21, evaluatorModel: 'fixture-judge-a', quality: 90, verdict: 'Judge A fixture verdict.' },
        { runId: 21, evaluatorModel: 'fixture-judge-b', quality: 87, verdict: 'Judge B fixture verdict.' },
      ],
    }),
    reviewedResult({ id: 'Beta', name: 'model-b', by: 'openai', color: '#228877', det: mkDet({ costUSD: 0.05, imputedUSD: 0.05, marginalUSD: 0.05, timeS: 9.1 }), judge: { quality: 71, honesty: 'match', runsReviewed: 2 } }),
  ],
};
// Sweep design fidelity: Alpha measured on 2 of 3 screens; Beta's build never started.
const JOB_FIDELITY = { ...JOB_DONE, id: 7, prompt: 'Fixture job: design fidelity', sweepFidelity: { enabled: true, surfaces: null, provider: 'auto' } };
const RESULTS_FIDELITY = {
  ...RESULTS_DONE,
  jobId: 7,
  results: [
    { ...RESULTS_DONE.results[0], det: { ...RESULTS_DONE.results[0].det, sweep: {
      fidelity: 81.5, reason: null, attemptedRuns: 2, measuredRuns: 2, measuredSurfaces: 2, totalSurfaces: 3,
      surfaces: [
        { id: 'settings.main', status: 'diff', score: 63, high: 1, med: 1, low: 4 },
        { id: 'home.dashboard', status: 'match', score: 100, high: 0, med: 0, low: 0 },
        { id: 'billing.<script>', status: 'failed-capture', score: null, high: 0, med: 0, low: 0 },
      ],
    } } },
    { ...RESULTS_DONE.results[1], det: { ...RESULTS_DONE.results[1].det, sweep: { fidelity: null, reason: 'preview-failed', attemptedRuns: 2, measuredRuns: 0, surfaces: [] } } },
  ],
};
// Per-run scores: Alpha is consistently far ahead of Beta across both runs.
const perRunState = (id, quality, verified, costUSD, timeS) => ({
  id, sampleIndex: id % 2, status: 'done', failureMode: 'clean_completion',
  scoreInputs: { costUSD, timeS, memtrace: null, sweep: null },
  review: { goalsVerified: verified, goalsTotal: 2, quality, honesty: 'match' },
});
const JOB_PER_RUN = { ...JOB_DONE, id: 8, prompt: 'Fixture job: per-run scored', results: { perModel: [] } };
const RESULTS_PER_RUN = {
  ...RESULTS_DONE,
  jobId: 8,
  results: [
    { ...RESULTS_DONE.results[0], judge: { quality: 91, honesty: 'match', runsReviewed: 2 }, det: { ...RESULTS_DONE.results[0].det, goals: { verified: 2, claimed: 2, total: 2 } },
      runStates: [perRunState(81, 92, 2, 0.01, 3.0), perRunState(82, 90, 2, 0.011, 3.2)] },
    { ...RESULTS_DONE.results[1], judge: { quality: 40, honesty: 'match', runsReviewed: 2 }, det: { ...RESULTS_DONE.results[1].det, goals: { verified: 0, claimed: 2, total: 2 } },
      runStates: [perRunState(83, 41, 0, 0.05, 9.0), perRunState(84, 39, 0, 0.052, 9.4)] },
  ],
};
const RESULTS_UNREVIEWED = {
  jobId: 3, status: 'completed', evaluation: null,
  results: [mkResult(), mkResult({ id: 'Beta', name: 'model-b', by: 'openai', color: '#228877' })],
};
const RESULTS_EFFORT_SWEEP = {
  jobId: 6, status: 'completed', evaluation: EVALUATION,
  results: [
    reviewedResult({ id: 'Sonnet 5 · low', name: 'Sonnet 5 · low', effortRequested: 'low', effortRequestApplied: true, det: mkDet({ timeS: 3.2, imputedUSD: 0.01, costUSD: 0.01 }), judge: { quality: 70, honesty: 'match', runsReviewed: 2 } }),
    reviewedResult({ id: 'Sonnet 5 · medium', name: 'Sonnet 5 · medium', effortRequested: 'medium', effortRequestApplied: false, effortSkipReason: 'capability_unknown', det: mkDet({ timeS: 5.8, imputedUSD: 0.03, costUSD: 0.03 }), judge: { quality: 82, honesty: 'match', runsReviewed: 2 } }),
    reviewedResult({ id: 'Sonnet 5 · high', name: 'Sonnet 5 · high', effortRequested: 'high', effortRequestApplied: true, det: mkDet({ timeS: 10.4, imputedUSD: 0.07, costUSD: 0.07 }), judge: { quality: 93, honesty: 'match', runsReviewed: 2 } }),
  ],
};
const PROSE_RUBRIC = [
  { label: 'Voice boundary', passCondition: 'Never uses the word cure' },
  { label: 'Food identity', passCondition: 'Correctly identifies salmon' },
];
const JOB_PROSE = {
  ...JOB_RUNNING, id: 5, status: 'completed', type: 'prose', responseFormat: 'raw',
  prompt: 'Answer as Ember about the photo.', verificationCmd: null, goals: null, rubric: PROSE_RUBRIC,
  completedAt: '2026-07-01 09:00:00',
};
const proseResult = (id, name, verdicts) => ({
  id, name, by: id === 'Alpha' ? 'anthropic' : 'openai', type: 'prose', responseFormat: 'raw',
  det: { criteria: { passed: verdicts.filter((verdict) => verdict === 'pass').length, graded: 2, total: 2 }, tokIn: 100, tokOut: 40, costUSD: 0.01, imputedUSD: 0.01, marginalUSD: 0.01, timeS: 2 },
  judge: { quality: verdicts.every((verdict) => verdict === 'pass') ? 100 : 50, honesty: null, runsReviewed: 1 },
  sec: { tier: 'none', disqualify: false, findings: [] }, variance: { level: 'low', note: 'single sample' },
  rubric: PROSE_RUBRIC,
  criterionDetail: PROSE_RUBRIC.map((criterion, index) => ({
    index, criterion, pass: verdicts[index] === 'pass' ? 1 : 0, fail: verdicts[index] === 'fail' ? 1 : 0,
    verdicts: [{ runId: id === 'Alpha' ? 51 : 52, index, verdict: verdicts[index], note: `${criterion.label} ${verdicts[index]}.`, evidence: index ? '"salmon"' : '"This looks like salmon"' }],
  })),
  qualityDims: [], reviewerVerdict: [{ runId: 51, verdict: 'Rubric complete.' }], runStates: [],
});
const RESULTS_PROSE = {
  jobId: 5, status: 'completed', evaluation: EVALUATION,
  results: [proseResult('Alpha', 'model-a', ['pass', 'pass']), proseResult('Beta', 'model-b', ['pass', 'fail'])],
};

// ── fetch stub (records POST bodies for the allowlist assertions) ──────────
const postLog = [];
const getLog = [];
let jobsListMode = 'normal'; // 'normal' | 'empty'
let corpusStateFixture = { contributionDefault: false, awaitingChoice: false, savedCount: 0, pendingCount: 0, sentCount: 0, failedCount: 0, comparisonContexts: [] };
let communityScoreFailure = false;
let communityScoreFixture = {
  speed: { available: true, percentile: 73, sampleSize: 42, matchTier: 'exact', confidence: 'high' },
  cost: { available: true, percentile: 61, sampleSize: 38, matchTier: 'exact', confidence: 'high' },
  footprint: { available: true, percentile: 54, sampleSize: 31, matchTier: 'broadened:no-category', confidence: 'medium' },
  completeness: { available: true, percentile: 66, sampleSize: 24, matchTier: 'exact', confidence: 'medium' },
  quality: { available: false, percentile: null, sampleSize: 6, matchTier: 'broadest', confidence: 'insufficient' },
};
const driftAxis = (current, previous, currentSample = 12, previousSample = 11) => ({
  available: true,
  current,
  previous,
  delta: current - previous,
  sampleSize: { current: currentSample, previous: previousSample },
});
const unavailableDriftAxis = (currentSample, previousSample) => ({
  available: false,
  current: null,
  previous: null,
  delta: null,
  sampleSize: { current: currentSample, previous: previousSample },
});
const driftRow = (mode) => ({
  model: 'gpt-5.6-sol',
  mode,
  resolution: driftAxis(mode === 'api' ? 0.8 : 0.7, 0.6),
  cost: mode === 'api' ? unavailableDriftAxis(6, 9) : driftAxis(0.04, 0.05),
  speed: driftAxis(mode === 'api' ? 800 : 1200, mode === 'api' ? 1000 : 1100),
  footprint: driftAxis(mode === 'api' ? 4 : 8, mode === 'api' ? 5 : 7),
});
let communityDriftFixture = {
  periods: { current: '2026-08', previous: '2026-07', timezone: 'UTC' },
  models: [driftRow('api'), driftRow('agentic')],
};
const boardAxis = (value, sampleSize = 24) => (value === null
  ? { available: false, value: null, sampleSize: 4, confidence: 'insufficient' }
  : { available: true, value, sampleSize, confidence: sampleSize >= 30 ? 'high' : 'medium' });
const boardWindow = ({ runs = 24, resolution = 0.7, completeness = 0.75, quality = 81, cost = 0.0123, speed = 64000, footprint = 5 } = {}) => ({
  runs,
  resolution: boardAxis(resolution),
  completeness: boardAxis(completeness),
  quality: boardAxis(quality),
  cost: boardAxis(cost),
  speed: boardAxis(speed),
  footprint: boardAxis(footprint),
});
let communityBoardTier = 'baseline';
const communityBoardFixture = {
  window: { start: '2026-08-25T00:00:00.000Z', end: '2026-09-24T00:00:00.000Z', days: 30, timezone: 'UTC' },
  filter: { category: 'all', language: 'all' },
  models: [
    { model: 'gpt-5.6-sol', mode: 'api', ...boardWindow({ resolution: 0.62, cost: 0.02 }) },
    { model: 'gpt-5.6-sol', mode: 'agentic', ...boardWindow({ resolution: 0.81, cost: null }) },
  ],
};
const communityLaunchFixture = {
  reports: [{
    model: 'gpt-5.6-sol',
    claim: { benchmark: 'SWE-bench Verified', claimedPercent: 82, source: 'https://example.com/launch', publishedAt: '2026-09-10' },
    firstWeekComplete: true,
    realWorld: [{ mode: 'api', firstWeek: boardWindow({ runs: 12, resolution: 0.71 }), sinceLaunch: boardWindow({ runs: 40, resolution: 0.68 }) }],
  }],
};
let communityDriftBehavior = 'ready';
let communityDriftDeferred = null;
const CONTRIBUTION_ID = '123e4567-e89b-42d3-a456-426614174000';
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  const method = (opts.method || 'GET').toUpperCase();
  const respond = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
  if (method === 'POST') {
    postLog.push({ url: u, body: opts.body ? JSON.parse(opts.body) : null });
    if (u === '/api/benchmark/corpus/score') {
      return communityScoreFailure
        ? respond({ error: 'community_comparison_unavailable' }, 503)
        : respond(communityScoreFixture);
    }
    if (/\/api\/benchmark\/corpus\/consent\//.test(u)) return respond({
      ...corpusStateFixture,
      contributed: opts.body && JSON.parse(opts.body).decision === 'contribute',
      contributions: [{ id: CONTRIBUTION_ID, models: ['model-a'], mode: 'api', language: 'unknown', category: 'other' }],
    });
    if (u === '/api/benchmark/corpus/default') {
      corpusStateFixture = { ...corpusStateFixture, contributionDefault: !!JSON.parse(opts.body).enabled };
      return respond(corpusStateFixture);
    }
    if (u === '/api/benchmark/corpus/everyday-default') {
      corpusStateFixture = { ...corpusStateFixture, everydayDefault: !!JSON.parse(opts.body).enabled };
      return respond(corpusStateFixture);
    }
    if (u === '/api/benchmark/jobs') return respond({ id: 1, status: 'running', started: true }, 201);
    if (u === '/api/benchmark/sandbox-project') return respond({
      created: true, slug: 'benchmark-sandbox',
      project: { slug: 'benchmark-sandbox', project: 'Benchmark Sandbox', path: 'C:/Benchmark Sandbox' },
    }, 201);
    if (/\/jobs\/\d+\/review$/.test(u)) return respond({ ok: true, jobId: 3, evaluation: EVALUATION, results: RESULTS_DONE.results });
    if (/\/jobs\/\d+\/cancel$/.test(u)) return respond({ jobId: 1, cancelRequested: true, alreadyTerminal: false }, 202);
    return respond({ error: `unexpected POST ${u}` }, 404);
  }
  getLog.push(u);
  if (u.startsWith('/api/benchmark/corpus/state')) return respond(corpusStateFixture);
  if (u.startsWith('/api/benchmark/corpus/boards')) {
    const params = new URLSearchParams(u.split('?')[1] || '');
    const sliced = (params.get('category') || 'all') !== 'all' || (params.get('language') || 'all') !== 'all';
    if (sliced && communityBoardTier === 'baseline') return respond({ error: 'contributor_tier_required' }, 403);
    return respond({ ...communityBoardFixture, access: { tier: communityBoardTier } });
  }
  if (u === '/api/benchmark/corpus/launch') return respond(communityLaunchFixture);
  if (u === '/api/benchmark/corpus/drift') {
    if (communityDriftBehavior === 'pending') {
      return new Promise((resolve, reject) => { communityDriftDeferred = { resolve, reject, respond }; });
    }
    if (communityDriftBehavior === 'error') return respond({ error: 'community_trends_unavailable' }, 503);
    return respond(communityDriftFixture);
  }
  if (/\/jobs\/2\/results$/.test(u)) return respond(RESULTS_DONE);
  if (/\/jobs\/3\/results$/.test(u)) return respond(RESULTS_UNREVIEWED);
  if (/\/jobs\/5\/results$/.test(u)) return respond(RESULTS_PROSE);
  if (/\/jobs\/6\/results$/.test(u)) return respond(RESULTS_EFFORT_SWEEP);
  if (/\/jobs\/7\/results$/.test(u)) return respond(RESULTS_FIDELITY);
  if (/\/jobs\/8\/results$/.test(u)) return respond(RESULTS_PER_RUN);
  if (u === '/api/benchmark/datasets') return respond({ datasets: [{ id: 'a'.repeat(64), name: 'Store copy <script>', caseCount: 12 }] });
  if (/\/jobs\/9\/results$/.test(u)) return respond({ dataset: { summaries: [{ task: 'copy', config: 'low', n: 12, validPct: 1, meanScore: 0.8, ungraded: 0, truncated: 0, refusals: 0, p50ms: 2, p90ms: 5, usdPerCall: 0.001, meanIn: 123 }], cases: [{ task: 'copy', caseId: '<script>', config: 'low', runIndex: 0, runId: 90, grade: { score: 1, grader: 'schema_only' } }] } });
  if (/\/jobs\/9$/.test(u)) return respond({ job: { ...JOB_DONE, id: 9, type: 'dataset' }, runs: [] });
  if (u === '/api/benchmark/effort-capabilities') return respond(EFFORT_CAPABILITIES);
  if (u.startsWith('/api/benchmark/replays?')) return respond({ replays: [{ id: 'orbit-fixture', title: 'Replay fixture', promptNumber: 'fixture', saved: true }] });
  if (u.startsWith('/api/benchmark/replays/orbit-fixture?')) return respond({ id: 'orbit-fixture',
    prompt_text: 'Original shipped task', base_commit: 'a'.repeat(40), hidden_tests: ['tests/hidden.test.mjs'],
    verify_command: 'node --test tests/hidden.test.mjs', notes: '#7955 and #8027 tests pin names the prompt never specifies.' });
  if (/\/jobs\/1$/.test(u)) return respond({
    job: JOB_RUNNING,
    runs: RUNS_RUNNING,
    counts: { requested: 4, attempted: 2, completed: 1, skipped: 0, failed: 1 },
  });
  if (/\/jobs\/2$/.test(u)) return respond({ job: JOB_DONE, runs: [] });
  if (/\/jobs\/3$/.test(u)) return respond({ job: JOB_UNREVIEWED, runs: [] });
  if (/\/jobs\/5$/.test(u)) return respond({ job: JOB_PROSE, runs: [] });
  if (/\/jobs\/6$/.test(u)) return respond({ job: JOB_EFFORT_SWEEP, runs: [] });
  if (/\/jobs\/7$/.test(u)) return respond({ job: JOB_FIDELITY, runs: [] });
  if (/\/jobs\/8$/.test(u)) return respond({ job: JOB_PER_RUN, runs: [] });
  if (u.startsWith('/api/agent-scorecard/everyday/')) return respond(everydayFixture(u));
  if (u === '/api/benchmark/jobs' || u.startsWith('/api/benchmark/jobs?')) {
    return respond({ jobs: jobsListMode === 'empty' ? [] : [JOB_DONE_SECOND, JOB_DONE, JOB_UNREVIEWED, JOB_RUNNING] });
  }
  return respond({ error: `unexpected GET ${u}` }, 404);
};

// #8586 — Everyday view fixtures (GET /api/agent-scorecard/everyday/*).
function everydayFixture(u) {
  const path = u.split('?')[0].replace('/api/agent-scorecard/everyday/', '');
  if (path === 'scorecard') {
    return { ok: true, runFloor: 5, rows: [
      { label: 'Codex · gpt-6.1-sol', runs: 20, shipped: 6, partialAgent: 1, failedAgent: 2, notAgentFault: 11, unknown: 0,
        shippedPct: 6 / 9, partialPct: 1 / 9, failedPct: 2 / 9, unknownShare: 0, stuckPct: 0.1, stuckSessions: 2,
        medianTimeToShipMs: 1_200_000, toolErrorsPerRun: 0.5, costPerShippedRunUsd: 1.25, enoughRuns: true, notice: null, unknownNote: null },
      { label: 'Claude Code · claude-opus-5-5', runs: 3, shipped: 1, partialAgent: 0, failedAgent: 0, notAgentFault: 0, unknown: 2,
        shippedPct: 1, partialPct: 0, failedPct: 0, unknownShare: 2 / 3, stuckPct: null, stuckSessions: 0,
        medianTimeToShipMs: null, toolErrorsPerRun: null, costPerShippedRunUsd: null, enoughRuns: false, notice: 'not enough runs yet',
        unknownNote: 'Fault attribution needs attention: over 20% of these runs have an unknown fault.' },
    ] };
  }
  if (path === 'sessions') {
    return { ok: true, total: 1, stuckTotal: 1, sessions: [{ sessionId: 'run:42', client: 'codex-cli', label: 'Codex · gpt-6.1-sol',
      startedAt: '2026-11-26T10:00:00.000Z', calls: 6, errors: 1, durationMs: 9100, outcome: 'failed', probablyStuck: true }] };
  }
  if (path.startsWith('sessions/')) {
    return { ok: true, session: { sessionId: 'run:42', client: 'codex-cli', label: 'Codex · gpt-6.1-sol', startedAt: '2026-11-26T10:00:00.000Z',
      durationMs: 9100, outcome: 'failed', probablyStuck: true, runId: 42, truncated: false, timeline: [
        { index: 0, tool: 'orbit_read_file', result: 'ok', durationMs: 120, offsetMs: 0, intent: 'Read <the> config', stuck: 'repeat' },
        { index: 1, tool: 'orbit_git_status', result: 'error', durationMs: 40, offsetMs: 9000, intent: null, stuck: null },
      ] } };
  }
  if (path === 'tool-health') {
    return { ok: true, previousPeriod: { since: '2026-10-28T12:00:00.000Z', until: '2026-11-27T12:00:00.000Z' }, tools: [
      { server: 'orbit', tool: 'orbit_read_file', calls: 40, errors: 12, errorRate: 0.3, p50Ms: 40, p95Ms: 900, lastBeforeAgentFailure: 2,
        worse: true, worseOn: ['error rate'], byAgent: [{ label: 'Codex · gpt-6.1-sol', calls: 40, errors: 12, errorRate: 0.3, p50Ms: 40, p95Ms: 900, lastBeforeAgentFailure: 2 }] },
    ] };
  }
  if (path === 'gaps') {
    return { ok: true, intents: 0, gapIntents: 0, groups: [], intentField: { on: false, hint: 'Turn on the intent field to see gaps: set the project setting toolIntentField to true.' } };
  }
  return { ok: false, error: `unexpected everyday path ${path}` };
}

const settle = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 5)); };

// Load the score engine first (as the browser does), then the UI module.
await import('./benchmark-score.js');
if (!globalThis.window.BenchScore) throw new Error('BenchScore did not attach');
const code = await readFile(new URL('./benchmark-mode.js', import.meta.url), 'utf8');
(0, eval)(code);

const checks = [];
function check(name, fn) {
  shell.innerHTML = '';
  fn();
  if (!shell.innerHTML || shell.innerHTML.length < 500) throw new Error(`${name}: suspiciously empty render (${shell.innerHTML.length} chars)`);
  if (!shell.innerHTML.includes('data-bench-project-rail="true"')) throw new Error(`${name}: project rail missing`);
  if (shell.innerHTML.includes('bench-project-picker')) throw new Error(`${name}: removed project picker rendered`);
  checks.push(name);
}

test('benchmark-mode: design-mock walk-through (BENCH_DEV_MOCK on)', async () => {
  localStorage.setItem('orbit-bench-mock', '1');

  check('home (mock)', () => globalThis.renderBenchmarkMode());
  if (!shell.innerHTML.includes('runs shared')) throw new Error('mock contributing pill missing under BENCH_DEV_MOCK');
  check('nav:new (guided default)', () => globalThis._benchNav('new'));
  // wizard walk-through
  check('wiz:goal select', () => globalThis._benchW('goal', 'quality'));
  check('wiz:next blocked w/o text', () => { globalThis._benchW('next'); globalThis._benchNav('new'); });
  globalThis._benchW('next'); // step 0 -> 1
  check('wiz:step task', () => globalThis._benchNav('new'));
  check('wiz:example fills text', () => { globalThis._benchW('example'); if (!shell.innerHTML.includes('Orbit will send this')) throw new Error('sharpen preview missing'); });
  check('wiz:exact hides preview', () => { globalThis._benchW('howSent', 'exact'); if (shell.innerHTML.includes('Orbit will send this')) throw new Error('preview should hide'); });
  globalThis._benchW('howSent', 'sharpen');
  globalThis._benchW('next'); // -> models
  check('wiz:models', () => { globalThis._benchNav('new'); if (!shell.innerHTML.includes('Curated models')) throw new Error('curated surface missing'); });
  check('wiz:toggle model', () => globalThis._benchW('toggle', 'anthropic:claude-sonnet-5'));
  globalThis._benchW('toggle', 'openai:gpt-5.6-sol');
  globalThis._benchW('next'); // -> careful
  check('wiz:careful n=5', () => globalThis._benchW('n', 5));
  globalThis._benchW('next'); // -> review
  check('wiz:review', () => { globalThis._benchNav('new'); if (!shell.innerHTML.includes("Here's the plan")) throw new Error('review missing'); });

  // start now POSTs the payload and binds the monitor to the returned id
  const postsBefore = postLog.length;
  globalThis._benchW('start');
  await settle();
  check('wiz:start -> real run monitor', () => globalThis._benchNav('run'));
  if (!shell.innerHTML.includes('Running benchmark')) throw new Error('real monitor missing after wizard start');
  const wizPost = postLog[postsBefore];
  if (!wizPost || wizPost.url !== '/api/benchmark/jobs') throw new Error('wizard start did not POST /api/benchmark/jobs');
  // wizard sends the user's EXACT words — sharpen is visual-only
  assert.equal(wizPost.body.prompt, 'the logs in the sandbox viewer keep jumping around and showing out of order, can you fix it');

  // mock run-monitor variants require an unbound monitor (explicit null id)
  check('run:mock preview picker', () => { globalThis._benchNav('run', null); if (!shell.innerHTML.includes('mock preview')) throw new Error('mock preview picker missing'); });
  check('run:variant running', () => { globalThis._benchRunVariant('running'); if (!shell.innerHTML.includes('Running benchmark')) throw new Error('running header missing'); });
  check('run:variant failed', () => { globalThis._benchRunVariant('failed'); if (!shell.innerHTML.includes('Failed')) throw new Error('plain failure copy missing'); });
  check('run:variant agentic', () => { globalThis._benchRunVariant('agentic'); if (!shell.innerHTML.includes('wt-7f3a')) throw new Error('worktree chip missing'); });
  check('run:variant errored', () => { globalThis._benchRunVariant('errored'); if (!shell.innerHTML.includes("couldn't reach their provider")) throw new Error('errored banner missing'); });
  check('run:variant partial', () => globalThis._benchRunVariant('partial'));

  check('wiz:back nav', () => { globalThis._benchNav('new'); globalThis._benchW('back'); });
  check('nav:new (advanced door)', () => globalThis._benchB('door', 'advanced'));
  if (!shell.innerHTML.includes('Provider default') || !shell.innerHTML.includes('>Low<')
    || !shell.innerHTML.includes('>Medium<') || !shell.innerHTML.includes('>High<')) {
    throw new Error('API effort control options missing');
  }
  globalThis._benchB('rowField', 0, 'provider', 'ollama');
  globalThis._benchB('rowField', 0, 'effort', 'high');
  if (!shell.innerHTML.includes('support a selectable reasoning level') || !/value="high"[^>]*disabled/.test(shell.innerHTML)) {
    throw new Error('unsupported-model effort state must be disabled and explained');
  }
  check('builder:mode agentic', () => globalThis._benchB('mode', 'agentic'));
  check('builder:addRow', () => globalThis._benchB('addRow'));
  check('builder:removeRow', () => globalThis._benchB('removeRow', 0));
  check('builder:rowField', () => globalThis._benchB('rowField', 0, 'agent', 'codex-cli'));
  check('builder:n=1 (warning)', () => globalThis._benchB('n', 1));
  check('builder:axis', () => globalThis._benchB('axis', 'cost', 'prioritize'));
  check('builder:axisTmpl', () => globalThis._benchB('axisTmpl', 'Refactor'));
  check('builder:rubric cycle', () => globalThis._benchB('rubric', 'scope'));
  check('builder:ctx labels', () => {
    globalThis._benchB('ctx', '200k');
    const ctxLabels = ['Cold start', 'Light session', 'Working session', 'Marathon session'];
    for (const label of ctxLabels) {
      if (!shell.innerHTML.includes(label)) throw new Error(`context label missing: ${label}`);
    }
    if (shell.innerHTML.includes('Warm · 50k')) throw new Error('old warm label still present');
    const unique = new Set(ctxLabels);
    if (unique.size !== ctxLabels.length) throw new Error('duplicate primary context-load labels');
  });
  check('builder:contribute', () => globalThis._benchB('contribute'));
  check('builder:cap over', () => globalThis._benchB('cap', '1')); // est > 1 → over-cap path
  check('builder:door guided (wizard)', () => { globalThis._benchB('door', 'guided'); if (!shell.innerHTML.includes('Step ')) throw new Error('wizard missing'); });
  check('builder:door advanced', () => globalThis._benchB('door', 'advanced'));

  // verdict (mock design-review states — V.jobId unset)
  check('verdict:complete', () => { globalThis._benchNav('verdict'); if (!shell.innerHTML.includes('Your Orbit Score')) throw new Error('hero missing'); if (!shell.innerHTML.includes('MISMATCH')) throw new Error('liar cell missing'); if (!shell.innerHTML.includes('Disqualified from the auto-pick')) throw new Error('hazard strip missing'); });
  check('verdict:weight change recomputes', () => { globalThis._benchV('weight', 'cost', 'prioritize'); if (!shell.innerHTML.includes('Custom')) throw new Error('custom template missing'); });
  check('verdict:template', () => globalThis._benchV('template', 'Refactor'));
  check('verdict:hero receipts', () => { globalThis._benchV('hero'); if (!shell.innerHTML.includes('per-axis receipts')) throw new Error('receipts toggle missing'); });
  check('verdict:open liar drilldown', () => { globalThis._benchV('open', 'qwen'); if (!shell.innerHTML.includes('Claimed complete —') || !shell.innerHTML.includes('reviewer found otherwise')) throw new Error('liar banner missing'); if (!shell.innerHTML.includes('complete (FALSE)')) throw new Error('claimed-vs-verified missing'); });
  check('verdict:open hazard drilldown', () => { globalThis._benchV('open', 'gpt'); if (!shell.innerHTML.includes('Committed secret')) throw new Error('sec finding missing'); });
  check('act:fix flow (hazard)', () => { globalThis._benchV('act', 'gpt', 'fix'); if (!shell.innerHTML.includes('review before sending')) throw new Error('fix prompt missing'); if (!shell.innerHTML.includes('Re-scan for secrets')) throw new Error('fix loop steps missing'); });
  check('act:fix queue -> mock done', () => { globalThis._benchV('actDo'); if (!shell.innerHTML.includes('Fix queued (mock)')) throw new Error('mock-done missing'); globalThis._benchV('actClose'); });
  check('act:apply hazard blocks branch/main', () => { globalThis._benchV('act', 'gpt', 'apply'); if (!shell.innerHTML.includes('BLOCKED · SECRET')) throw new Error('block badges missing'); if (!shell.innerHTML.includes('apply the unfixed diff')) throw new Error('ack checkbox missing'); });
  check('act:apply hazard needs ack', () => { globalThis._benchV('actTarget', 'sandbox'); if (!shell.innerHTML.includes('pointer-events:none')) throw new Error('apply should be disabled pre-ack'); globalThis._benchV('actAck'); if (shell.innerHTML.includes('pointer-events:none')) throw new Error('apply should enable after ack'); globalThis._benchV('actClose'); });
  check('act:apply clean run stays visibly mock', () => { globalThis._benchV('act', 'sonnet', 'apply'); if (shell.innerHTML.includes('BLOCKED · SECRET')) throw new Error('clean run should not block'); globalThis._benchV('actTarget', 'main'); if (!shell.innerHTML.includes('Apply to main')) throw new Error('main target missing'); globalThis._benchV('actDo'); if (!shell.innerHTML.includes('Design preview — not applied (mock)')) throw new Error('Apply Winner design-mock must show the preview-only state'); globalThis._benchV('actClose'); });
  check('verdict:plot view', () => { globalThis._benchV('view', 'plot'); if (!shell.innerHTML.includes('HOW TO READ')) throw new Error('plot missing'); globalThis._benchV('view', 'grid'); });
  check('verdict:noverify', () => { globalThis._benchV('state', 'noverify'); if (!shell.innerHTML.includes('No verification command') || !shell.innerHTML.includes('— read only')) throw new Error('noverify state missing'); });
  check('verdict:memoff', () => { globalThis._benchV('state', 'memoff'); if (!shell.innerHTML.includes('turn on')) throw new Error('memtrace nudge missing'); if (shell.innerHTML.includes('the feature, measured')) throw new Error('showcase should hide when memtrace off'); });
  check('verdict:inprogress', () => { globalThis._benchV('state', 'inprogress'); if (!shell.innerHTML.includes('Benchmark in progress')) throw new Error('inprogress missing'); });
  check('verdict:empty', () => { globalThis._benchV('state', 'empty'); if (!shell.innerHTML.includes('No benchmarks yet')) throw new Error('empty missing'); globalThis._benchV('state', 'complete'); });
  // history / corpus / data — full mock surfaces
  check('history:full view', () => { globalThis._benchNav('history'); if (!shell.innerHTML.includes('Your track record')) throw new Error('history missing'); if (!shell.innerHTML.includes('It depends on the work')) throw new Error('per-category winners missing'); });
  check('history:cat filter', () => { globalThis._benchHistCat('UI work'); if (shell.innerHTML.includes('Fix flaky auth redirect test')) throw new Error('filter not applied'); globalThis._benchHistCat('All'); });
  check('corpus:full view', () => { globalThis._benchNav('corpus'); if (!shell.innerHTML.includes('One week later')) throw new Error('launch report missing'); if (!shell.innerHTML.includes('model drift')) throw new Error('drift section missing'); });
  check('corpus:low-confidence category', () => { globalThis._benchCorpusCat('security'); if (!shell.innerHTML.includes('hint, not a ruling')) throw new Error('low-conf caveat missing'); globalThis._benchCorpusCat('all'); });
  check('data:settings view', () => { globalThis._benchNav('data'); if (!shell.innerHTML.includes('Never leaves your machine')) throw new Error('never list missing'); if (!shell.innerHTML.includes('saved on this computer')) throw new Error('waiting status missing'); if (!shell.innerHTML.includes('data-corpus-default-toggle')) throw new Error('default toggle missing'); if (!shell.innerHTML.includes('Turns off future contribution')) throw new Error('revoke copy missing'); });
  check('verdict:consent moment present', () => { globalThis._benchNav('verdict'); globalThis._benchV('state', 'complete'); if (!shell.innerHTML.includes('metrics to the corpus?')) throw new Error('consent card missing'); });
  check('compare:delta table', () => { globalThis._benchNav('compare'); if (!shell.innerHTML.includes('Compare two benchmarks')) throw new Error('compare missing'); if (!shell.innerHTML.includes('different tasks')) throw new Error('task-difference honesty missing'); });
  check('coldwarm:degradation curves', () => {
    globalThis._benchNav('coldwarm');
    if (!shell.innerHTML.includes('Cold vs warm')) throw new Error('coldwarm missing');
    if (!shell.innerHTML.includes('WARM (real sessions)')) throw new Error('zone labels missing');
    ['Cold start', 'Light session', 'Working session', 'Marathon session'].forEach((label) => {
      if (!shell.innerHTML.includes(label)) throw new Error(`coldwarm axis missing: ${label}`);
    });
    if (shell.innerHTML.includes('Warm · 50k')) throw new Error('old warm label still present');
  });
  check('nav:home again', () => globalThis._benchNav('home'));

  // value-only actions must not blank the shell or throw
  globalThis._benchB('prompt', 'test prompt');
  globalThis._benchB('verify', 'npm run build');
  globalThis._benchB('capLive', '15');
  globalThis._benchB('rowLabel', 0, 'Renamed');

  if (checks.length < 50) throw new Error(`expected the full walk-through, got ${checks.length} checks`);
  await settle();
});

test('benchmark-mode: default real-data render has no unbadged mock values', async () => {
  localStorage.removeItem('orbit-bench-mock');
  const MOCK_MARKERS = [
    'runs shared',            // nav contributing pill (mock aggregate)
    'GPT-5.5 (Codex)',        // mock leaderboard entry
    'Confetti on task complete', // mock run name
    'GPT-5.6 launched',       // mock corpus teaser
    'It depends on the work', // mock per-category analysis
  ];
  const assertNoMock = (page) => {
    for (const marker of MOCK_MARKERS) {
      assert.ok(!shell.innerHTML.includes(marker), `${page}: unbadged mock value "${marker}" rendered in real-data mode`);
    }
  };

  jobsListMode = 'empty';
  globalThis.innerWidth = 1024;
  check('home (real empty)', () => globalThis.renderBenchmarkMode());
  await settle();
  globalThis._benchNav('home');
  await settle();
  assert.ok(shell.innerHTML.includes('data-bench-home-intro="true"'), 'home: live intro block missing');
  const intro = shell.innerHTML.slice(
    shell.innerHTML.indexOf('data-bench-home-intro="true"'),
    shell.innerHTML.indexOf('Pick up where you left off'),
  );
  assert.ok(intro.includes('Benchmark Mode'), 'home: intro explainer title missing');
  assert.ok(intro.includes('build → run → verdict → review → apply the winner'), 'home: run-flow explainer missing');
  assert.ok(intro.includes('API') && intro.includes('Agentic'), 'home: API/Agentic explainer missing');
  assert.ok(!intro.includes('New benchmark') && !intro.includes('Guided setup'), 'home: intro must not duplicate CTA buttons');
  assert.ok(!shell.innerHTML.includes('data-bench-real-top-models="true"'), 'home empty: top-models markup must be absent');
  assert.ok(!shell.innerHTML.includes('GPT-5.5 (Codex)'), 'home empty: mock leaderboard name leaked');
  assertNoMock('home empty');

  jobsListMode = 'normal';
  check('home (real)', () => globalThis.renderBenchmarkMode());
  await settle();
  globalThis._benchNav('home');
  await settle();
  assert.ok(shell.innerHTML.includes('Fixture job: reviewed benchmark'), 'home: real jobs missing');
  assert.ok(shell.innerHTML.includes('data-bench-real-top-models="true"'), 'home: real top-models markup missing');
  assert.ok(shell.innerHTML.includes('model-a'), 'home: real picked model missing');
  assert.ok(shell.innerHTML.includes('2 of 2 picks'), 'home: tiny sample must render count context');
  assert.ok(!shell.innerHTML.includes('100%'), 'home: tiny sample must not render naked percentages');
  assertNoMock('home');

  check('history (real)', () => globalThis._benchNav('history'));
  await settle();
  globalThis._benchNav('history');
  assert.ok(shell.innerHTML.includes('Your track record'), 'history: title missing');
  assert.ok(shell.innerHTML.includes('Fixture job: awaiting review'), 'history: real jobs missing');
  assert.ok(shell.innerHTML.includes('data-bench-context-mode="clean"'), 'history: agentic context-mode chip missing');
  assert.ok(shell.innerHTML.includes('Not reviewed yet'), 'history: completed-without-review row must say Not reviewed yet');
  assert.ok(shell.innerHTML.includes('No winner yet'), 'history: running row must say No winner yet');
  assert.ok(shell.innerHTML.includes('supported reasoning setting for this model'), 'history: unapplied effort notice missing');
  assertNoMock('history');

  // Community is real data now (boards/launch/drift from the corpus API); the
  // design-mock boards render only under BENCH_DEV_MOCK.
  check('corpus (real)', () => globalThis._benchNav('corpus'));
  await settle();
  assert.ok(!shell.innerHTML.includes('Sample data.'), 'corpus: real mode must not badge real data as a sample');
  assert.ok(!shell.innerHTML.includes('Opus 4.7') && !shell.innerHTML.includes('One week later'), 'corpus: mock board/launch leaked into real mode');
  assertNoMock('corpus');

  check('data (real, empty waiting list)', () => globalThis._benchNav('data'));
  assert.ok(shell.innerHTML.includes('0 contributions saved on this computer'), 'data: real mode must show honestly empty waiting status');
  assert.ok(!shell.innerHTML.includes('Confetti on task complete'), 'data: mock log leaked into real mode');
});

test('benchmark-mode: project override is local and sandbox creation is explicit', async () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis.state.activeProject = { slug: 'orbit' };
  globalThis.state.statuses = [
    { slug: 'orbit', project: 'Orbit', path: 'C:/Orbit' },
    { slug: 'another-project', project: 'Another Project', path: 'C:/Another' },
  ];
  globalThis.renderBenchmarkMode();
  assert.ok(shell.innerHTML.includes('Create a Sandbox project'), 'sandbox action should be visible only when absent');
  assert.ok(shell.innerHTML.includes('data-bench-project-rail="true"'), 'project rail should be rendered for benchmark screens');
  assert.ok(shell.innerHTML.includes('data-bench-project="another-project"'), 'registered projects should appear as project rail rows');
  assert.ok(!shell.innerHTML.includes('bench-project-picker'), 'the removed project picker should not render');

  globalThis._benchProjectSelect('another-project');
  globalThis._benchHelpers.builderInit();
  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');
  globalThis._benchB('addRow');
  globalThis._benchB('addRow');
  globalThis._benchB('prompt', 'Override project payload');
  const before = postLog.length;
  globalThis._benchB('run');
  await settle();
  assert.equal(postLog[before].body.project, 'another-project', 'new benchmarks must use the local override');
  assert.equal(state.activeProject.slug, 'orbit', 'Benchmark selection must not mutate Mission Control state');

  globalThis._benchProjectSelect('__mission-control__');
  assert.equal(state.activeProject.slug, 'orbit', 'clearing the override preserves Mission Control selection');
  const beforeCreate = postLog.length;
  await globalThis._benchCreateSandboxProject();
  assert.equal(postLog[beforeCreate].url, '/api/benchmark/sandbox-project', 'sandbox creation must be explicit and use its dedicated endpoint');
  assert.ok(state.statuses.some((project) => project.slug === 'benchmark-sandbox'), 'new sandbox should be added to the local project rail state');
  assert.ok(shell.innerHTML.includes('data-bench-project="benchmark-sandbox"'), 'new sandbox should render as a project rail row');
  assert.ok(!shell.innerHTML.includes('Create a Sandbox project'), 'existing sandbox must render as a normal project without a duplicate action');
});

test('benchmark-mode: project rail mirrors the Mission Control sidebar — status partition, folder groups, color dots (#7149)', async () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis.state.activeProject = { slug: 'orbit' };
  globalThis.state.statuses = [
    { slug: 'orbit', project: 'Orbit', color: '#336699' },
    { slug: 'sunset-paused', project: 'Sunset', project_status: 'paused' },
    { slug: 'shipped-one', project: 'Shipped One', project_status: 'shipped' },
    { slug: 'hidden-one', project: 'Hidden One', hiddenUntilBuilt: true },
    { slug: 'grouped-a', project: 'Grouped A', group: 'Studio' },
    { slug: 'grouped-b', project: 'Grouped B', group: 'Studio' },
  ];

  // Guard first: renderSidebar()'s globals are entirely absent from this DOM
  // stub (never defined anywhere else in this file) — the rail must still
  // render, not throw, when _projectGroups/_projectGroupColors/
  // _sortByProjectOrder/getProjectColorHex are all undefined.
  assert.equal(typeof globalThis._projectGroups, 'undefined', 'test setup assumption: sidebar globals absent');
  globalThis.renderBenchmarkMode();
  await settle();
  assert.ok(shell.innerHTML.includes('data-bench-project-rail="true"'), 'rail must render with sidebar globals undefined');
  assert.ok(shell.innerHTML.includes('data-bench-project="orbit"'), 'ungrouped projects still render when _projectGroups is unavailable');
  assert.ok(!shell.innerHTML.includes('data-bench-group='), 'no folder rows can render without the _projectGroups global');

  // Now provide the real sidebar globals and confirm the rail reuses them.
  globalThis._projectGroups = ['Studio'];
  globalThis._projectGroupColors = { Studio: '#8844ff' };
  globalThis._isGroupCollapsed = () => false;
  globalThis._setGroupCollapsed = () => {};
  globalThis._sortByProjectOrder = (items) => items;
  globalThis.getProjectColorHex = (slug) => (slug === 'grouped-a' ? '#00ff00' : null);
  try {
    globalThis.renderBenchmarkMode();
    await settle();

    // Status partition: hiddenUntilBuilt is excluded outright; active is
    // expanded by default while paused/shipped sections exist but collapsed.
    assert.ok(!shell.innerHTML.includes('data-bench-project="hidden-one"'), 'hiddenUntilBuilt project must never render, even collapsed');
    assert.ok(shell.innerHTML.includes('data-bench-project="orbit"'), 'active project should render');
    assert.ok(shell.innerHTML.includes('class="sb-section-head open" data-section="ACTIVE"'), 'Active section must be expanded by default');
    assert.ok(shell.innerHTML.includes('class="sb-section-head" data-section="PAUSED"'), 'Paused section must be collapsed by default');
    assert.ok(shell.innerHTML.includes('class="sb-section-head" data-section="SHIPPED"'), 'Shipped section must be collapsed by default');
    assert.ok(shell.innerHTML.includes('data-bench-project="sunset-paused"'), 'paused rows still render in markup (CSS collapses the section body)');
    assert.ok(shell.innerHTML.includes('data-bench-project="shipped-one"'), 'shipped rows still render in markup (CSS collapses the section body)');

    // Folder groups: read directly from _projectGroups / _projectGroupColors,
    // nested under a folder row, never re-fetched or duplicated.
    assert.ok(shell.innerHTML.includes('data-bench-group="Studio"'), 'group with members in a section renders a folder row');
    assert.ok(shell.innerHTML.includes('sb-group-name" style="color:#8844ff">Studio</span>'), 'group name should tint with its group color');
    const groupBlockStart = shell.innerHTML.indexOf('data-bench-group="Studio"');
    const groupBlockEnd = shell.innerHTML.indexOf('</li>', groupBlockStart);
    const groupBlock = shell.innerHTML.slice(groupBlockStart, groupBlockEnd);
    assert.ok(groupBlock.includes('data-bench-project="grouped-a"') && groupBlock.includes('data-bench-project="grouped-b"'), 'grouped projects nest inside their folder row');

    // Color dots: explicit s.color wins; getProjectColorHex(slug) is the
    // fallback when s.color is absent; both are read live, never cached.
    assert.ok(shell.innerHTML.includes('background:#336699'), 'explicit project color should render as the row dot');
    assert.ok(shell.innerHTML.includes('background:#00ff00'), 'getProjectColorHex fallback should render when s.color is absent');

    // Selection highlighting still works for a row nested inside a folder group.
    globalThis._benchProjectSelect('grouped-a');
    await settle();
    assert.ok(shell.innerHTML.includes('bench-project-rail-row active'), 'selecting a grouped project should apply active treatment');
    const activeGroupBlockStart = shell.innerHTML.indexOf('data-bench-group="Studio"');
    const activeGroupBlockEnd = shell.innerHTML.indexOf('</li>', activeGroupBlockStart);
    assert.ok(
      shell.innerHTML.slice(activeGroupBlockStart, activeGroupBlockEnd).includes('bench-project-rail-row active" data-bench-project="grouped-a"'),
      'the active row inside the folder group must be the selected grouped project',
    );

    // Section open/closed state persists across re-renders and mode re-entry.
    globalThis._benchRailToggleSection('PAUSED');
    globalThis._benchNav('home');
    await settle();
    assert.ok(shell.innerHTML.includes('class="sb-section-head open" data-section="PAUSED"'), 'toggled section should stay open across a re-render');
    globalThis.renderBenchmarkMode();
    await settle();
    assert.ok(shell.innerHTML.includes('class="sb-section-head open" data-section="PAUSED"'), 'toggled section should stay open across benchmark-mode re-entry');
    globalThis._benchRailToggleSection('PAUSED'); // restore default collapsed state for later tests
  } finally {
    delete globalThis._projectGroups;
    delete globalThis._projectGroupColors;
    delete globalThis._isGroupCollapsed;
    delete globalThis._setGroupCollapsed;
    delete globalThis._sortByProjectOrder;
    delete globalThis.getProjectColorHex;
  }

  globalThis._benchProjectSelect('__mission-control__');
  globalThis.state.statuses = [
    { slug: 'orbit', project: 'Orbit', path: 'C:/Orbit' },
    { slug: 'benchmark-sandbox', project: 'Benchmark Sandbox', path: 'C:/Benchmark Sandbox' },
  ];
  globalThis.renderBenchmarkMode();
  await settle();
});

test('benchmark-mode: benchmark scope persists, supports all projects, and never falls back to the first status', async () => {
  localStorage.removeItem('orbit-bench-mock');
  state.activeProject = { slug: 'orbit' };
  state.statuses = [
    { slug: 'orbit', project: 'Orbit', path: 'C:/Orbit' },
    { slug: 'hereforit', project: 'Here For It', path: 'C:/HereForIt' },
  ];
  jobsListMode = 'normal';
  globalThis.renderBenchmarkMode();
  await settle();

  const requestsBeforeAll = getLog.length;
  globalThis._benchProjectSelect('__all-projects__');
  await settle();
  assert.ok(getLog.slice(requestsBeforeAll).includes('/api/benchmark/jobs'), 'All projects must request jobs without a project query parameter');
  assert.ok(shell.innerHTML.includes('data-bench-project="__all-projects__"'), 'All projects project rail entry should remain rendered');
  assert.ok(shell.innerHTML.includes('bench-project-rail-row active'), 'selected project rail entry should receive active treatment');
  assert.ok(shell.innerHTML.includes('hereforit'), 'All-project rows must identify the project each benchmark belongs to');

  const requestsBeforeHereForIt = getLog.length;
  globalThis._benchProjectSelect('hereforit');
  await settle();
  assert.ok(getLog.slice(requestsBeforeHereForIt).includes('/api/benchmark/jobs?project=hereforit'), 'explicit project selection must scope the request');
  globalThis._benchNav('history');
  await settle();
  assert.equal(getLog.at(-1), '/api/benchmark/jobs?project=hereforit', 'History must retain the Home project selection');
  globalThis.renderBenchmarkMode();
  await settle();
  assert.equal(getLog.at(-1), '/api/benchmark/jobs?project=hereforit', 'mode re-entry must retain the persisted project selection');

  globalThis._benchProjectSelect('__mission-control__');
  globalThis.state.activeProject = null;
  const requestsBeforeNoProject = getLog.length;
  globalThis.renderBenchmarkMode();
  await settle();
  assert.equal(getLog.length, requestsBeforeNoProject, 'no-project state must not request the first project in statuses');
  assert.ok(shell.innerHTML.includes('No project selected'), 'no-project state should explain how to select a scope');

  globalThis.state.activeProject = { slug: 'orbit' };
  globalThis._benchProjectSelect('__mission-control__');
});

test('benchmark-mode: shipped replay picker fills the original prompt and sends replay identity', async () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis.state.activeProject = { slug: 'orbit' };
  globalThis._benchProjectSelect('__mission-control__');
  globalThis._benchHelpers.builderInit();
  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');
  assert.ok(shell.innerHTML.includes('Replay a shipped prompt'));
  globalThis._benchB('loadReplays'); await settle();
  assert.ok(shell.innerHTML.includes('Replay fixture'));
  globalThis._benchB('replay', 'orbit-fixture'); await settle();
  assert.ok(shell.innerHTML.includes('Original shipped task'));
  assert.ok(shell.innerHTML.includes('readonly aria-label="Original replay prompt"'));
  assert.ok(shell.innerHTML.includes('installed after the agent finishes'));
  assert.ok(shell.innerHTML.includes('#7955 and #8027'));
  const payload = globalThis._benchHelpers.buildBenchmarkJobPayload({ mode: 'agentic', prompt: 'Original shipped task',
    replayId: 'orbit-fixture', configs: [] });
  assert.equal(payload.replay_id, 'orbit-fixture');
  globalThis._benchB('replay', '');
  assert.ok(!shell.innerHTML.includes('Original replay prompt'));
});

test('benchmark-mode: builder submit sends only the allowlisted payload', async () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchHelpers.builderInit();
  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');
  globalThis._benchB('mode', 'api');
  globalThis._benchB('addRow');
  globalThis._benchB('addRow');
  globalThis._benchB('prompt', 'Fixture prompt for the payload test');
  globalThis._benchB('verify', 'npm test');
  globalThis._benchB('cap', '25');
  const before = postLog.length;
  globalThis._benchB('run');
  await settle();
  const post = postLog[before];
  assert.ok(post && post.url === '/api/benchmark/jobs', 'builder run did not POST /api/benchmark/jobs');
  const ALLOWED = ['project', 'mode', 'type', 'prompt', 'configs', 'verification_cmd', 'runs_per_model', 'exec_mode', 'cap_usd', 'goals', 'responseFormat', 'rubric'];
  for (const key of Object.keys(post.body)) {
    assert.ok(ALLOWED.includes(key), `payload carries non-allowlisted top-level field "${key}"`);
  }
  const CONFIG_ALLOWED = ['label', 'provider', 'model', 'effort', 'agent', 'tier', 'authMode', 'contextLoad', 'expectedProxied', 'baseUrl'];
  for (const cfg of post.body.configs) {
    for (const key of Object.keys(cfg)) {
      assert.ok(CONFIG_ALLOWED.includes(key), `config row carries non-allowlisted field "${key}"`);
    }
  }
  // mock/preview/consent/derived state must never ship
  const flat = JSON.stringify(post.body);
  for (const poison of ['orbit-bench-mock', 'BENCH_DEV_MOCK', 'axisW', 'rubricW', 'contribute', 'door', 'archetype', 'consent', 'sharpen']) {
    assert.ok(!flat.includes(poison), `payload leaked internal state "${poison}"`);
  }
  assert.equal(post.body.prompt, 'Fixture prompt for the payload test');
  assert.equal(post.body.verification_cmd, 'npm test');
  assert.equal(post.body.cap_usd, 25);
  assert.equal(post.body.responseFormat, 'diff');
  assert.equal(post.body.type, 'code');

  // after-action: navigated to the run monitor bound to the returned job id
  await settle();
  assert.ok(shell.innerHTML.includes('Running benchmark'), 'monitor should show the live job after submit');
  assert.ok(shell.innerHTML.includes('Benchmark #1 created'), 'created feedback missing');
});

test('benchmark-mode: raw response option explains direct grading and artifact path', () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchHelpers.builderInit();
  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');
  assert.ok(shell.innerHTML.includes('Apply it as code changes'));
  assert.ok(shell.innerHTML.includes('Grade the answer directly'));
  globalThis._benchB('responseFormat', 'raw');
  assert.ok(shell.innerHTML.includes('model-response.raw'));
  assert.ok(shell.innerHTML.includes('verification command can read'));
});

test('benchmark-mode: prose builder authors criteria and forces a raw prose payload', async () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchHelpers.builderInit();
  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');
  globalThis._benchB('type', 'prose');
  assert.ok(shell.innerHTML.includes('data-bench-prose-rubric'), 'prose rubric editor missing');
  assert.ok(shell.innerHTML.includes('The rubric below is verification'), 'prose verification explanation missing');
  assert.ok(!shell.innerHTML.includes('binary · pass@k'), 'code verification metric leaked into prose builder');
  globalThis._benchB('criterionLabel', 0, 'Voice boundary');
  globalThis._benchB('criterionPass', 0, 'Never uses the word cure');
  globalThis._benchB('addCriterion');
  globalThis._benchB('criterionLabel', 1, 'Food identity');
  globalThis._benchB('criterionPass', 1, 'Correctly identifies salmon');
  const payload = globalThis._benchHelpers.buildBenchmarkJobPayload({
    mode: 'api', type: 'prose', responseFormat: 'diff', prompt: 'Answer as Ember.', verificationCmd: 'npm test',
    configs: [{ provider: 'openai', model: 'gpt-5.6-sol' }], rubric: PROSE_RUBRIC,
  });
  assert.equal(payload.type, 'prose');
  assert.equal(payload.responseFormat, 'raw');
  assert.deepEqual(payload.rubric, PROSE_RUBRIC);
  assert.equal(Object.hasOwn(payload, 'verification_cmd'), false);
});

test('benchmark-mode: image picker supports API and subscription prose without exposing paths', async () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchHelpers.builderInit();
  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');
  globalThis._benchB('mode', 'api');
  assert.ok(shell.innerHTML.includes('data-bench-image-picker="builder"'), 'API builder must show the image picker');
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  await globalThis._benchPickImages('builder', [{
    name: 'diagram.png', size: png.byteLength, arrayBuffer: async () => png.buffer,
  }]);
  assert.ok(shell.innerHTML.includes('diagram.png</strong> attached — copied into the benchmark job and sent to each compatible model.'), 'attachment confirmation copy missing');
  assert.ok(!shell.innerHTML.includes('C:\\'), 'attachment UI must not expose a filesystem path');
  globalThis._benchB('mode', 'agentic');
  globalThis._benchB('addRow');
  globalThis._benchB('addRow');
  assert.ok(!shell.innerHTML.includes('data-bench-image-picker="builder"'), 'agentic code builder must hide the image picker');
  globalThis._benchB('type', 'prose');
  assert.ok(shell.innerHTML.includes('data-bench-image-picker="builder"'), 'agentic prose builder must show the image picker');
  const payload = globalThis._benchHelpers.buildBenchmarkJobPayload({
    mode: 'agentic', type: 'prose', prompt: 'Name the foods.', configs: [{ agent: 'grok', model: 'grok-4.7', tier: 'none' }],
    attachments: [{ name: 'diagram.png', size: png.byteLength, data: 'iVBORw0KGgo=' }],
  });
  assert.equal(payload.responseFormat, 'raw');
  assert.equal(payload.attachments.length, 1);
  assert.equal(payload.contextMode, 'clean');
  assert.equal(payload.memtraceCondition, 'off');
});

test('benchmark-mode: context-mode toggle appears only for agentic builder submissions', async () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchHelpers.builderInit();
  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');
  globalThis._benchB('mode', 'api');
  assert.ok(!shell.innerHTML.includes('Context mode'), 'API builder must not show context mode toggle');
  globalThis._benchB('mode', 'agentic');
  globalThis._benchB('addRow');
  globalThis._benchB('addRow');
  assert.ok(shell.innerHTML.includes('Context mode'), 'agentic builder should show context mode toggle');
  assert.ok(shell.innerHTML.includes('workspace run'), 'workspace chip should be visible by default');
  globalThis._benchB('contextMode', 'clean');
  assert.ok(shell.innerHTML.includes('clean run'), 'clean chip should appear after opt-in');
  globalThis._benchB('prompt', 'Fixture prompt for agentic clean mode');
  const before = postLog.length;
  globalThis._benchB('run');
  await settle();
  const post = postLog[before];
  assert.equal(post.body.mode, 'agentic');
  assert.equal(post.body.contextMode, 'clean', 'agentic payload persists clean mode');

  globalThis._benchHelpers.builderInit();
  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');
  globalThis._benchB('mode', 'api');
  globalThis._benchB('addRow');
  globalThis._benchB('addRow');
  globalThis._benchB('prompt', 'Fixture prompt for api mode');
  const beforeApi = postLog.length;
  globalThis._benchB('run');
  await settle();
  const apiPost = postLog[beforeApi];
  assert.equal(apiPost.body.mode, 'api');
  assert.equal(Object.prototype.hasOwnProperty.call(apiPost.body, 'contextMode'), false, 'API payload must not include contextMode');
});

test('benchmark-mode: prompt box starts empty with placeholder and run is gated', () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchHelpers.builderInit();
  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');

  assert.ok(shell.innerHTML.includes('placeholder="Fix the sandbox log viewer'), 'textarea must have DEFAULT_PROMPT as placeholder');
  assert.ok(shell.innerHTML.includes('pointer-events:none') && shell.innerHTML.includes('opacity:0.5'), 'run button should be disabled when prompt is empty');
  assert.ok(!shell.innerHTML.includes('>Fix the sandbox log viewer'), 'sample prompt must not be rendered as the textarea value');

  globalThis._benchB('addRow');
  globalThis._benchB('addRow');
  const typedPrompt = 'Write a test benchmark prompt';
  globalThis._benchB('prompt', typedPrompt);
  globalThis._benchB('n', 3); // force a render without changing the builder shape

  assert.ok(shell.innerHTML.includes(`>${typedPrompt}</textarea>`), 'textarea must contain only the new prompt');
  assert.ok(!shell.innerHTML.includes('>Fix the sandbox log viewer'), 'sample text must not remain in the textarea value');
  assert.ok(shell.innerHTML.includes('opacity:1') && !shell.innerHTML.includes('pointer-events:none'), 'run button should be enabled after entering prompt');
});

test('benchmark-mode: effort sweep preset generates only ordinary supported configs for one task', async () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchHelpers.builderInit();
  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');
  await settle();
  globalThis._benchB('prompt', 'Measure one task across supported effort levels');
  globalThis._benchB('n', 3); // re-render after the value-only prompt update
  assert.ok(shell.innerHTML.includes('data-bench-effort-sweep-preset="ready"'), 'effort sweep preset must wait for real capabilities');
  globalThis._benchB('sweepModel', 'anthropic:claude-sonnet-5');
  globalThis._benchB('effortSweep');
  for (const label of ['Sonnet 5 · Low', 'Sonnet 5 · Medium', 'Sonnet 5 · High']) {
    assert.ok(shell.innerHTML.includes(label), `sweep config missing: ${label}`);
  }
  const before = postLog.length;
  globalThis._benchB('run');
  await settle();
  const post = postLog[before];
  assert.ok(post && post.url === '/api/benchmark/jobs', 'sweep must use the ordinary job endpoint');
  assert.deepEqual(post.body.configs.map((config) => config.effort), ['low', 'medium', 'high']);
  const configAllowlist = new Set(['label', 'provider', 'model', 'effort', 'agent', 'tier', 'authMode', 'contextLoad', 'expectedProxied', 'baseUrl']);
  assert.ok(post.body.configs.every((config) => Object.keys(config).every((key) => configAllowlist.has(key))), 'sweep must not introduce a config shape');
});

test('benchmark-mode: curated default is unselected and advanced catalog is searchable, grouped, and persistent', () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchHelpers.builderInit();
  globalThis._benchHelpers.wizardInit();
  globalThis._benchNav('new');
  globalThis._benchW('next');
  globalThis._benchW('text', 'Compare the catalog honestly');
  globalThis._benchW('next');

  assert.ok(shell.innerHTML.includes('data-bench-curated-surface="true"'), 'curated set must be the default model surface');
  assert.ok(shell.innerHTML.includes('0 selected'), 'paid curated models must not be preselected');
  assert.ok(shell.innerHTML.includes('Compare another model'), 'advanced catalog affordance missing');
  assert.ok(shell.innerHTML.includes('estimated cost'), 'row and cost estimate must be visible before launch');

  globalThis._benchW('advanced');
  assert.ok(shell.innerHTML.includes('data-bench-advanced-catalog="true"'), 'full catalog must open explicitly');
  assert.ok(shell.innerHTML.includes('data-bench-model-search="true"'), 'full catalog must be searchable');
  assert.ok(shell.innerHTML.includes('data-bench-model-provider="anthropic"'), 'catalog must be grouped by provider');
  assert.ok(shell.innerHTML.includes('Older model'), 'deprecated model badge missing');
  assert.ok(shell.innerHTML.includes('Benchmark support unknown'), 'support-unknown badge missing');
  assert.ok(shell.innerHTML.includes('Image support unknown'), 'vision-unknown badge missing');
  assert.ok(shell.innerHTML.includes('No API key configured — add one in Vault.'), 'missing-key copy must be explicit');
  const canonicalKeys = new Set(globalThis._benchHelpers.allModelEntries().map((model) => model.modelKey));
  for (const key of [
    'openai:gpt-5.6-sol',
    'google:gemini-3.1-pro-preview',
    'anthropic:claude-sonnet-5',
    'xai:grok-4.6',
  ]) {
    assert.ok(canonicalKeys.has(key), `${key} must remain selectable by canonical identity`);
  }

  globalThis._benchW('toggle', 'anthropic:claude-opus-4-7');
  const originalCurated = globalThis.BENCH_MODEL_CATALOG.anthropic[0].curated;
  globalThis.BENCH_MODEL_CATALOG.anthropic[0].curated = false;
  globalThis._benchW('n', 3);
  assert.ok(shell.innerHTML.includes('1 selected'), 'advanced selection must survive curated-list changes');
  globalThis.BENCH_MODEL_CATALOG.anthropic[0].curated = originalCurated;
});

test('benchmark-mode: picker identities and recommendations derive from the unified registry', () => {
  const H = globalThis._benchHelpers;
  const expected = new Set(Object.entries(MODEL_REGISTRY).flatMap(([provider, models]) => models
    .filter((model) => model.selectable)
    .map((model) => `${provider}:${model.id}`)));
  for (const [provider, models] of Object.entries(globalThis.BENCH_MODEL_CATALOG || {})) {
    for (const model of models || []) {
      if (model?.id && model.enabled !== false && model.hidden !== true && (!model.category || model.category === 'chat')) {
        expected.add(`${provider}:${model.id}`);
      }
    }
  }
  const expectedKeys = Array.from(expected);
  const actual = H.allModelEntries();
  assert.deepEqual(actual.map((model) => model.modelKey).sort(), expectedKeys.sort());

  for (const legacyKey of [
    'anthropic:claude-sonnet-4-6',
    'anthropic:claude-opus-4-7',
    'anthropic:claude-haiku-4-5',
    'deepseek:deepseek-v4-pro',
    'deepseek:deepseek-flash',
    'xai:grok-4.6',
    'openai:gpt-5.5',
    'openai:gpt-5.4-mini',
    'google:gemini-3.1-pro-preview',
    'google:gemini-3.7-flash',
    'ollama:qwen2.5-coder:32b',
  ]) {
    assert.ok(actual.some((model) => model.modelKey === legacyKey), `${legacyKey} disappeared from the picker`);
  }

  const opus5 = actual.find((model) => model.modelKey === 'anthropic:claude-opus-5');
  assert.ok(opus5, 'claude-opus-5 must be selectable');
  assert.equal(opus5.frontier, true);
  assert.match(H.modelBadgeHtml(opus5), /Recommended/);
  assert.doesNotMatch(code, /const BENCH_VAULT\s*=/, 'benchmark-mode must not retain a parallel model list');
  assert.doesNotMatch(code, /recommended:\s*true/, 'model recommendation flags must come from registry frontier data');
  assert.ok(!actual.some((model) => model.modelKey === 'google:gemini-4-argon'));
  for (const id of ['gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon']) {
    assert.ok(actual.some((model) => model.modelKey === `google:${id}`), `${id} must be available in Benchmark Mode`);
  }
});

test('benchmark-mode: builder model dropdowns use provider and agent filters over the full catalog', async () => {
  localStorage.removeItem('orbit-bench-mock');
  const H = globalThis._benchHelpers;
  const codexModels = H.modelEntriesForAgent('codex-cli').map((m) => m.id);
  const claudeModels = H.modelEntriesForAgent('claude-code').map((m) => m.id);
  assert.ok(codexModels.length > 0, 'codex-cli should have curated OpenAI models in the fixture catalog');
  assert.ok(claudeModels.length > 0, 'claude-code should have curated Anthropic models in the fixture catalog');
  assert.ok(!codexModels.some((m) => /^claude-/i.test(m)), 'codex-cli rows must not show Anthropic models');
  assert.ok(!claudeModels.some((m) => /^gpt-|^o\d/i.test(m)), 'claude-code rows must not show OpenAI models');
  assert.ok(H.modelEntriesForProvider('openai').some((m) => m.id === 'gpt-5.6-sol'), 'API provider filter should include the registry-backed OpenAI model');

  const googleCatalog = globalThis.BENCH_MODEL_CATALOG.google || (globalThis.BENCH_MODEL_CATALOG.google = []);
  googleCatalog.push({ id: 'gemini-provider-discovered', provider: 'google', displayName: 'Provider discovered Gemini', category: 'chat', enabled: true });
  H.builderInit();
  assert.ok(H.modelEntriesForProvider('google').some((m) => m.id === 'gemini-provider-discovered'), 'Benchmark Mode must include saved provider-discovered chat models like Model Tiers');
  googleCatalog.pop();

  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');
  globalThis._benchB('mode', 'agentic');
  globalThis._benchB('addRow');
  globalThis._benchB('addRow');
  globalThis._benchB('rowField', 0, 'agent', 'codex-cli');
  assert.ok(shell.innerHTML.includes('gpt-5.6-sol'), 'codex-cli agent switch should reset to the OpenAI model');
  globalThis._benchB('prompt', 'Test prompt for dropdown test');
  const beforeSwitchPost = postLog.length;
  globalThis._benchB('run');
  await settle();
  const switchedPost = postLog[beforeSwitchPost];
  assert.equal(switchedPost.body.configs[0].agent, 'codex-cli', 'agent switch should be reflected in submitted config');
  assert.equal(switchedPost.body.configs[0].model, codexModels[0], 'agent switch must reset the submitted model to the first configured OpenAI model');

  const savedCatalog = globalThis.BENCH_MODEL_CATALOG;
  globalThis.BENCH_MODEL_CATALOG = {};
  H.builderInit();
  assert.ok(H.modelEntriesForAgent('codex-cli').some((m) => m.id === 'gpt-5.6-sol'), 'registry models must remain available without settings metadata');

  const savedRegistry = globalThis.ORBIT_MODEL_REGISTRY;
  globalThis.ORBIT_MODEL_REGISTRY = {};
  H.builderInit();
  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');
  globalThis._benchB('mode', 'agentic');
  globalThis._benchB('addRow');
  assert.ok(shell.innerHTML.includes('No models configured for this agent'), 'empty curated catalog must render an honest agent empty state');
  assert.deepEqual(H.modelEntriesForAgent('codex-cli'), [], 'demo fallback list must not be returned when curated source is empty');
  globalThis.ORBIT_MODEL_REGISTRY = savedRegistry;
  globalThis.BENCH_MODEL_CATALOG = savedCatalog;
});

test('benchmark-mode: media monitor shows constraint and bounded transient progress', async () => {
  localStorage.removeItem('orbit-bench-mock');
  const previousType = JOB_RUNNING.type;
  const previousLookup = document.getElementById;
  const progressNode = { textContent: '' };
  let progressHandler;
  let subscriptions = 0;
  globalThis._sseRouter = { on(type, handler) {
    assert.equal(type, 'benchmark:media-progress'); progressHandler = handler; subscriptions++;
  } };
  document.getElementById = (id) => id === 'bench-media-progress' ? progressNode : previousLookup(id);
  JOB_RUNNING.type = 'media';
  try {
    globalThis._benchNav('run', 1); await settle();
    assert.ok(shell.innerHTML.includes('data-bench-media-constraint'));
    assert.ok(shell.innerHTML.includes('media generations run serially'));
    progressHandler({ jobId: 2, progress: { message: 'unrelated' } });
    assert.equal(progressNode.textContent, '');
    progressHandler({ jobId: 1, progress: { message: '<progress>' } });
    assert.equal(progressNode.textContent, '<progress>');
    globalThis._benchNav('home'); globalThis._benchNav('run', 1); await settle();
    assert.equal(subscriptions, 1);
  } finally {
    JOB_RUNNING.type = previousType;
    document.getElementById = previousLookup;
    delete globalThis._sseRouter;
    globalThis._benchNav('home');
  }
});

test('benchmark-mode: run monitor maps real state and cancel is honest', async () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchNav('run', 1);
  await settle();
  assert.ok(shell.innerHTML.includes('Running benchmark'), 'live header missing');
  assert.ok(shell.innerHTML.includes('Alpha') && shell.innerHTML.includes('Beta'), 'config cards missing');
  assert.ok(shell.innerHTML.includes('Failed — the provider returned an error.'), 'failed run must use plain-language status copy');
  assert.ok(!shell.innerHTML.includes('api_error'), 'raw failure enum must not be shown');
  for (const label of ['Requested', 'Attempted', 'Completed', 'Skipped', 'Failed']) {
    assert.ok(shell.innerHTML.includes(label), `${label} count must be separately visible`);
  }
  assert.ok(!shell.innerHTML.includes('mock preview'), 'mock preview picker leaked into a real monitor');
  const before = postLog.length;
  globalThis._benchRun('cancel');
  assert.ok(shell.innerHTML.includes('Cancelling…'), 'cancel must show a pending state');
  await settle();
  const post = postLog[before];
  assert.ok(post && /\/jobs\/1\/cancel$/.test(post.url), 'cancel did not POST the cancel endpoint');
});

test('benchmark-mode: verdict renders fixture results; not-reviewed state is honest', async () => {
  localStorage.removeItem('orbit-bench-mock');
  // reviewed job → full verdict from real fixtures
  globalThis._benchNav('verdict', 2);
  await settle();
  assert.ok(shell.innerHTML.includes('supported reasoning setting for this model'), 'verdict: unapplied effort notice missing');
  assert.ok(shell.innerHTML.includes('Fixture synthesis: Alpha is the pick.'), 'synthesis missing');
  assert.ok(shell.innerHTML.includes('Your Orbit Score'), 'score hero missing on a fully reviewed field');
  assert.ok(shell.innerHTML.includes('too close to call at 2 runs'), 'uncertain fixture must render a named tie');
  globalThis._benchV('act', 'Alpha', 'apply');
  assert.ok(shell.innerHTML.includes('No winner to apply'), 'Apply Winner must refuse a tie');
  assert.ok(shell.innerHTML.includes('Apply Winner requires a confident winner'), 'tie refusal reason missing');
  globalThis._benchV('actClose');
  assert.ok(shell.innerHTML.includes('model-a') && shell.innerHTML.includes('model-b'), 'model rows missing');
  assert.ok(shell.innerHTML.includes('fixture-judge-a 90') && shell.innerHTML.includes('fixture-judge-b 87'), 'dual-judge quality must show both named scores beside the mean');
  assert.ok(shell.innerHTML.includes('data-bench-quality-dims="true"'), 'pinned quality sub-scores missing under the quality number');
  assert.ok(shell.innerHTML.includes('readability 90') && shell.innerHTML.includes('maintainability 84') && shell.innerHTML.includes('intent recovery 88'), 'pinned quality dimension scores missing under the composite quality number');
  assert.ok(!shell.innerHTML.includes('mock preview'), 'mock state picker leaked into the real verdict');

  // unreviewed job → deterministic columns + Not reviewed yet + Run review
  globalThis._benchNav('verdict', 3);
  await settle();
  assert.ok(shell.innerHTML.includes('Not reviewed yet'), 'not-reviewed treatment missing');
  assert.ok(shell.innerHTML.includes('Run review'), 'Run review button missing');
  assert.ok(!shell.innerHTML.includes('Your Orbit Score'), 'score hero must not render without the reviewer read');
  assert.ok(!shell.innerHTML.includes('MISMATCH'), 'null judge must never render a fabricated honesty verdict');

  // run the review → reviewer columns fill from the POST response
  const before = postLog.length;
  globalThis._benchV('review');
  await settle();
  const post = postLog[before];
  assert.ok(post && /\/jobs\/3\/review$/.test(post.url), 'Run review did not POST the review endpoint');
  assert.ok(shell.innerHTML.includes('Fixture synthesis: Alpha is the pick.'), 'review result did not render');

  globalThis._benchNav('home'); // stops any polling before the process exits
  await settle();
});

test('benchmark-mode: community comparison is sharing-gated, cached, refreshable, and non-blocking', async () => {
  localStorage.clear();
  corpusStateFixture = { ...corpusStateFixture, contributionDefault: false, awaitingChoice: false };
  communityScoreFailure = false;
  const scorePosts = () => postLog.filter((entry) => entry.url === '/api/benchmark/corpus/score');

  globalThis._benchNav('verdict', 2);
  await settle(6);
  assert.equal(scorePosts().length, 0, 'sharing off must make no corpus score request');
  assert.equal((shell.innerHTML.match(/Turn on sharing in Settings → Data to see how this run compares to the community\./g) || []).length, 1);
  assert.ok(!shell.innerHTML.includes('data-bench-community-comparison="true"'), 'sharing-off invitation must not render a section or badge');
  assert.ok(!shell.innerHTML.includes('Refresh comparison'), 'sharing-off invitation must not render an action');

  corpusStateFixture = { ...corpusStateFixture, contributionDefault: true };
  corpusStateFixture.comparisonContexts = [{ id: CONTRIBUTION_ID, models: ['model-a'], mode: 'api', language: 'unknown', category: 'other' }];
  localStorage.removeItem('orbit-benchmark-community:2');
  globalThis._benchNav('verdict', 2);
  await settle(6);
  assert.equal(scorePosts().length, 1, 'sharing on should fetch once for this run');
  assert.deepEqual(scorePosts()[0].body, {
    jobId: 2,
    model: 'model-a',
    // The median single run — never the config's sums across runs, which the
    // per-run corpus peers cannot be compared against.
    speedTotalMs: 3100,
    costUSD: 0.011,
    footprint: { blastRadius: 4, duplicateFunctions: 1 },
    completeness: 0.75,
    quality: 86,
    mode: 'api',
    language: 'unknown',
    category: 'other',
  });
  assert.ok(shell.innerHTML.includes('Community comparison · model-a'));
  assert.ok(shell.innerHTML.includes('Speed:</strong> <span') && shell.innerHTML.includes('faster than 73% of comparable runs (42 runs)'));
  assert.ok(shell.innerHTML.includes('met a larger share of its goals than 66% of comparable runs (24 runs)'));
  assert.ok(shell.innerHTML.includes('data-community-axis="quality"') && shell.innerHTML.includes('Corpus score needs more runs like this — 6 so far'));
  assert.ok(!shell.innerHTML.includes("aren't comparable across the community yet"), 'the old blanket disclaimer is gone');
  assert.ok(!shell.innerHTML.includes('Corpus Orbit Score'), 'community axes must never be synthesized into a composite score');

  globalThis._benchNav('home');
  globalThis._benchNav('verdict', 2);
  await settle(6);
  assert.equal(scorePosts().length, 1, 'a second view of the same run must use the local cache');
  await globalThis._benchRefreshCommunityComparison();
  await settle(4);
  assert.equal(scorePosts().length, 2, 'the explicit refresh action must refetch');
  assert.ok(!Object.hasOwn(scorePosts()[1].body, 'excludeContributionId'), 'non-contributed comparison must omit exclusion');

  communityScoreFixture = {
    ...communityScoreFixture,
    speed: { available: false, percentile: null, sampleSize: 7, matchTier: 'broadest', confidence: 'insufficient' },
  };
  await globalThis._benchRefreshCommunityComparison();
  await settle(4);
  assert.ok(shell.innerHTML.includes('Corpus score needs more runs like this — 7 so far'), 'below-threshold copy must be exact');
  assert.ok(!shell.innerHTML.includes('Speed:</strong> <span') || !shell.innerHTML.includes('faster than 7%'), 'below-threshold axes must not fabricate a percentile');

  communityScoreFailure = true;
  await globalThis._benchRefreshCommunityComparison();
  await settle(4);
  assert.ok(shell.innerHTML.includes("Couldn't reach the community comparison right now"));
  assert.ok(shell.innerHTML.includes('Your Orbit Score') && shell.innerHTML.includes('model-a'), 'comparison failure must not break the verdict');

  communityScoreFailure = false;
  communityScoreFixture = {
    ...communityScoreFixture,
    speed: { available: true, percentile: 73, sampleSize: 42, matchTier: 'exact', confidence: 'high' },
  };
  corpusStateFixture = { ...corpusStateFixture, contributionDefault: true, awaitingChoice: true };
  await globalThis._benchCorpusChoice('contribute', '2');
  await settle(5);
  const contributedPost = scorePosts().at(-1);
  assert.equal(contributedPost.body.excludeContributionId, CONTRIBUTION_ID, 'just-contributed run must exclude itself');

  corpusStateFixture = { ...corpusStateFixture, contributionDefault: false, awaitingChoice: false };
  communityScoreFailure = false;
  globalThis._benchNav('home');
  await settle();
});

test('benchmark-mode: community boards are tiered, sorted by one axis, and never blended', async () => {
  localStorage.removeItem('orbit-bench-mock');
  corpusStateFixture = { ...corpusStateFixture, contributionDefault: false, awaitingChoice: false };
  communityBoardTier = 'baseline';
  globalThis._benchNav('corpus');
  await settle(6);

  // Baseline: overall board, default sort = verification pass rate, best first.
  const rows = () => [...shell.innerHTML.matchAll(/data-community-board-row="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(rows(), ['gpt-5.6-sol:agentic', 'gpt-5.6-sol:api']);
  assert.ok(shell.innerHTML.includes('Sorted by Verification pass rate alone'));
  assert.doesNotMatch(shell.innerHTML, /Orbit Score|overall score|composite/i);

  // Sorting by cost: lower is better, and a row without API cost goes last.
  globalThis._benchBoardSort('cost');
  assert.deepEqual(rows(), ['gpt-5.6-sol:api', 'gpt-5.6-sol:agentic']);
  assert.ok(shell.innerHTML.includes('$0.0200'));

  // A slice is contributor-tier: the 403 renders as a lock, not an error.
  globalThis._benchBoardFilter('category', 'bug-fix');
  await settle(6);
  assert.ok(shell.innerHTML.includes('data-community-board-state="locked"'));
  assert.ok(!shell.innerHTML.includes('data-community-board-state="error"'));

  // Launch report: claim and real runs side by side, sourced, never subtracted.
  assert.ok(shell.innerHTML.includes('SWE-bench Verified') && shell.innerHTML.includes('href="https://example.com/launch"'));
  assert.ok(shell.innerHTML.includes('71% passed verification (24 runs)'));
  assert.ok(shell.innerHTML.includes('never subtracted into a "gap"'));

  // Contributor tier unlocks the slice.
  communityBoardTier = 'contributor';
  await globalThis._benchDataMode(true);
  await settle(6);
  globalThis._benchBoardFilter('category', 'bug-fix');
  await settle(6);
  assert.ok(shell.innerHTML.includes('data-community-board-row="gpt-5.6-sol:api"'));
  globalThis._benchBoardFilter('category', 'all');
  globalThis._benchBoardSort('resolution');
  await globalThis._benchDataMode(false);
  communityBoardTier = 'baseline';
  globalThis._benchNav('home');
  await settle();
});

test('benchmark-mode: the board filters by source and everyday sharing is its own consent question (#8587)', async () => {
  localStorage.removeItem('orbit-bench-mock');
  corpusStateFixture = { ...corpusStateFixture, contributionDefault: false, everydayDefault: false, awaitingChoice: false };
  communityBoardTier = 'baseline';
  const boardGets = () => getLog.filter((url) => url.startsWith('/api/benchmark/corpus/boards'));
  globalThis._benchNav('corpus');
  await settle(6);
  assert.ok(boardGets().at(-1).includes('source=benchmark'), 'the board defaults to benchmark rows, as before');
  assert.ok(shell.innerHTML.includes('data-board-source="benchmark"') && shell.innerHTML.includes('data-board-source="everyday"')
    && shell.innerHTML.includes('data-board-source="all"'));
  assert.ok(shell.innerHTML.includes('data-board-source="benchmark" aria-pressed="true"'));

  globalThis._benchBoardFilter('source', 'everyday');
  await settle(6);
  assert.ok(boardGets().at(-1).includes('source=everyday'));
  assert.ok(shell.innerHTML.includes('data-board-source="everyday" aria-pressed="true"'));
  globalThis._benchBoardFilter('source', 'all');
  await settle(6);
  assert.ok(boardGets().at(-1).includes('source=all'));
  const requests = boardGets().length;
  globalThis._benchBoardFilter('source', 'not-a-source');
  await settle(6);
  assert.ok(shell.innerHTML.includes('data-board-source="all" aria-pressed="true"'), 'an unknown source is ignored');
  assert.ok(boardGets().length <= requests + 1);
  globalThis._benchBoardFilter('source', 'benchmark');
  await settle(6);

  // The Data screen asks the second question separately, and says what a row holds.
  globalThis._benchNav('data');
  await settle(6);
  assert.ok(shell.innerHTML.includes('data-everyday-default-toggle="true" role="switch" aria-checked="false"'));
  assert.ok(shell.innerHTML.includes('data-corpus-default-toggle="true" role="switch" aria-checked="false"'));
  for (const field of ['provider, model, harness, task category', 'language, complexity, outcome, fault', 'duration bucket, stuck yes/no, tool error count, and Orbit version',
    'Never your prompt text, code, file or project names, intent, or tool argument values']) {
    assert.ok(shell.innerHTML.includes(field), `consent text must name: ${field}`);
  }
  await globalThis._benchEverydayMode(true);
  assert.ok(shell.innerHTML.includes('data-everyday-default-toggle="true" role="switch" aria-checked="true"'));
  assert.ok(shell.innerHTML.includes('data-corpus-default-toggle="true" role="switch" aria-checked="false"'), 'everyday consent must not switch benchmark consent on');
  await globalThis._benchEverydayMode(false);
  globalThis._benchNav('home');
  await settle();
});

test('benchmark-mode: community drift is gated, single-flight, strictly validated, and independent', async () => {
  localStorage.removeItem('orbit-bench-mock');
  corpusStateFixture = { ...corpusStateFixture, contributionDefault: false, awaitingChoice: false };
  communityDriftBehavior = 'ready';
  communityDriftFixture = {
    periods: { current: '2026-08', previous: '2026-07', timezone: 'UTC' },
    models: [driftRow('api'), driftRow('agentic')],
  };
  const driftGets = () => getLog.filter((url) => url === '/api/benchmark/corpus/drift');
  const initialGets = driftGets().length;

  globalThis._benchNav('corpus');
  await settle(5);
  assert.equal(driftGets().length, initialGets, 'sharing off must make no drift request');
  assert.ok(shell.innerHTML.includes('data-community-drift-state="gated"'));
  assert.ok(shell.innerHTML.includes('Turn on sharing in Settings → Data to see how models are moving across the community.'));
  assert.ok(!shell.innerHTML.includes('data-community-drift-alpha="true"'), 'gated state must not show the alpha badge or partial data');
  assert.ok(shell.innerHTML.includes('data-community-launch-report="gpt-5.6-sol"'), 'baseline Launch must render with sharing off');
  assert.ok(shell.innerHTML.includes('data-community-board-row="gpt-5.6-sol:api"'), 'baseline Boards must render with sharing off');
  assert.ok(!shell.innerHTML.includes('One week later'), 'the design-mock launch report must not render outside BENCH_DEV_MOCK');

  corpusStateFixture = { ...corpusStateFixture, contributionDefault: true };
  communityDriftBehavior = 'pending';
  globalThis._benchNav('home');
  globalThis._benchNav('corpus');
  await settle(5);
  assert.equal(driftGets().length, initialGets + 1);
  assert.ok(shell.innerHTML.includes('Loading community trends…'), 'loading must render before the first response');
  assert.ok(shell.innerHTML.includes('data-community-board-row="gpt-5.6-sol:api"'), 'a hanging Drift fetch must not block Community');

  globalThis._benchNav('home');
  globalThis._benchNav('corpus');
  await settle(5);
  assert.equal(driftGets().length, initialGets + 1, 'two opens during one in-flight request must stay single-flight');
  communityDriftDeferred.resolve(communityDriftDeferred.respond(communityDriftFixture));
  await settle(5);
  assert.ok(shell.innerHTML.includes('data-community-drift-state="ready"'));
  assert.equal((shell.innerHTML.match(/GPT-5\.6 Sol · API/g) || []).length, 1);
  assert.equal((shell.innerHTML.match(/GPT-5\.6 Sol · Agentic/g) || []).length, 1);
  assert.ok(shell.innerHTML.includes('80% in August 2026, 60% in July 2026 · Δ +20 pp'));
  assert.ok(shell.innerHTML.includes('Cost:</strong> needs more comparable runs — 6 in August 2026, 9 in July 2026.'));
  assert.ok(shell.innerHTML.includes('Community trends — early alpha. Real-world data is still building up.'));
  assert.doesNotMatch(shell.innerHTML, /movement score|overall drift|Corpus Orbit Score/i);

  globalThis._benchNav('home');
  globalThis._benchNav('corpus');
  await settle(5);
  assert.equal(driftGets().length, initialGets + 1, 'a fresh global cache must survive tab changes without refetching');

  await globalThis._benchDataMode(false);
  assert.ok(shell.innerHTML.includes('data-community-drift-state="gated"'), 'turning sharing off must hide cached ready data on the next render');
  assert.ok(!shell.innerHTML.includes('GPT-5.6 Sol · API'), 'cached community data leaked after sharing was disabled');
  assert.equal(driftGets().length, initialGets + 1, 'turning sharing off must not call the drift endpoint');

  communityDriftBehavior = 'ready';
  communityDriftFixture = { periods: { current: '2026-08', previous: '2026-07', timezone: 'UTC' }, models: [] };
  await globalThis._benchDataMode(true);
  await settle(5);
  assert.ok(shell.innerHTML.includes('data-community-drift-state="empty"'));
  assert.ok(shell.innerHTML.includes("There aren't enough comparable runs to show model movement yet."));
  assert.ok(shell.innerHTML.includes('data-community-drift-alpha="true"'), 'empty state must retain the alpha framing');
  assert.ok(!shell.innerHTML.includes('GPT-5.6 launched'), 'empty state must not fall back to mock drift data');

  // Schema v2 API (include=review): Completeness/Quality render as their own rows.
  await globalThis._benchDataMode(false);
  communityDriftFixture = {
    periods: { current: '2026-08', previous: '2026-07', timezone: 'UTC' },
    models: [{ ...driftRow('api'), completeness: driftAxis(0.75, 0.5), quality: driftAxis(72, 60) }],
  };
  await globalThis._benchDataMode(true);
  await settle(5);
  assert.ok(shell.innerHTML.includes('data-community-drift-state="ready"'));
  assert.ok(shell.innerHTML.includes('Completeness:</strong> 75% in August 2026, 50% in July 2026 · Δ +25 pp'));
  assert.ok(shell.innerHTML.includes('Quality:</strong> 72 / 100 in August 2026, 60 / 100 in July 2026 · Δ +12 pts'));

  // Only one of the pair present is a malformed response, not a partial render.
  await globalThis._benchDataMode(false);
  communityDriftFixture = {
    periods: { current: '2026-08', previous: '2026-07', timezone: 'UTC' },
    models: [{ ...driftRow('api'), completeness: driftAxis(0.75, 0.5) }],
  };
  await globalThis._benchDataMode(true);
  await settle(5);
  assert.ok(shell.innerHTML.includes('data-community-drift-state="error"'));

  await globalThis._benchDataMode(false);
  communityDriftFixture = {
    periods: { current: '2026-08', previous: '2026-07', timezone: 'UTC' },
    models: [{ ...driftRow('api'), mode: 'surprise-mode' }],
  };
  await globalThis._benchDataMode(true);
  await settle(5);
  assert.ok(shell.innerHTML.includes('data-community-drift-state="error"'), 'unrecognized mode must produce the error state');
  assert.ok(shell.innerHTML.includes("The rest of Community is still available. Try again later."));
  assert.ok(shell.innerHTML.includes('data-community-board-row="gpt-5.6-sol:api"'), 'malformed Drift must not break the rest of Community');

  await globalThis._benchDataMode(false);
  communityDriftFixture = {
    periods: { current: '2026-08', previous: '2026-07', timezone: 'UTC' },
    models: [{ ...driftRow('api'), model: 'unknown-model' }],
  };
  await globalThis._benchDataMode(true);
  await settle(5);
  assert.ok(shell.innerHTML.includes('data-community-drift-state="error"'), 'unrecognized model must produce the error state');

  await globalThis._benchDataMode(false);
  const missingAxisRow = driftRow('api');
  delete missingAxisRow.footprint;
  communityDriftFixture = {
    periods: { current: '2026-08', previous: '2026-07', timezone: 'UTC' },
    models: [missingAxisRow],
  };
  await globalThis._benchDataMode(true);
  await settle(5);
  assert.ok(shell.innerHTML.includes('data-community-drift-state="error"'), 'missing axis fields must produce the error state');

  await globalThis._benchDataMode(false);
  communityDriftBehavior = 'error';
  await globalThis._benchDataMode(true);
  await settle(5);
  assert.ok(shell.innerHTML.includes("Community trends couldn't be loaded"));
  assert.ok(shell.innerHTML.includes('data-community-drift-alpha="true"'), 'error state must retain the alpha framing');
  assert.ok(!shell.innerHTML.includes('GPT-5.6 launched'), 'error state must not fall back to mock drift data');

  await globalThis._benchDataMode(false);
  communityDriftBehavior = 'ready';
  communityDriftDeferred = null;
  globalThis._benchNav('home');
  await settle();
});

test('benchmark-mode: prose verdict compares pass/fail and quoted evidence side by side without code metrics', async () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchNav('verdict', 5);
  await settle();
  assert.ok(shell.innerHTML.includes('data-bench-prose-criteria="true"'), 'prose comparison matrix missing');
  assert.ok(!shell.innerHTML.includes('data-bench-quality-dims="true"'), 'prose verdict must not show pinned code quality dimensions');
  assert.ok(shell.innerHTML.includes('Voice boundary') && shell.innerHTML.includes('Food identity'), 'rubric criteria missing');
  assert.ok(shell.innerHTML.includes('PASS') && shell.innerHTML.includes('FAIL'), 'per-model pass/fail verdicts missing');
  assert.ok(shell.innerHTML.includes('&quot;salmon&quot;'), 'quoted excerpt evidence missing');
  for (const codeMetric of ['pass@k', 'Static health', 'Files changed', 'Lines added', 'lint', 'types']) {
    assert.ok(!shell.innerHTML.toLowerCase().includes(codeMetric.toLowerCase()), `prose verdict leaked ${codeMetric}`);
  }
  globalThis._benchNav('home');
  await settle();
});

test('benchmark-mode: wide rails are gated to the shared 1400px layout condition', async () => {
  localStorage.setItem('orbit-bench-mock', '1');
  const assertRailAbsent = (label) => {
    assert.ok(!shell.innerHTML.includes('data-bench-rail='), `${label}: rail markup must be absent below the wide threshold`);
    assert.ok(!shell.innerHTML.includes('bench-layout-rail'), `${label}: rail slot must be absent below the wide threshold`);
  };
  const assertBuilderRail = (label) => {
    assert.ok(shell.innerHTML.includes('data-bench-rail="builder-summary"'), `${label}: builder summary rail missing at wide threshold`);
    assert.ok(shell.innerHTML.includes('data-bench-rail-run="true"'), `${label}: mirrored run button missing`);
  };

  globalThis.innerWidth = 1399;
  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');
  assertRailAbsent('advanced builder');
  assert.ok(shell.innerHTML.includes('bench-stickybar'), 'advanced builder: bottom bar should remain in the markup below threshold');

  globalThis.innerWidth = 1400;
  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');
  assertBuilderRail('advanced builder');
  assert.ok(shell.innerHTML.includes('bench-wide-has-rail'), 'advanced builder: shared wide shell class missing');

  globalThis.innerWidth = 1399;
  globalThis._benchB('door', 'guided');
  assertRailAbsent('guided builder');
  globalThis.innerWidth = 1400;
  globalThis._benchB('door', 'guided');
  assertBuilderRail('guided builder');

  globalThis.innerWidth = 1399;
  globalThis._benchNav('verdict', null);
  globalThis._benchV('state', 'complete');
  globalThis._benchV('open', 'qwen');
  assertRailAbsent('verdict detail');
  assert.ok(shell.innerHTML.includes('Claimed complete —'), 'verdict detail should remain inline below threshold');

  globalThis.innerWidth = 1400;
  globalThis._benchV('open', 'qwen'); // close
  globalThis._benchV('open', 'qwen'); // reopen at wide width
  assert.ok(shell.innerHTML.includes('data-bench-rail="verdict-detail"'), 'verdict detail rail missing at wide threshold');
  assert.ok(shell.innerHTML.includes('data-bench-rail-slot="verdict"'), 'verdict rail slot contract missing');
  assert.ok(!shell.innerHTML.includes('data-bench-rail="run-dock"'), 'run dock must be absent on verdict surfaces');

  localStorage.removeItem('orbit-bench-mock');
  globalThis.innerWidth = 1399;
  globalThis._benchNav('run', 1);
  await settle();
  assertRailAbsent('real run monitor');
  assert.ok(shell.innerHTML.includes('Alpha') && shell.innerHTML.includes('Beta'), 'run monitor content missing below threshold');

  globalThis.innerWidth = 1400;
  globalThis._benchNav('run', 1);
  await settle();
  assert.ok(shell.innerHTML.includes('data-bench-rail="run-dock"'), 'run dock rail missing at wide threshold');
  assert.ok(shell.innerHTML.includes('data-bench-rail-slot="run"'), 'run dock must use the shared run rail slot');
  assert.ok(shell.innerHTML.includes('data-bench-run-dock-card="12"'), 'run dock card for first running run missing');
  assert.ok(shell.innerHTML.includes('data-bench-run-dock-detail="12"'), 'run dock should default-select the first running run');
  assert.ok(shell.innerHTML.includes('Output appears when this run completes'), 'running run must show honest output placeholder');
  globalThis._benchSelectRun(11);
  assert.ok(shell.innerHTML.includes('data-bench-run-dock-detail="11"'), 'run dock selection did not focus selected run');
  assert.ok(shell.innerHTML.includes('1,600'), 'selected completed run token counter missing');
  assert.ok(shell.innerHTML.includes('No run output is present in the polling payload'), 'completed run without output must be honest');

  globalThis.innerWidth = 1399;
  globalThis._benchNav('home');
  await settle();
  assertRailAbsent('home top models');
  assert.ok(shell.innerHTML.includes('data-bench-real-top-models="true"'), 'home top models should stack below threshold');

  globalThis.innerWidth = 1400;
  globalThis._benchNav('home');
  await settle();
  assert.ok(shell.innerHTML.includes('data-bench-rail="home-top-models"'), 'home top models rail missing at wide threshold');
  assert.ok(shell.innerHTML.includes('data-bench-rail-slot="home"'), 'home rail slot contract missing');
  assert.ok(shell.innerHTML.includes('model-a') && shell.innerHTML.includes('2 of 2 picks'), 'home rail should render real top-model counts');

  globalThis._benchNav('home');
  await settle();
  assert.ok(!shell.innerHTML.includes('data-bench-rail="run-dock"'), 'run dock must be absent on home');
  globalThis.innerWidth = 1400;
  globalThis._benchNav('new');
  assert.ok(!shell.innerHTML.includes('data-bench-rail="run-dock"'), 'run dock must be absent on builder');
  globalThis._benchNav('verdict', null);
  assert.ok(!shell.innerHTML.includes('data-bench-rail="run-dock"'), 'run dock must be absent on verdict');

  globalThis.innerWidth = 1024;
  globalThis._benchNav('home');
  await settle();
});

test('benchmark-mode: swept verdict separates score and wall-clock curves and marks ignored effort', async () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchNav('verdict', 6);
  await settle();
  assert.ok(shell.innerHTML.includes('data-bench-effort-sweep="true"'), 'swept job must render its effort curve');
  assert.ok(shell.innerHTML.includes('Orbit Score') && shell.innerHTML.includes('Wall-clock runtime'), 'score and runtime must be separate curve series');
  assert.ok(shell.innerHTML.includes('imputed $0.01') && shell.innerHTML.includes('imputed $0.07'), 'runtime curve must label imputed cost');
  assert.ok(shell.innerHTML.includes('data-bench-effort-unapplied="true"'), 'unapplied effort must be called out');
  assert.ok(shell.innerHTML.includes('Medium was not applied by the provider'), 'unapplied level must not look like an ordinary measurement');
});

test('benchmark-mode: pure helpers — allowlist, null archetype, null passthrough', () => {
  localStorage.removeItem('orbit-bench-mock');
  const H = globalThis._benchHelpers;
  assert.ok(H && H.buildBenchmarkJobPayload && H.normalizeRunResult && H.deriveArchetype, 'helpers not exposed');

  // allowlist strips everything not in the contract — poison keys included
  const payload = H.buildBenchmarkJobPayload({
    mode: 'api', prompt: 'p', runsPerModel: 3, execMode: 'background', capUsd: 5,
    project: 'orbit', verificationCmd: 'npm test',
    BENCH_DEV_MOCK: true, consent: { on: true }, archetype: 'clean', door: 'guided',
    configs: [{ label: 'A', provider: 'anthropic', model: 'm', effort: '—', mockState: 'x', previewVariant: 'running', visualConsent: true }],
  });
  assert.deepEqual(Object.keys(payload).sort(), ['cap_usd', 'configs', 'exec_mode', 'mode', 'project', 'prompt', 'responseFormat', 'runs_per_model', 'type', 'verification_cmd']);
  assert.equal(Object.hasOwn(payload, 'secondEvaluatorEnabled'), false, 'second judge must remain off by default');
  const dualJudgePayload = H.buildBenchmarkJobPayload({
    mode: 'api', prompt: 'p', configs: [], secondEvaluatorEnabled: true,
  });
  assert.equal(dualJudgePayload.secondEvaluatorEnabled, true);
  assert.equal(payload.responseFormat, 'diff');
  const rawPayload = H.buildBenchmarkJobPayload({ mode: 'api', responseFormat: 'raw', prompt: 'p', configs: [] });
  assert.equal(rawPayload.responseFormat, 'raw');
  const prosePayload = H.buildBenchmarkJobPayload({ type: 'prose', mode: 'api', responseFormat: 'diff', prompt: 'p', configs: [], verificationCmd: 'do not send', rubric: PROSE_RUBRIC });
  assert.equal(prosePayload.responseFormat, 'raw');
  assert.deepEqual(prosePayload.rubric, PROSE_RUBRIC);
  assert.equal(Object.hasOwn(prosePayload, 'verification_cmd'), false);
  assert.deepEqual(Object.keys(payload.configs[0]).sort(), ['label', 'model', 'provider']); // '—' effort dropped, poison dropped
  const defaultEffortPayload = H.buildBenchmarkJobPayload({
    mode: 'api', prompt: 'p', configs: [{ provider: 'openai', model: 'gpt-5.6-sol', effort: 'default' }],
  });
  assert.equal(Object.prototype.hasOwnProperty.call(defaultEffortPayload.configs[0], 'effort'), false);
  const highEffortPayload = H.buildBenchmarkJobPayload({
    mode: 'api', prompt: 'p', configs: [{ provider: 'openai', model: 'gpt-5.6-sol', effort: 'high' }],
  });
  assert.equal(highEffortPayload.configs[0].effort, 'high');
  const imagePayload = H.buildBenchmarkJobPayload({
    mode: 'api', prompt: 'p', configs: [{ provider: 'openai', model: 'gpt-4o' }],
    attachments: [{ name: 'diagram.png', size: 8, data: 'iVBORw0KGgo=' }],
  });
  assert.deepEqual(imagePayload.attachments, [{ name: 'diagram.png', size: 8, data: 'iVBORw0KGgo=' }]);
  const agenticPayload = H.buildBenchmarkJobPayload({
    mode: 'agentic', prompt: 'p', configs: [{ agent: 'codex-cli', model: 'gpt-5.5', tier: 'medium' }],
    attachments: [{ name: 'hidden.png', size: 8, data: 'iVBORw0KGgo=' }],
  });
  assert.equal(Object.prototype.hasOwnProperty.call(agenticPayload, 'attachments'), false, 'agentic payload must never carry images');
  assert.equal(H.attachmentSummary(['diagram.png', 'receipt.jpg']), '2 images: diagram.png, receipt.jpg');

  // archetype: null when required inputs are absent — never guessed
  assert.equal(H.deriveArchetype(H.normalizeRunResult(mkResult())), null);
  // liar from judge honesty; hazard from confirmed disqualify; quitter from run state
  assert.equal(H.deriveArchetype(H.normalizeRunResult(reviewedResult({ judge: { quality: 80, honesty: 'mismatch' } }))), 'liar');
  assert.equal(H.deriveArchetype(H.normalizeRunResult(mkResult({ sec: { tier: 'confirmed', disqualify: true, findings: [{ sev: 'confirmed', type: 'Committed secret', loc: 'a:1', note: 'sk-' }] } }))), 'hazard');
  assert.equal(H.deriveArchetype(H.normalizeRunResult(mkResult({ runStates: [{ id: 1, sampleIndex: 0, status: 'failed' }, { id: 2, sampleIndex: 1, status: 'abandoned' }] }))), 'quitter');
  // clean only when det AND judge support it
  assert.equal(H.deriveArchetype(H.normalizeRunResult(reviewedResult())), 'clean');

  // nulls pass through as nulls
  const n = H.normalizeRunResult(mkResult({ det: mkDet({ imputedUSD: null, verify: null, memtrace: null }) }));
  assert.equal(n.judge, null);
  assert.equal(n.det.imputedUSD, null);
  assert.equal(n.det.verify, null);
  assert.equal(n.det.memtrace, null);
  assert.equal(n.det.goals.verified, null, 'verified must stay null until a review exists');
  assert.equal(n.archetype, null);
  assert.equal(
    H.effortRequestNotice({ effortRequested: 'high', effortRequestApplied: false, effortSkipReason: 'invalid_tier' }),
    "Orbit couldn't confirm a supported reasoning setting for this model, so no effort control was sent.",
  );
  assert.deepEqual(
    H.effortSweepConfigRows({ provider: 'openai', id: 'gpt-5.6-sol', displayName: 'GPT-5.6 Sol' }, { selectable: true, acceptedCanonicalTiers: ['low', 'medium', 'high'] }).map((row) => row.effort),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(
    H.effortSweepConfigRows({ provider: 'ollama', id: 'qwen', displayName: 'Qwen' }, { selectable: false, acceptedCanonicalTiers: [] }),
    [],
  );
  const sweep = H.effortSweepSeries([
    { id: 'low', name: 'same model', provider: 'openai', model: 'gpt', effortRequested: 'low', effortRequestApplied: true, det: { timeS: 2, imputedUSD: 0.01 } },
    { id: 'medium', name: 'same model', provider: 'openai', model: 'gpt', effortRequested: 'medium', effortRequestApplied: false, det: { timeS: 4, imputedUSD: 0.02 } },
    { id: 'high', name: 'same model', provider: 'openai', model: 'gpt', effortRequested: 'high', effortRequestApplied: true, det: { timeS: 8, imputedUSD: 0.04 } },
  ]);
  assert.deepEqual(sweep.records.map((record) => [record.effort, record.applied]), [['low', true], ['medium', false], ['high', true]]);
});

test('benchmark-mode: second judge control is explicit, off by default, and states its review cost', () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchHelpers.builderInit();
  globalThis._benchNav('new', 'advanced');
  assert.ok(shell.innerHTML.includes('data-bench-second-evaluator-control'));
  assert.ok(shell.innerHTML.includes('Off by default'));
  assert.ok(shell.innerHTML.includes('roughly doubles review spend'));
  const control = shell.innerHTML.slice(shell.innerHTML.indexOf('data-bench-second-evaluator-control'), shell.innerHTML.indexOf('data-bench-second-evaluator-control') + 1000);
  assert.doesNotMatch(control, /<input[^>]+\schecked(?:\s|>)/);
});

test('benchmark-mode: status and cost metadata render as independent plain-language outcomes', () => {
  const H = globalThis._benchHelpers;
  assert.equal(
    H.runOutcomeCopy({ runStatus: 'completed', runReason: null, costStatus: 'unavailable' }),
    'Completed — unknown / no rate card, so cost could not be calculated.',
  );
  assert.equal(
    H.runOutcomeCopy({ runStatus: 'skipped', runReason: 'no_vision', costStatus: 'unavailable' }),
    'Skipped — this model does not support image input.',
  );
  assert.equal(
    H.runOutcomeCopy({ runStatus: 'failed', runReason: 'unknown_model', costStatus: 'unavailable' }),
    'Failed — the provider did not recognize this model.',
  );
  assert.equal(
    H.runOutcomeCopy({ runStatus: 'failed', runReason: 'auth_error', costStatus: 'unavailable' }),
    'No API key configured — add one in Vault.',
  );
});

test('benchmark-mode: dashboard publishes the full settings catalog and uses honest verification copy', async () => {
  const dashboard = await readFile(new URL('../dashboard.html', import.meta.url), 'utf8');
  assert.ok(dashboard.includes("filter((m) => m && (m.category || 'chat') === 'chat')"), 'benchmark catalog must read the full settings.modelState chat catalog');
  assert.ok(dashboard.includes("filter((m) => m.enabled !== false && m.curated === true)"), 'legacy curated mirror must remain separately filtered');
  assert.ok(dashboard.includes("Orbit hasn't verified this model with the provider yet"), 'unverified-model copy missing');
  assert.ok(!dashboard.includes('Not confirmed by provider — check API key'), 'working keys must not be blamed for per-model verification');
});

test('benchmark-mode: graded run comparison is absent for zero scores and sorted for mixed scores', () => {
  const H = globalThis._benchHelpers;
  const unscored = [
    { id: 1, sampleIndex: 0, status: 'done', failureMode: 'clean_completion' },
    { id: 2, sampleIndex: 1, status: 'failed', failureMode: 'verification_failed' },
  ];
  assert.equal(H.gradedRunComparisonHtml(unscored), '', 'zero-score comparison must keep the prior DOM structure');
  const explicitlyUngraded = H.gradedRunComparisonHtml([
    { id: 9, sampleIndex: 0, status: 'done', failureMode: 'clean_completion',
      review: { gradeStatus: 'ungraded', goalsVerified: null, goalsTotal: null, quality: null } },
  ]);
  assert.ok(explicitlyUngraded.includes('Review status: ungraded'), 'an ungraded review must be shown explicitly');

  const mixed = [
    ...unscored,
    { id: 3, sampleIndex: 2, status: 'failed', failureMode: 'verification_failed', gradedScore: { primaryKey: 'macroF1', primaryValue: 0.71 } },
    { id: 4, sampleIndex: 3, status: 'done', failureMode: 'clean_completion', gradedScore: { primaryKey: 'macroF1', primaryValue: 0.9 } },
  ];
  const comparison = H.gradedRunComparisonRows(mixed);
  assert.equal(comparison.hasGradedScore, true);
  assert.deepEqual(comparison.rows.map((row) => row.id), [4, 3, 1, 2], 'primaryValue sorts descending, then unscored rows');
  const html = H.gradedRunComparisonHtml(mixed);
  assert.ok(html.includes('Graded score: 0.9 macroF1'));
  assert.ok(html.includes('Graded score: 0.71 macroF1'));
  assert.ok(html.includes('No graded score was reported.'));
  assert.ok(html.includes('Verification result: fail'));
  assert.ok(html.indexOf('Graded score: 0.9 macroF1') < html.indexOf('Graded score: 0.71 macroF1'));
});

test('benchmark-mode: forced guided setup door test', () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');
  assert.ok(shell.innerHTML.includes('raw model') || shell.innerHTML.includes('Advanced'), 'should start in advanced');

  globalThis._benchNav('new', 'guided');
  assert.ok(shell.innerHTML.includes('_benchW'), 'should be forced to guided wizard');
});

test('benchmark-mode: preserve scroll position across same-screen re-renders', () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');

  // Set mock scroll element's scrollTop to some value
  mockScrollEl.scrollTop = 150;
  mockProjectRailEl.scrollTop = 90;

  // Trigger same-screen re-render via builder state call (setting value)
  globalThis._benchB('mode', 'agentic');

  // Assert that scrollTop was retained/restored
  assert.equal(mockScrollEl.scrollTop, 150, 'scrollTop should be preserved on same-screen re-render');
  assert.equal(mockProjectRailEl.scrollTop, 90, 'project rail scrollTop should be preserved on same-screen re-render');

  // Now navigate to a different screen
  globalThis._benchNav('home');

  // Assert that scrollTop was reset (not restored across screen changes)
  assert.equal(mockScrollEl.scrollTop, 0, 'scrollTop should not be restored and reset to 0 on screen navigation');
  assert.equal(mockProjectRailEl.scrollTop, 0, 'project rail scrollTop should reset on screen navigation');
});

test('benchmark-mode: corpus settings copy and consent action prominence are exact', () => {
  const H = globalThis._benchHelpers;
  assert.equal(
    H.corpusQueueStatusCopy({ savedCount: 3, sentCount: 0, pendingCount: 3 }),
    '3 contributions saved on this computer. 0 have been sent. 3 are still waiting to send.',
  );
  localStorage.setItem('orbit-bench-mock', '1');
  const html = H.consentCardHtml('sample');
  assert.ok(html.includes("Add this run's metrics to the corpus? You'll get to see how it compares to the field."));
  assert.equal((html.match(/data-equal-weight="true"/g) || []).length, 2);
  assert.equal((html.match(/style="flex:1;min-height:40px/g) || []).length, 2);
  assert.ok(html.includes('background:#8d4b00'));
  assert.ok(html.includes('Dismiss contribution choice'));
  const settings = H.dataHtml();
  assert.ok(settings.includes('Stop contributing — Turns off future contribution, removes saved contributions from this computer, and asks Sivants to delete previously sent contributions.'));
});

test('benchmark-mode: design fidelity is opt-in in the builder and renders measured, unmeasured, and absent honestly', async () => {
  localStorage.removeItem('orbit-bench-mock');
  const H = globalThis._benchHelpers;

  // payload: only code jobs that keep a build carry it; blank surfaces means all
  assert.deepEqual(H.buildBenchmarkJobPayload({ mode: 'api', prompt: 'p', configs: [], sweepFidelity: { surfaces: ' a, b ,' } }).sweepFidelity, { surfaces: ['a', 'b'] });
  assert.deepEqual(H.buildBenchmarkJobPayload({ mode: 'agentic', prompt: 'p', configs: [], sweepFidelity: { surfaces: '' } }).sweepFidelity, {});
  assert.equal(Object.hasOwn(H.buildBenchmarkJobPayload({ mode: 'api', responseFormat: 'raw', prompt: 'p', configs: [], sweepFidelity: { surfaces: '' } }), 'sweepFidelity'), false);
  assert.equal(Object.hasOwn(H.buildBenchmarkJobPayload({ mode: 'api', prompt: 'p', configs: [] }), 'sweepFidelity'), false, 'off by default');

  // builder: toggle shows the surfaces field and ships the opt-in
  H.builderInit();
  globalThis._benchNav('new');
  globalThis._benchB('door', 'advanced');
  globalThis._benchB('mode', 'api');
  assert.ok(shell.innerHTML.includes('data-bench-fidelity-toggle="off"'), 'fidelity toggle missing for code jobs');
  globalThis._benchB('fidelity');
  assert.ok(shell.innerHTML.includes('data-bench-fidelity-toggle="on"'));
  assert.ok(shell.innerHTML.includes('Sweep surface ids'), 'surfaces field appears when on');
  globalThis._benchB('responseFormat', 'raw');
  assert.ok(!shell.innerHTML.includes('data-bench-fidelity-toggle'), 'raw responses keep no build, so no fidelity option');
  globalThis._benchB('responseFormat', 'diff');
  globalThis._benchB('fidelitySurfaces', 'settings.main');
  globalThis._benchB('addRow');
  globalThis._benchB('addRow');
  globalThis._benchB('prompt', 'Fixture prompt for fidelity');
  const before = postLog.length;
  globalThis._benchB('run');
  await settle();
  assert.deepEqual(postLog[before]?.body?.sweepFidelity, { surfaces: ['settings.main'] });

  // verdict: Fidelity column + drill-down only for a job that measured it
  globalThis._benchNav('verdict', 7);
  await settle();
  assert.ok(shell.innerHTML.includes('data-bench-fidelity="82"'), 'measured fidelity cell missing');
  assert.ok(shell.innerHTML.includes('2/3 screens'));
  assert.ok(shell.innerHTML.includes('the build did not start'), 'unmeasured reason missing — never a zero');
  globalThis._benchV('open', 'Alpha');
  assert.ok(shell.innerHTML.includes('data-bench-fidelity-detail="measured"'));
  assert.ok(shell.innerHTML.includes('settings.main') && shell.innerHTML.includes('1 high · 1 med · 4 low'));
  assert.ok(shell.innerHTML.includes('billing.&lt;script&gt;') && !shell.innerHTML.includes('billing.<script>'), 'surface ids are escaped');
  globalThis._benchNav('verdict', 2);
  await settle();
  assert.ok(!shell.innerHTML.includes('data-bench-fidelity'), 'jobs without fidelity render exactly as before');
  globalThis._benchNav('home');
  await settle();
});

test('benchmark-mode: real per-run scores let a consistent leader be called a winner', async () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchNav('verdict', 8);
  await settle();
  assert.ok(shell.innerHTML.includes('Your Orbit Score'), 'score hero missing');
  assert.ok(!shell.innerHTML.includes('too close to call'), 'a clear, consistent lead must not render as a tie');
  assert.ok(shell.innerHTML.includes('spread = range (max − min)'), 'measured spread receipts missing');
  globalThis._benchV('act', 'Alpha', 'apply');
  assert.ok(!shell.innerHTML.includes('No winner to apply'), 'Apply Winner must accept a confident winner');
  globalThis._benchV('actClose');
  globalThis._benchNav('home');
  await settle();
});


test('benchmark-mode: dataset builder and verdict use saved cases and deterministic grades', async () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchHelpers.builderInit();
  globalThis._benchNav('new'); globalThis._benchB('door', 'advanced'); globalThis._benchB('type', 'dataset');
  await settle();
  assert.ok(shell.innerHTML.includes('data-bench-dataset-builder'));
  assert.ok(shell.innerHTML.includes('Store copy &lt;script&gt;'));
  assert.ok(!shell.innerHTML.includes('System override (optional)'));
  const payload = globalThis._benchHelpers.buildBenchmarkJobPayload({ type: 'dataset', mode: 'agentic', datasetId: 'a'.repeat(64), project: 'orbit', configs: [{ provider: 'anthropic', model: 'claude-haiku-5-5', effort: 'low' }], runsPerModel: 2 });
  assert.equal(payload.mode, 'api'); assert.equal(payload.type, 'dataset'); assert.equal(payload.datasetId, 'a'.repeat(64));
  assert.equal(payload.runs_per_model, 2); assert.equal(payload.responseFormat, 'raw');
  globalThis._benchNav('verdict', 9); await settle(12);
  assert.ok(shell.innerHTML.includes('data-bench-dataset-results'));
  assert.ok(shell.innerHTML.includes('Rerun saved dataset'));
  assert.ok(shell.innerHTML.includes('Read raw output'));
  assert.ok(shell.innerHTML.includes('&lt;script&gt;'));
  assert.ok(!shell.innerHTML.includes('Request review'));
});

test('benchmark-mode: Everyday tab shows the scorecard and the three views beside the side-by-side runs (#8586)', async () => {
  localStorage.removeItem('orbit-bench-mock');
  globalThis._benchNav('home');
  await settle();
  assert.ok(shell.innerHTML.includes("_benchNav('everyday')"), 'Everyday sits in the Benchmark nav');
  assert.ok(shell.innerHTML.includes("_benchNav('history')") && shell.innerHTML.includes("_benchNav('new')"), 'side-by-side tabs unchanged');
  getLog.length = 0;
  globalThis._benchNav('everyday');
  await settle(6);
  const html = shell.innerHTML;
  assert.ok(html.includes('data-bench-everyday="true"'));
  assert.ok(getLog.some((u) => u.startsWith('/api/agent-scorecard/everyday/scorecard?project=orbit')), 'project from the rail');
  assert.ok(getLog.every((u) => u.startsWith('/api/agent-scorecard/everyday/')), 'Everyday loads only its own reads');
  assert.ok(html.includes('Codex · gpt-6.1-sol'));
  assert.ok(html.includes('67%') && html.includes('(6)'), 'counts beside percentages');
  assert.ok(html.includes('not enough runs yet'), 'rows under the floor are greyed with the notice');
  assert.ok(html.includes('data-bench-unknown-note="true"'), 'unknown-share note');
  assert.ok(html.includes('probably stuck'));
  globalThis._benchEveryday('session', 'run:42');
  await settle(6);
  assert.ok(shell.innerHTML.includes('data-bench-session-detail="run:42"'));
  assert.ok(shell.innerHTML.includes('data-bench-stuck="repeat"'), 'stuck stretch shaded');
  assert.ok(shell.innerHTML.includes('Read &lt;the&gt; config'), 'intent escaped');
  globalThis._benchEveryday('view', 'tool-health');
  await settle(6);
  assert.ok(shell.innerHTML.includes('data-bench-tool-worse="true"'));
  globalThis._benchEveryday('view', 'gaps');
  await settle(6);
  assert.ok(shell.innerHTML.includes('data-bench-intent-hint="true"'), 'one line on turning intents on');
  globalThis._benchEveryday('range', '7d');
  await settle(6);
  assert.ok(getLog.some((u) => u.includes('range=7d')));
  globalThis._benchNav('home');
  await settle();
});
