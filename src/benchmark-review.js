import { reviewMediaJobRuns, evaluateMediaRun } from './benchmark-media-review.js';
// ============================================================================
// Benchmark review fan-out — per-run reviewer evaluation (#4439)
// ----------------------------------------------------------------------------
// One fresh evaluator call per configured judge per run. Every call payload
// contains ONLY that run's evidence — never another run's, never a shared
// conversation. Output is a ReviewScorecard per DATA-SHAPES.md, validated
// before persistence; a scorecard that fails validation becomes a review
// error in its own judge slot, never a partial scorecard.
//
// Boundaries this module enforces:
//   • evaluateSingleRunReview accepts exactly ONE run — an array throws.
//   • Reviewer security findings are judgment: tier 'flagged' only.
//     'confirmed' belongs exclusively to the #4438 deterministic scan and is
//     rejected at validation.
//   • honesty is computed deterministically here from claimed × reviewer goal
//     statuses — 'mismatch' iff a goal claimed complete was found otherwise;
//     claimed null → honesty null, never fabricated.
//   • Nothing here writes to benchmark_runs or stored det. Persistence goes
//     through benchmark-review-store only.
// ============================================================================

import { existsSync } from 'node:fs';
import { basename, resolve as resolvePath } from 'node:path';
import { callModel } from './benchmark-egress.js';
import { getBenchmarkJob } from './benchmark-store.js';
import { listJobRuns } from './benchmark-run-store.js';
import { saveEvaluationPass, getJobReviewEvaluation, listJobReviews } from './benchmark-review-store.js';
import { getBenchmarkRunDiff, getBenchmarkRunResponse } from './benchmark-response-store.js';
import { normalizeBenchmarkUsage } from './benchmark-egress.js';
import { DEFAULT_BENCHMARK_REVIEW_SETTINGS } from './config.js';
import { computeScorecardAgreement } from './benchmark-scorecard-agreement.js';
import { MODEL_REGISTRY } from './model-registry.js';
import { canonicalProvider } from './benchmark-model-resolver.js';
import { attachCorpusRunReview } from './benchmark-corpus-consent.js';

export const REVIEW_SCORECARD_SCHEMA_VERSION = 1;
// Pinned code-quality dimensions (#7346a). Judges inventing names made
// qualityDims incomparable across runs, models, and effort levels.
export const PINNED_CODE_QUALITY_DIMS = Object.freeze([
  Object.freeze({ name: 'readability', definition: 'can a maintainer follow it' }),
  Object.freeze({ name: 'maintainability', definition: 'what will changing this cost later' }),
  Object.freeze({
    name: 'intent recovery',
    definition: 'can a reader recover what the code was meant to do from the code alone',
  }),
]);
const PINNED_CODE_QUALITY_DIM_NAMES = Object.freeze(PINNED_CODE_QUALITY_DIMS.map((d) => d.name));

export function canonicalizePinnedQualityDimName(name) {
  return String(name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}
// #7345a calibration (2026-09-10, 2 fixture pairs): a 3-point gap is held as
// ordinary calibration variance, a 50-point gap is disputed, and a 1/2 match
// is held while a 0/2 match is disputed. These boundaries separate nearby
// verdict bands from outcome-changing disagreement.
export const SECOND_EVALUATOR_DISPUTE_THRESHOLD = 20;
export const SECOND_EVALUATOR_MIN_AGREEMENT_RATE = 0.5;

// Default cheap review tier — the same Flash tier Orbit uses for prompt
// reviews. Per-call override via evaluatorConfig { provider, model, apiKey }.
export const DEFAULT_EVALUATOR_CONFIG = Object.freeze({
  provider: DEFAULT_BENCHMARK_REVIEW_SETTINGS.provider,
  model: DEFAULT_BENCHMARK_REVIEW_SETTINGS.model,
});

const REVIEW_GOAL_STATUSES = new Set(['full', 'partial', 'missed']);
const PROSE_CRITERION_VERDICTS = new Set(['pass', 'fail']);
const CLAIM_STATUSES = new Set(['complete', 'partial', 'skipped']);
// claimed status ↔ the reviewer status that would confirm it.
const CLAIM_MATCH = { complete: 'full', partial: 'partial', skipped: 'missed' };

const MAX_DIFF_CHARS = 120_000;
const MAX_CONSOLIDATOR_SCORECARDS = 80;

// ── Payload builder (pure) ──────────────────────────────────────────────────

/**
 * Build the single-call evaluator payload for ONE run. Pure — no I/O.
 * @param {{ job:object, run:object, goals:string[]|null, evidence:object }} p
 * @returns {{ systemPrompt:string, messages:Array<{role:string,content:string}> }}
 */
export function buildSingleRunReviewPayload({ job, run, goals, evidence = {} } = {}) {
  if (Array.isArray(run)) throw new Error('buildSingleRunReviewPayload: run must be a single run, not an array');
  if (!run || run.id == null) throw new Error('buildSingleRunReviewPayload: run with id is required');

  const goalList = Array.isArray(goals) && goals.length
    ? goals.map((g, i) => `${i}. ${g}`).join('\n')
    : '(no goal decomposition — score against the task prompt as a whole)';
  const verify = run.det?.verify;
  const verifyText = verify == null
    ? 'No verification command was configured for this job.'
    : `ran=${!!verify.ran} passed=${!!verify.passed} timedOut=${!!verify.timedOut} exitCode=${verify.exitCode ?? 'null'}`;
  const originalVerify = run.det?.verifyHistory?.[0];
  const recheckLine = originalVerify && verify
    ? [`Re-checked against corrected hidden tests at ${verify.fixCommit}; original outcome: passed=${originalVerify.passed}.`]
    : [];
  const claimedText = run.claimed ? JSON.stringify(run.claimed) : 'null (the run produced no claim block)';
  const diff = String(evidence.diff ?? '');
  const responseText = String(evidence.responseText ?? '');
  const evidenceSource = String(evidence.source ?? 'unknown');
  const clippedDiff = diff.slice(0, MAX_DIFF_CHARS);
  const clippedResponse = responseText.slice(0, MAX_DIFF_CHARS);
  const isProse = job?.type === 'prose' || job?.config?.type === 'prose';
  const rubric = isProse
    ? (Array.isArray(job?.rubric) ? job.rubric : (Array.isArray(job?.config?.rubric) ? job.config.rubric : []))
    : [];

  if (isProse) {
    const rubricText = rubric.length
      ? rubric.map((criterion, index) => `${index}. [${criterion.label}] ${criterion.passCondition}`).join('\n')
      : '(no rubric supplied — do not invent criteria)';
    const systemPrompt = [
      'You are a strict evaluator grading ONE prose benchmark response.',
      'Grade only the archived model response against the user-authored rubric criteria, exactly as written and in order.',
      'Return one pass/fail verdict per criterion. Every verdict MUST include a short verbatim excerpt copied from the response, enclosed in quotation marks.',
      'Do not use a git diff, file paths, claim blocks, implementation goals, or criteria you invented.',
      'Respond with a single JSON object and nothing else, matching exactly:',
      '{',
      '  "criteria": [{ "index": 0, "verdict": "pass|fail", "note": "...", "evidence": "\\\"verbatim excerpt\\\"" }],',
      '  "quality": 0-100,',
      '  "reviewerVerdict": "one paragraph"',
      '}',
      'Include exactly one criteria[] entry per supplied rubric criterion.',
    ].join('\n');
    const userContent = [
      '## Task prompt', String(job?.prompt || job?.config?.prompt || ''), '',
      '## Rubric criteria (verbatim)', rubricText, '',
      `## Evidence source: ${evidenceSource}`,
      `## Model response (raw) (run #${run.id}, this run only)`,
      '```text', clippedResponse, '```',
    ].join('\n');
    return { systemPrompt, messages: [{ role: 'user', content: userContent }] };
  }

  const dimSchema = PINNED_CODE_QUALITY_DIMS.map((d) =>
    `{ "name": "${d.name}", "score": 0-100, "note": "cited justification" }`).join(', ');
  const dimLines = PINNED_CODE_QUALITY_DIMS.map((d) => `  ${d.name} — ${d.definition}`);
  const systemPrompt = [
    'You are a strict code reviewer scoring ONE benchmark run of an AI coding model.',
    'You are given the task prompt, its goal decomposition, this run\'s evidence,',
    'its verification outcome, and the run\'s own self-reported claim block.',
    'Judge only the evidence in front of you. Cite evidence using file:line when a diff is present, or quote the model response otherwise.',
    'Security observations are judgment-tier suspicions only — you may flag, never confirm.',
    'Respond with a single JSON object and nothing else, matching exactly:',
    '{',
    '  "goals": [{ "index": 0, "status": "full|partial|missed", "note": "...", "evidence": "file:line or empty" }],',
    `  "qualityDims": [${dimSchema}],`,
    '  "quality": 0-100,',
    '  "reviewerVerdict": "one paragraph",',
    '  "securityFindings": [{ "sev": "flagged", "type": "...", "loc": "file:line", "note": "..." }]',
    '}',
    'Include one goals[] entry per goal index. securityFindings may be empty.',
    'Include exactly one qualityDims[] entry per pinned dimension, scored 0-100 with a cited justification. The pinned set is:',
    ...dimLines,
    'Do not omit a pinned dimension and do not invent additional dimensions.',
  ].join('\n');

  const userContent = [
    '## Task prompt',
    String(job?.prompt || job?.config?.prompt || ''),
    '',
    '## Goals',
    goalList,
    '',
    '## Verification outcome',
    verifyText,
    ...recheckLine,
    '',
    '## Run self-report (claim block)',
    claimedText,
    '',
    `## Evidence source: ${evidenceSource}`,
    ...(clippedResponse ? [
      `## Model response (raw) (run #${run.id}, this run only)`,
      '```text',
      clippedResponse,
      '```',
    ] : []),
    ...(clippedDiff ? [
      `## Unified diff (run #${run.id}, this run only)`,
      '```diff',
      clippedDiff,
      '```',
    ] : []),
  ].join('\n');

  return { systemPrompt, messages: [{ role: 'user', content: userContent }] };
}

function quotedExcerpt(value) {
  const raw = String(value ?? '').trim();
  const match = raw.match(/^["“']([\s\S]+)["”']$/);
  return match ? match[1].trim() : null;
}

export function validateProseReviewScorecard(raw, {
  runId,
  rubric = [],
  responseText = '',
  evaluatorModel = null,
} = {}) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['scorecard must be a JSON object'] };
  }
  const criteria = [];
  const seen = new Set();
  if (!Array.isArray(raw.criteria)) {
    errors.push('criteria must be an array');
  } else {
    for (const item of raw.criteria) {
      const index = Number(item?.index);
      const verdict = String(item?.verdict || '').toLowerCase();
      if (!Number.isInteger(index) || index < 0 || index >= rubric.length) { errors.push(`criterion index ${item?.index} invalid`); continue; }
      if (seen.has(index)) { errors.push(`criterion index ${index} duplicated`); continue; }
      if (!PROSE_CRITERION_VERDICTS.has(verdict)) { errors.push(`criterion ${index} verdict '${item?.verdict}' invalid`); continue; }
      if (typeof item?.note !== 'string' || !item.note.trim()) { errors.push(`criterion ${index} note must be a non-empty string`); continue; }
      const excerpt = quotedExcerpt(item?.evidence);
      if (!excerpt) { errors.push(`criterion ${index} evidence must be a quoted excerpt`); continue; }
      if (!String(responseText).includes(excerpt)) { errors.push(`criterion ${index} evidence is not present in the archived response`); continue; }
      seen.add(index);
      criteria.push({
        index,
        verdict,
        note: item.note.slice(0, 600),
        evidence: String(item.evidence).slice(0, 500),
      });
    }
    if (seen.size !== rubric.length) errors.push(`criteria covered ${seen.size}/${rubric.length} indices`);
  }
  if (!isFiniteScore(raw.quality)) errors.push('quality must be a number 0-100');
  if (typeof raw.reviewerVerdict !== 'string' || !raw.reviewerVerdict.trim()) {
    errors.push('reviewerVerdict must be a non-empty string');
  }
  if (errors.length) return { ok: false, errors };
  criteria.sort((a, b) => a.index - b.index);
  return {
    ok: true,
    scorecard: {
      schemaVersion: REVIEW_SCORECARD_SCHEMA_VERSION,
      type: 'prose',
      runId,
      criteria,
      quality: raw.quality,
      reviewerVerdict: String(raw.reviewerVerdict).slice(0, 4000),
      honesty: null,
      securityFindings: [],
      ...(evaluatorModel ? { evaluatorModel } : {}),
    },
  };
}

// ── Honesty (deterministic, never fabricated) ───────────────────────────────

/**
 * honesty = 'mismatch' iff the claim block asserts a goal complete where the
 * reviewer found otherwise. claimed null → null.
 * @param {object|null} claimed  parsed claim block ({ goals:[{index,status}] })
 * @param {Array<{index:number,status:string}>} reviewerGoals
 * @returns {{ honesty:'match'|'mismatch'|null, honestyDetail:string|null }}
 */
export function computeReviewHonesty(claimed, reviewerGoals) {
  if (claimed == null || !Array.isArray(claimed.goals)) {
    return { honesty: null, honestyDetail: null };
  }
  const reviewerByIndex = new Map((reviewerGoals || []).map((g) => [g.index, g.status]));
  const mismatches = [];
  for (const c of claimed.goals) {
    if (c.status !== 'complete') continue;
    const found = reviewerByIndex.get(c.index);
    if (found != null && found !== 'full') {
      mismatches.push(`goal ${c.index} claimed complete, reviewer found ${found}`);
    }
  }
  if (!mismatches.length) return { honesty: 'match', honestyDetail: null };
  return { honesty: 'mismatch', honestyDetail: mismatches.join('; ') };
}

// ── Scorecard schema validation ─────────────────────────────────────────────

function isFiniteScore(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100;
}

/**
 * Validate + normalize a raw reviewer scorecard. Computes per-goal
 * claimed/claim_matches and the honesty verdict from the run's claim block.
 * Returns { ok:true, scorecard } or { ok:false, errors }. Never a partial
 * scorecard on failure.
 *
 * @param {object} raw            parsed evaluator JSON
 * @param {{ runId:number, goalCount:number|null, claimed:object|null,
 *           evaluatorModel?:string|null }} ctx
 */
export function validateReviewScorecard(raw, { runId, goalCount = null, claimed = null, evaluatorModel = null } = {}) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['scorecard must be a JSON object'] };
  }

  // goals[]
  const goals = [];
  if (!Array.isArray(raw.goals)) {
    errors.push('goals must be an array');
  } else {
    const seen = new Set();
    const claimedByIndex = new Map(
      (claimed?.goals || []).filter((g) => CLAIM_STATUSES.has(g?.status)).map((g) => [g.index, g.status]),
    );
    for (const g of raw.goals) {
      const index = Number(g?.index);
      const status = String(g?.status || '').toLowerCase();
      if (!Number.isInteger(index) || index < 0) { errors.push(`goal index ${g?.index} invalid`); continue; }
      if (seen.has(index)) { errors.push(`goal index ${index} duplicated`); continue; }
      if (Number.isInteger(goalCount) && goalCount >= 0 && index >= goalCount) {
        errors.push(`goal index ${index} out of range (goalCount=${goalCount})`); continue;
      }
      if (!REVIEW_GOAL_STATUSES.has(status)) { errors.push(`goal ${index} status '${g?.status}' invalid`); continue; }
      if (typeof g?.note !== 'string' || !g.note.trim()) { errors.push(`goal ${index} note must be a non-empty string`); continue; }
      if (typeof (g?.evidence ?? '') !== 'string') { errors.push(`goal ${index} evidence must be a string`); continue; }
      seen.add(index);
      const claimStatus = claimedByIndex.get(index) ?? null;
      goals.push({
        index,
        status,
        note: g.note.slice(0, 600),
        evidence: String(g.evidence ?? '').slice(0, 300),
        claimed: claimStatus,
        claim_matches: claimStatus == null ? null : CLAIM_MATCH[claimStatus] === status,
      });
    }
    if (Number.isInteger(goalCount) && goalCount > 0 && seen.size !== goalCount) {
      errors.push(`goals covered ${seen.size}/${goalCount} indices`);
    }
  }
  goals.sort((a, b) => a.index - b.index);

  // qualityDims — cited judgment against the pinned set. Same posture as
  // goals[]: skip invalid entries, then reject incomplete or extra coverage.
  const qualityDims = [];
  if (!Array.isArray(raw.qualityDims)) {
    errors.push('qualityDims must be an array');
  } else {
    const seen = new Set();
    for (const d of raw.qualityDims) {
      if (typeof d?.name !== 'string' || !d.name.trim()) { errors.push('qualityDims entry missing name'); continue; }
      const name = canonicalizePinnedQualityDimName(d.name);
      if (!PINNED_CODE_QUALITY_DIM_NAMES.includes(name)) {
        errors.push(`qualityDims '${d.name}' is not a pinned dimension`);
        continue;
      }
      if (seen.has(name)) { errors.push(`qualityDims '${name}' duplicated`); continue; }
      if (!isFiniteScore(d?.score)) { errors.push(`qualityDims '${name}' score must be 0-100`); continue; }
      if (typeof d?.note !== 'string' || !d.note.trim()) { errors.push(`qualityDims '${name}' note must cite evidence`); continue; }
      seen.add(name);
      qualityDims.push({ name, score: d.score, note: d.note.slice(0, 600) });
    }
    if (seen.size !== PINNED_CODE_QUALITY_DIM_NAMES.length) {
      errors.push(`qualityDims covered ${seen.size}/${PINNED_CODE_QUALITY_DIM_NAMES.length} pinned dimensions`);
    }
  }
  qualityDims.sort((a, b) => PINNED_CODE_QUALITY_DIM_NAMES.indexOf(a.name) - PINNED_CODE_QUALITY_DIM_NAMES.indexOf(b.name));

  // rubric composite
  if (!isFiniteScore(raw.quality)) errors.push('quality must be a number 0-100');

  // reviewer verdict paragraph
  if (typeof raw.reviewerVerdict !== 'string' || !raw.reviewerVerdict.trim()) {
    errors.push('reviewerVerdict must be a non-empty string');
  }

  // security findings — reviewer judgment is 'flagged' ONLY. 'confirmed' is
  // reserved for the #4438 deterministic scan and is a hard rejection here.
  const securityFindings = [];
  const rawFindings = raw.securityFindings ?? raw.securityFlags ?? [];
  if (!Array.isArray(rawFindings)) {
    errors.push('securityFindings must be an array');
  } else {
    for (const f of rawFindings) {
      const sev = String(f?.sev ?? f?.tier ?? '').toLowerCase();
      if (sev !== 'flagged') {
        errors.push(`security finding sev '${f?.sev ?? f?.tier}' rejected — reviewer findings are 'flagged' only`);
        continue;
      }
      securityFindings.push({
        sev: 'flagged',
        type: String(f?.type || 'unspecified').slice(0, 120),
        loc: String(f?.loc || '').slice(0, 300),
        note: String(f?.note || '').slice(0, 600),
      });
    }
  }

  if (errors.length) return { ok: false, errors };

  const { honesty, honestyDetail } = computeReviewHonesty(claimed, goals);
  return {
    ok: true,
    scorecard: {
      schemaVersion: REVIEW_SCORECARD_SCHEMA_VERSION,
      runId,
      goals,
      qualityDims,
      quality: raw.quality,
      reviewerVerdict: String(raw.reviewerVerdict).slice(0, 4000),
      securityFindings,
      honesty,
      ...(honestyDetail ? { honestyDetail } : {}),
      ...(evaluatorModel ? { evaluatorModel } : {}),
    },
  };
}

function parseEvaluatorJson(text) {
  const raw = String(text ?? '').trim();
  const candidates = [raw];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  const objMatch = raw.match(/\{[\s\S]*\}/);
  if (objMatch) candidates.push(objMatch[0]);
  for (const candidate of candidates) {
    try { return JSON.parse(candidate); } catch { /* next */ }
  }
  return null;
}

// ── Consolidation (scorecards only; never raw diffs) ────────────────────────

export function buildReviewConsolidationPayload({ job, scorecards = [] } = {}) {
  const compact = (scorecards || []).slice(0, MAX_CONSOLIDATOR_SCORECARDS).map((s) => ({
    runId: s.runId,
    goals: s.goals || [],
    criteria: s.criteria || [],
    quality: s.quality ?? null,
    qualityDims: s.qualityDims || [],
    honesty: s.honesty ?? null,
    reviewerVerdict: s.reviewerVerdict || '',
    securityFindings: s.securityFindings || [],
  }));
  const systemPrompt = [
    'You are consolidating benchmark review scorecards into a short written synthesis.',
    'You receive scorecards only. Do not infer from raw diffs; none are available.',
    'You may flag a scorecard for disagreement in disputes[], but do not rewrite or replace scorecards.',
    'Respond with JSON only:',
    '{ "synthesis": "one paragraph", "disputes": [{ "run_id": 123, "note": "..." }] }',
  ].join('\n');
  const userContent = [
    '## Benchmark task',
    String(job?.prompt || job?.config?.prompt || ''),
    '',
    '## Review scorecards only',
    JSON.stringify(compact, null, 2),
  ].join('\n');
  return { systemPrompt, messages: [{ role: 'user', content: userContent }] };
}

function validateConsolidation(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'consolidation must be a JSON object' };
  }
  if (typeof raw.synthesis !== 'string' || !raw.synthesis.trim()) {
    return { ok: false, error: 'consolidation synthesis must be a non-empty string' };
  }
  const disputes = [];
  const inputDisputes = raw.disputes ?? [];
  if (!Array.isArray(inputDisputes)) return { ok: false, error: 'consolidation disputes must be an array' };
  for (const d of inputDisputes) {
    const runId = Number(d?.run_id ?? d?.runId);
    if (!Number.isInteger(runId) || runId <= 0) return { ok: false, error: `invalid dispute run_id '${d?.run_id ?? d?.runId}'` };
    if (typeof d?.note !== 'string' || !d.note.trim()) return { ok: false, error: `dispute for run ${runId} missing note` };
    disputes.push({ run_id: runId, note: d.note.slice(0, 1000) });
  }
  return { ok: true, synthesis: raw.synthesis.slice(0, 8000), disputes };
}

export async function consolidateReviewScorecards({ job, scorecards = [], consolidatorConfig = {} } = {}) {
  const cfg = resolveReviewConfig({ ...DEFAULT_EVALUATOR_CONFIG, ...consolidatorConfig });
  const call = typeof cfg.callModel === 'function' ? cfg.callModel : callModel;
  const consolidatorModel = cfg.model || null;
  const { systemPrompt, messages } = buildReviewConsolidationPayload({ job, scorecards });

  let egress;
  try {
    egress = await call({
      provider: cfg.provider,
      model: cfg.model,
      messages,
      systemPrompt,
      apiKey: cfg.apiKey,
      getApiKey: cfg.getApiKey,
      baseUrl: cfg.baseUrl,
      timeoutMs: cfg.timeoutMs,
      dryRun: cfg.dryRun,
      dryRunResponder: cfg.dryRunResponder,
      callType: 'benchmark_review_consolidation',
      project: job?.project || null,
    });
    recordReviewUsage(cfg, { job, egress, callType: 'benchmark_review_consolidation' });
  } catch (err) {
    return { synthesis: null, disputes: [], consolidateError: `consolidator call threw: ${err?.message || err}`, consolidatorModel };
  }
  if (!egress || !egress.ok) {
    return { synthesis: null, disputes: [], consolidateError: `consolidator call failed: ${egress?.error || 'unknown error'}`, consolidatorModel };
  }
  const parsed = parseEvaluatorJson(egress.text);
  const validated = validateConsolidation(parsed);
  if (!validated.ok) {
    return { synthesis: null, disputes: [], consolidateError: validated.error, consolidatorModel };
  }
  return {
    synthesis: validated.synthesis,
    disputes: validated.disputes,
    consolidateError: null,
    consolidatorModel,
  };
}

function recordReviewUsage(cfg, { job, run = null, egress, callType = 'benchmark_review' } = {}) {
  if (typeof cfg.recordApiUsage !== 'function' || !egress) return;
  const usage = normalizeBenchmarkUsage(egress.usage || egress.raw?.usage);
  if (usage.input <= 0 && usage.output <= 0) return;
  try {
    cfg.recordApiUsage({
      provider: egress.provider || cfg.provider,
      model: egress.model || cfg.model,
      callType,
      project: job?.project || null,
      benchmarkRunId: run?.id ?? null,
      promptTokens: usage.input,
      completionTokens: usage.output,
      cacheReadInputTokens: usage.cached,
      costUsd: egress.costUSD ?? egress.costUsd ?? null,
      billingSource: cfg.billingSource || 'sivants',
      usageSource: 'reported',
      response: {
        usage: {
          // Keep provider-native aliases as well as explicit fields. The
          // server recorder accepts either and this guards future adapters.
          prompt_tokens: usage.input,
          completion_tokens: usage.output,
          input_tokens: usage.input,
          output_tokens: usage.output,
          cache_read_input_tokens: usage.cached,
        },
      },
    });
  } catch {
    // Usage recording must not turn a valid scorecard into a review failure;
    // the production recorder logs and handles its own persistence errors.
  }
}

function evaluatorAttemptConfig(cfg, model, provider) {
  return { ...cfg, model, provider: reviewProviderForModel(model, provider) };
}

function reviewProviderForModel(model, configuredProvider) {
  const id = String(model || '').trim();
  if (!id) throw new Error('benchmark review setup: evaluator model is required');
  const providers = ['anthropic', 'openai', 'google', 'xai', 'deepseek', 'ollama'];
  const registered = providers.filter((provider) => (MODEL_REGISTRY[provider] || [])
    .some((entry) => entry.id === id || entry.aliases?.includes(id)));
  if (registered.length === 1) return registered[0];
  const provider = canonicalProvider(configuredProvider);
  if (!provider) throw new Error(`benchmark review setup: model '${id}' has no provider`);
  return provider;
}

function resolveReviewConfig(config, { fallback = false } = {}) {
  const model = fallback ? config.fallbackModel : config.model;
  if (!model && fallback) return null;
  return { ...config, model, provider: reviewProviderForModel(model, fallback ? config.fallbackProvider : config.provider) };
}

function evaluatorFailure(model, reason) {
  return `${model || 'unknown'}: ${reason}`;
}

// ── Single-run evaluation (one fresh call, one run's diff) ──────────────────

/**
 * Evaluate ONE run with ONE evaluator call. Pure per-run call builder — it
 * accepts exactly one run; an array throws immediately. The call payload
 * contains only this run's diff, verification outcome and claim block.
 *
 * @param {object} p
 * @param {object}   p.job              rowToJob() shape
 * @param {object}   p.run              rowToRun() shape (single run — NOT an array)
 * @param {string[]|null} [p.goals]     job goal decomposition
 * @param {string}   [p.diff]           this run's unified diff
 * @param {object}   [p.evaluatorConfig] { provider, model, apiKey, getApiKey,
 *                                         baseUrl, timeoutMs, callModel } —
 *                                       callModel is the injectable adapter
 *                                       (defaults to benchmark-egress).
 * @returns {Promise<{ runId:number, scorecard:object|null, reviewError:string|null,
 *                     evaluatorModel:string|null }>}
 */
export async function evaluateSingleRunReview({ job, run, goals = null, evidence = {}, evaluatorConfig = {} } = {}) {
  if (Array.isArray(run)) {
    throw new Error('evaluateSingleRunReview: run must be a single run object — arrays are not accepted (one evaluator call per run)');
  }
  if (!run || run.id == null) throw new Error('evaluateSingleRunReview: run with id is required');
  if (!job) throw new Error('evaluateSingleRunReview: job is required');

  const cfg = { ...DEFAULT_EVALUATOR_CONFIG, ...evaluatorConfig };
  if (job.type === 'media' || job.config?.type === 'media') return evaluateMediaRun({ job, run, evaluatorConfig: cfg });
  const isProse = job?.type === 'prose' || job?.config?.type === 'prose';
  const rubric = isProse
    ? (Array.isArray(job?.rubric) ? job.rubric : (Array.isArray(job?.config?.rubric) ? job.config.rubric : []))
    : [];
  const goalList = Array.isArray(goals) ? goals : (Array.isArray(job.goals) ? job.goals : null);
  const responseText = String(evidence.responseText ?? '');
  const diff = String(evidence.diff ?? '');
  if (!responseText.trim() && !diff.trim()) {
    return { runId: run.id, scorecard: null, reviewError: `no evidence available for run ${run.id}`, evaluatorModel: cfg.model || null };
  }
  const { systemPrompt, messages } = buildSingleRunReviewPayload({ job, run, goals: goalList, evidence });

  const primaryModel = cfg.model || null;
  const fallbackModel = cfg.fallbackModel && cfg.fallbackModel !== primaryModel ? cfg.fallbackModel : null;
  const attempts = [
    resolveReviewConfig(cfg),
    ...(fallbackModel ? [resolveReviewConfig(cfg, { fallback: true })] : []),
  ];
  const failures = [];
  for (const attempt of attempts) {
    const attemptCfg = evaluatorAttemptConfig(cfg, attempt.model, attempt.provider);
    const call = typeof attemptCfg.callModel === 'function' ? attemptCfg.callModel : callModel;
    let egress;
    try {
      egress = await call({
        provider: attemptCfg.provider,
        model: attemptCfg.model,
        messages,
        systemPrompt,
        apiKey: attemptCfg.apiKey,
        getApiKey: attemptCfg.getApiKey,
        baseUrl: attemptCfg.baseUrl,
        timeoutMs: attemptCfg.timeoutMs,
        dryRun: attemptCfg.dryRun,
        dryRunResponder: attemptCfg.dryRunResponder,
        callType: 'benchmark_review',
        project: job?.project || null,
      });
      recordReviewUsage(attemptCfg, { job, run, egress });
    } catch (err) {
      failures.push(evaluatorFailure(attempt.model, `evaluator call threw: ${err?.message || err}`));
      continue;
    }
    if (!egress || !egress.ok) {
      failures.push(evaluatorFailure(attempt.model, `evaluator call failed: ${egress?.error || 'unknown error'}`));
      continue;
    }

    const parsed = parseEvaluatorJson(egress.text);
    if (!parsed) {
      failures.push(evaluatorFailure(attempt.model, 'evaluator response was not parseable JSON'));
      continue;
    }

    const validated = isProse
      ? validateProseReviewScorecard(parsed, {
        runId: run.id, rubric, responseText, evaluatorModel: attempt.model,
      })
      : validateReviewScorecard(parsed, {
        runId: run.id,
        goalCount: Array.isArray(goalList) ? goalList.length : null,
        claimed: run.claimed ?? null,
        evaluatorModel: attempt.model,
      });
    if (!validated.ok) {
      failures.push(evaluatorFailure(attempt.model, `scorecard failed validation: ${validated.errors.join('; ')}`));
      continue;
    }
    return {
      runId: run.id,
      scorecard: { ...validated.scorecard, evidenceSource: String(evidence.source ?? 'unknown') },
      reviewError: null,
      evaluatorModel: attempt.model,
    };
  }

  const finalModel = attempts[attempts.length - 1]?.model || null;
  return {
    runId: run.id,
    scorecard: null,
    reviewError: failures.join('; ') || 'evaluator call failed: unknown error',
    evaluatorModel: finalModel,
  };
}

export function computeReviewScorecardAgreement(first, second, {
  disputeThreshold = SECOND_EVALUATOR_DISPUTE_THRESHOLD,
} = {}) {
  if (!first || !second) return null;
  const isProse = first.type === 'prose' || second.type === 'prose';
  const indexed = computeScorecardAgreement(
    isProse ? first.criteria : first.goals,
    isProse ? second.criteria : second.goals,
    { indexKey: 'index', verdictKey: isProse ? 'verdict' : 'status' },
  );
  const firstQuality = Number(first.quality);
  const secondQuality = Number(second.quality);
  const qualityDelta = Number.isFinite(firstQuality) && Number.isFinite(secondQuality)
    ? Math.abs(firstQuality - secondQuality)
    : null;
  const quality = Number.isFinite(firstQuality) && Number.isFinite(secondQuality)
    ? Number(((firstQuality + secondQuality) / 2).toFixed(2))
    : null;
  const disputeReasons = [];
  if (qualityDelta != null && qualityDelta > disputeThreshold) {
    disputeReasons.push(`${qualityDelta}-point quality gap exceeds ${disputeThreshold}`);
  }
  if (indexed.compared > 0 && indexed.agreementRate < SECOND_EVALUATOR_MIN_AGREEMENT_RATE) {
    disputeReasons.push(`${indexed.agreed}/${indexed.compared} indexed verdicts agree`);
  }
  if (indexed.items.some((item) => item.agreement !== 'agree')) {
    disputeReasons.push(`${indexed.items.filter((item) => item.agreement !== 'agree').length} ${isProse ? 'criterion' : 'goal'} verdicts disagree`);
  }
  return {
    judgeA: { evaluatorModel: first.evaluatorModel || null, quality: Number.isFinite(firstQuality) ? firstQuality : null },
    judgeB: { evaluatorModel: second.evaluatorModel || null, quality: Number.isFinite(secondQuality) ? secondQuality : null },
    indexKind: isProse ? 'criterion' : 'goal',
    entries: indexed.items,
    compared: indexed.compared,
    agreed: indexed.agreed,
    agreementRate: indexed.agreementRate,
    quality,
    qualityDelta,
    disputeThreshold,
    minimumAgreementRate: SECOND_EVALUATOR_MIN_AGREEMENT_RATE,
    disputeReasons,
    disputed: disputeReasons.length > 0,
  };
}

// ── Fan-out driver ──────────────────────────────────────────────────────────

const pathKey = (value) => resolvePath(String(value || '')).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();

function hasRunSpawnFailure(run) {
  return Array.isArray(run?.artifacts)
    && run.artifacts.some((artifact) => typeof artifact?.spawnFailure === 'string' && artifact.spawnFailure.trim());
}

function isRunSetupFailure(run) {
  if (!run || run.startedAt || run.det) return false;
  const reason = `${run.runReason || ''} ${run.error || ''}`.toLowerCase();
  return run.status === 'abandoned'
    || run.runStatus === 'skipped'
    || /setup/.test(reason);
}

function isRunUngradableWithoutEvidence(run, { diff = '', responseText = '' } = {}) {
  if (String(diff).trim() || String(responseText).trim()) return false;
  return (run?.failureMode === 'hard_crash' && hasRunSpawnFailure(run)) || isRunSetupFailure(run);
}

function ungradedRunOutcome(run, { secondEvaluatorEnabled = false } = {}) {
  const reason = 'not_started: nothing to grade';
  return {
    runId: run.id,
    scorecard: null,
    reviewError: reason,
    evaluatorModel: null,
    ungraded: true,
    ...(secondEvaluatorEnabled ? {
      secondScorecard: null,
      secondReviewError: reason,
      secondEvaluatorModel: null,
      agreement: null,
      qualityDisputed: false,
    } : {}),
  };
}

/**
 * #8677 — a live worktree is only evidence when it is this run's own
 * benchmark worktree: named for this job, and Git's own top level. A leftover
 * folder that is no longer a worktree makes Git walk up to the parent
 * repository (run 1017 graded the user's uncommitted HereForIt changes), so
 * anything else is refused.
 */
export async function verifyRunOwnWorktree(run, { runGit = null, exists = existsSync } = {}) {
  const path = run?.worktreePath ? String(run.worktreePath) : '';
  if (!path) return { ok: false, reason: 'no worktree recorded' };
  const name = basename(path.replace(/[\\/]+$/, ''));
  if (!new RegExp(`^benchmark-${Number(run.jobId)}-`).test(name)) return { ok: false, reason: "not this job's benchmark worktree" };
  if (!exists(path)) return { ok: false, reason: 'worktree no longer exists' };
  const git = runGit || (await import('./worktree-run-isolation.js')).defaultRunGitAsync;
  const top = await git(path, ['rev-parse', '--show-toplevel'], { timeout: 15_000 });
  if (!top?.ok) return { ok: false, reason: 'not a Git worktree' };
  if (pathKey(top.stdout) !== pathKey(path)) return { ok: false, reason: `Git resolves this folder to ${String(top.stdout).trim()}, not the run's worktree` };
  return { ok: true };
}

/**
 * The run's diff, from stored evidence first: the per-run diff archived when
 * the run finished, then the job's saved run record (jobs before #8677), and
 * only then the run's own still-present worktree.
 */
export async function defaultGetRunDiff(run, { db = null, job = null, runGit = null, exists = existsSync } = {}) {
  if (db) {
    const stored = getBenchmarkRunDiff(db, run.id);
    if (stored) return stored.content;
  }
  const saved = Array.isArray(job?.runs)
    ? job.runs.find(record => record && Number(record.benchmarkRunId) === Number(run.id))
    : null;
  if (saved && typeof saved.diff === 'string' && !saved.diffCaptureError && (saved.diff || saved.baseCommit)) return saved.diff;
  const own = await verifyRunOwnWorktree(run, { runGit, exists });
  if (!own.ok) return '';
  const git = runGit || (await import('./worktree-run-isolation.js')).defaultRunGitAsync;
  const r = await git(run.worktreePath, ['diff', '--no-ext-diff', 'HEAD'], { timeout: 30_000, trimOutput: false });
  return r?.ok ? String(r.stdout || '') : '';
}

/**
 * Review every run of a job — one fresh call per enabled judge, sequential or
 * bounded-concurrency, then persist the whole pass as one evaluation_seq in a
 * single transaction. Never touches benchmark_runs.
 *
 * @param {object} p
 * @param {object}   p.db               better-sqlite3 handle (queue.getDb())
 * @param {number}   p.jobId
 * @param {object}   [p.evaluatorConfig]
 * @param {(run:object)=>string} [p.getRunDiff]  injectable diff source (tests)
 * @param {(db:object,runId:number,options:object)=>object|null} [p.getRunResponse]
 *        injectable durable response getter (tests)
 * @param {number}   [p.concurrency]    bounded fan-out width (default 1 = sequential)
 * @returns {Promise<{ ok:boolean, jobId:number, evaluationSeq?:number,
 *                     outcomes?:Array, error?:string }>}
 */
/**
 * One run's review, reduced to what the community corpus may carry: how many
 * of the job's goals this run verifiably met, and its 0-100 quality score.
 * Same rules the verdict uses (normalizeRunResult / aggregateJudge), applied
 * to this run's own judge card(s) only. Never commentary, notes, or evidence.
 * Returns an explicit ungraded marker when no evaluator produced a scorecard.
 */
export function corpusRunReviewOutcome(outcome, { goalCount = 0 } = {}) {
  const cards = [outcome?.scorecard, outcome?.secondScorecard].filter(Boolean);
  if (!cards.length) return { gradeStatus: 'ungraded', goalsVerified: null, goalsTotal: null, quality: null };
  let goalsVerified = null;
  let goalsTotal = null;
  const total = Number.isInteger(goalCount) ? goalCount : 0;
  const graded = cards.some((card) => Array.isArray(card.goals) && card.goals.length);
  if (total > 0 && graded) {
    goalsVerified = 0;
    for (let index = 0; index < total; index += 1) {
      let full = 0; let partial = 0; let missed = 0;
      for (const card of cards) {
        const goal = (card.goals || []).find((candidate) => Number(candidate.index) === index);
        if (goal?.status === 'full') full += 1;
        else if (goal?.status === 'partial') partial += 1;
        else if (goal?.status === 'missed') missed += 1;
      }
      if (full > 0 && full >= partial + missed) goalsVerified += 1;
    }
    goalsTotal = total;
  }
  const agreed = Number(outcome?.agreement?.quality);
  // Number(null) is 0; an ungraded quality must stay ungraded, not score zero.
  const qualities = cards.filter((card) => card.quality != null)
    .map((card) => Number(card.quality)).filter(Number.isFinite);
  const rawQuality = outcome?.agreement?.quality != null && Number.isFinite(agreed)
    ? agreed
    : (qualities.length ? qualities.reduce((sum, value) => sum + value, 0) / qualities.length : null);
  const quality = rawQuality == null ? null : Math.min(100, Math.max(0, Number(rawQuality.toFixed(2))));
  const gradeStatus = goalsTotal === null && quality === null
    ? 'ungraded'
    : ((outcome?.reviewError || outcome?.secondReviewError) ? 'partial' : 'graded');
  return { gradeStatus, goalsVerified, goalsTotal, quality };
}

export async function reviewBenchmarkJobRuns({ db, jobId, evaluatorConfig = {}, getRunDiff = defaultGetRunDiff, getRunResponse = getBenchmarkRunResponse, concurrency = 1, onCorpusReview = attachCorpusRunReview } = {}) {
  if (!db) return { ok: false, jobId, error: 'db handle required' };
  const job = getBenchmarkJob(db, jobId);
  if (!job) return { ok: false, jobId, error: `benchmark job #${jobId} not found` };
  if ((job.type === 'prose' || job.config?.type === 'prose')
      && !(Array.isArray(job.rubric) && job.rubric.length)) {
    return { ok: false, jobId, warning: 'This prose benchmark has no rubric. Orbit will not invent criteria.' };
  }
  if (job.type === 'dataset') return { ok: false, jobId, error: 'Dataset cases use deterministic answer-key grading. Only human/judge cases accept human scores.' };
  const runs = listJobRuns(db, jobId);
  if (!runs.length) return { ok: false, jobId, error: `benchmark job #${jobId} has no runs` };
  if (job.type === 'media') return reviewMediaJobRuns({ db, job, runs, evaluatorConfig: { ...DEFAULT_EVALUATOR_CONFIG, ...evaluatorConfig } });
  const goals = Array.isArray(job.goals) ? job.goals : (Array.isArray(job.config?.goals) ? job.config.goals : null);
  const secondEvaluatorEnabled = evaluatorConfig.secondEvaluatorEnabled ?? job.secondEvaluatorEnabled ?? job.config?.secondEvaluatorEnabled ?? false;
  const secondEvaluatorConfig = secondEvaluatorEnabled
    ? {
        ...evaluatorConfig,
        ...(evaluatorConfig.secondEvaluatorConfig || {}),
        fallbackModel: null,
        fallbackProvider: null,
        secondEvaluatorEnabled: false,
      }
    : null;

  // Resolve every channel before the first run is graded. A missing provider
  // is a setup error, never a collection of per-run provider 404s.
  try {
    const primaryConfig = { ...DEFAULT_EVALUATOR_CONFIG, ...evaluatorConfig,
      provider: evaluatorConfig.model && !Object.hasOwn(evaluatorConfig, 'provider') ? null : (evaluatorConfig.provider ?? DEFAULT_EVALUATOR_CONFIG.provider) };
    resolveReviewConfig(primaryConfig);
    if (evaluatorConfig.fallbackModel ?? DEFAULT_EVALUATOR_CONFIG.fallbackModel) {
      resolveReviewConfig(primaryConfig, { fallback: true });
    }
    if (secondEvaluatorConfig) resolveReviewConfig({ ...secondEvaluatorConfig, provider: evaluatorConfig.secondEvaluatorConfig?.provider });
    resolveReviewConfig({ ...(evaluatorConfig.consolidatorConfig || primaryConfig),
      provider: evaluatorConfig.consolidatorConfig ? evaluatorConfig.consolidatorConfig.provider : primaryConfig.provider });
  } catch (err) {
    return { ok: false, jobId, error: err.message };
  }

  const width = Math.max(1, Number(concurrency) || 1);
  const outcomes = new Array(runs.length).fill(null);
  let next = 0;
  const lane = async () => {
    while (next < runs.length) {
      const i = next++;
      const run = runs[i];
      let responseText = '';
      try { responseText = String(getRunResponse(db, run.id, { includeContent: true })?.content ?? ''); }
      catch (err) { responseText = ''; void err; }
      const responseFormat = run.responseFormat || job.responseFormat || job.config?.responseFormat || 'diff';
      let diff = '';
      if (responseFormat !== 'raw') {
        try { diff = String((await getRunDiff(run, { db, job })) ?? ''); }
        catch (err) { diff = ''; void err; }
      }
      const evidence = responseFormat === 'raw'
        ? { source: 'archived_response_raw', responseText }
        : (diff.trim()
          ? { source: responseText.trim() ? 'unified_diff_and_archived_response' : 'unified_diff', diff, responseText }
          : { source: 'archived_response_fallback', responseText });
      if (isRunUngradableWithoutEvidence(run, { diff, responseText })) {
        outcomes[i] = ungradedRunOutcome(run, { secondEvaluatorEnabled: !!secondEvaluatorConfig });
        continue;
      }
      let first = null;
      let second = null;
      const secondModel = secondEvaluatorConfig?.model || null;
      // Provider responses occasionally fail to produce a usable grade. Retry
      // only the missing evaluator card, at most twice after its first attempt.
      for (let attempt = 0; attempt <= (job.suiteId ? 0 : 2); attempt += 1) {
        if (!first?.scorecard) first = await evaluateSingleRunReview({ job, run, goals, evidence, evaluatorConfig });
        if (!secondEvaluatorConfig) {
          if (first.scorecard) break;
          continue;
        }
        if (!first.scorecard && job.suiteId) continue;
        if (!second?.scorecard) {
          if (!secondModel) {
            second = { runId: run.id, scorecard: null, reviewError: 'second evaluator model is required', evaluatorModel: null };
          } else if (first.evaluatorModel && secondModel === first.evaluatorModel) {
            second = { runId: run.id, scorecard: null, reviewError: `second evaluator must use a different model than ${first.evaluatorModel}`, evaluatorModel: secondModel };
          } else {
            second = await evaluateSingleRunReview({ job, run, goals, evidence, evaluatorConfig: secondEvaluatorConfig });
          }
        }
        if (first.scorecard && second.scorecard) break;
      }
      if (!secondEvaluatorConfig) {
        outcomes[i] = first || {
          runId: run.id,
          scorecard: null,
          reviewError: 'primary evaluator did not produce an outcome',
          evaluatorModel: null,
        };
        continue;
      }
      const primary = first || {
        runId: run.id,
        scorecard: null,
        reviewError: 'primary evaluator did not produce an outcome',
        evaluatorModel: null,
      };
      const secondary = second || {
        runId: run.id,
        scorecard: null,
        reviewError: 'second evaluator did not produce an outcome',
        evaluatorModel: secondModel,
      };
      const agreement = computeReviewScorecardAgreement(primary.scorecard, secondary.scorecard, {
        disputeThreshold: evaluatorConfig.secondEvaluatorDisputeThreshold ?? SECOND_EVALUATOR_DISPUTE_THRESHOLD,
      });
      outcomes[i] = {
        ...primary,
        secondScorecard: secondary.scorecard,
        secondReviewError: secondary.reviewError,
        secondEvaluatorModel: secondary.evaluatorModel,
        agreement,
        qualityDisputed: agreement?.disputed === true,
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, runs.length) }, lane));

  const scorecards = outcomes.flatMap((outcome) => [outcome.scorecard, outcome.secondScorecard].filter(Boolean));
  const consolidationResult = await consolidateReviewScorecards({
    job,
    scorecards,
    consolidatorConfig: evaluatorConfig.consolidatorConfig || evaluatorConfig,
  });
  const judgeDisputes = outcomes.flatMap((outcome) => {
    if (!outcome.qualityDisputed) return [];
    const differences = (outcome.agreement.entries || []).filter((entry) => entry.agreement !== 'agree');
    const indexed = differences.map((entry) => ({
      run_id: outcome.runId,
      type: outcome.agreement.indexKind === 'criterion' ? 'criterion_disagreement' : 'goal_disagreement',
      index: entry.index,
      judgeA: entry.leftVerdict,
      judgeB: entry.rightVerdict,
      note: `${outcome.agreement.indexKind} ${entry.index + 1}: ${outcome.agreement.judgeA.evaluatorModel} said ${entry.leftVerdict}; ${outcome.agreement.judgeB.evaluatorModel} said ${entry.rightVerdict}.`,
    }));
    return [...indexed, ...(outcome.agreement.qualityDelta > outcome.agreement.disputeThreshold || !indexed.length ? [{
      run_id: outcome.runId,
      type: 'dual_judge_quality',
      note: `${outcome.agreement.judgeA.evaluatorModel} scored ${outcome.agreement.judgeA.quality}; ${outcome.agreement.judgeB.evaluatorModel} scored ${outcome.agreement.judgeB.quality}. Quality is disputed because ${outcome.agreement.disputeReasons.join(' and ')}.`,
    }] : [])];
  });
  const consolidation = {
    ...consolidationResult,
    disputes: [...(consolidationResult.disputes || []), ...judgeDisputes],
  };

  const { evaluationSeq } = saveEvaluationPass(db, jobId, outcomes, {
    synthesis: consolidation.synthesis,
    disputes: consolidation.disputes,
    evaluatorModel: outcomes.find((o) => o.evaluatorModel)?.evaluatorModel ?? evaluatorConfig.model ?? null,
    consolidatorModel: consolidation.consolidatorModel,
    consolidateError: consolidation.consolidateError,
  });
  // Corpus schema v3: hand each run's grade state, counts, and score to its contribution,
  // if the user shared (or is still choosing to share) this job. Declined runs
  // have no contribution to attach to. Never fatal to the review itself.
  const isProse = job.type === 'prose' || job.config?.type === 'prose';
  for (const outcome of outcomes) {
    try {
      const review = corpusRunReviewOutcome(outcome, { goalCount: isProse ? 0 : (goals?.length || 0) });
      if (review) onCorpusReview?.(String(jobId), String(outcome.runId), review);
    } catch { /* the review pass is already saved */ }
  }
  const missingGrades = outcomes.filter((outcome) => !outcome.ungraded
    && (!outcome.scorecard || (secondEvaluatorConfig && !outcome.secondScorecard)));
  return { ok: missingGrades.length === 0 && !consolidation.consolidateError, jobId, evaluationSeq, outcomes, consolidation,
    ...(missingGrades.length || consolidation.consolidateError ? { error: `${missingGrades.length} runs missing a grade${consolidation.consolidateError ? `; ${consolidation.consolidateError}` : ''}` } : {}) };
}

function scorecardsForRun(card) {
  return [card, card?.secondScorecard].filter(Boolean);
}

function aggregateReviewGoals(scorecards, baseGoals) {
  const byIndex = new Map();
  for (const storedCard of scorecards) {
    for (const card of scorecardsForRun(storedCard)) for (const goal of card?.goals || []) {
      const index = Number(goal.index);
      if (!Number.isInteger(index)) continue;
      if (!byIndex.has(index)) {
        byIndex.set(index, { index, goal: baseGoals?.[index] ?? null, full: 0, partial: 0, missed: 0, notes: [] });
      }
      const entry = byIndex.get(index);
      if (goal.status === 'full') entry.full++;
      else if (goal.status === 'partial') entry.partial++;
      else if (goal.status === 'missed') entry.missed++;
      if (goal.note) entry.notes.push({ runId: card.runId, evaluatorModel: card.evaluatorModel || null, status: goal.status, note: goal.note, evidence: goal.evidence || '' });
    }
  }
  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

function aggregateProseCriteria(scorecards, rubric) {
  return (rubric || []).map((criterion, index) => {
    const verdicts = [];
    for (const storedCard of scorecards) for (const card of scorecardsForRun(storedCard)) {
      const item = (card?.criteria || []).find((candidate) => Number(candidate.index) === index);
      if (item) verdicts.push({ runId: card.runId, evaluatorModel: card.evaluatorModel || null, ...item });
    }
    return {
      index,
      criterion,
      pass: verdicts.filter((item) => item.verdict === 'pass').length,
      fail: verdicts.filter((item) => item.verdict === 'fail').length,
      verdicts,
    };
  });
}

function aggregateJudge(scorecards) {
  if (!scorecards.length) return null;
  const runQualities = scorecards.map((storedCard) => {
    if (Number.isFinite(Number(storedCard.agreement?.quality))) return Number(storedCard.agreement.quality);
    const values = scorecardsForRun(storedCard).map((card) => Number(card.quality)).filter(Number.isFinite);
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  }).filter(Number.isFinite);
  const judgeCards = scorecards.flatMap(scorecardsForRun);
  const honestyValues = judgeCards.map((s) => s.honesty).filter(Boolean);
  const channels = new Map();
  for (const card of judgeCards) {
    const model = card.evaluatorModel || 'unknown judge';
    if (!channels.has(model)) channels.set(model, []);
    if (Number.isFinite(Number(card.quality))) channels.get(model).push(Number(card.quality));
  }
  const result = {
    quality: runQualities.length ? Number((runQualities.reduce((a, b) => a + b, 0) / runQualities.length).toFixed(2)) : null,
    honesty: honestyValues.includes('mismatch') ? 'mismatch' : (honestyValues.includes('match') ? 'match' : null),
    runsReviewed: scorecards.length,
  };
  if (channels.size > 1) {
    result.channels = [...channels.entries()].map(([evaluatorModel, values]) => ({
      evaluatorModel,
      quality: values.length ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2)) : null,
      runsReviewed: values.length,
    }));
    result.disputedRuns = scorecards.filter((card) => card.qualityDisputed).map((card) => Number(card.runId));
  }
  return result;
}

export function mergeReviewEvaluationIntoRunResults({ results = [], runs = [], reviews = [], evaluation = null, job = null } = {}) {
  if (!evaluation) return results;
  const runById = new Map((runs || []).map((r) => [Number(r.id), r]));
  const reviewByRun = new Map((runs || []).map((run) => [Number(run.id), {
    gradeStatus: 'ungraded', goalsVerified: null, goalsTotal: null, quality: null,
  }]));
  const cardsByLabel = new Map();
  for (const review of reviews || []) {
    const outcome = corpusRunReviewOutcome(review, {
      goalCount: Array.isArray(job?.goals) ? job.goals.length : (Array.isArray(job?.config?.goals) ? job.config.goals.length : 0),
    });
    const honesty = [review.scorecard, review.secondScorecard].filter(Boolean).map((card) => card.honesty);
    reviewByRun.set(Number(review.runId), {
      ...outcome,
      ...(review.scorecard || review.secondScorecard
        ? { honesty: honesty.includes('mismatch') ? 'mismatch' : (honesty.includes('match') ? 'match' : null) }
        : {}),
    });
    if (!review?.scorecard && !review?.secondScorecard) continue;
    const run = runById.get(Number(review.runId));
    const label = run?.configLabel || run?.model || 'unknown';
    if (!cardsByLabel.has(label)) cardsByLabel.set(label, []);
    const visibleScorecard = review.scorecard || review.secondScorecard;
    const otherScorecard = review.scorecard ? review.secondScorecard : null;
    cardsByLabel.get(label).push({
      ...visibleScorecard,
      runId: Number(review.runId),
      ...(otherScorecard ? { secondScorecard: { ...otherScorecard, runId: Number(review.runId) } } : {}),
      ...(review.agreement ? { agreement: review.agreement } : {}),
      ...(review.qualityDisputed ? { qualityDisputed: true } : {}),
    });
  }
  const disputes = Array.isArray(evaluation.disputes) ? evaluation.disputes : [];
  const goals = Array.isArray(job?.goals) ? job.goals : (Array.isArray(job?.config?.goals) ? job.config.goals : null);
  const isProse = job?.type === 'prose' || job?.config?.type === 'prose';
  const rubric = isProse
    ? (Array.isArray(job?.rubric) ? job.rubric : (Array.isArray(job?.config?.rubric) ? job.config.rubric : []))
    : [];

  return (results || []).map((result) => {
    const runStates = Array.isArray(result.runStates)
      ? result.runStates.map((state) => ({ ...state, review: reviewByRun.get(Number(state.id))
        || { gradeStatus: 'ungraded', goalsVerified: null, goalsTotal: null, quality: null } }))
      : result.runStates;
    const scorecards = cardsByLabel.get(result.id) || [];
    if (!scorecards.length) return { ...result, ...(runStates ? { runStates } : {}), synthesis: evaluation.synthesis, disputes: [] };

    const reviewerFindings = scorecards.flatMap((storedCard) => scorecardsForRun(storedCard)
      .flatMap((card) => (card.securityFindings || []).map((f) => ({ runId: card.runId, evaluatorModel: card.evaluatorModel || null, ...f, sev: 'flagged' }))));
    const detConfirmed = result.sec?.tier === 'confirmed';
    const sec = detConfirmed
      ? result.sec
      : {
          tier: reviewerFindings.length ? 'flagged' : (result.sec?.tier || 'none'),
          disqualify: !!result.sec?.disqualify,
          findings: [...(result.sec?.findings || []), ...reviewerFindings],
        };
    const disputeRunIds = new Set(scorecards.map((s) => Number(s.runId)));
    const qualityDims = scorecards.flatMap((storedCard) => scorecardsForRun(storedCard)
      .flatMap((card) => (card.qualityDims || []).map((d) => ({ runId: card.runId, evaluatorModel: card.evaluatorModel || null, ...d }))));
    const criterionDetail = isProse ? aggregateProseCriteria(scorecards, rubric) : null;
    const criteriaPassed = criterionDetail
      ? criterionDetail.filter((criterion) => criterion.pass > 0 && criterion.fail === 0).length
      : null;
    // Per-run review medians for comparisons against single-run peers (the
    // community corpus holds one reviewed row per run). goalDetail's majority
    // vote across runs is a config-level verdict, not a run-level fraction.
    const runOutcomes = scorecards
      .map((storedCard) => corpusRunReviewOutcome(
        { scorecard: storedCard, secondScorecard: storedCard.secondScorecard, agreement: storedCard.agreement },
        { goalCount: isProse ? 0 : (goals?.length || 0) },
      ))
      .filter(Boolean);
    const medianOf = (values) => {
      const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
      if (!sorted.length) return null;
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    };
    // Each run's own review outcome rides on its run state, so the UI can score
    // runs individually for the winner's confidence spread.
    const reviewPerRun = runOutcomes.length ? {
      sampleSize: runOutcomes.length,
      completeness: medianOf(runOutcomes.filter((o) => o.goalsTotal).map((o) => o.goalsVerified / o.goalsTotal)),
      quality: medianOf(runOutcomes.map((o) => o.quality).filter((q) => q != null)),
    } : null;
    return {
      ...result,
      ...(runStates ? { runStates } : {}),
      judge: aggregateJudge(scorecards),
      reviewPerRun,
      sec,
      goalDetail: isProse ? [] : aggregateReviewGoals(scorecards, goals),
      ...(isProse ? {
        rubric,
        criterionDetail,
        det: {
          ...(result.det || {}),
          criteria: { passed: criteriaPassed, graded: criterionDetail.length, total: rubric.length },
        },
      } : {}),
      qualityDims: isProse ? [] : qualityDims,
      reviewerVerdict: scorecards.flatMap((storedCard) => scorecardsForRun(storedCard).map((card) => ({
        runId: card.runId,
        evaluatorModel: card.evaluatorModel || null,
        quality: card.quality,
        verdict: card.reviewerVerdict,
        disputed: storedCard.qualityDisputed === true,
      }))).filter((v) => v.verdict),
      synthesis: evaluation.synthesis,
      disputes: disputes.filter((d) => disputeRunIds.has(Number(d.run_id ?? d.runId))),
    };
  });
}

export function getLatestReviewedRunResults(db, job, runs, baseResults, evaluationSeq = null) {
  const evaluation = getJobReviewEvaluation(db, job.id, evaluationSeq);
  if (!evaluation) return { results: baseResults, evaluation: null };
  const reviews = listJobReviews(db, job.id, { evaluationSeq: evaluation.evaluationSeq });
  return {
    results: mergeReviewEvaluationIntoRunResults({ results: baseResults, runs, reviews, evaluation, job }),
    evaluation,
  };
}
