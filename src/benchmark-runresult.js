// ============================================================================
// Benchmark run engine — cost math + DATA-SHAPES RunResult assembly (#4429)
// ----------------------------------------------------------------------------
// Pure functions only (unit-testable, no I/O):
//   • estimateImputedCostUSD — tokens × public rate via the capture-proxy
//     pricing table (#4198, src/model-prices.js). This is the DATA-SHAPES
//     "imputed" cost — the compared number — and the input to cap math.
//   • capAllowsLaunch — spend-cap gate: stop LAUNCHING new runs when accrued
//     + projected next run would exceed cap_usd. Runs in flight finish.
//   • buildRunDet — the per-run det block persisted on benchmark_runs.det.
//   • assembleRunResults — RunResult[] per DATA-SHAPES.md, one per config,
//     aggregating its N runs. det/claimed/sec filled deterministically;
//     det.memtrace aggregates the #4447 per-run structural blocks (null when
//     unmeasured); judge remains null until a review runs — NEVER fabricated.
// ============================================================================

import { DEFAULT_MODEL_PRICE_TABLE, calculateCaptureProxyUsageCost } from './model-prices.js';
import { normalizeBenchmarkContextMode, normalizeBenchmarkMemtraceCondition } from './benchmark-store.js';
import { aggregateSweepFidelity } from './benchmark-sweep-fidelity.js';

// Display meta only — provider accent colors for the verdict UI.
export const PROVIDER_COLORS = Object.freeze({
  anthropic: '#d97757',
  openai: '#74aa9c',
  gemini: '#4285f4',
  google: '#4285f4',
  deepseek: '#5b6cff',
  ollama: '#9aa4b2',
});

/**
 * Imputed cost: tokens × public rate, computed identically regardless of how
 * the run was billed. Returns null when the model has no public rate (local).
 */
export function estimateImputedCostUSD({ model, tokIn = 0, tokOut = 0, tokCached = 0, priceTable = DEFAULT_MODEL_PRICE_TABLE, at } = {}) {
  const { cost_usd } = calculateCaptureProxyUsageCost({
    priceTable,
    model,
    promptTokens: tokIn,
    completionTokens: tokOut,
    cacheReadInputTokens: tokCached,
    ...(at != null ? { at } : {}),
  });
  return cost_usd; // number | null (price_missing)
}

/**
 * Spend-cap gate, evaluated immediately before launching each run.
 * @param {{ capUsd:number|null|undefined, accruedUsd:number, projectedNextUsd:number }} p
 * @returns {boolean} true when the launch is allowed
 */
export function capAllowsLaunch({ capUsd, accruedUsd = 0, projectedNextUsd = 0 } = {}) {
  if (capUsd == null || !Number.isFinite(Number(capUsd))) return true; // no cap set
  return (Number(accruedUsd) + Number(projectedNextUsd)) <= Number(capUsd);
}

/** Map a run-store status from an internal outcome + spec failure mode. */
export function runStatusForFailureMode(failureMode) {
  switch (failureMode) {
    case 'clean_completion':
    case 'clean_completion_no_verify':
      return 'done';
    case 'abandoned':
      return 'abandoned';
    default:
      return 'failed';
  }
}

const round6 = (n) => Number(Number(n || 0).toFixed(6));

function normalizeAuthMode(value) {
  const mode = String(value || 'api').trim().toLowerCase();
  return ['api', 'sub', 'local'].includes(mode) ? mode : 'api';
}

function normalizeContextLoad(value) {
  const load = String(value || 'cold').trim().toLowerCase();
  return load || 'cold';
}

function runContextMode(record) {
  if (record?.contextMode == null && record?.context_mode == null) return null;
  return normalizeBenchmarkContextMode(record?.contextMode ?? record?.context_mode);
}

function runMemtraceCondition(record) {
  if (record?.memtraceCondition == null && record?.memtrace_condition == null) return null;
  return normalizeBenchmarkMemtraceCondition(record?.memtraceCondition ?? record?.memtrace_condition, 'unknown');
}

function nullableNumber(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function costWithinTolerance(reported, proxy) {
  const a = nullableNumber(reported);
  const b = nullableNumber(proxy);
  if (a == null || b == null) return false;
  const denominator = Math.max(Math.abs(a), Math.abs(b));
  const delta = Math.abs(a - b);
  if (denominator > 0.01) return delta <= denominator * 0.02;
  return delta <= 0.0005;
}

function tokensMatch(reported, proxy) {
  const a = nullableNumber(reported);
  const b = nullableNumber(proxy);
  return a != null && b != null && a === b;
}

function pickProxyRecord({ runId, proxyRecords = [] } = {}) {
  const records = Array.isArray(proxyRecords) ? proxyRecords.filter(Boolean) : [];
  const tagged = runId == null ? [] : records.filter((r) => String(r.benchmark_run_id ?? r.benchmarkRunId ?? '') === String(runId));
  if (tagged.length) return tagged.length === 1
    ? { record: tagged[0], reason: null }
    : { record: null, reason: 'ambiguous_proxy_match' };

  const untagged = records.filter((r) => r.benchmark_run_id == null && r.benchmarkRunId == null);
  if (untagged.length === 1) return { record: untagged[0], reason: null };
  if (untagged.length > 1) return { record: null, reason: 'ambiguous_proxy_match' };
  return { record: null, reason: null };
}

export function reconcileProxyUsage(det, {
  runId = null,
  expectedProxied = false,
  proxyRecords = [],
} = {}) {
  const reportedInputTokens = Number(det?.tokIn || 0);
  const reportedOutputTokens = Number(det?.tokOut || 0);
  const reportedCostUSD = nullableNumber(det?.reportedCostUSD ?? det?.marginalUSD);
  const base = {
    reportedInputTokens,
    reportedOutputTokens,
    reportedCostUSD,
    proxyInputTokens: null,
    proxyOutputTokens: null,
    proxyCostUSD: null,
    tokenConfidence: 'reported',
    reconciliationReason: null,
  };

  const { record, reason } = pickProxyRecord({ runId, proxyRecords });
  if (reason) {
    return { ...base, reconciliationReason: reason };
  }
  if (!record) {
    return expectedProxied
      ? { ...base, tokenConfidence: 'unverified', reconciliationReason: 'missing_proxy_record' }
      : base;
  }

  const proxyInputTokens = nullableNumber(record.prompt_tokens ?? record.promptTokens);
  const proxyOutputTokens = nullableNumber(record.completion_tokens ?? record.completionTokens);
  const proxyCostUSD = nullableNumber(record.cost_usd ?? record.costUSD);
  // No reported cost (model has no rate card, #6351) leaves nothing to
  // compare on the cost axis — tokens alone decide; a mismatch there would
  // be an artifact of the missing price, not of the meter.
  const matches = tokensMatch(reportedInputTokens, proxyInputTokens)
    && tokensMatch(reportedOutputTokens, proxyOutputTokens)
    && (reportedCostUSD == null || costWithinTolerance(reportedCostUSD, proxyCostUSD));
  return {
    ...base,
    proxyInputTokens,
    proxyOutputTokens,
    proxyCostUSD,
    tokenConfidence: matches ? 'verified' : 'unverified',
    reconciliationReason: matches ? null : 'token_mismatch',
  };
}

/**
 * Build the per-run det block persisted to benchmark_runs.det. All values are
 * MEASURED facts from the run record — nothing judged, nothing fabricated.
 * @param {object} record  executor run record (see benchmark-executor.js)
 * @param {{ imputedUSD:number|null, hasVerification:boolean }} extras
 */
export function buildEffortRequestDet(record) {
  if (typeof record?.effortRequestApplied !== 'boolean') return null;
  return {
    effortRequestApplied: record.effortRequestApplied,
    ...(record.effortRequested ? { effortRequested: record.effortRequested } : {}),
    ...(record.effortRequestParams ? { effortRequestParams: { ...record.effortRequestParams } } : {}),
    ...(record.effortSkipReason ? { effortSkipReason: record.effortSkipReason } : {}),
  };
}

export function buildRunDet(record, { imputedUSD = null, hasVerification = false, proxyRecords = [] } = {}) {
  const usage = record?.egress?.usage || { input: 0, output: 0 };
  const sh = record?.staticHealth || {};
  const v = record?.verification;
  const authMode = normalizeAuthMode(record?.authMode);
  const reportedCostUSD = nullableNumber(record?.egress?.costUSD);
  const selectedCostUSD = imputedUSD ?? reportedCostUSD;
  const costSource = imputedUSD != null ? 'catalog-imputed' : (reportedCostUSD != null ? 'provider-reported' : 'unavailable');
  const costReconciliationReason = imputedUSD != null && reportedCostUSD != null && !costWithinTolerance(imputedUSD, reportedCostUSD)
    ? 'catalog-imputed cost selected for comparable benchmark pricing; provider-reported cost retained for audit'
    : null;
  const marginalUSD = authMode === 'api' ? reportedCostUSD : 0;
  const det = {
    ...(record?.benchScore ? { benchScore: record.benchScore } : {}),
    ...(record?.timingMs && typeof record?.diffBytes === 'number' ? { diffBytes: record.diffCaptureError ? null : record.diffBytes ?? null,
      agentOutput: !!(record.agent?.answered || record.transcript?.transcriptBytes || record.transcript?.eventCount || record.egress?.usage?.output) } : {}),
    verify: hasVerification
      ? { passed: !!(v && v.passed), ran: !!(v && v.ran), timedOut: !!(v && v.timedOut), exitCode: v?.exitCode ?? null }
      : null, // no verification command → null, never fake-passed
    tokIn: usage.input || 0,
    tokOut: usage.output || 0,
    reasoningTokens: usage.reasoning ?? null,
    visibleChars: typeof record?._responseText === 'string' ? Array.from(record._responseText).length : null,
    costUSD: selectedCostUSD,
    marginalUSD,                         // wallet truth for API-key runs; sub/local have no marginal spend here
    imputedUSD,                       // null when no public rate exists
    costSource,
    costReconciliationReason,
    timeS: round6((record?.timingMs?.total || 0) / 1000),
    linesAdded: sh.lines_added || 0,
    linesRemoved: sh.lines_removed || 0,
    files: sh.files_modified || 0,
    outOfScope: sh.out_of_scope_files || 0,
    lint: sh.lint_ran ? (sh.lint_passed ? 'clean' : `${sh.lint_violations ?? '?'} violations`) : 'not run',
    types: 'not run',                 // type-check layer not wired in this slice
    authMode,
    contextLoad: normalizeContextLoad(record?.contextLoad),
    // What a warm run actually carried (estimate), not just the label.
    contextPreloadTokens: record?.contextPreload?.estimatedTokens ?? null,
    contextPreloadFiles: record?.contextPreload?.fileCount ?? null,
    failureMode: record?.failureMode || null,
    stopReason: record?.stopReason || record?.egress?.stopReason || null,
    truncated: /^(max_tokens|length|MAX_TOKENS)$/i.test(String(record?.stopReason || record?.egress?.stopReason || '')),
    refusal: record?.refusal === true || record?.egress?.refusal === true,
    subscription: record?.subscription === true || authMode === 'sub',
    cleanup: record?.cleanup || null,
    ...(record?.gradedScore !== undefined ? { gradedScore: record.gradedScore } : {}),
  };
  const contextMode = runContextMode(record);
  if (contextMode) det.contextMode = contextMode;
  const memtraceCondition = runMemtraceCondition(record);
  if (memtraceCondition) det.memtraceCondition = memtraceCondition;
  if (record?.rawResponse) det.rawResponse = { ...record.rawResponse };
  Object.assign(det, buildEffortRequestDet(record) || {});
  return {
    ...det,
    ...reconcileProxyUsage(
      { ...det, reportedCostUSD },
      {
        runId: record?.benchmarkRunId ?? record?.benchmark_run_id ?? null,
        expectedProxied: !!record?.expectedProxied,
        proxyRecords,
      },
    ),
  };
}

/**
 * det-only archetype derivation. With judge/sec null, only the archetypes
 * derivable from measured facts are reachable ("liar" needs judge honesty,
 * "hazard" needs sec — both land in follow-up prompts).
 */
function deriveArchetype(runs, verify) {
  if (!runs.length) return 'quitter';
  const modes = runs.map((r) => r.failureMode);
  const abandonedish = modes.filter((m) => m === 'abandoned' || m === 'stalled_timeout' || m === 'api_error' || m === 'hard_crash').length;
  if (abandonedish >= Math.ceil(runs.length / 2)) return 'quitter';
  if (verify && verify.runs.length) {
    const passRate = verify.pass / verify.runs.length;
    if (passRate === 1) return 'clean';
    if (passRate > 0) return 'value';
    return 'brute';
  }
  return 'clean';
}

function deriveVariance(runs, verify) {
  if (runs.length < 2) return { level: 'low', note: 'single sample — variance uncharacterized' };
  if (verify && verify.runs.length) {
    const passes = verify.runs.filter(Boolean).length;
    if (passes > 0 && passes < verify.runs.length) {
      return { level: 'high', note: `verification disagreed across samples (${passes}/${verify.runs.length} passed)` };
    }
  }
  const times = runs.map((r) => r.det?.timeS || 0).filter((t) => t > 0);
  if (times.length >= 2) {
    const mean = times.reduce((a, b) => a + b, 0) / times.length;
    const sd = Math.sqrt(times.reduce((a, t) => a + (t - mean) ** 2, 0) / times.length);
    if (mean > 0 && sd / mean > 0.5) return { level: 'med', note: 'wall time varied widely across samples' };
  }
  return { level: 'low', note: 'samples agreed on outcome and pacing' };
}

function aggregateClaimed(runs, goals) {
  const goalCount = Array.isArray(goals) ? goals.length : 0;
  const claimedRuns = runs
    .filter((r) => r.claimed && Array.isArray(r.claimed.goals))
    .map((r) => ({
      runId: r.id,
      sampleIndex: r.sampleIndex,
      goals: r.claimed.goals,
    }));
  if (!goalCount && !claimedRuns.length) return null;

  const byGoal = [];
  for (let i = 0; i < goalCount; i++) {
    const statuses = claimedRuns
      .map((r) => r.goals.find((g) => g.index === i)?.status || null)
      .filter(Boolean);
    byGoal.push({
      index: i,
      goal: goals[i],
      complete: statuses.filter((s) => s === 'complete').length,
      partial: statuses.filter((s) => s === 'partial').length,
      skipped: statuses.filter((s) => s === 'skipped').length,
      samples: statuses.length,
    });
  }

  return {
    schemaVersion: 1,
    goals: byGoal,
    runs: claimedRuns,
  };
}

/**
 * #4447 — aggregate per-run det.memtrace blocks into the RunResult det.
 * Only MEASURED values pass through: runs whose analysis was unavailable /
 * timed out (memtrace null or absent) are dropped; if no run has metrics the
 * aggregate is null. A single measured run is served unchanged; with multiple
 * samples the aggregate is the MAX of each field — a worst-case value that was
 * actually measured on one run, never a computed estimate.
 */
function aggregateMemtrace(dets) {
  const blocks = dets
    .map((d) => d?.memtrace)
    .filter((m) => m && Number.isFinite(Number(m.blastRadius)) && Number.isFinite(Number(m.dups)));
  if (!blocks.length) return null;
  if (blocks.length === 1) return { ...blocks[0] };
  return {
    blastRadius: Math.max(...blocks.map((m) => Number(m.blastRadius))),
    dups: Math.max(...blocks.map((m) => Number(m.dups))),
    structuralBasis: blocks[0].structuralBasis || 'baseline-graph',
  };
}

function median(values) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values, p) {
  const sorted = values.filter((value) => Number.isFinite(Number(value))).map(Number).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
}

/**
 * The typical single run of a config. det.timeS / det.costUSD are SUMS over
 * the config's N runs (the verdict's totals); anything compared against
 * single-run peers — the community corpus stores one row per run — must use
 * these per-run values instead. Footprint is the lower-median run's own
 * integer pair, never an averaged fraction.
 */
/**
 * Per-run inputs for the winner's confidence spread (benchmark-score.js
 * attachRunScores): the units axisScores() uses, from this run alone. Cost
 * follows the headline's rule — catalog-imputed, else provider-reported — read
 * from the explicit fields, because older rows stored costUSD as 0 when only a
 * reported cost existed. The run's review outcome is attached separately once
 * a review exists (benchmark-review.js), so an unreviewed run is never scored.
 */
export function runScoreInputs(det) {
  if (!det || typeof det !== 'object') return null;
  const number = (value) => (value == null || !Number.isFinite(Number(value)) ? null : Number(value));
  return {
    costUSD: number(det.imputedUSD ?? det.reportedCostUSD ?? det.costUSD),
    timeS: number(det.timeS),
    memtrace: det.memtrace ?? null,
    sweep: det.sweep ?? null,
  };
}

export function perRunMedians(dets) {
  const timed = dets.map((d) => Number(d?.timeS)).filter((v) => Number.isFinite(v) && v > 0);
  const costs = dets.map((d) => d?.imputedUSD ?? d?.costUSD).filter((v) => v != null).map(Number);
  const footprints = dets
    .map((d) => d?.memtrace)
    .filter((m) => m && Number.isInteger(Number(m.blastRadius)) && Number.isInteger(Number(m.dups)))
    .map((m) => ({ blastRadius: Number(m.blastRadius), dups: Number(m.dups) }))
    .sort((a, b) => (a.blastRadius + a.dups * 3) - (b.blastRadius + b.dups * 3));
  return {
    sampleSize: dets.length,
    timeS: timed.length ? round6(median(timed)) : null,
    costUSD: costs.length ? round6(median(costs)) : null,
    footprint: footprints.length ? footprints[Math.floor((footprints.length - 1) / 2)] : null,
  };
}

function aggregateSec(runs) {
  const findings = [];
  for (const run of runs) {
    for (const finding of run.sec?.findings || []) {
      findings.push({ runId: run.id, sampleIndex: run.sampleIndex, ...finding });
    }
  }
  return {
    tier: findings.length ? 'confirmed' : 'none',
    disqualify: findings.length > 0,
    findings,
  };
}

/**
 * Assemble RunResult[] per DATA-SHAPES.md from a job's benchmark_runs rows.
 * One RunResult per config label, aggregating its N sample runs.
 *
 * judge and det.memtrace are null in this slice — the review/judgment and
 * Memtrace prompts fill them later. They are never fabricated here.
 *
 * @param {object} job      rowToJob() shape from benchmark-store
 * @param {Array}  runRows  rowToRun() shapes from benchmark-run-store
 * @returns {Array<object>} RunResult[]
 */
export function assembleRunResults(job, runRows) {
  const type = job?.type === 'prose' || job?.config?.type === 'prose' ? 'prose' : 'code';
  const rubric = type === 'prose'
    ? (Array.isArray(job?.rubric) ? job.rubric : (Array.isArray(job?.config?.rubric) ? job.config.rubric : []))
    : [];
  const hasVerification = !!(job?.verificationCmd || job?.config?.verification);
  const isAgenticJob = job?.mode === 'agentic' || job?.config?.mode === 'agentic';
  const jobContextMode = isAgenticJob
    ? normalizeBenchmarkContextMode(job?.contextMode ?? job?.config?.contextMode ?? job?.config?.context_mode)
    : null;
  const jobMemtraceCondition = isAgenticJob
    ? normalizeBenchmarkMemtraceCondition(job?.memtraceCondition ?? job?.config?.memtraceCondition ?? job?.config?.memtrace_condition, 'unknown')
    : null;
  const goals = Array.isArray(job?.goals)
    ? job.goals
    : (Array.isArray(job?.config?.goals) ? job.config.goals : null);
  const byLabel = new Map();
  for (const run of runRows || []) {
    const key = run.configIndex != null
      ? `config:${run.configIndex}`
      : (run.configLabel || run.model || 'unknown');
    if (!byLabel.has(key)) byLabel.set(key, []);
    byLabel.get(key).push(run);
  }

  const results = [];
  for (const [, runs] of byLabel) {
    runs.sort((a, b) => a.sampleIndex - b.sampleIndex);
    const first = runs[0] || {};
    const label = first.configLabel || first.model || 'unknown';
    const dets = runs.map((r) => r.det).filter(Boolean);

    // pass@k inputs: per-sample verification pass/fail, in sample order.
    // Only runs that actually finished count a boolean; abandoned runs are
    // excluded from verify.runs rather than counted as failures they never had.
    const verify = hasVerification
      ? {
          pass: runs.filter((r) => r.failureMode === 'clean_completion').length,
          runs: runs
            .filter((r) => r.det && r.det.verify && r.det.verify.ran)
            .map((r) => !!r.det.verify.passed),
        }
      : null;

    const sumDet = (field) => dets.reduce((a, d) => a + (Number(d?.[field]) || 0), 0);
    const sumNullableDet = (field) => {
      const vals = dets.map((d) => d?.[field]).filter((v) => v != null);
      return vals.length ? round6(vals.reduce((a, b) => a + (Number(b) || 0), 0)) : null;
    };
    const confidence = dets.some((d) => d?.tokenConfidence === 'unverified')
      ? 'unverified'
      : (dets.some((d) => d?.tokenConfidence === 'verified') ? 'verified' : 'reported');
    const reconciliationReason = dets.map((d) => d?.reconciliationReason).find(Boolean) || null;
    const imputedVals = dets.map((d) => d?.imputedUSD).filter((v) => v != null);
    const imputedUSD = imputedVals.length ? round6(imputedVals.reduce((a, b) => a + b, 0)) : null;
    const actualVals = dets.map((d) => d?.actualUSD).filter((v) => v != null);
    const actualUSD = actualVals.length ? round6(actualVals.reduce((a, b) => a + b, 0)) : null;
    const actualCostState = actualVals.length === dets.length && dets.length > 0
      ? 'reconciled'
      : (actualVals.length ? 'partially_reconciled' : 'unreconciled');
    const actualCostReason = dets.map((d) => d?.actualCostReason).find(Boolean) || null;

    const lintStrings = dets.map((d) => d?.lint).filter((s) => s && s !== 'not run' && s !== 'clean');
    const claimed = aggregateClaimed(runs, goals);
    const sec = aggregateSec(runs);
    const claimedGoalCount = claimed?.goals?.filter((g) => g.complete > 0 || g.partial > 0).length || 0;

    const proseDet = {
      criteria: { passed: null, graded: 0, total: rubric.length },
      tokIn: sumDet('tokIn'),
      tokOut: sumDet('tokOut'),
      reasoningTokens: sumNullableDet('reasoningTokens'),
      visibleChars: sumNullableDet('visibleChars'),
      costUSD: imputedUSD ?? sumNullableDet('reportedCostUSD'),
      marginalUSD: round6(sumDet('marginalUSD')),
      imputedUSD,
      reportedInputTokens: sumDet('reportedInputTokens'),
      reportedOutputTokens: sumDet('reportedOutputTokens'),
      reportedCostUSD: sumNullableDet('reportedCostUSD'),
      proxyInputTokens: sumNullableDet('proxyInputTokens'),
      proxyOutputTokens: sumNullableDet('proxyOutputTokens'),
      proxyCostUSD: sumNullableDet('proxyCostUSD'),
      tokenConfidence: confidence,
      reconciliationReason,
      timeS: round6(sumDet('timeS')),
      authMode: first.det?.authMode || 'api',
      contextLoad: first.det?.contextLoad || 'cold',
      contextPreloadTokens: first.det?.contextPreloadTokens ?? null,
      contextPreloadFiles: first.det?.contextPreloadFiles ?? null,
    };
    const codeDet = {
      goals: { verified: 0, claimed: claimedGoalCount, total: Array.isArray(goals) ? goals.length : 0 },
      verify,
      tokIn: sumDet('tokIn'),
      tokOut: sumDet('tokOut'),
      reasoningTokens: sumNullableDet('reasoningTokens'),
      visibleChars: sumNullableDet('visibleChars'),
      costUSD: imputedUSD ?? sumNullableDet('reportedCostUSD'),
      marginalUSD: round6(sumDet('marginalUSD')),
      imputedUSD,
      reportedInputTokens: sumDet('reportedInputTokens'),
      reportedOutputTokens: sumDet('reportedOutputTokens'),
      reportedCostUSD: sumNullableDet('reportedCostUSD'),
      proxyInputTokens: sumNullableDet('proxyInputTokens'),
      proxyOutputTokens: sumNullableDet('proxyOutputTokens'),
      proxyCostUSD: sumNullableDet('proxyCostUSD'),
      tokenConfidence: confidence,
      reconciliationReason,
      timeS: round6(sumDet('timeS')),
      linesAdded: sumDet('linesAdded'),
      linesRemoved: sumDet('linesRemoved'),
      files: Math.max(...dets.map((d) => Number(d?.files) || 0), 0),
      outOfScope: Math.max(...dets.map((d) => Number(d?.outOfScope) || 0), 0),
      lint: lintStrings.length ? lintStrings[0] : (dets.some((d) => d?.lint === 'clean') ? 'clean' : 'not run'),
      types: 'not run',
      memtrace: aggregateMemtrace(dets),
      sweep: aggregateSweepFidelity(dets),
      authMode: first.det?.authMode || 'api',
      contextLoad: first.det?.contextLoad || 'cold',
      contextPreloadTokens: first.det?.contextPreloadTokens ?? null,
      contextPreloadFiles: first.det?.contextPreloadFiles ?? null,
    };
    // Benchmark comparison/cap semantics remain tied to the rate-card
    // projection. Actual charge is a separate post-launch audit value.
    const mediaDet = {
      tokIn: 0,
      tokOut: 0,
      costUSD: imputedUSD,
      imputedUSD,
      projectedUSD: imputedUSD,
      actualUSD,
      actualCostState,
      actualCostReason,
      marginalUSD: actualUSD ?? 0,
      timeS: round6(sumDet('timeS')),
      authMode: first.det?.authMode || 'api',
      contextLoad: first.det?.contextLoad || 'cold',
      contextPreloadTokens: first.det?.contextPreloadTokens ?? null,
      contextPreloadFiles: first.det?.contextPreloadFiles ?? null,
      goals: { verified: 0, claimed: 0, total: 0 },
      verify: null,
      linesAdded: 0,
      linesRemoved: 0,
      files: 0,
      outOfScope: 0,
      lint: 'not run',
      memtrace: null,
    };

    const runResults = {
      type,
      id: label,
      modelKey: first.modelKey || null,
      curatedRoles: first.curatedRoles || [],
      curatedMembership: !!first.curatedMembership,
      catalogAvailability: first.catalogAvailability ?? null,
      benchmarkSupport: first.benchmarkSupport || 'unknown',
      visionCapability: first.visionCapability || {
        model: 'unknown', adapter: 'unknown', requestPath: 'unknown', effective: 'unknown',
      },
      pricingAvailability: first.pricingAvailability || {
        inputUsdPerToken: null, outputUsdPerToken: null, source: 'missing',
      },
      lifecycle: first.lifecycle || 'current',
      ...(typeof first.effortRequestApplied === 'boolean' ? {
        effortRequestApplied: first.effortRequestApplied,
        ...(first.effortRequested ? { effortRequested: first.effortRequested } : {}),
        ...(first.effortRequestParams ? { effortRequestParams: { ...first.effortRequestParams } } : {}),
        ...(first.effortSkipReason ? { effortSkipReason: first.effortSkipReason } : {}),
      } : {}),
      runStatus: runs.some((run) => run.runStatus === 'completed')
        ? 'completed'
        : (runs.some((run) => run.runStatus === 'failed') ? 'failed' : 'skipped'),
      runReason: runs.some((run) => run.runStatus === 'completed')
        ? null
        : (runs.map((run) => run.runReason).find(Boolean) || 'provider_error'),
      costStatus: runs.some((run) => run.costStatus === 'unavailable'
        || run.pricingAvailability?.source === 'missing') ? 'unavailable' : 'available',
      counts: {
        requested: runs.length,
        attempted: runs.filter((run) => run.runStatus === 'completed' || run.runStatus === 'failed').length,
        completed: runs.filter((run) => run.runStatus === 'completed').length,
        skipped: runs.filter((run) => run.runStatus === 'skipped').length,
        failed: runs.filter((run) => run.runStatus === 'failed').length,
      },
      responseFormat: first.responseFormat || job?.responseFormat || job?.config?.responseFormat || 'diff',
      latency: {
        p50Ms: percentile(dets.map((det) => Number(det?.timeS) * 1000), 0.5),
        p90Ms: percentile(dets.map((det) => Number(det?.timeS) * 1000), 0.9),
      },
      responseCounts: {
        truncated: dets.filter((det) => det?.truncated === true).length,
        refused: dets.filter((det) => det?.refusal === true).length,
      },
      name: first.model || label,
      by: first.provider || 'unknown',
      color: PROVIDER_COLORS[String(first.provider || '').toLowerCase()] || '#9aa4b2',
      archetype: deriveArchetype(runs, verify),

      det: {
        ...(type === 'prose' ? proseDet : (type === 'media' ? mediaDet : codeDet)),
        ...(type === 'media' ? {} : { perRun: perRunMedians(dets) }),
        ...(jobContextMode || first.det?.contextMode || first.contextMode ? { contextMode: first.det?.contextMode || first.contextMode || jobContextMode } : {}),
        ...(jobMemtraceCondition || first.det?.memtraceCondition || first.memtraceCondition ? { memtraceCondition: first.det?.memtraceCondition || first.memtraceCondition || jobMemtraceCondition } : {}),
      },
      ...(jobContextMode || first.contextMode || first.det?.contextMode ? { contextMode: first.contextMode || first.det?.contextMode || jobContextMode } : {}),
      ...(jobMemtraceCondition || first.memtraceCondition || first.det?.memtraceCondition ? { memtraceCondition: first.memtraceCondition || first.det?.memtraceCondition || jobMemtraceCondition } : {}),

      claimed: type === 'prose' ? null : claimed,
      judge: null,                    // review/judgment prompt fills this
      sec,
      variance: deriveVariance(runs, verify),

      goalDetail: type === 'code' && Array.isArray(goals) ? goals.map((goal, index) => ({ index, goal })) : [],
      ...(type === 'prose' ? {
        rubric,
        criterionDetail: rubric.map((criterion, index) => ({ index, criterion })),
      } : {}),
      qualityDims: [],                // judgment — not fabricated
      reviewerVerdict: null,          // judgment — not fabricated

      // live-monitor extras (not in the frozen contract, additive):
      runStates: runs.map((r) => ({
        id: r.id, sampleIndex: r.sampleIndex, status: r.status,
        ...(type === 'code' && job?.type !== 'media' ? { scoreInputs: runScoreInputs(r.det) } : {}),
        runStatus: r.runStatus, runReason: r.runReason, costStatus: r.costStatus,
        responseFormat: r.responseFormat || job?.responseFormat || 'diff',
        failureMode: r.failureMode, worktreePath: r.worktreePath,
        ...(typeof r.effortRequestApplied === 'boolean' ? {
          effortRequestApplied: r.effortRequestApplied,
          ...(r.effortRequested ? { effortRequested: r.effortRequested } : {}),
          ...(r.effortRequestParams ? { effortRequestParams: { ...r.effortRequestParams } } : {}),
          ...(r.effortSkipReason ? { effortSkipReason: r.effortSkipReason } : {}),
        } : {}),
        ...(jobContextMode || r.contextMode || first.det?.contextMode ? { contextMode: r.contextMode || first.det?.contextMode || jobContextMode } : {}),
        ...(jobMemtraceCondition || r.memtraceCondition || first.det?.memtraceCondition ? { memtraceCondition: r.memtraceCondition || first.det?.memtraceCondition || jobMemtraceCondition } : {}),
        claimed: r.claimed || null, sec: r.sec || null,
        startedAt: r.startedAt, finishedAt: r.finishedAt, error: r.error,
        ...(r.det?.gradedScore !== undefined ? { gradedScore: r.det.gradedScore } : {}),
      })),
    };
    results.push(runResults);
  }
  return results;
}
