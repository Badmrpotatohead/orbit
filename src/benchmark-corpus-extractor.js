// Fresh-object corpus extraction (#6754). Never spread a source run object into
// this output: each allowed field is derived explicitly and validated.

import { randomUUID } from 'node:crypto';
import {
  CORPUS_FAILURE_MODES,
  CORPUS_SCHEMA_VERSION,
  validateCorpusContribution,
} from './benchmark-corpus-schema.js';
import {
  classifyLanguage,
  classifyPromptCategory,
  classifyPromptLength,
} from './benchmark-corpus-classifier.js';

function nonNegativeNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function nonNegativeInteger(value, fallback = 0) {
  return Math.floor(nonNegativeNumber(value, fallback));
}

function nullableCost(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function scopeAnalysis(staticHealth) {
  const inScope = nonNegativeInteger(staticHealth?.in_scope_files);
  const outOfScope = nonNegativeInteger(staticHealth?.out_of_scope_files);
  if (inScope > 0 && outOfScope > 0) return 'mixed';
  if (outOfScope > 0) return 'out-of-scope';
  if (inScope > 0) return 'in-scope';
  return 'unknown';
}

function rubricOutcome(record) {
  const candidates = [
    record?.rubricOutcome,
    record?.rubric_outcome,
    record?.judge?.verdict,
    record?.review?.verdict,
  ];
  for (const value of candidates) {
    const normalized = String(value || '').trim().toLowerCase();
    if (['pass', 'partial', 'fail'].includes(normalized)) return normalized;
  }
  return 'not-applicable';
}

function verificationResult(record, provided) {
  if (!provided || !record?.verification || record.verification.ran === false) return 'not-applicable';
  return record.verification.passed === true ? 'passed' : 'failed';
}

function failureMode(record) {
  const mode = String(record?.failureMode || record?.failure_mode || '').trim();
  return CORPUS_FAILURE_MODES.includes(mode) ? mode : 'not-applicable';
}

function structuralMetrics(record) {
  const source = record?.memtraceMetrics ?? record?.memtrace ?? record?.det?.memtrace ?? null;
  if (!source || typeof source !== 'object') return null;
  if (source.structuralBasis !== 'baseline-graph') return null;
  if (!Number.isFinite(Number(source.blastRadius)) || !Number.isFinite(Number(source.dups))) return null;
  return {
    blastRadius: nonNegativeInteger(source.blastRadius),
    duplicateFunctions: nonNegativeInteger(source.dups),
    structuralBasis: 'baseline-graph',
  };
}

function contextMode(value) {
  return String(value || '').trim().toLowerCase() === 'clean' ? 'clean' : 'workspace';
}

function sanitizedModelConfigs(record, context) {
  const source = Array.isArray(context?.modelConfigs) && context.modelConfigs.length
    ? context.modelConfigs
    : [{
        provider: record?.provider,
        model: record?.model,
        effort: record?.effortRequested,
        contextMode: record?.contextMode,
      }];
  return source.map((config) => ({
    provider: String(config?.provider || record?.provider || 'unknown').trim() || 'unknown',
    model: String(config?.model || record?.model || 'unknown').trim() || 'unknown',
    effort: config?.effort == null || String(config.effort).trim() === ''
      ? null
      : String(config.effort).trim(),
    contextMode: contextMode(config?.contextMode ?? context?.contextMode ?? record?.contextMode),
  }));
}

export function extractCorpusContribution(record, context = {}, options = {}) {
  const timing = record?.timingMs || {};
  const usage = record?.egress?.usage || {};
  const staticHealth = record?.staticHealth || {};
  const fileNames = Array.isArray(context.fileNames)
    ? context.fileNames
    : (Array.isArray(record?.apply?.filesChanged) ? record.apply.filesChanged : []);
  const prompt = context.prompt ?? '';
  const verificationProvided = typeof context.verificationProvided === 'boolean'
    ? context.verificationProvided
    : Boolean(record?.verificationCommand || record?.verificationCmd || record?.verification_cmd || record?.verification);
  const lint = staticHealth.lint_ran
    ? (staticHealth.lint_passed ? 'passed' : 'failed')
    : 'not-run';

  const contribution = {
    id: typeof options.idFactory === 'function' ? options.idFactory() : randomUUID(),
    schemaVersion: CORPUS_SCHEMA_VERSION,
    createdAt: typeof options.now === 'function' ? options.now() : new Date().toISOString(),
    timingMs: {
      total: nonNegativeNumber(timing.total),
      egress: nonNegativeNumber(timing.egress),
      apply: nonNegativeNumber(timing.apply),
      verification: nonNegativeNumber(timing.verify ?? timing.verification),
      static: nonNegativeNumber(timing.static),
    },
    tokens: {
      input: nonNegativeInteger(usage.input),
      output: nonNegativeInteger(usage.output),
      cached: nonNegativeInteger(usage.cached),
    },
    costUSD: nullableCost(record?.egress?.costUSD),
    staticMetrics: {
      lint,
      errorCount: staticHealth.lint_violations == null
        ? null
        : nonNegativeInteger(staticHealth.lint_violations),
      linesAdded: nonNegativeInteger(staticHealth.lines_added),
      linesRemoved: nonNegativeInteger(staticHealth.lines_removed),
      linesChanged: nonNegativeInteger(
        staticHealth.lines_changed
          ?? (nonNegativeInteger(staticHealth.lines_added) + nonNegativeInteger(staticHealth.lines_removed)),
      ),
      scopeAnalysis: scopeAnalysis(staticHealth),
    },
    memtraceMetrics: structuralMetrics(record),
    rubricOutcome: rubricOutcome(record),
    verification: {
      result: verificationResult(record, verificationProvided),
      failureMode: failureMode(record),
    },
    mode: String(context.mode || record?.mode || '').trim().toLowerCase() === 'agentic' ? 'agentic' : 'api',
    modelConfigs: sanitizedModelConfigs(record, context),
    language: classifyLanguage(fileNames),
    promptCategory: classifyPromptCategory(prompt),
    promptLengthBucket: classifyPromptLength(prompt),
    fileCount: nonNegativeInteger(
      staticHealth.files_modified
        ?? (Array.isArray(record?.apply?.filesChanged) ? record.apply.filesChanged.length : 0),
    ),
    verificationProvided,
  };
  if (record?.type === 'dataset') {
    const score = record.datasetGrade?.score;
    contribution.schemaVersion = 3;
    contribution.review = { gradeStatus: score == null ? 'ungraded' : record.datasetGrade?.humanRulesPending ? 'partial' : 'graded',
      goalsVerified: null, goalsTotal: null, quality: score == null ? null : score * 100 };
  }
  return validateCorpusContribution(contribution);
}
