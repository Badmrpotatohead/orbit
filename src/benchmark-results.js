// ============================================================================
// Benchmark Mode Phase 1 — Results assembly + Verdict/Pareto (#3862, S6)
// ----------------------------------------------------------------------------
// Aggregates per-model run records into:
//   • a STATIC_RESULT_KEYS-shaped immutable results object per model
//     (model / dataset / num_problems / pass_at_k / timestamp) + rich extras
//     (cost, tokens, timing, staticHealth, outcome counts)
//   • a Verdict with Pareto-optimal framing (spec §"Verdict and Pareto Framing")
// No LLM — the Phase-1 verdict is a mechanical Pareto computation over the
// objective signals (pass@k for quality, cost). Apollo rubric (Layer 4) is
// explicitly out of Phase-1 scope.
// ============================================================================

import {
  BENCHMARK_METHODOLOGY_VERSION,
  RUN_OUTCOMES,
  validateStaticResults,
} from './benchmark-schema.js';
import { aggregatePassAtK } from './benchmark-verify.js';
import { aggregateStaticHealth } from './benchmark-static.js';
import { normalizeBenchmarkContextMode, normalizeBenchmarkMemtraceCondition } from './benchmark-store.js';

const median = (arr) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const sum = (arr) => arr.reduce((a, b) => a + b, 0);
const percentile = (arr, p) => {
  const sorted = arr.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
};

/**
 * Build the per-model immutable results record (STATIC_RESULT_KEYS shape + extras).
 * @param {object} modelGroup  { model, label, provider, dataset, tasks:[{taskId, runs}] }
 * @param {number[]} ks
 * @param {string} timestamp  ISO string (caller-supplied — Date.now() is unavailable in some runtimes)
 */
export function buildModelResult(modelGroup, ks, timestamp, { type = 'code' } = {}) {
  const { model, label, provider, dataset } = modelGroup;
  const allRuns = modelGroup.tasks.flatMap((t) => t.runs);

  const { num_problems, pass_at_k, perTask } = aggregatePassAtK(modelGroup.tasks, ks);

  const pricingMissing = allRuns.some((run) => run.costStatus === 'unavailable'
    || run.pricingAvailability?.source === 'missing');
  const costs = pricingMissing
    ? []
    : allRuns.map((r) => r.egress?.costUSD ?? r.imputedUSD ?? 0);
  const inTok = allRuns.map((r) => r.egress?.usage?.input || 0);
  const outTok = allRuns.map((r) => r.egress?.usage?.output || 0);
  const reasoningTokens = allRuns.map((r) => r.egress?.usage?.reasoning).filter((value) => value != null);
  const visibleChars = allRuns.map((r) => r.visibleChars).filter((value) => value != null);
  const totalMs = allRuns.map((r) => r.timingMs?.total || 0);

  const outcomeCounts = {};
  for (const v of Object.values(RUN_OUTCOMES)) outcomeCounts[v] = 0;
  for (const r of allRuns) outcomeCounts[r.outcome] = (outcomeCounts[r.outcome] || 0) + 1;
  const effortRecord = allRuns.find((run) => typeof run.effortRequestApplied === 'boolean') || null;

  const common = {
    type,
    model,
    dataset: dataset || 'adhoc',
    timestamp,
    label: label || model,
    provider: provider || null,
    runStatus: allRuns.some((run) => run.runStatus === 'completed')
      ? 'completed'
      : (allRuns.some((run) => run.runStatus === 'failed') ? 'failed' : 'skipped'),
    counts: {
      requested: allRuns.length,
      attempted: allRuns.filter((run) => run.runStatus === 'completed' || run.runStatus === 'failed').length,
      completed: allRuns.filter((run) => run.runStatus === 'completed').length,
      skipped: allRuns.filter((run) => run.runStatus === 'skipped').length,
      failed: allRuns.filter((run) => run.runStatus === 'failed').length,
    },
    costStatus: pricingMissing ? 'unavailable' : 'available',
    cost: {
      totalUSD: pricingMissing ? null : Number(sum(costs).toFixed(6)),
      perRunUSD: pricingMissing ? null : (allRuns.length ? Number((sum(costs) / allRuns.length).toFixed(6)) : 0),
    },
    tokens: { input: sum(inTok), output: sum(outTok), total: sum(inTok) + sum(outTok), reasoning: reasoningTokens.length ? sum(reasoningTokens) : null },
    visibleChars: visibleChars.length ? sum(visibleChars) : null,
    timing: {
      medianMs: Math.round(median(totalMs)),
      p50Ms: Math.round(percentile(totalMs, 0.5)),
      p90Ms: Math.round(percentile(totalMs, 0.9)),
      minMs: totalMs.length ? Math.min(...totalMs) : 0,
      maxMs: totalMs.length ? Math.max(...totalMs) : 0,
    },
    outcomes: outcomeCounts,
    responseCounts: {
      truncated: allRuns.filter((run) => run.det?.truncated === true || /^(max_tokens|length|MAX_TOKENS)$/i.test(String(run.stopReason || run.egress?.stopReason || ''))).length,
      refused: allRuns.filter((run) => run.det?.refusal === true || run.refusal === true || run.egress?.refusal === true).length,
    },
  };
  if (type === 'media') return { ...common, costStatus: allRuns.some((r) => r.imputedUSD == null) ? 'unavailable' : 'available',
    cost: { totalUSD: allRuns.some((r) => r.imputedUSD == null) ? null : sum(allRuns.map((r) => r.imputedUSD)), source: 'projected_rate_card' },
    artifacts: allRuns.flatMap((r) => r.artifacts || []) };
  if (['prose', 'dataset'].includes(type)) return common;

  const result = {
    ...common,
    // ── STATIC_RESULT_KEYS (authoritative aggregated-results shape) ──
    model,
    dataset: dataset || 'adhoc',
    num_problems,
    pass_at_k,                    // Array<{ k, value, ... }>
    timestamp,
    // ── rich extras (informational) ──
    label: label || model,
    provider: provider || null,
    modelKey: modelGroup.modelKey || null,
    curatedRoles: modelGroup.curatedRoles || [],
    curatedMembership: !!modelGroup.curatedMembership,
    catalogAvailability: modelGroup.catalogAvailability ?? null,
    benchmarkSupport: modelGroup.benchmarkSupport || 'unknown',
    visionCapability: modelGroup.visionCapability || {
      model: 'unknown', adapter: 'unknown', requestPath: 'unknown', effective: 'unknown',
    },
    pricingAvailability: modelGroup.pricingAvailability || {
      inputUsdPerToken: null, outputUsdPerToken: null, source: 'missing',
    },
    lifecycle: modelGroup.lifecycle || 'current',
    ...(effortRecord ? {
      effortRequestApplied: effortRecord.effortRequestApplied,
      ...(effortRecord.effortRequested ? { effortRequested: effortRecord.effortRequested } : {}),
      ...(effortRecord.effortRequestParams ? { effortRequestParams: { ...effortRecord.effortRequestParams } } : {}),
      ...(effortRecord.effortSkipReason ? { effortSkipReason: effortRecord.effortSkipReason } : {}),
    } : {}),
    runStatus: allRuns.some((run) => run.runStatus === 'completed')
      ? 'completed'
      : (allRuns.some((run) => run.runStatus === 'failed') ? 'failed' : 'skipped'),
    runReason: allRuns.some((run) => run.runStatus === 'completed')
      ? null
      : (allRuns.map((run) => run.runReason).find(Boolean) || 'provider_error'),
    costStatus: pricingMissing ? 'unavailable' : 'available',
    counts: {
      requested: allRuns.length,
      attempted: allRuns.filter((run) => run.runStatus === 'completed' || run.runStatus === 'failed').length,
      completed: allRuns.filter((run) => run.runStatus === 'completed').length,
      skipped: allRuns.filter((run) => run.runStatus === 'skipped').length,
      failed: allRuns.filter((run) => run.runStatus === 'failed').length,
    },
    contextMode: allRuns.find((r) => r?.contextMode)?.contextMode || null,
    memtraceCondition: allRuns.find((r) => r?.memtraceCondition)?.memtraceCondition || null,
    runs_total: allRuns.length,
    runs_passed: allRuns.filter((r) => r.outcome === RUN_OUTCOMES.CLEAN_COMPLETION).length,
    cost: {
      totalUSD: pricingMissing ? null : Number(sum(costs).toFixed(6)),
      perRunUSD: pricingMissing ? null : (allRuns.length ? Number((sum(costs) / allRuns.length).toFixed(6)) : 0),
    },
    tokens: {
      input: sum(inTok),
      output: sum(outTok),
      total: sum(inTok) + sum(outTok),
      reasoning: reasoningTokens.length ? sum(reasoningTokens) : null,
    },
    visibleChars: visibleChars.length ? sum(visibleChars) : null,
    timing: {
      medianMs: Math.round(median(totalMs)),
      minMs: totalMs.length ? Math.min(...totalMs) : 0,
      maxMs: totalMs.length ? Math.max(...totalMs) : 0,
    },
    staticHealth: aggregateStaticHealth(allRuns),
    outcomes: outcomeCounts,
    perTask: perTask.map((t) => ({ taskId: t.taskId, n: t.n, c: t.c, hasVerification: t.hasVerification })),
  };

  const validation = validateStaticResults(result);
  result._valid = validation.valid;
  if (!validation.valid) result._validationErrors = validation.errors;
  return result;
}

/** Primary quality score for a model = pass@1 value (fallback to highest k). */
function qualityScore(modelResult) {
  const p1 = modelResult.pass_at_k.find((e) => e.k === 1);
  if (p1) return p1.value;
  return modelResult.pass_at_k.length ? modelResult.pass_at_k[modelResult.pass_at_k.length - 1].value : 0;
}

/**
 * Compute the Pareto frontier over (quality high-better, cost low-better).
 * A model is dominated if another has >= quality AND <= cost with at least one
 * strict. Returns { paretoOptimal:[], dominated:[{model, dominatedBy}] }.
 */
export function computePareto(modelResults) {
  const pts = modelResults.filter((m) => m.costStatus !== 'unavailable'
    && m.pricingAvailability?.source !== 'missing'
    && Number.isFinite(m.cost?.totalUSD)).map((m) => ({
    model: m.model, label: m.label,
    quality: qualityScore(m), cost: m.cost.totalUSD,
  }));
  const dominated = [];
  const optimal = [];
  for (const a of pts) {
    const dominator = pts.find((b) =>
      b !== a &&
      b.quality >= a.quality && b.cost <= a.cost &&
      (b.quality > a.quality || b.cost < a.cost));
    if (dominator) dominated.push({ model: a.model, label: a.label, dominatedBy: dominator.label });
    else optimal.push(a);
  }
  return { paretoOptimal: optimal, dominated };
}

/**
 * Build the verdict (Pareto framing). Mechanical — no LLM.
 */
export function buildVerdict(modelResults, { type = 'code', rubric = [] } = {}) {
  if (!modelResults.length) {
    return { headline: 'No models ran.', pareto: { paretoOptimal: [], dominated: [] }, picks: {}, notes: [] };
  }
  if (type === 'media') return { headline: 'Media artifacts checked; human review determines quality.',
    picks: {}, pareto: { paretoOptimal: [], dominated: [] },
    notes: ['One artifact per run. Conformance and health are mechanical observations, not a quality verdict.',
      'Known constraint: media generations serialize while Image Studio shares cancellation state.'] };
  if (type === 'dataset') return { headline: 'Dataset answers graded against saved case rules.', picks: {}, warnings: [] };
  if (type === 'prose') {
    const criteriaCount = Array.isArray(rubric) ? rubric.length : 0;
    return {
      headline: criteriaCount ? 'Responses are graded against the user-authored rubric.' : 'Prose responses captured; rubric required for grading.',
      methodology: BENCHMARK_METHODOLOGY_VERSION,
      picks: {},
      pareto: { paretoOptimal: [], dominated: [] },
      notes: [criteriaCount
        ? `Rubric verification: ${criteriaCount} criteria graded per response.`
        : 'No rubric was provided. Orbit did not invent verification criteria.'],
    };
  }
  const { paretoOptimal, dominated } = computePareto(modelResults);
  const withScores = modelResults.map((m) => ({ ...m, _quality: qualityScore(m) }));

  const anyVerified = modelResults.some((m) => m.pass_at_k.some((e) => e.n > 0));

  // Best overall (quality + cost): among Pareto-optimal, highest quality then lowest cost.
  const bestOverall = [...paretoOptimal].sort((a, b) => (b.quality - a.quality) || (a.cost - b.cost))[0] || null;
  // Best quality regardless of cost.
  const bestQuality = [...withScores].sort((a, b) => b._quality - a._quality)[0] || null;
  // Best cost for acceptable quality (cheapest among Pareto-optimal).
  const bestCost = [...paretoOptimal].sort((a, b) => (a.cost - b.cost) || (b.quality - a.quality))[0] || null;

  const notes = [];
  if (!anyVerified) {
    notes.push('No verification command was provided — quality ranking is based on completion only, not functional correctness. Pass@k is not meaningful here.');
  }
  if (modelResults.some((m) => m.runs_total === 1)) {
    notes.push('Single run per model. Variance uncharacterized. Re-run with N≥3 for confidence.');
  }
  if (modelResults.some((m) => m.costStatus === 'unavailable' || m.pricingAvailability?.source === 'missing')) {
    notes.push('Models without a rate card are shown as unknown and excluded from cost comparisons.');
  }

  return {
    headline: bestOverall
      ? `Best overall (quality + cost): ${bestOverall.label}`
      : 'No clear Pareto winner.',
    methodology: BENCHMARK_METHODOLOGY_VERSION,
    picks: {
      bestOverall: bestOverall ? { model: bestOverall.model, label: bestOverall.label } : null,
      bestQuality: bestQuality ? { model: bestQuality.model, label: bestQuality.label } : null,
      bestCostAcceptableQuality: bestCost ? { model: bestCost.model, label: bestCost.label } : null,
    },
    pareto: {
      paretoOptimal: paretoOptimal.map((p) => ({ model: p.model, label: p.label, quality: p.quality, cost: p.cost })),
      dominated,
    },
    notes,
  };
}

/**
 * Assemble the full job results object from grouped per-model runs.
 * @param {object} job  { dataset, config }
 * @param {Array} modelGroups  [{ model, label, provider, dataset, tasks:[{taskId, runs}] }]
 * @param {object} meta  { runsPerModel, ks, concurrency, mode, executionMode, timestamp }
 */
export function assembleResults(job, modelGroups, meta = {}) {
  const type = meta.type || job?.type || job?.config?.type || 'code';
  const rubric = meta.rubric || job?.rubric || job?.config?.rubric || [];
  const ks = meta.ks || [1];
  const timestamp = meta.timestamp || new Date(0).toISOString();
  const perModel = modelGroups.map((g) => buildModelResult(
    { ...g, dataset: g.dataset || job.dataset }, ks, timestamp, { type },
  ));
  const verdict = buildVerdict(perModel, { type, rubric });
  return {
    schemaVersion: 1,
    methodologyVersion: BENCHMARK_METHODOLOGY_VERSION,
    type,
    ...(type !== 'code' ? { rubric } : {}),
    mode: meta.mode || 'api',
    contextMode: meta.mode === 'agentic'
      ? normalizeBenchmarkContextMode(meta.contextMode ?? job?.contextMode ?? job?.config?.contextMode ?? job?.config?.context_mode)
      : null,
    memtraceCondition: meta.mode === 'agentic'
      ? normalizeBenchmarkMemtraceCondition(meta.memtraceCondition ?? job?.memtraceCondition ?? job?.config?.memtraceCondition ?? job?.config?.memtrace_condition, 'unknown')
      : null,
    executionMode: meta.executionMode || 'background',
    dataset: job.dataset || 'adhoc',
    generatedAt: timestamp,
    runsPerModel: meta.runsPerModel ?? null,
    ...(type !== 'code' ? {} : { ks }),
    concurrency: meta.concurrency ?? null,
    perModel,
    verdict: {
      ...verdict,
      contextMode: meta.mode === 'agentic'
        ? normalizeBenchmarkContextMode(meta.contextMode ?? job?.contextMode ?? job?.config?.contextMode ?? job?.config?.context_mode)
        : null,
      memtraceCondition: meta.mode === 'agentic'
        ? normalizeBenchmarkMemtraceCondition(meta.memtraceCondition ?? job?.memtraceCondition ?? job?.config?.memtraceCondition ?? job?.config?.memtrace_condition, 'unknown')
        : null,
    },
  };
}
