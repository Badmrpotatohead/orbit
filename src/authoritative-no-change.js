// One strict, shared decision for successful no-change runs.
//
// ALREADY_DONE is not inferred from prose or from an empty commit. It requires a
// clean process result, a structural isolated-worktree outcome, an empty
// meaningful patch, and an explicit structured report declaration. The same
// decision object is safe to persist and reuse on read paths after the original
// result file is no longer available.

export const AUTHORITATIVE_NO_CHANGE_HEADLINE = 'Already done — no change';
export const AUTHORITATIVE_NO_CHANGE_VERSION = 1;

export const ALLOWED_ALREADY_DONE_INTEGRATION_MODES = new Set([
  'no-new-commits',
  'commits-already-reachable',
  'ignored-log-only',
  'explicit-none',
]);

export const EXPLICIT_NONE_NO_CHANGE_MODE = 'explicit-none';
export const EXPLICIT_NONE_MISCLASSIFICATION_ERROR = 'no exact verified run commit attributed';
export const EXPLICIT_NONE_MISCLASSIFICATION_FAILURE = 'isolated-run-integration-failed';

const BLOCKING_TERMINAL_STATES = new Set([
  'AUTH_FAILED',
  'CANCELLED',
  'CANCELED',
  'FINALIZING_BLOCKED',
  'INTEGRATION_CONFLICT',
  'WORKTREE_INTEGRATION_ERROR',
  'WORKTREE_INTEGRATION_VERIFICATION_FAILED',
  'COMMIT_PATCH_CONTAMINATED',
  'BLOCKED_OVERLAP',
  'LOCK_VIOLATION',
  'FAILED_RETRIED',
]);

const FAILURE_TEXT = /\b(?:auth(?:entication)?\s+fail|cancel(?:led|ed)?|conflict|lock\s+violation|verification\s+(?:fail|did not pass)|tests?\s+failed|dirty\s+(?:implementation|worktree)|killed|timed?\s*out)\b/i;
const ALREADY_PRESENT_TEXT = /\b(?:already\s+(?:exists?|existed|present|implemented|fixed|done|complete|completed|in\s+place|there)|(?:fix|feature|work|implementation|behavior|requested\s+(?:change|work|fix))\s+(?:was\s+)?already\s+(?:present|implemented|fixed|done|complete|in\s+place)|existing\s+(?:code|implementation|behavior)\s+already)\b/i;
const NO_CHANGE_NEEDED_TEXT = /\b(?:no\s+(?:code\s+|file\s+)?changes?\s+(?:was|were|is|are)?\s*(?:needed|required|necessary)|no\s+change\s+needed|nothing\s+(?:to\s+change|needed\s+changing)|no\s+modifications?\s+(?:was|were)?\s*(?:needed|required|necessary)|left\s+unchanged)\b/i;

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeStatus(value) {
  return String(value || '')
    .normalize('NFKC')
    .replace(/[✅⚠❌🚫⏭]/gu, ' ')
    .replace(/[_–—-]+/g, ' ')
    .replace(/[^a-z0-9]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function normalizedPaths(value) {
  const values = Array.isArray(value) ? value : value == null ? [] : String(value).split(/[\n,]/);
  return [...new Set(values
    .map(item => String(item || '').trim())
    .filter(Boolean)
    .filter(item => !/^(?:none|n\/a|null|pending|\(none\)|\(no files in commit\))$/i.test(item)))];
}

function parseStructuredReportText(value) {
  const text = String(value || '');
  if (!/<completion_report>[\s\S]*<\/completion_report>/i.test(text)) return null;
  const field = (name) => {
    const match = text.match(new RegExp(`^\\s*${name}\\s*:\\s*(.*)$`, 'im'));
    return match ? match[1].trim() : null;
  };
  return {
    status: field('STATUS'),
    summary: field('SUMMARY'),
    files: normalizedPaths(field('FILES')),
    commit: field('COMMIT'),
    notes: field('NOTES'),
  };
}

function structuredReport({ row = {}, result = {}, report = null } = {}) {
  const candidate = report ?? result?.completionReport ?? result?.completion_report ?? null;
  const parsed = parseObject(candidate) || parseStructuredReportText(candidate);
  const body = parsed?.report && typeof parsed.report === 'object' ? parsed.report : parsed;
  if (body && (body.status || body.STATUS || body.summary || body.SUMMARY)) {
    return {
      ...body,
      status: body.status ?? body.STATUS ?? null,
      summary: body.summary ?? body.SUMMARY ?? null,
      files: body.files ?? body.FILES ?? body.changedFiles ?? [],
      commit: body.commit ?? body.COMMIT ?? null,
      notes: body.notes ?? body.NOTES ?? null,
      verification: body.verification ?? parsed?.verification ?? null,
    };
  }
  const seen = row?.report_seen_at ?? row?.reportSeenAt;
  if (!seen) return null;
  return {
    status: row?.report_status ?? row?.reportStatus ?? null,
    summary: row?.report_summary ?? row?.reportSummary ?? null,
    files: normalizedPaths(row?.report_files ?? row?.reportFiles ?? []),
    commit: row?.reported_commit_hash ?? row?.reportedCommitHash ?? null,
  };
}

function rowMetadata(row) {
  return parseObject(row?.metadata ?? row?.meta) || {};
}

function terminalReasonFor(row, terminalReason) {
  return parseObject(terminalReason ?? row?.terminal_reason ?? row?.terminalReason) || null;
}

function preservedDecision(row, terminalReason) {
  const reason = terminalReasonFor(row, terminalReason);
  const decision = reason?.evidence?.authoritativeNoChange;
  if (String(reason?.state || '').toUpperCase() !== 'ALREADY_DONE'
      || decision?.authoritative !== true
      || Number(decision?.version) !== AUTHORITATIVE_NO_CHANGE_VERSION
      || !ALLOWED_ALREADY_DONE_INTEGRATION_MODES.has(String(decision?.integration?.mode || ''))) {
    return null;
  }
  return { reason, decision };
}

function verificationFailed(value) {
  if (value === false) return true;
  if (!value || typeof value !== 'object') return false;
  if (value.ok === false || value.passed === false || value.success === false) return true;
  if (Number(value.failed || value.failures || value.failedCount || 0) > 0) return true;
  return /^(?:fail|failed|failure|error)$/i.test(String(value.status || value.result || '').trim());
}

function dirtyImplementationPresent({ metadata, integration, result, report }) {
  const dirtyFlags = [
    metadata?.dirtyImplementationWork,
    metadata?.dirtyImplementation,
    integration?.dirtyImplementationWork,
    result?.dirtyImplementationWork,
    result?.repositoryOwnership?.dirtyImplementationWork,
  ];
  if (dirtyFlags.some(Boolean)) return true;
  const dirtyPaths = [
    metadata?.dirtyImplementationFiles,
    integration?.dirtyImplementationFiles,
    result?.dirtyImplementationFiles,
    result?.repositoryOwnership?.ownedPaths,
  ].flatMap(normalizedPaths);
  if (dirtyPaths.length) return true;
  return normalizedPaths(report?.files ?? report?.changedFiles ?? []).length > 0;
}

function processEvidence({ row, result, integration }) {
  const recorded = integration?.processExit || integration?.process || {};
  const exitCode = result?.exitCode ?? result?.exit_code ?? recorded?.exitCode ?? recorded?.exit_code ?? row?.exit_code ?? row?.exitCode;
  const signal = result?.signal ?? result?.exitSignal ?? result?.exit_signal ?? recorded?.signal ?? recorded?.exitSignal ?? row?.exit_signal ?? row?.exitSignal ?? null;
  return {
    exitCode: exitCode == null || exitCode === '' ? null : Number(exitCode),
    signal: String(signal || '').trim() || null,
    killedByMonitor: result?.killedByMonitor === true || recorded?.killedByMonitor === true,
  };
}

function explicitFailurePresent({ row, result, metadata, integration, report, terminalReason }) {
  // row.status may be the stale contradictory verdict this recovery exists to
  // replace. Only run/report status is process evidence; cancellation and hard
  // stored failure kinds are checked independently below.
  const statusValues = [result?.status, result?.finalStatus, report?.status].map(normalizeStatus);
  if (statusValues.some(status => /^(?:failed|failure|error|cancelled|canceled|auth failed)$/.test(status))) return true;
  if (row?.cancelled_by_user === 1 || row?.cancelledByUser === true || result?.cancelled === true) return true;
  const state = String(terminalReason?.state || '').trim().toUpperCase();
  if (BLOCKING_TERMINAL_STATES.has(state)) return true;
  if (integration?.conflict || integration?.lockViolation || integration?.verificationFailed) return true;
  if (metadata?.lockViolation || metadata?.authenticationFailure || metadata?.cancellation || metadata?.conflict) return true;
  const structuredFailureText = [
    result?.error,
    result?.failure,
    result?.failureReason,
    terminalReason?.evidence?.failure,
    terminalReason?.evidence?.error,
    terminalReason?.evidence?.lockViolation,
  ].filter(Boolean).join(' ');
  return FAILURE_TEXT.test(structuredFailureText);
}

function canonicalOutcome(decision, existingReason = null) {
  const terminalReason = {
    ...(existingReason && String(existingReason.state || '').toUpperCase() === 'ALREADY_DONE' ? existingReason : {}),
    state: 'ALREADY_DONE',
    headline: AUTHORITATIVE_NO_CHANGE_HEADLINE,
    retryable: false,
    evidence: {
      ...(existingReason?.evidence || {}),
      commit: null,
      alreadyDone: true,
      authoritativeNoChange: decision,
    },
  };
  return {
    authoritative: true,
    status: 'completed',
    displayStatus: 'completed',
    verdict: 'shipped',
    verdictLabel: 'No change',
    finalState: 'ALREADY_DONE',
    state: 'ALREADY_DONE',
    headline: AUTHORITATIVE_NO_CHANGE_HEADLINE,
    terminalReason,
    commit: null,
    commitVerifiedHash: null,
    retryable: false,
    decision,
  };
}

export function isAuthoritativeNoChangeOutcome(value) {
  return value?.authoritative === true
    && String(value?.finalState || value?.state || value?.terminalReason?.state || '').toUpperCase() === 'ALREADY_DONE'
    && value?.decision?.authoritative === true;
}

export function resolveAuthoritativeNoChange({
  row = {},
  result = {},
  report = null,
  integration = null,
  terminalReason = null,
} = {}) {
  const preserved = preservedDecision(row, terminalReason);
  if (preserved) return canonicalOutcome(preserved.decision, preserved.reason);

  const metadata = rowMetadata(row);
  const worktreeIntegration = integration
    || metadata?.worktreeIntegration
    || result?.worktreeIntegration
    || result?.worktree_integration
    || null;
  const mode = String(worktreeIntegration?.mode || '').trim();
  if (String(worktreeIntegration?.state || '').trim().toLowerCase() !== 'already-done') {
    return { authoritative: false, reason: 'integration-not-already-done' };
  }
  if (!ALLOWED_ALREADY_DONE_INTEGRATION_MODES.has(mode)) {
    return { authoritative: false, reason: 'integration-mode-not-allowed' };
  }
  if (!Array.isArray(worktreeIntegration?.changedPaths) || worktreeIntegration.changedPaths.length !== 0) {
    return { authoritative: false, reason: 'meaningful-diff-not-proven-empty' };
  }

  const process = processEvidence({ row, result, integration: worktreeIntegration });
  if (process.exitCode !== 0 || process.signal || process.killedByMonitor) {
    return { authoritative: false, reason: 'process-did-not-exit-cleanly', process };
  }

  const structured = structuredReport({ row, result, report });
  if (!structured) return { authoritative: false, reason: 'structured-report-missing' };
  const reportStatus = normalizeStatus(structured.status);
  const summary = String(structured.summary || '').trim();
  const explicitUnchanged = reportStatus === 'unchanged';
  const partialAlreadyPresent = /^(?:partial|partially completed)$/.test(reportStatus)
    && ALREADY_PRESENT_TEXT.test(summary)
    && NO_CHANGE_NEEDED_TEXT.test(summary);
  if (!explicitUnchanged && !partialAlreadyPresent) {
    return { authoritative: false, reason: 'structured-report-did-not-declare-no-change' };
  }

  const reason = terminalReasonFor(row, terminalReason);
  if (explicitFailurePresent({ row, result, metadata, integration: worktreeIntegration, report: structured, terminalReason: reason })) {
    return { authoritative: false, reason: 'contradictory-failure-evidence' };
  }
  if (dirtyImplementationPresent({ metadata, integration: worktreeIntegration, result, report: structured })) {
    return { authoritative: false, reason: 'dirty-or-changed-implementation-present' };
  }
  if ([result?.verification, worktreeIntegration?.verification, structured?.verification].some(verificationFailed)) {
    return { authoritative: false, reason: 'failed-verification-present' };
  }

  const diagnosticRunCommit = String(
    worktreeIntegration?.diagnosticRunCommit
      || worktreeIntegration?.runCommit
      || result?.headAfter
      || structured?.commit
      || '',
  ).trim() || null;
  const decision = {
    version: AUTHORITATIVE_NO_CHANGE_VERSION,
    authoritative: true,
    process,
    integration: {
      state: 'already-done',
      mode,
      changedPaths: [],
      diagnosticRunCommit,
      citedCommit: worktreeIntegration?.citedCommit || null,
      ignoredRunLogPaths: normalizedPaths(worktreeIntegration?.ignoredRunLogPaths),
    },
    report: {
      status: String(structured.status || '').trim(),
      summary: summary || null,
      declaration: explicitUnchanged ? 'unchanged' : 'partial-already-present',
      changedFiles: [],
      diagnosticReportedCommit: String(structured?.commit || '').trim() || null,
    },
    blockers: [],
  };
  return canonicalOutcome(decision, null);
}

export function parseRowMetadata(row) {
  return rowMetadata(row);
}

export function isExplicitDurableExpectedOutcomeNone(row, metadata = null) {
  const expected = String(row?.expected_outcome || row?.expectedOutcome || '').trim().toLowerCase();
  if (expected !== 'none') return false;
  const source = String(
    (metadata || rowMetadata(row))?.expectedOutcomeSource
    ?? (metadata || rowMetadata(row))?.expected_outcome_source
    ?? '',
  ).trim().toLowerCase();
  // Durable expected_outcome:none is not enough by itself: inferred none from a
  // missing commit must not inherit this exception. The assignment source must
  // be the explicit contract recorded at enqueue/approval.
  return source === 'explicit';
}

export function classifyExplicitNoneTerminalReport({ row = {}, report = null, result = {} } = {}) {
  const structured = structuredReport({ row, result, report });
  const seen = row?.report_seen_at ?? row?.reportSeenAt ?? structured?.status;
  if (!structured && !seen) {
    return { present: false, successful: false, verdict: null, status: null, structured: null };
  }
  const status = normalizeStatus(structured?.status || row?.report_status || row?.reportStatus);
  if (!status) {
    return { present: false, successful: false, verdict: null, status: null, structured };
  }
  if (/^(?:failed|failure|error|cancelled|canceled)$/.test(status)) {
    return { present: true, successful: false, verdict: 'failed', status, structured };
  }
  if (/^(?:partial|partially completed)$/.test(status)) {
    return { present: true, successful: false, verdict: 'partial', status, structured };
  }
  if (/^(?:unchanged|completed|shipped|already done)$/.test(status)) {
    return { present: true, successful: true, verdict: 'shipped', status, structured };
  }
  return { present: true, successful: false, verdict: 'unknown', status, structured };
}

export function decideExplicitNoneNoChange({
  row = {},
  metadata = null,
  processExit = null,
  repositoryProof = null,
  attributedCommit = null,
  report = null,
  result = {},
} = {}) {
  const meta = metadata || rowMetadata(row);
  if (!isExplicitDurableExpectedOutcomeNone(row, meta)) {
    return { apply: false, failClosed: false, reason: 'not-explicit-none' };
  }
  const attributed = String(attributedCommit || '').trim().toLowerCase();
  if (/^[0-9a-f]{7,64}$/.test(attributed)) {
    // A named run commit is real work. Do not convert it to no-change; leave
    // the existing integration path to consume the commit (#5960).
    return { apply: false, failClosed: false, reason: 'attributed-run-commit-present' };
  }
  const process = processExit && typeof processExit === 'object'
    ? {
        exitCode: processExit.exitCode == null || processExit.exitCode === '' ? null : Number(processExit.exitCode),
        signal: String(processExit.signal || '').trim() || null,
        killedByMonitor: processExit.killedByMonitor === true,
      }
    : processEvidence({ row, result, integration: {} });
  if (process.exitCode !== 0 || process.signal || process.killedByMonitor) {
    return { apply: false, failClosed: true, reason: 'process-did-not-exit-cleanly', process };
  }
  if (!repositoryProof || repositoryProof.ok !== true) {
    const proofReason = repositoryProof?.reason || 'repository-proof-unreadable';
    // A new commit on the owned run branch is real work. Leave the existing
    // exact-candidate path to integrate it; do not convert it to no-change.
    if (proofReason === 'new-run-commit-present') {
      return { apply: false, failClosed: false, reason: proofReason, repositoryProof };
    }
    return {
      apply: false,
      failClosed: true,
      reason: proofReason,
      repositoryProof: repositoryProof || null,
    };
  }
  const classified = classifyExplicitNoneTerminalReport({ row, report, result });
  if (!classified.present) {
    return { apply: false, failClosed: true, reason: 'structured-report-missing', report: classified };
  }
  if (classified.verdict === 'unknown') {
    return { apply: false, failClosed: true, reason: 'structured-report-not-terminal', report: classified };
  }
  return {
    apply: true,
    failClosed: false,
    reason: 'explicit-none-no-change',
    mode: EXPLICIT_NONE_NO_CHANGE_MODE,
    authoritativeShippedNoChange: classified.successful === true,
    process,
    report: classified,
    citedCommit: repositoryProof.citedCommit || null,
    baselineCommit: repositoryProof.baselineCommit || null,
  };
}

export function matchesExplicitNoneMisclassification({
  row = {},
  metadata = null,
  terminalReason = null,
} = {}) {
  const meta = metadata || rowMetadata(row);
  if (!isExplicitDurableExpectedOutcomeNone(row, meta)) {
    return { matched: false, reason: 'not-explicit-none' };
  }
  const existing = meta?.worktreeIntegration;
  if (String(existing?.state || '').toLowerCase() === 'already-done'
      && String(existing?.mode || '') === EXPLICIT_NONE_NO_CHANGE_MODE) {
    return { matched: false, reason: 'already-repaired', alreadyRepaired: true };
  }
  const attributed = [row?.run_commit_hash, row?.commit_verified_hash, row?.integrated_commit_hash]
    .map(value => String(value || '').trim().toLowerCase())
    .find(value => /^[0-9a-f]{7,64}$/.test(value));
  if (attributed) return { matched: false, reason: 'attributed-or-verified-run-commit-present' };
  const reason = terminalReasonFor(row, terminalReason);
  const headline = String(reason?.headline || row?.error || row?.stderr || '');
  const state = String(reason?.state || '').trim().toUpperCase();
  const failureText = `${headline}\n${row?.error || ''}\n${row?.stderr || ''}\n${reason?.evidence?.outcome || ''}`;
  const hasAttributionError = failureText.includes(EXPLICIT_NONE_MISCLASSIFICATION_ERROR);
  const hasCatchAll = failureText.includes(EXPLICIT_NONE_MISCLASSIFICATION_FAILURE)
    || state === 'WORKTREE_INTEGRATION_ERROR';
  if (!hasAttributionError || !hasCatchAll) {
    return { matched: false, reason: 'failure-chain-not-exact' };
  }
  return { matched: true, reason: 'explicit-none-misclassified' };
}
