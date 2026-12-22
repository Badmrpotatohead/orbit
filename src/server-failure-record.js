import { redactFeedbackText } from './feedback-report.js';
import { deriveStartupFailureIdentity } from './startup-failure-diagnostics.js';

const FAILURE_OUTPUT_MAX_CHARS = 16_384;

function boundedFailureText(value) {
  return redactFeedbackText(String(value ?? '')).trim().slice(-FAILURE_OUTPUT_MAX_CHARS);
}

export function classifyServerFailure({ code = null, signal = null, output = '', reason = '' } = {}) {
  const evidence = `${reason}\n${output}`;
  if (/out of memory|heap limit|allocation failed|javascript heap|oom\b/i.test(evidence)
      || Number(code) === 3_221_226_356) {
    return 'Out of memory';
  }
  if (signal) return `Terminated by ${signal}`;
  if (code !== null && code !== undefined) return `Exited with code ${code}`;
  if (/spawn/i.test(reason)) return 'Server process could not start';
  return 'Server process stopped unexpectedly';
}

export function createServerFailureRecord({
  generation = null,
  code = null,
  signal = null,
  output = '',
  reason = '',
  diedAt = new Date().toISOString(),
  supervisorFailure = null,
} = {}) {
  const identity = deriveStartupFailureIdentity({ reason, output });
  const safeReason = boundedFailureText(reason);
  const safeOutput = boundedFailureText(output);
  return {
    version: 3,
    generation: typeof generation === 'string' && generation.trim() ? generation.trim() : null,
    diedAt,
    cause: classifyServerFailure({ code, signal, output, reason }),
    reason: safeReason || 'The Orbit server process stopped unexpectedly.',
    code,
    signal,
    output: safeOutput || null,
    supervisorFailure: supervisorFailure ? boundedFailureText(supervisorFailure) : null,
    errorClass: identity.errorClass,
    offendingModule: identity.offendingModule,
    importer: identity.importer,
  };
}

export function sanitizeServerFailureRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const identity = deriveStartupFailureIdentity(record);
  return {
    version: 3,
    generation: typeof record.generation === 'string' && record.generation.trim()
      ? record.generation.trim()
      : null,
    diedAt: typeof record.diedAt === 'string' ? record.diedAt : null,
    cause: boundedFailureText(record.cause) || 'Server process stopped unexpectedly',
    reason: boundedFailureText(record.reason) || null,
    code: record.code ?? null,
    signal: record.signal ?? null,
    output: boundedFailureText(record.output) || null,
    supervisorFailure: boundedFailureText(record.supervisorFailure) || null,
    errorClass: boundedFailureText(record.errorClass) || identity.errorClass,
    offendingModule: boundedFailureText(record.offendingModule) || identity.offendingModule,
    importer: boundedFailureText(record.importer) || identity.importer,
  };
}

export function mergeServerFailureRecord(record, patch = {}) {
  return sanitizeServerFailureRecord({ ...(record || {}), ...patch });
}

/**
 * Persisted failures are diagnostics, not timeless truth. Only an exit record
 * written by the active supervisor generation may be shown as the cause of a
 * current outage; a live process or TCP listener always wins over old disk
 * evidence.
 */
export function scopeServerFailureDetails({
  record = null,
  generation = null,
  liveness = {},
  startupError = null,
  state = 'unknown',
  supervisor = {},
} = {}) {
  const currentExitRecord = Boolean(record && record.generation === generation);
  if (liveness.processAlive || liveness.listenerReachable) {
    return {
      state,
      liveness,
      supervisor,
      currentExitRecord: false,
      historicalFailureSuppressed: Boolean(record),
    };
  }
  return {
    ...(currentExitRecord ? record : {}),
    startupError: currentExitRecord ? (startupError || null) : null,
    state,
    liveness,
    supervisor,
    currentExitRecord,
    historicalFailureSuppressed: Boolean(record && !currentExitRecord),
  };
}

export const SERVER_FAILURE_OUTPUT_MAX_CHARS = FAILURE_OUTPUT_MAX_CHARS;
