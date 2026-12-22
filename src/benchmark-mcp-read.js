// Bounded MCP projections of benchmark jobs. The REST routes retain their
// full payloads; MCP callers opt into one run's archived evidence explicitly.
import { getBenchmarkJob } from './benchmark-store.js';
import { listJobRuns, summarizeBenchmarkRuns } from './benchmark-run-store.js';
import { getBenchmarkRunResponse } from './benchmark-response-store.js';
import { getJobReviewEvaluation, listJobReviews } from './benchmark-review-store.js';
import { aggregateSweepFidelity } from './benchmark-sweep-fidelity.js';

// Job #53's 75,556-character read exceeded MCP transport. Keep the normal
// projection well below that observed failure and bound even opt-in reads.
const DEFAULT_MAX_CHARS = 12_000;
const MAX_CHARS = 24_000;

function boundedText(payload, requestedMax) {
  const maxChars = Math.max(1000, Math.min(MAX_CHARS, Number(requestedMax) || DEFAULT_MAX_CHARS));
  const fits = () => JSON.stringify(payload).length <= maxChars;
  if (fits()) return JSON.stringify(payload);
  payload.truncated = true;
  if (payload.response?.content) {
    while (payload.response.content.length && !fits()) {
      payload.response.content = payload.response.content.slice(0, Math.floor(payload.response.content.length / 2));
      payload.response.contentTruncated = true;
    }
  }
  for (const key of ['responses', 'scorecards']) {
    if (!Array.isArray(payload[key])) continue;
    while (payload[key].length && !fits()) payload[key].pop();
  }
  if (Array.isArray(payload.verdict?.disputes)) {
    payload.verdict.disputeCount = payload.verdict.disputes.length;
    while (payload.verdict.disputes.length && !fits()) payload.verdict.disputes.pop();
  }
  for (const key of ['runs', 'perModel']) {
    if (!Array.isArray(payload[key])) continue;
    while (payload[key].length && !fits()) payload[key].pop();
  }
  if (payload.verdict && !fits()) payload.verdict = { reviewStatus: payload.verdict.reviewStatus,
    ungradedRuns: payload.verdict.ungradedRuns?.length || 0, disputes: payload.verdict.disputes?.length || 0 };
  if (!fits()) return JSON.stringify({ jobId: payload.jobId, error: 'MCP read exceeds maxChars; narrow by runId or model', truncated: true });
  return JSON.stringify(payload);
}

function compactFidelity(aggregate) {
  if (!aggregate) return null;
  return { fidelity: aggregate.fidelity, reason: aggregate.reason, measuredRuns: aggregate.measuredRuns, attemptedRuns: aggregate.attemptedRuns,
    measuredSurfaces: aggregate.measuredSurfaces ?? null, totalSurfaces: aggregate.totalSurfaces ?? null };
}

export function readBenchmarkForMcp(db, { jobId, kind = 'results', runId = null, model = null,
  includeResponses = false, includeScorecards = false, maxChars = DEFAULT_MAX_CHARS } = {}) {
  const job = getBenchmarkJob(db, Number(jobId));
  if (!job) return { error: `Benchmark job #${jobId} not found.` };
  const runs = listJobRuns(db, job.id);
  const selected = runs.filter((run) => (runId == null || Number(run.id) === Number(runId))
    && (!model || run.model === model || run.configLabel === model));
  if (runId != null && !selected.length) return { error: `Benchmark run #${runId} not found in job #${job.id}.` };
  const evaluation = getJobReviewEvaluation(db, job.id);
  const reviews = evaluation ? listJobReviews(db, job.id, { evaluationSeq: evaluation.evaluationSeq }) : [];
  const reviewedIds = new Set(reviews.map((row) => Number(row.runId)));
  const missingGrades = evaluation ? [
    ...reviews.filter((row) => !row.scorecard || row.secondReviewError || (row.secondEvaluatorModel && !row.secondScorecard)).map((row) => row.runId),
    ...runs.filter((run) => !reviewedIds.has(Number(run.id))).map((run) => run.id),
  ] : [];
  const ungradedRuns = [...new Set(missingGrades.map(Number))].map(runId => ({ runId, status: 'ungraded' }));
  const disputes = evaluation?.disputes || [];
  const payload = {
    jobId: job.id, project: job.project, status: job.status, type: job.type,
    counts: summarizeBenchmarkRuns(runs), selectedRuns: selected.length, totalRuns: runs.length,
    verdict: { ...(job.results?.verdict || {}), reviewStatus: !evaluation ? 'not_reviewed' : missingGrades.length || evaluation.consolidateError ? 'incomplete' : disputes.length ? 'disputed' : 'reviewed',
      disputes, missingGrades, ungradedRuns },
    evaluationSeq: evaluation?.evaluationSeq ?? null,
  };
  if (kind === 'results') {
    payload.perModel = (job.results?.perModel || []).filter((item) => !model || item.model === model || item.label === model)
      .map((item) => ({ model: item.model, label: item.label, provider: item.provider,
        pass_at_k: item.pass_at_k, runs_passed: item.runs_passed, runs_total: item.runs_total,
        cost: item.cost, costStatus: item.costStatus, tokens: item.tokens, visibleChars: item.visibleChars,
        timing: item.timing, staticHealth: item.staticHealth,
        // Filled post-run by the Sweep fidelity layer, after perModel was
        // written — so it is aggregated from the live run rows.
        ...(job.sweepFidelity ? { designFidelity: compactFidelity(aggregateSweepFidelity(
          runs.filter((run) => run.model === item.model && (!item.label || !run.configLabel || run.configLabel === item.label)).map((run) => run.det),
        )) } : {}) }));
  }
  if (kind === 'status' || runId != null || model) {
    payload.runs = selected.map((run) => ({ id: run.id, model: run.model, configLabel: run.configLabel,
      sampleIndex: run.sampleIndex, status: run.status, error: run.error,
      det: runId != null ? run.det : { tokIn: run.det?.tokIn, tokOut: run.det?.tokOut,
        reasoningTokens: run.det?.reasoningTokens, visibleChars: run.det?.visibleChars, costUSD: run.det?.costUSD } }));
  }
  if (runId != null || includeResponses) {
    if (runId != null) payload.response = getBenchmarkRunResponse(db, selected[0].id, { includeContent: true });
    else payload.responses = selected.map((run) => ({ runId: run.id,
      response: getBenchmarkRunResponse(db, run.id, { includeContent: true }) }));
  }
  if (runId != null || includeScorecards) {
    payload.scorecards = reviews.filter((row) => selected.some((run) => run.id === row.runId))
      .map((row) => ({ runId: row.runId, scorecard: row.scorecard, reviewError: row.reviewError,
        evaluatorModel: row.evaluatorModel, secondScorecard: row.secondScorecard,
        secondReviewError: row.secondReviewError, secondEvaluatorModel: row.secondEvaluatorModel,
        agreement: row.agreement, qualityDisputed: row.qualityDisputed }));
  }
  return { payload, text: boundedText(payload, maxChars) };
}
