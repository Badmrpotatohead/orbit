// #8585 — Agent Scorecard: who is at fault when a run ends without shipping.
//
// An Orbit failure must never be blamed on the agent. Every unshipped run gets
// exactly one fault:
//   orbit    — Orbit's own machinery failed (worktree, verdict pipeline, push,
//              merge, crash, restart, a timeout in Orbit code)
//   external — the provider failed (outage, rate limit, auth to the provider)
//   agent    — the agent's work was wrong or incomplete, or it gave up
//   unknown  — the evidence does not say
//
// The fault is read from the failure reasons Orbit already records — the
// terminal state (src/terminal-reason.js), the failure class / failure reason
// written into the run's metadata or terminal reason, and the corpus failure
// modes (src/benchmark-corpus-schema.js) — through ONE table below. Nothing
// here reads prose or guesses from log text.
//
// A table value of null means "this reason says nothing about fault" (success
// states and generic containers such as FAILED). Resolution:
//   - a shipped run has no fault;
//   - an unshipped run with no attributing reason is 'unknown';
//   - otherwise the most protective reason wins: orbit > external > unknown >
//     agent. 'agent' is chosen only when every attributing reason says agent,
//     so one Orbit-side or unexplained reason is enough to keep the agent clear.

export const RUN_FAULTS = Object.freeze(['orbit', 'external', 'agent', 'unknown']);

const FAULT_PRECEDENCE = Object.freeze(['orbit', 'external', 'unknown', 'agent']);

export const RUN_FAULT_TABLE = Object.freeze({
  // src/terminal-reason.js TERMINAL_STATES — terminal_reason.state
  terminalState: Object.freeze({
    FINALIZING: 'unknown',
    FINALIZING_BLOCKED: 'orbit',
    EVIDENCE_INCOMPLETE: 'unknown',
    EVIDENCE_CONFLICT: 'unknown',
    SHIPPED: null,
    VERIFICATION_FAILED: 'agent',
    VERIFICATION_UNREPORTED: 'unknown',
    WAITING_ON_YOU: 'unknown',
    WORK_NOT_COMMITTED: 'agent',
    COMPLETED_UNVERIFIED: null,
    DEPLOY_IN_PROGRESS: 'unknown',
    DEPLOYED: null,
    COMMITTED_LOCAL_UNPUSHED: 'orbit',
    INTEGRATED_NOT_PUBLISHED: 'orbit',
    ACCEPTANCE_EVIDENCE_MISSING: 'unknown',
    PUBLICATION_EVIDENCE_UNAVAILABLE: 'unknown',
    ACCEPTANCE_TESTS_FAILED: 'agent',
    PARTIAL_IMPLEMENTATION: 'agent',
    PUBLICATION_CONFLICT: 'orbit',
    COMMITTED_NOT_PUSHED: 'orbit',
    COMMITTED_NO_UPSTREAM: 'orbit',
    REMOTE_STATUS_UNKNOWN: 'unknown',
    LOCAL_ONLY_COMPLETE: null,
    NEEDS_REBUILD: 'agent',
    COMMITTED_NEEDS_REPAIR: 'agent',
    FAILED: null,
    AUDIT_NO_COMMIT: null,
    AUTH_FAILED: 'external',
    NEVER_RAN: 'orbit',
    ALREADY_DONE: null,
    CANCELLED: 'unknown',
    STOPPED_BY_OPERATOR: 'unknown',
    ATTRIBUTION_NONE: 'unknown',
    ATTRIBUTION_AMBIGUOUS: 'orbit',
    ATTRIBUTION_CONFLICT: 'orbit',
    SAFE_UNRELATED_DIRTY: null,
    MERGED_COMPATIBLE_OVERLAP: null,
    BLOCKED_OVERLAP: 'orbit',
    SNAPSHOT_MISSING: 'orbit',
    SNAPSHOT_CORRUPT: 'orbit',
    CONCURRENT_CHANGE_UNATTRIBUTED: 'orbit',
    COMMIT_PATCH_CONTAMINATED: 'unknown',
    COMPLETED_NEEDS_SAFE_COMMIT: 'unknown',
    COMMIT_HELD: 'orbit',
    REPORTED_COMMIT_NOT_FOUND: 'unknown',
  }),
  // failureClass / failureReason codes — metadata.failureClass,
  // metadata.failureReason, metadata.providerFailure.failureClass,
  // terminal_reason.failureClass and terminal_reason.evidence.providerFailure,
  // plus the agentic benchmark classes (AGENTIC_FAILURE_CLASSES).
  failureReason: Object.freeze({
    auth: 'external',
    auth_missing: 'external',
    quota: 'external',
    rate_limit: 'external',
    provider_outage: 'external',
    broker_reconciliation: 'orbit',
    pre_registration_failure: 'orbit',
    runner_infrastructure: 'orbit',
    hard_provisioning_failure: 'orbit',
    stage_timeout: 'orbit',
    startup_failure: 'orbit',
    failed_setup: 'orbit',
    LAUNCH_NOT_ACCEPTED: 'orbit',
    'orphaned-by-server-crash': 'orbit',
    // A linked run changed its dependency manifest; whether the task needed
    // that is not recorded, so it attributes to no one.
    ENVIRONMENT: 'unknown',
    killed: 'unknown',
    nonzero_exit: 'unknown',
    timeout: 'unknown',
    runner_missing: 'unknown',
    unknown: 'unknown',
    tool_loop_exhaustion: 'agent',
  }),
  // src/benchmark-corpus-schema.js CORPUS_FAILURE_MODES
  corpusFailureMode: Object.freeze({
    clean_completion: null,
    clean_completion_no_verify: null,
    verification_failed: 'agent',
    api_error: 'external',
    hard_crash: 'unknown',
    stalled_timeout: 'unknown',
    abandoned: 'unknown',
    'not-applicable': null,
  }),
});

// Queue statuses and verdicts that mean the run shipped. Everything else that
// is terminal is unshipped and gets a fault.
const SHIPPED_VERDICTS = new Set(['shipped']);
const SHIPPED_STATUSES = new Set(['completed']);
const PARTIAL_OUTCOMES = new Set([
  'partial', 'integrated_not_published', 'evidence_incomplete', 'finalizing_blocked',
]);
export const TERMINAL_RUN_STATUSES = Object.freeze([
  'completed', 'failed', 'partial', 'cancelled', 'superseded', 'evidence_incomplete',
  'evidence_conflict', 'integrated_not_published', 'launch_failed', 'finalizing_blocked',
  'cleared_error',
]);
const TERMINAL_STATUS_SET = new Set(TERMINAL_RUN_STATUSES);

function parseJson(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function lookup(section, code) {
  const key = String(code ?? '').trim();
  if (!key) return undefined;
  const table = RUN_FAULT_TABLE[section];
  if (Object.prototype.hasOwnProperty.call(table, key)) return { code: key, fault: table[key] };
  const upper = key.toUpperCase();
  if (section === 'terminalState' && Object.prototype.hasOwnProperty.call(table, upper)) return { code: upper, fault: table[upper] };
  // A recorded code that is not in the table is unexplained, never 'agent'.
  return { code: key, fault: 'unknown' };
}

/**
 * The run outcome for a queue row: 'shipped' | 'partial' | 'failed', or null
 * while the run has not ended.
 */
export function runOutcome(row = {}) {
  const verdict = String(row?.verdict || '').trim().toLowerCase();
  const status = String(row?.status || '').trim().toLowerCase();
  if (SHIPPED_VERDICTS.has(verdict)) return 'shipped';
  if (!verdict && SHIPPED_STATUSES.has(status)) return 'shipped';
  if (verdict && PARTIAL_OUTCOMES.has(verdict)) return 'partial';
  if (verdict) return 'failed';
  if (!TERMINAL_STATUS_SET.has(status)) return null;
  if (PARTIAL_OUTCOMES.has(status)) return 'partial';
  return 'failed';
}

/** Every recorded failure reason on a queue row, with where it came from. */
export function collectRunFailureReasons(row = {}) {
  const reasons = [];
  const terminal = parseJson(row?.terminal_reason ?? row?.terminalReason);
  const metadata = parseJson(row?.metadata) || {};
  const push = (section, code) => {
    const hit = lookup(section, code);
    if (hit) reasons.push({ section, ...hit });
  };
  if (terminal) {
    push('terminalState', terminal.state);
    push('failureReason', terminal.failureClass);
    push('failureReason', terminal.evidence?.providerFailure?.failureClass);
    push('corpusFailureMode', terminal.failureMode);
  }
  push('failureReason', metadata.failureClass);
  push('failureReason', metadata.failureReason);
  push('failureReason', metadata.providerFailure?.failureClass);
  push('corpusFailureMode', metadata.failureMode ?? metadata.failure_mode);
  push('corpusFailureMode', row?.failureMode ?? row?.failure_mode);
  return reasons;
}

/**
 * Resolve the fault for one run. Returns { outcome, fault, reason } where
 * fault is null for a shipped or still-running run, and reason names the
 * recorded code that decided it ('none' when nothing attributing was recorded).
 */
export function classifyRunFault(row = {}) {
  const outcome = runOutcome(row);
  if (outcome === null || outcome === 'shipped') return { outcome, fault: null, reason: null };
  const attributing = collectRunFailureReasons(row).filter((entry) => entry.fault !== null);
  if (!attributing.length) return { outcome, fault: 'unknown', reason: 'none' };
  for (const fault of FAULT_PRECEDENCE) {
    const decided = attributing.find((entry) => entry.fault === fault);
    if (decided) return { outcome, fault, reason: `${decided.section}:${decided.code}` };
  }
  return { outcome, fault: 'unknown', reason: 'none' };
}
