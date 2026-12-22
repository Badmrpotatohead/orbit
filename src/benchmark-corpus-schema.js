// Benchmark community corpus Phase 1 (#6754).
// This file is the hard payload boundary. A contribution is valid only when
// every key is explicitly listed here; unknown keys fail closed.

// A contribution is staged as v1 when its run finishes. The post-run review
// grades goals and quality later; attaching that outcome upgrades the same
// contribution (same id) to v3, whose review also distinguishes ungraded runs.
export const CORPUS_SCHEMA_VERSION = 1;
export const CORPUS_REVIEWED_SCHEMA_V2 = 2;
export const CORPUS_REVIEWED_SCHEMA_VERSION = 3;
const CORPUS_SCHEMA_VERSIONS = Object.freeze([CORPUS_SCHEMA_VERSION, CORPUS_REVIEWED_SCHEMA_V2, CORPUS_REVIEWED_SCHEMA_VERSION]);

export const CORPUS_PROMPT_CATEGORIES = Object.freeze([
  'refactor', 'bug-fix', 'feature', 'test', 'doc', 'other',
]);
export const CORPUS_PROMPT_LENGTH_BUCKETS = Object.freeze([
  '0-127', '128-511', '512-2047', '2048-8191', '8192+',
]);
export const CORPUS_LANGUAGES = Object.freeze([
  'javascript', 'typescript', 'python', 'rust', 'go', 'java', 'kotlin',
  'swift', 'c', 'cpp', 'csharp', 'ruby', 'php', 'shell', 'html', 'css',
  'sql', 'markdown', 'json', 'yaml', 'mixed', 'other', 'unknown',
]);
export const CORPUS_FAILURE_MODES = Object.freeze([
  'clean_completion',
  'clean_completion_no_verify',
  'verification_failed',
  'api_error',
  'hard_crash',
  'stalled_timeout',
  'abandoned',
  'not-applicable',
]);

const EXACT_KEYS = Object.freeze({
  root: Object.freeze([
    'id', 'schemaVersion', 'createdAt', 'timingMs', 'tokens', 'costUSD',
    'staticMetrics', 'memtraceMetrics', 'rubricOutcome', 'verification',
    'mode', 'modelConfigs', 'language', 'promptCategory',
    'promptLengthBucket', 'fileCount', 'verificationProvided',
  ]),
  timingMs: Object.freeze(['total', 'egress', 'apply', 'verification', 'static']),
  tokens: Object.freeze(['input', 'output', 'cached']),
  staticMetrics: Object.freeze([
    'lint', 'errorCount', 'linesAdded', 'linesRemoved', 'linesChanged',
    'scopeAnalysis',
  ]),
  memtraceMetrics: Object.freeze(['blastRadius', 'duplicateFunctions', 'structuralBasis']),
  verification: Object.freeze(['result', 'failureMode']),
  modelConfig: Object.freeze(['provider', 'model', 'effort', 'contextMode']),
  review: Object.freeze(['goalsVerified', 'goalsTotal', 'quality']),
  reviewV3: Object.freeze(['gradeStatus', 'goalsVerified', 'goalsTotal', 'quality']),
});

const ROOT_KEYS_BY_VERSION = Object.freeze({
  [CORPUS_SCHEMA_VERSION]: EXACT_KEYS.root,
  [CORPUS_REVIEWED_SCHEMA_V2]: Object.freeze([...EXACT_KEYS.root, 'review']),
  [CORPUS_REVIEWED_SCHEMA_VERSION]: Object.freeze([...EXACT_KEYS.root, 'review']),
});

function fail(path, message) {
  throw new TypeError('Invalid corpus contribution at ' + path + ': ' + message);
}

function plainObject(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype) {
    fail(path, 'expected a plain object');
  }
}

function exactKeys(value, allowed, path) {
  plainObject(value, path);
  const actual = Object.keys(value);
  for (const key of actual) {
    if (!allowed.includes(key)) fail(path + '.' + key, 'unknown key');
  }
  for (const key of allowed) {
    if (!Object.hasOwn(value, key)) fail(path + '.' + key, 'missing key');
  }
}

function finiteNonNegative(value, path, { integer = false, nullable = false } = {}) {
  if (nullable && value === null) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(path, nullable ? 'expected a non-negative finite number or null' : 'expected a non-negative finite number');
  }
  if (integer && !Number.isInteger(value)) fail(path, 'expected an integer');
}

function enumValue(value, allowed, path) {
  if (!allowed.includes(value)) fail(path, 'out-of-enum value');
}

function nullableShortString(value, path) {
  if (value === null) return;
  if (typeof value !== 'string' || value.length > 200) fail(path, 'expected a short string or null');
}

// Graded counts and a 0-100 score only — never the reviewer's commentary,
// per-goal notes, or evidence excerpts.
export function validateCorpusReview(review, path = 'contribution.review', { requireGradeStatus = false } = {}) {
  if (review === null) return review;
  const hasGradeStatus = requireGradeStatus || Object.hasOwn(review, 'gradeStatus');
  exactKeys(review, hasGradeStatus ? EXACT_KEYS.reviewV3 : EXACT_KEYS.review, path);
  if (hasGradeStatus) enumValue(review.gradeStatus, ['graded', 'ungraded', 'partial'], path + '.gradeStatus');
  const goalsKnown = review.goalsVerified !== null || review.goalsTotal !== null;
  if (goalsKnown) {
    finiteNonNegative(review.goalsVerified, path + '.goalsVerified', { integer: true });
    finiteNonNegative(review.goalsTotal, path + '.goalsTotal', { integer: true });
    if (review.goalsTotal < 1) fail(path + '.goalsTotal', 'expected at least one goal');
    if (review.goalsVerified > review.goalsTotal) fail(path + '.goalsVerified', 'exceeds goalsTotal');
  }
  finiteNonNegative(review.quality, path + '.quality', { nullable: true });
  if (review.quality !== null && review.quality > 100) fail(path + '.quality', 'expected 0-100');
  if (!hasGradeStatus && !goalsKnown && review.quality === null) fail(path, 'expected a graded outcome or null');
  if (hasGradeStatus && review.gradeStatus === 'ungraded'
      && (goalsKnown || review.quality !== null)) fail(path, 'ungraded review must not include grades');
  if (hasGradeStatus && review.gradeStatus === 'graded'
      && !goalsKnown && review.quality === null) fail(path, 'graded review requires a grade');
  return review;
}

export function validateCorpusContribution(candidate) {
  plainObject(candidate, 'contribution');
  if (!CORPUS_SCHEMA_VERSIONS.includes(candidate.schemaVersion)) {
    fail('contribution.schemaVersion', 'unsupported version');
  }
  exactKeys(candidate, ROOT_KEYS_BY_VERSION[candidate.schemaVersion], 'contribution');
  if (typeof candidate.id !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(candidate.id)) {
    fail('contribution.id', 'expected an opaque UUID v4');
  }
  if (candidate.schemaVersion === CORPUS_REVIEWED_SCHEMA_V2) validateCorpusReview(candidate.review);
  if (candidate.schemaVersion === CORPUS_REVIEWED_SCHEMA_VERSION) {
    if (candidate.review === null) fail('contribution.review', 'expected an explicit graded or ungraded review');
    validateCorpusReview(candidate.review, 'contribution.review', { requireGradeStatus: true });
  }
  if (typeof candidate.createdAt !== 'string'
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(candidate.createdAt)
      || !Number.isFinite(Date.parse(candidate.createdAt))) {
    fail('contribution.createdAt', 'expected an ISO UTC timestamp');
  }

  exactKeys(candidate.timingMs, EXACT_KEYS.timingMs, 'contribution.timingMs');
  for (const key of EXACT_KEYS.timingMs) {
    finiteNonNegative(candidate.timingMs[key], 'contribution.timingMs.' + key);
  }

  exactKeys(candidate.tokens, EXACT_KEYS.tokens, 'contribution.tokens');
  for (const key of EXACT_KEYS.tokens) {
    finiteNonNegative(candidate.tokens[key], 'contribution.tokens.' + key, { integer: true });
  }
  finiteNonNegative(candidate.costUSD, 'contribution.costUSD', { nullable: true });

  exactKeys(candidate.staticMetrics, EXACT_KEYS.staticMetrics, 'contribution.staticMetrics');
  enumValue(candidate.staticMetrics.lint, ['passed', 'failed', 'not-run'], 'contribution.staticMetrics.lint');
  finiteNonNegative(candidate.staticMetrics.errorCount, 'contribution.staticMetrics.errorCount', {
    integer: true,
    nullable: true,
  });
  for (const key of ['linesAdded', 'linesRemoved', 'linesChanged']) {
    finiteNonNegative(candidate.staticMetrics[key], 'contribution.staticMetrics.' + key, { integer: true });
  }
  enumValue(
    candidate.staticMetrics.scopeAnalysis,
    ['in-scope', 'mixed', 'out-of-scope', 'unknown'],
    'contribution.staticMetrics.scopeAnalysis',
  );

  if (candidate.memtraceMetrics !== null) {
    exactKeys(candidate.memtraceMetrics, EXACT_KEYS.memtraceMetrics, 'contribution.memtraceMetrics');
    finiteNonNegative(
      candidate.memtraceMetrics.blastRadius,
      'contribution.memtraceMetrics.blastRadius',
      { integer: true },
    );
    finiteNonNegative(
      candidate.memtraceMetrics.duplicateFunctions,
      'contribution.memtraceMetrics.duplicateFunctions',
      { integer: true },
    );
    enumValue(
      candidate.memtraceMetrics.structuralBasis,
      ['baseline-graph'],
      'contribution.memtraceMetrics.structuralBasis',
    );
  }

  enumValue(candidate.rubricOutcome, ['pass', 'partial', 'fail', 'not-applicable'], 'contribution.rubricOutcome');
  exactKeys(candidate.verification, EXACT_KEYS.verification, 'contribution.verification');
  enumValue(candidate.verification.result, ['passed', 'failed', 'not-applicable'], 'contribution.verification.result');
  enumValue(candidate.verification.failureMode, CORPUS_FAILURE_MODES, 'contribution.verification.failureMode');
  enumValue(candidate.mode, ['api', 'agentic'], 'contribution.mode');

  if (!Array.isArray(candidate.modelConfigs) || candidate.modelConfigs.length < 1) {
    fail('contribution.modelConfigs', 'expected at least one sanitized model config');
  }
  for (const [index, config] of candidate.modelConfigs.entries()) {
    const path = 'contribution.modelConfigs[' + index + ']';
    exactKeys(config, EXACT_KEYS.modelConfig, path);
    for (const key of ['provider', 'model']) {
      if (typeof config[key] !== 'string' || !config[key].trim() || config[key].length > 200) {
        fail(path + '.' + key, 'expected a non-empty short string');
      }
    }
    nullableShortString(config.effort, path + '.effort');
    enumValue(config.contextMode, ['workspace', 'clean'], path + '.contextMode');
  }

  enumValue(candidate.language, CORPUS_LANGUAGES, 'contribution.language');
  enumValue(candidate.promptCategory, CORPUS_PROMPT_CATEGORIES, 'contribution.promptCategory');
  enumValue(candidate.promptLengthBucket, CORPUS_PROMPT_LENGTH_BUCKETS, 'contribution.promptLengthBucket');
  finiteNonNegative(candidate.fileCount, 'contribution.fileCount', { integer: true });
  if (typeof candidate.verificationProvided !== 'boolean') {
    fail('contribution.verificationProvided', 'expected a boolean');
  }
  return candidate;
}

// Everyday contribution (#8587): one rolled-up row per finished Orbit run, sent
// only under its own consent (separate from benchmark consent). Same boundary
// rule as above: every key is listed, unknown keys fail closed, and every
// string field is an enum or a short pattern-checked token — there is no field
// that can carry prompt text, code, file or project names, intent, or tool
// argument values.
export const CORPUS_CONTRIBUTION_TYPE_EVERYDAY = 'everyday';
export const EVERYDAY_OUTCOMES = Object.freeze(['shipped', 'partial', 'failed']);
export const EVERYDAY_FAULTS = Object.freeze(['orbit', 'external', 'agent', 'unknown']);
export const EVERYDAY_COMPLEXITIES = Object.freeze(['low', 'medium', 'high', 'ludicrous', 'local', 'unknown']);
export const EVERYDAY_DURATION_BUCKETS = Object.freeze([
  '<1m', '1-5m', '5-15m', '15-60m', '1-4h', '4h+', 'unknown',
]);
export const EVERYDAY_SOURCES = Object.freeze(['benchmark', 'everyday', 'all']);

export const EVERYDAY_EXACT_KEYS = Object.freeze([
  'id', 'schemaVersion', 'contributionType', 'createdAt',
  'provider', 'model', 'harness', 'taskCategory', 'language', 'complexity',
  'outcome', 'fault', 'durationBucket', 'stuck', 'toolErrorCount', 'orbitVersion',
]);

const EVERYDAY_LABEL = /^[A-Za-z0-9][A-Za-z0-9._:+@/-]{0,79}$/;
const EVERYDAY_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][0-9A-Za-z.-]{1,40})?$/;

function everydayLabel(value, path) {
  if (typeof value !== 'string' || !EVERYDAY_LABEL.test(value)) fail(path, 'expected a short identifier token');
}

export function isEverydayContribution(candidate) {
  return !!candidate && typeof candidate === 'object' && Object.hasOwn(candidate, 'contributionType');
}

export function validateEverydayContribution(candidate) {
  plainObject(candidate, 'contribution');
  exactKeys(candidate, EVERYDAY_EXACT_KEYS, 'contribution');
  if (candidate.contributionType !== CORPUS_CONTRIBUTION_TYPE_EVERYDAY) {
    fail('contribution.contributionType', 'out-of-enum value');
  }
  if (candidate.schemaVersion !== 1) fail('contribution.schemaVersion', 'unsupported version');
  if (typeof candidate.id !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(candidate.id)) {
    fail('contribution.id', 'expected an opaque UUID v4');
  }
  if (typeof candidate.createdAt !== 'string'
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(candidate.createdAt)
      || !Number.isFinite(Date.parse(candidate.createdAt))) {
    fail('contribution.createdAt', 'expected an ISO UTC timestamp');
  }
  for (const key of ['provider', 'model', 'harness']) everydayLabel(candidate[key], 'contribution.' + key);
  enumValue(candidate.taskCategory, CORPUS_PROMPT_CATEGORIES, 'contribution.taskCategory');
  enumValue(candidate.language, CORPUS_LANGUAGES, 'contribution.language');
  enumValue(candidate.complexity, EVERYDAY_COMPLEXITIES, 'contribution.complexity');
  enumValue(candidate.outcome, EVERYDAY_OUTCOMES, 'contribution.outcome');
  if (candidate.fault !== null) enumValue(candidate.fault, EVERYDAY_FAULTS, 'contribution.fault');
  if ((candidate.outcome === 'shipped') !== (candidate.fault === null)) {
    fail('contribution.fault', 'a shipped run has no fault and every other run has one');
  }
  enumValue(candidate.durationBucket, EVERYDAY_DURATION_BUCKETS, 'contribution.durationBucket');
  if (typeof candidate.stuck !== 'boolean') fail('contribution.stuck', 'expected a boolean');
  finiteNonNegative(candidate.toolErrorCount, 'contribution.toolErrorCount', { integer: true });
  if (typeof candidate.orbitVersion !== 'string' || !EVERYDAY_VERSION.test(candidate.orbitVersion)) {
    fail('contribution.orbitVersion', 'expected a version string');
  }
  return candidate;
}

/** Validate a contribution of either type. Used by the outbox, which holds both. */
export function validateAnyCorpusContribution(candidate) {
  return isEverydayContribution(candidate)
    ? validateEverydayContribution(candidate)
    : validateCorpusContribution(candidate);
}
