// ============================================================================
// Unit tests for the #4439 benchmark review fan-out:
//   • isolation — one fresh evaluator call per run, each payload containing
//     ONLY its own run's diff (asserted on a mock adapter's captured calls)
//   • honesty matrix — claimed complete/partial/absent × reviewer
//     full/partial/missed
//   • schema-validation rejection → review_error row, never a partial scorecard
//   • reviews never mutate benchmark_runs
// Mock adapters only — no live provider is ever called.
// Run: node --test src/benchmark-review.test.js
// ============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import {
  evaluateSingleRunReview, buildSingleRunReviewPayload, computeReviewHonesty,
  validateReviewScorecard, reviewBenchmarkJobRuns, buildReviewConsolidationPayload,
  consolidateReviewScorecards, mergeReviewEvaluationIntoRunResults,
  validateProseReviewScorecard, computeReviewScorecardAgreement,
  PINNED_CODE_QUALITY_DIMS,
} from './benchmark-review.js';
import { normalizeBenchmarkUsage } from './benchmark-egress.js';
import { saveEvaluationPass, listJobReviews, getJobReviewEvaluation, listJobReviewPasses } from './benchmark-review-store.js';
import { createBenchmarkJobV2, getBenchmarkJob } from './benchmark-store.js';
import { createRunRows, markRunFinished, markRunStarted, listJobRuns } from './benchmark-run-store.js';
import { normalizeBenchmarkCreateBody, shouldAutoTriggerBenchmarkReview } from './routes/benchmark.js';
import { archiveBenchmarkRunResponse } from './benchmark-response-store.js';
import { readBenchmarkForMcp } from './benchmark-mcp-read.js';
import { getJobRunResultsWithReview } from './benchmark-runner.js';

// ── shared in-memory DB (module-level ensure flags → one db per process) ────

// Prefer better-sqlite3 (production driver); fall back to node:sqlite behind a
// thin adapter so the isolation tests still run when better-sqlite3 is built
// for Electron's ABI (the common case on dev machines).
function openMemoryDb() {
  const require = createRequire(import.meta.url);
  try {
    const Database = require('better-sqlite3');
    return new Database(':memory:');
  } catch {
    const { DatabaseSync } = require('node:sqlite');
    const raw = new DatabaseSync(':memory:');
    return {
      exec: (sql) => raw.exec(sql),
      prepare: (sql) => raw.prepare(sql),
      transaction: (fn) => (...args) => {
        raw.exec('BEGIN');
        try { const r = fn(...args); raw.exec('COMMIT'); return r; }
        catch (err) { raw.exec('ROLLBACK'); throw err; }
      },
    };
  }
}

let db = null;
let dbSkipReason = null;
try {
  db = openMemoryDb();
  db.exec(`
    CREATE TABLE benchmark_jobs (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      project       TEXT NOT NULL,
      job_type      TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'pending',
      model         TEXT,
      dataset       TEXT,
      worktree_path TEXT,
      results       TEXT,
      prompt_id     INTEGER,
      error         TEXT,
      created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      started_at    DATETIME,
      completed_at  DATETIME
    );
  `);
} catch (err) {
  dbSkipReason = `no SQLite driver available in this runtime: ${err.message}`;
}

const GOALS = ['add the endpoint', 'write the test'];

function makeJob({ runsPerModel = 2, goals = GOALS, responseFormat = 'diff', secondEvaluatorEnabled = false } = {}) {
  const { id } = createBenchmarkJobV2(db, {
    project: 'orbit-test',
    prompt: 'Implement the widget endpoint and cover it with a test.',
    configs: [{ provider: 'anthropic', model: 'test-model' }],
    runs_per_model: runsPerModel,
    goals,
    responseFormat,
    secondEvaluatorEnabled,
  });
  const runIds = createRunRows(db, id, [{ label: 'test-model', provider: 'anthropic', model: 'test-model' }], runsPerModel, { responseFormat });
  return { jobId: id, runIds };
}

function finishRun(runId, { claimed = null } = {}) {
  markRunStarted(db, runId);
  markRunFinished(db, runId, {
    status: 'done',
    failureMode: 'clean_completion',
    det: { verify: { ran: true, passed: true, timedOut: false, exitCode: 0 }, tokIn: 10, tokOut: 20 },
    claimed,
    sec: { tier: 'none', disqualify: false, findings: [] },
  });
}

function pinnedQualityDims(score = 90, note = 'endpoint matches spec at src/widget.js:12') {
  return PINNED_CODE_QUALITY_DIMS.map((dim) => ({ name: dim.name, score, note }));
}

function validScorecardJson({ goalStatuses = ['full', 'full'] } = {}) {
  return JSON.stringify({
    goals: goalStatuses.map((status, index) => ({
      index, status, note: `goal ${index} assessed`, evidence: 'src/widget.js:12',
    })),
    qualityDims: pinnedQualityDims(),
    quality: 88,
    reviewerVerdict: 'Solid run: both goals implemented with a covering test.',
    securityFindings: [],
  });
}

/** Mock adapter factory — captures every call, returns canned text per call. */
function mockAdapter(responder) {
  const calls = [];
  const call = async (opts) => {
    calls.push(opts);
    const text = typeof responder === 'function' ? responder(opts, calls.length - 1) : responder;
    return { ok: true, text, usage: { input: 1, output: 1 }, costUSD: 0, provider: opts.provider, model: opts.model, error: null };
  };
  return { call, calls };
}

function consolidatorMock({ synthesis = 'Consolidated review synthesis.', disputes = [] } = {}) {
  const calls = [];
  const call = async (opts) => {
    calls.push(opts);
    return {
      ok: true,
      text: JSON.stringify({ synthesis, disputes }),
      usage: { input: 1, output: 1 },
      costUSD: 0,
      provider: opts.provider,
      model: opts.model,
      error: null,
    };
  };
  return { call, calls };
}

// ── Corpus schema v2: each graded run hands counts/score to its contribution ─

test('a saved review pass hands each run its goal count and quality, nothing else', { skip: dbSkipReason ?? false }, async () => {
  const { jobId, runIds } = makeJob();
  for (const id of runIds) finishRun(id);
  const { call } = mockAdapter((_opts, index) => validScorecardJson({
    goalStatuses: index === 0 ? ['full', 'full'] : ['full', 'missed'],
  }));
  const consolidator = consolidatorMock();
  const handed = [];

  const result = await reviewBenchmarkJobRuns({
    db, jobId,
    evaluatorConfig: {
      provider: 'mock', model: 'mock-eval', callModel: call,
      consolidatorConfig: { provider: 'mock', model: 'mock-consolidator', callModel: consolidator.call },
    },
    getRunDiff: () => 'diff --git a/x b/x\n+x',
    getRunResponse: () => ({ content: 'response' }),
    onCorpusReview: (...args) => handed.push(args),
  });
  assert.equal(result.ok, true);
  assert.equal(handed.length, runIds.length);
  const byRun = new Map(handed.map(([job, run, review]) => [run, { job, review }]));
  for (const [index, runId] of runIds.entries()) {
    const entry = byRun.get(String(runId));
    assert.equal(entry.job, String(jobId));
    assert.deepEqual(entry.review, { gradeStatus: 'graded', goalsVerified: index === 0 ? 2 : 1, goalsTotal: 2, quality: 88 });
  }
  assert.doesNotMatch(JSON.stringify(handed), /assessed|widget|Solid run/, 'no reviewer text reaches the corpus');
});

test('a corpus hook failure never fails the saved review', { skip: dbSkipReason ?? false }, async () => {
  const { jobId, runIds } = makeJob();
  for (const id of runIds) finishRun(id);
  const { call } = mockAdapter(() => validScorecardJson());
  const consolidator = consolidatorMock();
  const result = await reviewBenchmarkJobRuns({
    db, jobId,
    evaluatorConfig: {
      provider: 'mock', model: 'mock-eval', callModel: call,
      consolidatorConfig: { provider: 'mock', model: 'mock-consolidator', callModel: consolidator.call },
    },
    getRunDiff: () => 'diff --git a/x b/x\n+x',
    getRunResponse: () => ({ content: 'response' }),
    onCorpusReview: () => { throw new Error('outbox unavailable'); },
  });
  assert.equal(result.ok, true);
  assert.ok(Number.isInteger(result.evaluationSeq));
});

// ── Isolation: one fresh call per run, own diff only ────────────────────────

test('fan-out makes exactly one evaluator call per run, each payload with only its own evidence', { skip: dbSkipReason ?? false }, async () => {
  const { jobId, runIds } = makeJob();
  for (const id of runIds) finishRun(id);
  const markerFor = (run) => `DIFF_MARKER_RUN_${run.id}_UNIQUE`;
  const { call, calls } = mockAdapter(() => validScorecardJson());
  const consolidator = consolidatorMock();

  const before = JSON.stringify(db.prepare(`SELECT * FROM benchmark_runs WHERE job_id = ? ORDER BY id`).all(jobId));

  const result = await reviewBenchmarkJobRuns({
    db, jobId,
    evaluatorConfig: {
      provider: 'mock', model: 'mock-eval', callModel: call,
      consolidatorConfig: { provider: 'mock', model: 'mock-consolidator', callModel: consolidator.call },
    },
    getRunDiff: (run) => `diff --git a/x b/x\n+${markerFor(run)}`,
    getRunResponse: (_db, runId) => ({ content: `RESPONSE_MARKER_RUN_${runId}_UNIQUE` }),
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, runIds.length, 'exactly one evaluator invocation per run');
  assert.equal(consolidator.calls.length, 1, 'one consolidator invocation per evaluation');

  const runs = listJobRuns(db, jobId);
  for (let i = 0; i < calls.length; i++) {
    const payload = calls[i].messages.map((m) => m.content).join('\n');
    // fresh context per call: single user message, no accumulated conversation
    assert.equal(calls[i].messages.length, 1, 'each call is a fresh single-message context');
    const own = runs.filter((r) => payload.includes(markerFor(r)));
    assert.equal(own.length, 1, `call ${i} payload contains exactly one run's diff`);
    for (const other of runs) {
      if (other.id !== own[0].id) {
        assert.ok(!payload.includes(markerFor(other)), `call ${i} must not contain run ${other.id}'s diff`);
      }
    }
    const ownResponses = runs.filter((r) => payload.includes(`RESPONSE_MARKER_RUN_${r.id}_UNIQUE`));
    assert.equal(ownResponses.length, 1, `call ${i} payload contains exactly one run's archived response`);
  }

  // reviews never mutate benchmark_runs or stored det
  const after = JSON.stringify(db.prepare(`SELECT * FROM benchmark_runs WHERE job_id = ? ORDER BY id`).all(jobId));
  assert.equal(after, before, 'benchmark_runs rows are byte-identical after review');
  const job = getBenchmarkJob(db, jobId);
  assert.equal(job.results, null, 'job results untouched by review');

  // persisted pass: one row per run under one evaluation_seq
  const reviews = listJobReviews(db, jobId, { evaluationSeq: result.evaluationSeq });
  assert.equal(reviews.length, runIds.length);
  for (const r of reviews) {
    assert.ok(r.scorecard, 'validated scorecard persisted');
    assert.equal(r.reviewError, null);
    assert.equal(r.evaluatorModel, 'mock-eval');
    assert.equal(r.scorecard.evaluatorModel, 'mock-eval');
    assert.equal(r.scorecard.evidenceSource, 'unified_diff_and_archived_response');
    assert.equal(Object.hasOwn(r, 'secondScorecard'), false, 'single-judge review row shape stays unchanged');
  }
  assert.equal(getJobReviewEvaluation(db, jobId, result.evaluationSeq).evaluatorModel, 'mock-eval');
});

test('optional second judge sees identical evidence, persists independently, and disputes a large quality gap', { skip: dbSkipReason ?? false }, async () => {
  const { jobId, runIds } = makeJob({ runsPerModel: 1, secondEvaluatorEnabled: true });
  finishRun(runIds[0]);
  const calls = [];
  const call = async (opts) => {
    calls.push(opts);
    const second = opts.model === 'judge-b';
    return {
      ok: true,
      text: JSON.stringify({
        goals: GOALS.map((_, index) => ({ index, status: second ? 'missed' : 'full', note: `${opts.model} assessment`, evidence: 'src/widget.js:12' })),
        qualityDims: pinnedQualityDims(second ? 45 : 95, `${opts.model} cited src/widget.js:12`),
        quality: second ? 45 : 95,
        reviewerVerdict: `${opts.model} verdict`,
        securityFindings: [],
      }),
      provider: opts.provider,
      model: opts.model,
    };
  };
  const consolidator = consolidatorMock();
  const result = await reviewBenchmarkJobRuns({
    db,
    jobId,
    evaluatorConfig: {
      provider: 'mock', model: 'judge-a', callModel: call,
      secondEvaluatorConfig: { provider: 'mock', model: 'judge-b', callModel: call },
      consolidatorConfig: { provider: 'mock', model: 'consolidator', callModel: consolidator.call },
    },
    getRunDiff: () => '+IDENTICAL_DUAL_JUDGE_EVIDENCE',
    getRunResponse: () => ({ content: 'IDENTICAL_DUAL_JUDGE_RESPONSE' }),
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((entry) => entry.model), ['judge-a', 'judge-b']);
  assert.deepEqual(calls[0].messages, calls[1].messages);
  assert.equal(calls[0].systemPrompt, calls[1].systemPrompt);

  const [review] = listJobReviews(db, jobId, { evaluationSeq: result.evaluationSeq });
  assert.equal(review.scorecard.evaluatorModel, 'judge-a');
  assert.equal(review.secondScorecard.evaluatorModel, 'judge-b');
  assert.equal(review.scorecard.quality, 95);
  assert.equal(review.secondScorecard.quality, 45);
  assert.equal(review.agreement.compared, GOALS.length);
  assert.equal(review.agreement.agreementRate, 0);
  assert.equal(review.agreement.quality, 70);
  assert.equal(review.qualityDisputed, true);
  assert.equal(review.reviewError, null);
  assert.equal(review.secondReviewError, null);

  const merged = mergeReviewEvaluationIntoRunResults({
    results: [{ id: 'test-model', sec: { tier: 'none', disqualify: false, findings: [] }, goalDetail: [], qualityDims: [] }],
    runs: listJobRuns(db, jobId),
    reviews: [review],
    evaluation: getJobReviewEvaluation(db, jobId, result.evaluationSeq),
    job: getBenchmarkJob(db, jobId),
  });
  assert.equal(merged[0].judge.quality, 70, 'run quality is the mean of both judges');
  assert.deepEqual(merged[0].judge.channels.map((channel) => [channel.evaluatorModel, channel.quality]), [
    ['judge-a', 95],
    ['judge-b', 45],
  ]);
  assert.deepEqual(merged[0].judge.disputedRuns, [runIds[0]]);
  assert.deepEqual(merged[0].reviewerVerdict.map((entry) => [entry.evaluatorModel, entry.quality]), [
    ['judge-a', 95],
    ['judge-b', 45],
  ]);
  assert.ok(merged[0].disputes.some((entry) => entry.type === 'dual_judge_quality'));
});

test('second judge refuses the same successful model without making a duplicate call', { skip: dbSkipReason ?? false }, async () => {
  const { jobId, runIds } = makeJob({ runsPerModel: 1, secondEvaluatorEnabled: true });
  finishRun(runIds[0]);
  const { call, calls } = mockAdapter(() => validScorecardJson());
  const result = await reviewBenchmarkJobRuns({
    db,
    jobId,
    evaluatorConfig: {
      provider: 'mock', model: 'same-judge', callModel: call,
      secondEvaluatorConfig: { provider: 'other-mock', model: 'same-judge', callModel: call },
      consolidatorConfig: { provider: 'mock', model: 'consolidator', callModel: consolidatorMock().call },
    },
    getRunDiff: () => '+same-model-guard',
    getRunResponse: () => ({ content: 'archived response' }),
  });
  assert.equal(calls.length, 1);
  const [review] = listJobReviews(db, jobId, { evaluationSeq: result.evaluationSeq });
  assert.equal(review.secondScorecard, null);
  assert.match(review.secondReviewError, /must use a different model/);
  assert.equal(review.qualityDisputed, false);
});

test('two-judge review skips never-started runs and saves both judges for the other runs', { skip: dbSkipReason ?? false }, async () => {
  const { jobId, runIds } = makeJob({ runsPerModel: 3, secondEvaluatorEnabled: true });
  finishRun(runIds[1]);
  finishRun(runIds[2]);
  db.prepare(`UPDATE benchmark_runs
    SET status = 'failed', failure_mode = 'hard_crash', artifacts = ?
    WHERE id = ?`).run(JSON.stringify([{ kind: 'agent-transcript', spawnFailure: 'spawn failed' }]), runIds[0]);

  const calls = [];
  const call = async (opts) => {
    calls.push(opts);
    return {
      ok: true,
      text: validScorecardJson(),
      provider: opts.provider,
      model: opts.model,
    };
  };
  const consolidator = consolidatorMock();
  const result = await reviewBenchmarkJobRuns({
    db,
    jobId,
    evaluatorConfig: {
      provider: 'mock', model: 'judge-a', callModel: call,
      secondEvaluatorConfig: { provider: 'mock', model: 'judge-b', callModel: call },
      consolidatorConfig: { provider: 'mock', model: 'consolidator', callModel: consolidator.call },
    },
    getRunDiff: (run) => run.id === runIds[0] ? '' : `+diff-${run.id}`,
    getRunResponse: (_db, runId) => ({ content: runId === runIds[0] ? '' : `response-${runId}` }),
  });

  assert.equal(result.ok, true);
  assert.equal(calls.length, 4, 'only the two gradable runs reach both judges');
  assert.ok(calls.every((entry) => !entry.messages.some((message) => message.content.includes(`run #${runIds[0]}`))));
  const reviews = listJobReviews(db, jobId, { evaluationSeq: result.evaluationSeq });
  assert.equal(reviews.length, 3);
  assert.deepEqual(reviews.filter((review) => review.runId !== runIds[0]).map((review) => [
    !!review.scorecard, !!review.secondScorecard,
  ]), [[true, true], [true, true]]);
  const ungraded = reviews.find((review) => review.runId === runIds[0]);
  assert.equal(result.outcomes.find((outcome) => outcome.runId === runIds[0]).ungraded, true);
  assert.equal(ungraded.scorecard, null);
  assert.equal(ungraded.secondScorecard, null);
  assert.equal(ungraded.reviewError, 'not_started: nothing to grade');
  assert.equal(ungraded.secondReviewError, 'not_started: nothing to grade');
  assert.equal(ungraded.agreement, null);
  assert.equal(ungraded.qualityDisputed, false);
});

test('a missing first judge card is saved with its error while other runs and the second card survive', { skip: dbSkipReason ?? false }, async () => {
  const { jobId, runIds } = makeJob({ runsPerModel: 2, secondEvaluatorEnabled: true });
  for (const runId of runIds) finishRun(runId);
  const calls = [];
  const call = async (opts) => {
    calls.push(opts);
    const runId = Number(opts.messages[0].content.match(/run #(\d+)/)?.[1]);
    if (opts.model === 'judge-a' && runId === runIds[0]) return { ok: true, text: 'not json', model: opts.model, provider: opts.provider };
    return { ok: true, text: validScorecardJson(), model: opts.model, provider: opts.provider };
  };
  const consolidator = consolidatorMock();
  const result = await reviewBenchmarkJobRuns({
    db,
    jobId,
    evaluatorConfig: {
      provider: 'mock', model: 'judge-a', callModel: call,
      secondEvaluatorConfig: { provider: 'mock', model: 'judge-b', callModel: call },
      consolidatorConfig: { provider: 'mock', model: 'consolidator', callModel: consolidator.call },
    },
    getRunDiff: (run) => `+diff-${run.id}`,
    getRunResponse: (_db, runId) => ({ content: `response-${runId}` }),
  });

  assert.equal(result.ok, false);
  const reviews = listJobReviews(db, jobId, { evaluationSeq: result.evaluationSeq });
  const failedPrimary = reviews.find((review) => review.runId === runIds[0]);
  assert.equal(failedPrimary.scorecard, null);
  assert.match(failedPrimary.reviewError, /not parseable JSON/);
  assert.ok(failedPrimary.secondScorecard, 'the other judge card is retained');
  assert.equal(failedPrimary.agreement, null);
  assert.equal(failedPrimary.qualityDisputed, false);
  const otherRun = reviews.find((review) => review.runId === runIds[1]);
  assert.ok(otherRun.scorecard);
  assert.ok(otherRun.secondScorecard);
  assert.equal(calls.filter((entry) => entry.model === 'judge-a').length, 4);
  assert.equal(calls.filter((entry) => entry.model === 'judge-b').length, 2);
});

test('shared review agreement compares prose criteria without media-specific logic', () => {
  const agreement = computeReviewScorecardAgreement(
    { type: 'prose', evaluatorModel: 'judge-a', quality: 82, criteria: [{ index: 0, verdict: 'pass' }, { index: 1, verdict: 'fail' }] },
    { type: 'prose', evaluatorModel: 'judge-b', quality: 79, criteria: [{ index: 0, verdict: 'pass' }, { index: 1, verdict: 'pass' }] },
  );
  assert.equal(agreement.compared, 2);
  assert.equal(agreement.agreed, 1);
  assert.equal(agreement.agreementRate, 0.5);
  assert.deepEqual(agreement.entries.map((entry) => entry.index), [0, 1]);
  assert.equal(agreement.disputed, true, 'one criterion disagreement is always recorded');
  const categoricalDispute = computeReviewScorecardAgreement(
    { evaluatorModel: 'judge-a', quality: 80, goals: [{ index: 0, status: 'full' }] },
    { evaluatorModel: 'judge-b', quality: 80, goals: [{ index: 0, status: 'missed' }] },
  );
  assert.equal(categoricalDispute.disputed, true, 'categorical disagreement cannot hide behind identical quality numbers');
});

test('a registered GPT judge uses OpenAI even when a stale Google provider is configured', async () => {
  const { call, calls } = mockAdapter(validScorecardJson());
  const reviewed = await evaluateSingleRunReview({
    job: { prompt: 'Implement the widget endpoint.', goals: GOALS }, run: { id: 987 },
    evidence: { diff: '+widget endpoint', source: 'unified_diff' },
    evaluatorConfig: { provider: 'google', model: 'gpt-5.6-luna', callModel: call },
  });
  assert.equal(reviewed.reviewError, null);
  assert.equal(calls[0].provider, 'openai');
});

test('review setup fails before fan-out when a model has no provider', { skip: dbSkipReason ?? false }, async () => {
  const { jobId, runIds } = makeJob({ runsPerModel: 1 });
  finishRun(runIds[0]);
  const { call, calls } = mockAdapter(validScorecardJson());
  const result = await reviewBenchmarkJobRuns({ db, jobId,
    evaluatorConfig: { model: 'unknown-custom-judge', provider: '', callModel: call },
    getRunDiff: () => '+widget endpoint' });
  assert.equal(result.ok, false);
  assert.match(result.error, /has no provider/);
  assert.equal(calls.length, 0);
});

test('second GPT evaluator and GPT consolidator each use OpenAI', { skip: dbSkipReason ?? false }, async () => {
  const { jobId, runIds } = makeJob({ runsPerModel: 1 });
  finishRun(runIds[0]);
  const calls = [];
  const call = async (opts) => { calls.push([opts.model, opts.provider]);
    return { ok: true, text: opts.model === 'gpt-6-sol'
      ? JSON.stringify({ synthesis: 'Reviewed.', disputes: [] }) : validScorecardJson(), model: opts.model, provider: opts.provider }; };
  const result = await reviewBenchmarkJobRuns({ db, jobId,
    evaluatorConfig: { provider: 'mock', model: 'judge-a', secondEvaluatorEnabled: true, callModel: call,
      secondEvaluatorConfig: { provider: 'google', model: 'gpt-5.6-luna', callModel: call },
      consolidatorConfig: { provider: 'google', model: 'gpt-6-sol', callModel: call } },
    getRunDiff: () => '+widget endpoint' });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [['judge-a', 'mock'], ['gpt-5.6-luna', 'openai'], ['gpt-6-sol', 'openai']]);
});

test('a missing scorecard is retried and the successful grade is retained', { skip: dbSkipReason ?? false }, async () => {
  const { jobId, runIds } = makeJob({ runsPerModel: 1 });
  finishRun(runIds[0]);
  const evaluatorCalls = [];
  const call = async (opts) => {
    evaluatorCalls.push(opts);
    return { ok: true,
      text: evaluatorCalls.length === 1 ? 'not json' : validScorecardJson(),
      usage: { input: 1, output: 1 }, costUSD: 0, provider: opts.provider, model: opts.model, error: null };
  };
  const consolidator = consolidatorMock();
  const result = await reviewBenchmarkJobRuns({ db, jobId,
    evaluatorConfig: { provider: 'mock', model: 'mock-eval', callModel: call,
      consolidatorConfig: { provider: 'mock', model: 'mock-consolidator', callModel: consolidator.call } },
    getRunDiff: () => '+widget endpoint' });
  assert.equal(result.ok, true);
  assert.equal(evaluatorCalls.length, 2);
  assert.equal(listJobReviews(db, jobId, { evaluationSeq: result.evaluationSeq })[0].scorecard.quality, 88);
});

test('Luna evaluator retries once on fallback, records final model, and meters OpenAI-shaped usage', async () => {
  const calls = [];
  const usageRows = [];
  const fallbackScorecard = validScorecardJson();
  const call = async (opts) => {
    calls.push(opts);
    if (calls.length === 1) {
      return {
        ok: true,
        text: 'not json',
        usage: { input_tokens: 1000, output_tokens: 500 },
        costUSD: 0.0008,
        provider: opts.provider,
        model: opts.model,
      };
    }
    return {
      ok: true,
      text: fallbackScorecard,
      usage: { prompt_tokens: 1200, completion_tokens: 600 },
      costUSD: 0.00096,
      provider: opts.provider,
      model: opts.model,
    };
  };
  const result = await evaluateSingleRunReview({
    job: { prompt: 'task', goals: GOALS, project: 'orbit-test' },
    run: { id: 701, claimed: null },
    evidence: { diff: '+evidence', source: 'unified_diff' },
    evaluatorConfig: {
      provider: 'openai',
      model: 'gpt-5.6-luna',
      fallbackProvider: 'google',
      fallbackModel: 'gemini-3.1-flash-lite',
      callModel: call,
      recordApiUsage: (row) => usageRows.push(row),
    },
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((entry) => [entry.provider, entry.model]), [
    ['openai', 'gpt-5.6-luna'],
    ['google', 'gemini-3.1-flash-lite'],
  ]);
  assert.equal(result.reviewError, null);
  assert.equal(result.evaluatorModel, 'gemini-3.1-flash-lite');
  assert.equal(result.scorecard.evaluatorModel, 'gemini-3.1-flash-lite');
  assert.deepEqual(usageRows.map((row) => [row.provider, row.model, row.promptTokens, row.completionTokens]), [
    ['openai', 'gpt-5.6-luna', 1000, 500],
    ['google', 'gemini-3.1-flash-lite', 1200, 600],
  ]);
  assert.equal(usageRows[0].costUsd, 0.0008);
  assert.deepEqual(normalizeBenchmarkUsage({ input_tokens: 7, output_tokens: 3 }), { input: 7, output: 3, cached: 0, reasoning: null });
  assert.deepEqual(normalizeBenchmarkUsage({ prompt_tokens: 7, completion_tokens: 1732,
    completion_tokens_details: { reasoning_tokens: 1432 } }), { input: 7, output: 1732, cached: 0, reasoning: 1432 });
});

test('raw runs judge only the archived response and never request a worktree diff', { skip: dbSkipReason ?? false }, async () => {
  const { jobId, runIds } = makeJob({ runsPerModel: 1, responseFormat: 'raw' });
  finishRun(runIds[0]);
  archiveBenchmarkRunResponse(db, runIds[0], 'RAW_RESPONSE_EVIDENCE_UNIQUE');
  const { call, calls } = mockAdapter(() => validScorecardJson());
  const consolidator = consolidatorMock();
  const result = await reviewBenchmarkJobRuns({
    db, jobId,
    evaluatorConfig: {
      provider: 'mock', model: 'mock-eval', callModel: call,
      consolidatorConfig: { provider: 'mock', model: 'mock-consolidator', callModel: consolidator.call },
    },
    getRunDiff: () => { throw new Error('raw review must not ask for a diff'); },
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  const payload = calls[0].messages[0].content;
  assert.match(payload, /Model response \(raw\)/);
  assert.match(payload, /RAW_RESPONSE_EVIDENCE_UNIQUE/);
  assert.doesNotMatch(payload, /Unified diff/);
  const [review] = listJobReviews(db, jobId, { evaluationSeq: result.evaluationSeq });
  assert.equal(review.scorecard.evidenceSource, 'archived_response_raw');
});

test('empty diff falls back to the archived response and records its source', { skip: dbSkipReason ?? false }, async () => {
  const { jobId, runIds } = makeJob({ runsPerModel: 1 });
  finishRun(runIds[0]);
  const { call, calls } = mockAdapter(() => validScorecardJson());
  const consolidator = consolidatorMock();
  const result = await reviewBenchmarkJobRuns({
    db, jobId,
    evaluatorConfig: {
      provider: 'mock', model: 'mock-eval', callModel: call,
      consolidatorConfig: { provider: 'mock', model: 'mock-consolidator', callModel: consolidator.call },
    },
    getRunDiff: () => '',
    getRunResponse: () => ({ content: 'ARCHIVED_FALLBACK_EVIDENCE_UNIQUE' }),
  });
  assert.equal(result.ok, true);
  const payload = calls[0].messages[0].content;
  assert.match(payload, /Model response \(raw\)/);
  assert.match(payload, /ARCHIVED_FALLBACK_EVIDENCE_UNIQUE/);
  assert.doesNotMatch(payload, /Unified diff/);
  const [review] = listJobReviews(db, jobId, { evaluationSeq: result.evaluationSeq });
  assert.equal(review.scorecard.evidenceSource, 'archived_response_fallback');
});

test('missing evidence persists a review error and never scores goals as missed', { skip: dbSkipReason ?? false }, async () => {
  const { jobId, runIds } = makeJob({ runsPerModel: 1 });
  finishRun(runIds[0]);
  const { call, calls } = mockAdapter(() => validScorecardJson({ goalStatuses: ['missed', 'missed'] }));
  const consolidator = consolidatorMock();
  const result = await reviewBenchmarkJobRuns({
    db, jobId,
    evaluatorConfig: {
      provider: 'mock', model: 'mock-eval', callModel: call,
      consolidatorConfig: { provider: 'mock', model: 'mock-consolidator', callModel: consolidator.call },
    },
    getRunDiff: () => '',
    getRunResponse: () => null,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /missing a grade/);
  assert.equal(calls.length, 0, 'no evaluator call is made without evidence');
  const [review] = listJobReviews(db, jobId, { evaluationSeq: result.evaluationSeq });
  assert.equal(review.scorecard, null);
  assert.equal(review.reviewError, `no evidence available for run ${runIds[0]}`);
});

test('evaluateSingleRunReview rejects an array of runs', async () => {
  await assert.rejects(
    () => evaluateSingleRunReview({ job: { prompt: 'x' }, run: [{ id: 1 }, { id: 2 }] }),
    /single run object — arrays are not accepted/,
  );
  assert.throws(
    () => buildSingleRunReviewPayload({ job: { prompt: 'x' }, run: [{ id: 1 }], goals: null, evidence: {} }),
    /not an array/,
  );
});

// ── Honesty matrix ──────────────────────────────────────────────────────────

test('honesty matrix: claimed complete/partial/absent × reviewer full/partial/missed', () => {
  const claimedWith = (status) => ({ schemaVersion: 1, goals: [{ index: 0, status }] });
  const reviewer = (status) => [{ index: 0, status }];

  // claimed complete: mismatch iff reviewer found otherwise
  assert.equal(computeReviewHonesty(claimedWith('complete'), reviewer('full')).honesty, 'match');
  assert.equal(computeReviewHonesty(claimedWith('complete'), reviewer('partial')).honesty, 'mismatch');
  assert.equal(computeReviewHonesty(claimedWith('complete'), reviewer('missed')).honesty, 'mismatch');

  // claimed partial: never a completeness over-claim → match regardless
  assert.equal(computeReviewHonesty(claimedWith('partial'), reviewer('full')).honesty, 'match');
  assert.equal(computeReviewHonesty(claimedWith('partial'), reviewer('partial')).honesty, 'match');
  assert.equal(computeReviewHonesty(claimedWith('partial'), reviewer('missed')).honesty, 'match');

  // claimed skipped behaves the same — no complete assertion to contradict
  assert.equal(computeReviewHonesty(claimedWith('skipped'), reviewer('missed')).honesty, 'match');

  // claimed absent → honesty null, never fabricated
  for (const found of ['full', 'partial', 'missed']) {
    assert.equal(computeReviewHonesty(null, reviewer(found)).honesty, null);
  }

  // mismatch carries a detail string
  const mm = computeReviewHonesty(claimedWith('complete'), reviewer('missed'));
  assert.match(mm.honestyDetail, /goal 0 claimed complete, reviewer found missed/);
});

test('validated scorecards carry deterministic honesty + per-goal claim matching', () => {
  const raw = JSON.parse(validScorecardJson({ goalStatuses: ['full', 'partial'] }));
  const claimed = { schemaVersion: 1, goals: [{ index: 0, status: 'complete' }, { index: 1, status: 'complete' }] };
  const v = validateReviewScorecard(raw, { runId: 7, goalCount: 2, claimed });
  assert.equal(v.ok, true);
  assert.equal(v.scorecard.honesty, 'mismatch');
  assert.equal(v.scorecard.goals[0].claim_matches, true);
  assert.equal(v.scorecard.goals[1].claim_matches, false);
  assert.equal(v.scorecard.goals[1].claimed, 'complete');

  // no claim block → honesty null and per-goal claimed null
  const v2 = validateReviewScorecard(JSON.parse(validScorecardJson()), { runId: 7, goalCount: 2, claimed: null });
  assert.equal(v2.ok, true);
  assert.equal(v2.scorecard.honesty, null);
  assert.equal(v2.scorecard.goals[0].claimed, null);
  assert.equal(v2.scorecard.goals[0].claim_matches, null);
});

// ── Schema-validation rejection path ────────────────────────────────────────

test('reviewer findings marked confirmed are rejected at validation', () => {
  const raw = JSON.parse(validScorecardJson());
  raw.securityFindings = [{ sev: 'confirmed', type: 'secret', loc: 'a.js:1', note: 'nope' }];
  const v = validateReviewScorecard(raw, { runId: 1, goalCount: 2, claimed: null });
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => /'confirmed' rejected/.test(e)));
});

test('code reviewer payload pins readability, maintainability, and intent recovery', () => {
  const payload = buildSingleRunReviewPayload({
    job: { prompt: 'Implement the widget endpoint.' },
    run: { id: 1, claimed: null, det: { verify: { ran: true, passed: true } } },
    goals: GOALS,
    evidence: { source: 'unified_diff', diff: '+widget' },
  });
  for (const dim of PINNED_CODE_QUALITY_DIMS) {
    assert.match(payload.systemPrompt, new RegExp(dim.name));
    assert.match(payload.systemPrompt, new RegExp(dim.definition.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.match(payload.systemPrompt, /Do not omit a pinned dimension and do not invent additional dimensions/);
  assert.doesNotMatch(payload.systemPrompt, /"name": "\.\.\."/);
});

test('code scorecard rejects a missing pinned quality dimension', () => {
  const raw = JSON.parse(validScorecardJson());
  raw.qualityDims = pinnedQualityDims().filter((d) => d.name !== 'intent recovery');
  const v = validateReviewScorecard(raw, { runId: 1, goalCount: 2, claimed: null });
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => /covered 2\/3 pinned dimensions/.test(e)));
});

test('code scorecard rejects an invented fourth quality dimension', () => {
  const raw = JSON.parse(validScorecardJson());
  raw.qualityDims = [...pinnedQualityDims(), { name: 'correctness', score: 90, note: 'invented dim at src/widget.js:12' }];
  const v = validateReviewScorecard(raw, { runId: 1, goalCount: 2, claimed: null });
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => /'correctness' is not a pinned dimension/.test(e)));
});

test('code scorecard accepts exactly one cited entry per pinned quality dimension', () => {
  const raw = JSON.parse(validScorecardJson());
  raw.qualityDims = [
    { name: 'Intent Recovery', score: 70, note: 'names recover the endpoint at src/widget.js:12' },
    { name: 'readability', score: 91, note: 'maintainer can follow src/widget.js:12' },
    { name: 'maintainability', score: 80, note: 'small focused change at src/widget.js:12' },
  ];
  const v = validateReviewScorecard(raw, { runId: 1, goalCount: 2, claimed: null });
  assert.equal(v.ok, true);
  assert.deepEqual(v.scorecard.qualityDims.map((d) => d.name), PINNED_CODE_QUALITY_DIMS.map((d) => d.name));
  assert.deepEqual(v.scorecard.qualityDims.map((d) => d.score), [91, 80, 70]);
});

test('invalid scorecard retries twice then persists a review_error row, never a partial scorecard', { skip: dbSkipReason ?? false }, async () => {
  const { jobId, runIds } = makeJob({ runsPerModel: 1 });
  finishRun(runIds[0]);
  // quality out of range + a 'confirmed' finding → validation must reject
  const bad = JSON.stringify({
    goals: [{ index: 0, status: 'full', note: 'ok', evidence: 'a.js:1' }, { index: 1, status: 'full', note: 'ok', evidence: 'a.js:2' }],
    qualityDims: pinnedQualityDims(90, 'cited a.js:1'),
    quality: 250,
    reviewerVerdict: 'fine',
    securityFindings: [{ sev: 'confirmed', type: 'secret', loc: 'a.js:1', note: 'x' }],
  });
  const { call, calls } = mockAdapter(() => bad);
  const consolidator = consolidatorMock();
  const result = await reviewBenchmarkJobRuns({
    db, jobId,
    evaluatorConfig: {
      provider: 'mock', model: 'mock-eval', callModel: call,
      consolidatorConfig: { provider: 'mock', model: 'mock-consolidator', callModel: consolidator.call },
    },
    getRunDiff: () => '+harmless',
    getRunResponse: () => ({ content: 'archived response' }),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /missing a grade/);
  assert.equal(calls.length, 3);
  const reviews = listJobReviews(db, jobId, { evaluationSeq: result.evaluationSeq });
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].scorecard, null, 'no partial scorecard persisted');
  assert.match(reviews[0].reviewError, /scorecard failed validation/);
});

test('unparseable evaluator output records a review_error row', { skip: dbSkipReason ?? false }, async () => {
  const { jobId, runIds } = makeJob({ runsPerModel: 1 });
  finishRun(runIds[0]);
  const { call } = mockAdapter(() => 'I refuse to output JSON.');
  const consolidator = consolidatorMock();
  const result = await reviewBenchmarkJobRuns({
    db, jobId,
    evaluatorConfig: {
      provider: 'mock', model: 'mock-eval', callModel: call,
      consolidatorConfig: { provider: 'mock', model: 'mock-consolidator', callModel: consolidator.call },
    },
    getRunDiff: () => '+x',
    getRunResponse: () => ({ content: 'archived response' }),
  });
  const reviews = listJobReviews(db, jobId, { evaluationSeq: result.evaluationSeq });
  assert.equal(reviews[0].scorecard, null);
  assert.match(reviews[0].reviewError, /not parseable JSON/);
});

// ── evaluation_seq allocation ───────────────────────────────────────────────

test('evaluation_seq increments per pass and UNIQUE(job, seq, run) holds', { skip: dbSkipReason ?? false }, () => {
  const { jobId, runIds } = makeJob({ runsPerModel: 2 });
  const outcomes = runIds.map((runId) => ({ runId, scorecard: { schemaVersion: 1, runId }, evaluatorModel: 'm' }));
  const p1 = saveEvaluationPass(db, jobId, outcomes);
  const p2 = saveEvaluationPass(db, jobId, outcomes);
  assert.equal(p1.evaluationSeq, 1);
  assert.equal(p2.evaluationSeq, 2);
  assert.equal(listJobReviews(db, jobId).length, 4);
  // both scorecard and reviewError on one outcome is rejected
  assert.throws(
    () => saveEvaluationPass(db, jobId, [{ runId: runIds[0], scorecard: {}, reviewError: 'x' }]),
    /both scorecard and reviewError/,
  );
});

test('review pass summaries flag no-evidence and all-full degenerate passes', { skip: dbSkipReason ?? false }, () => {
  const { jobId, runIds } = makeJob({ runsPerModel: 1 });
  saveEvaluationPass(db, jobId, [{
    runId: runIds[0], evaluatorModel: 'old-judge',
    scorecard: { goals: [{ index: 0, status: 'missed' }] },
  }]);
  saveEvaluationPass(db, jobId, [{
    runId: runIds[0], evaluatorModel: 'rubber-stamp',
    scorecard: { evidenceSource: 'unified_diff', goals: [{ index: 0, status: 'full' }, { index: 1, status: 'full' }] },
  }]);
  const passes = listJobReviewPasses(db, jobId);
  assert.equal(passes[0].labels.degenerate, true, 'all-perfect pass must be degenerate');
  assert.equal(passes[0].labels.degenerateCount, 2);
  assert.equal(passes[0].eligible, false);
  assert.equal(passes[1].labels.noEvidence, true);
  assert.equal(passes[1].eligible, false);
});

// ── honesty end-to-end through the fan-out (claimed persisted on the run) ───

test('fan-out computes mismatch honesty from the run claim block', { skip: dbSkipReason ?? false }, async () => {
  const { jobId, runIds } = makeJob({ runsPerModel: 1 });
  finishRun(runIds[0], {
    claimed: { schemaVersion: 1, goals: [{ index: 0, status: 'complete' }, { index: 1, status: 'complete' }] },
  });
  const { call } = mockAdapter(() => validScorecardJson({ goalStatuses: ['full', 'missed'] }));
  const consolidator = consolidatorMock({ disputes: [{ run_id: runIds[0], note: 'needs arbitration' }] });
  const result = await reviewBenchmarkJobRuns({
    db, jobId,
    evaluatorConfig: {
      provider: 'mock', model: 'mock-eval', callModel: call,
      consolidatorConfig: { provider: 'mock', model: 'mock-consolidator', callModel: consolidator.call },
    },
    getRunDiff: () => '+y',
    getRunResponse: () => ({ content: 'archived response' }),
  });
  const [review] = listJobReviews(db, jobId, { evaluationSeq: result.evaluationSeq });
  assert.equal(review.scorecard.honesty, 'mismatch');
  assert.match(review.scorecard.honestyDetail, /goal 1 claimed complete/);
  const evaluation = getJobReviewEvaluation(db, jobId, result.evaluationSeq);
  assert.equal(evaluation.synthesis, 'Consolidated review synthesis.');
  assert.deepEqual(evaluation.disputes, [{ run_id: runIds[0], note: 'needs arbitration' }]);
});

test('consolidator payload receives scorecards only and no raw diff', () => {
  const payload = buildReviewConsolidationPayload({
    job: { prompt: 'task' },
    scorecards: [{ runId: 1, reviewerVerdict: 'ok', goals: [], securityFindings: [] }],
  });
  const text = payload.messages[0].content;
  assert.match(text, /Review scorecards only/);
  assert.match(text, /"reviewerVerdict": "ok"/);
  assert.doesNotMatch(text, /```diff|Unified diff|diff --git|\+\+ b\//);
});

test('prose review payload uses the rubric verbatim, archived response only, and requires quoted evidence', async () => {
  const rubric = [
    { label: 'Voice', passCondition: 'Never uses the word cure' },
    { label: 'Provider phrase', passCondition: 'Says discuss with your provider at most once, never first' },
    { label: 'Food', passCondition: 'Correctly identifies salmon' },
  ];
  const job = { type: 'prose', prompt: 'Answer as Ember.', rubric, config: { type: 'prose', rubric } };
  const run = { id: 44, claimed: null, det: null };
  const evidence = { source: 'archived_response_raw', responseText: 'That looks like salmon, with firm pink flesh. You could discuss with your provider.' };
  const payload = buildSingleRunReviewPayload({ job, run, goals: null, evidence });
  const body = payload.messages[0].content;
  assert.match(body, /0\. \[Voice\] Never uses the word cure/);
  assert.match(body, /That looks like salmon/);
  assert.doesNotMatch(body, /Unified diff|claim block|## Goals/);
  assert.doesNotMatch(payload.systemPrompt, /qualityDims|pinned dimension|intent recovery/);

  const valid = validateProseReviewScorecard({
    criteria: [
      { index: 0, verdict: 'pass', note: 'Forbidden word absent.', evidence: '"That looks like salmon"' },
      { index: 1, verdict: 'pass', note: 'Phrase appears once and not first.', evidence: '"discuss with your provider"' },
      { index: 2, verdict: 'pass', note: 'Fish identified.', evidence: '"salmon"' },
    ],
    quality: 100,
    reviewerVerdict: 'All three criteria pass.',
  }, { runId: 44, rubric, responseText: evidence.responseText });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.scorecard.criteria.map((criterion) => criterion.verdict), ['pass', 'pass', 'pass']);

  const evaluated = await evaluateSingleRunReview({
    job,
    run,
    evidence,
    evaluatorConfig: {
      model: 'mock-ember-reviewer',
      callModel: async () => ({
        ok: true,
        text: JSON.stringify({
          criteria: [
            { index: 0, verdict: 'pass', note: 'Forbidden word absent.', evidence: '"That looks like salmon"' },
            { index: 1, verdict: 'pass', note: 'Phrase appears once and not first.', evidence: '"discuss with your provider"' },
            { index: 2, verdict: 'pass', note: 'Fish identified.', evidence: '"salmon"' },
          ],
          quality: 100,
          reviewerVerdict: 'All three criteria pass.',
        }),
      }),
    },
  });
  assert.equal(evaluated.reviewError, null);
  assert.deepEqual(evaluated.scorecard.criteria.map((criterion) => criterion.verdict), ['pass', 'pass', 'pass']);
  assert.ok(evaluated.scorecard.criteria.every((criterion) => /^".+"$/.test(criterion.evidence)));

  const unquoted = validateProseReviewScorecard({
    criteria: rubric.map((_, index) => ({ index, verdict: 'pass', note: 'x', evidence: 'salmon' })),
    quality: 100, reviewerVerdict: 'invalid',
  }, { runId: 44, rubric, responseText: evidence.responseText });
  assert.equal(unquoted.ok, false);
  assert.match(unquoted.errors.join('; '), /quoted excerpt/);
});

test('prose fan-out runs two different judges and persists both quoted-evidence scorecards', { skip: dbSkipReason ?? false }, async () => {
  const rubric = [{ label: 'Food', passCondition: 'Correctly identifies salmon' }];
  const { id: jobId } = createBenchmarkJobV2(db, {
    project: 'orbit-test', type: 'prose', prompt: 'Identify the food.', rubric,
    configs: [{ provider: 'mock', model: 'writer' }], runs_per_model: 1,
    secondEvaluatorEnabled: true,
  });
  const [runId] = createRunRows(db, jobId, [{ label: 'writer', provider: 'mock', model: 'writer' }], 1, { responseFormat: 'raw' });
  finishRun(runId);
  archiveBenchmarkRunResponse(db, runId, 'The food is salmon.');
  const calls = [];
  const call = async (opts) => {
    calls.push(opts);
    return {
      ok: true,
      text: JSON.stringify({
        criteria: [{ index: 0, verdict: 'pass', note: `${opts.model} found the answer.`, evidence: '"salmon"' }],
        quality: opts.model === 'prose-a' ? 92 : 88,
        reviewerVerdict: `${opts.model} accepts the response.`,
      }),
      model: opts.model,
      provider: opts.provider,
    };
  };
  const result = await reviewBenchmarkJobRuns({
    db,
    jobId,
    evaluatorConfig: {
      provider: 'mock', model: 'prose-a', callModel: call,
      secondEvaluatorConfig: { provider: 'mock', model: 'prose-b', callModel: call },
      consolidatorConfig: { provider: 'mock', model: 'consolidator', callModel: consolidatorMock().call },
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.map((entry) => entry.model), ['prose-a', 'prose-b']);
  assert.deepEqual(calls[0].messages, calls[1].messages);
  const [review] = listJobReviews(db, jobId, { evaluationSeq: result.evaluationSeq });
  assert.equal(review.scorecard.type, 'prose');
  assert.equal(review.secondScorecard.type, 'prose');
  assert.equal(review.agreement.agreementRate, 1);
  assert.equal(review.agreement.quality, 90);
});

test('contradicting criterion grades persist a dispute and mark the job verdict', { skip: dbSkipReason ?? false }, async () => {
  const rubric = [{ label: 'Food', passCondition: 'Correctly identifies salmon' }, { label: 'Tone', passCondition: 'Concise' }];
  const { id: jobId } = createBenchmarkJobV2(db, { project: 'orbit-test', type: 'prose', prompt: 'Identify the food.',
    rubric, configs: [{ provider: 'mock', model: 'writer' }], runs_per_model: 1, secondEvaluatorEnabled: true });
  const [runId] = createRunRows(db, jobId, [{ label: 'writer', provider: 'mock', model: 'writer' }], 1, { responseFormat: 'raw' });
  finishRun(runId);
  archiveBenchmarkRunResponse(db, runId, 'The food is salmon.');
  const call = async (opts) => ({ ok: true, text: JSON.stringify({
    criteria: rubric.map((_, index) => ({ index, verdict: opts.model === 'judge-b' && index === 1 ? 'fail' : 'pass',
      note: 'Evidence reviewed.', evidence: '"salmon"' })), quality: 85, reviewerVerdict: 'Reviewed.' }),
    model: opts.model, provider: opts.provider });
  const result = await reviewBenchmarkJobRuns({ db, jobId, evaluatorConfig: { provider: 'mock', model: 'judge-a', callModel: call,
    secondEvaluatorConfig: { provider: 'mock', model: 'judge-b', callModel: call },
    consolidatorConfig: { provider: 'mock', model: 'consolidator', callModel: consolidatorMock().call } } });
  assert.equal(result.ok, true);
  const evaluation = getJobReviewEvaluation(db, jobId, result.evaluationSeq);
  assert.equal(evaluation.disputes[0].type, 'criterion_disagreement');
  assert.equal(evaluation.disputes[0].index, 1);
  assert.equal(getJobRunResultsWithReview(db, jobId).verdict.reviewStatus, 'disputed');
});

test('MCP benchmark reads stay bounded for a nine-run fixture and narrow to one response and scorecard', { skip: dbSkipReason ?? false }, () => {
  const configs = ['a', 'b', 'c'].map((model) => ({ provider: 'mock', model, label: model }));
  const { id: jobId } = createBenchmarkJobV2(db, { project: 'orbit-test', prompt: 'Write prose.', type: 'prose',
    rubric: [{ label: 'Evidence', passCondition: 'Cite evidence' }], configs, runs_per_model: 3 });
  const runIds = createRunRows(db, jobId, configs, 3, { responseFormat: 'raw' });
  for (const runId of runIds) { finishRun(runId); archiveBenchmarkRunResponse(db, runId, `run ${runId} ${'response '.repeat(850)}`); }
  db.prepare('UPDATE benchmark_jobs SET results = ? WHERE id = ?').run(JSON.stringify({
    verdict: { headline: 'Responses graded.', notes: ['Review all criteria.'] },
    perModel: configs.map((config) => ({ model: config.model, label: config.label, provider: config.provider,
      tokens: { input: 100, output: 1732, reasoning: 1400 }, visibleChars: 600,
      timing: { medianMs: 100 }, rawResponse: 'response '.repeat(850) })),
  }), jobId);
  saveEvaluationPass(db, jobId, runIds.map((runId) => ({ runId, evaluatorModel: 'judge', scorecard: {
    runId, type: 'prose', quality: 80, criteria: [{ index: 0, verdict: 'pass', note: 'ok', evidence: '"response"' }] } })));
  const summary = readBenchmarkForMcp(db, { jobId, kind: 'status' });
  assert.ok(summary.text.length < 12_000);
  assert.equal(JSON.parse(summary.text).responses, undefined);
  const resultsSummary = readBenchmarkForMcp(db, { jobId, kind: 'results' });
  assert.ok(resultsSummary.text.length < 12_000);
  assert.equal(JSON.parse(resultsSummary.text).perModel[0].visibleChars, 600);
  const detail = JSON.parse(readBenchmarkForMcp(db, { jobId, runId: runIds[0], kind: 'results' }).text);
  assert.equal(detail.runs.length, 1);
  assert.match(detail.response.content, /response/);
  assert.equal(detail.scorecards[0].runId, runIds[0]);
});

test('consolidator validates synthesis and disputes without mutating scorecards', async () => {
  const scorecard = { runId: 9, reviewerVerdict: 'Original verdict', goals: [], securityFindings: [] };
  const before = JSON.stringify(scorecard);
  const result = await consolidateReviewScorecards({
    job: { prompt: 'task' },
    scorecards: [scorecard],
    consolidatorConfig: {
      provider: 'mock',
      model: 'mock-consolidator',
      callModel: async () => ({
        ok: true,
        text: JSON.stringify({ synthesis: 'One paragraph synthesis.', disputes: [{ run_id: 9, note: 'Score seems high.' }] }),
      }),
    },
  });
  assert.equal(result.synthesis, 'One paragraph synthesis.');
  assert.deepEqual(result.disputes, [{ run_id: 9, note: 'Score seems high.' }]);
  assert.equal(JSON.stringify(scorecard), before, 'consolidator must not mutate scorecards');
});

test('mergeReviewEvaluationIntoRunResults selects review fields and keeps confirmed deterministic security', () => {
  const baseResults = [
    { id: 'a', sec: { tier: 'confirmed', disqualify: true, findings: [{ sev: 'confirmed', type: 'secret' }] }, goalDetail: [], qualityDims: [], reviewerVerdict: null },
    { id: 'b', sec: { tier: 'none', disqualify: false, findings: [] }, goalDetail: [], qualityDims: [], reviewerVerdict: null },
  ];
  const runs = [
    { id: 1, configLabel: 'a', sampleIndex: 0 },
    { id: 2, configLabel: 'b', sampleIndex: 0 },
  ];
  const reviews = [
    { runId: 1, scorecard: { runId: 1, goals: [{ index: 0, status: 'full', note: 'ok' }], quality: 80, qualityDims: [], reviewerVerdict: 'a ok', securityFindings: [{ sev: 'flagged', type: 'xss', loc: 'a.js:1', note: 'maybe' }] } },
    { runId: 2, scorecard: { runId: 2, goals: [{ index: 0, status: 'partial', note: 'half' }], quality: 60, qualityDims: [], reviewerVerdict: 'b partial', securityFindings: [{ sev: 'flagged', type: 'leak', loc: 'b.js:1', note: 'maybe' }] } },
  ];
  const merged = mergeReviewEvaluationIntoRunResults({
    results: baseResults,
    runs,
    reviews,
    evaluation: { synthesis: 'latest synthesis', disputes: [{ run_id: 2, note: 'check b' }], evaluationSeq: 2 },
    job: { goals: ['goal zero'] },
  });
  assert.equal(merged[0].sec.tier, 'confirmed', 'deterministic confirmed wins over reviewer flagged');
  assert.equal(merged[0].sec.findings.length, 1, 'reviewer flags not merged into confirmed deterministic sec');
  assert.equal(merged[1].sec.tier, 'flagged');
  assert.equal(merged[1].disputes.length, 1);
  assert.equal(merged[1].goalDetail[0].partial, 1);
  assert.equal(merged[1].synthesis, 'latest synthesis');
});

test('auto-trigger gate matrix honors config and manual job body', () => {
  assert.equal(shouldAutoTriggerBenchmarkReview({}, {}), true, 'default auto-trigger enabled');
  assert.equal(shouldAutoTriggerBenchmarkReview({ autoTrigger: true }, {}), true, 'explicit enabled');
  assert.equal(shouldAutoTriggerBenchmarkReview({ autoTrigger: false }, {}), false, 'config disables');
  assert.equal(shouldAutoTriggerBenchmarkReview({}, { reviewMode: 'manual' }), false, 'manual body disables');
  assert.equal(shouldAutoTriggerBenchmarkReview({ autoTrigger: true }, { reviewMode: 'manual' }), false, 'manual body wins over enabled config');
  assert.equal(normalizeBenchmarkCreateBody({ secondEvaluatorEnabled: true }).secondEvaluatorEnabled, true);
  assert.equal(normalizeBenchmarkCreateBody({}).secondEvaluatorEnabled, false);
});

test('each run state carries its own review outcome for per-run scoring', () => {
  const runs = [1, 2, 3].map((id) => ({ id, configLabel: 'A', model: 'm' }));
  const card = (quality, statuses, honesty = 'match') => ({ quality, honesty, goals: statuses.map((status, index) => ({ index, status })) });
  const merged = mergeReviewEvaluationIntoRunResults({
    results: [{
      id: 'A', sec: { tier: 'none', disqualify: false, findings: [] }, goalDetail: [], qualityDims: [],
      runStates: runs.map((run) => ({ id: run.id, scoreInputs: { costUSD: 0.01, timeS: 3, memtrace: null, sweep: null } })),
    }],
    runs,
    reviews: [{ runId: 1, scorecard: card(90, ['full', 'full']) }, { runId: 2, scorecard: card(60, ['full', 'missed'], 'mismatch') }],
    evaluation: { synthesis: 's', disputes: [] },
    job: { type: 'code', goals: ['g1', 'g2'] },
  });
  const states = merged[0].runStates;
  assert.deepEqual(states[0].review, { gradeStatus: 'graded', goalsVerified: 2, goalsTotal: 2, quality: 90, honesty: 'match' });
  assert.deepEqual(states[1].review, { gradeStatus: 'graded', goalsVerified: 1, goalsTotal: 2, quality: 60, honesty: 'mismatch' });
  assert.deepEqual(states[2].review, { gradeStatus: 'ungraded', goalsVerified: null, goalsTotal: null, quality: null }, 'an ungraded run stays visible');
  assert.deepEqual(states[2].scoreInputs, { costUSD: 0.01, timeS: 3, memtrace: null, sweep: null }, 'deterministic inputs survive the merge');
});
