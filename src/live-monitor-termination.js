const LIVE_MONITOR_TERMINATION_KINDS = new Set([
  'quota',
  'auth',
  'startup_failure',
  'heartbeat-lost',
  'liveness-watchdog',
  'inactivity',
  'max-runtime',
  'lease-expired',
  'session-cap-time',
  'session-cap-cost',
  'cost-ceiling',
  'no-output',
  'wait-loop-stall',
  'operator-runtime-review-stop',
  'blocked_deterministic',
]);

const TERMINAL_STATUSES = new Set([
  'completed',
  'failed',
  'partial',
  'cancelled',
  'superseded',
  'launch_failed',
]);

const BROKER_GRANT_REFUSAL_REASONS = new Set([
  'termination-grant-missing',
  'termination-grant-mismatched',
  // Compatibility with evidence recorded before Prompt #6992.
  'termination-grant-missing-or-mismatched',
]);

function positiveInteger(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function exactText(value) {
  return String(value || '').trim();
}

function rowAttemptId(row) {
  return exactText(row?.launch_attempt_id ?? row?.launchAttemptId);
}

function entryAttemptId(entry) {
  return exactText(entry?.launchAttemptId ?? entry?.launch_attempt_id);
}

function rowOwnerPid(row) {
  return positiveInteger(row?.owner_pid ?? row?.ownerPid);
}

function rowOwnerSession(row) {
  return exactText(row?.owner_session_id ?? row?.ownerSessionId);
}

function requestMatchesIdentity(request, {
  row,
  entry,
  activeEntry,
  sessionId,
  launchAttemptId,
  pid,
} = {}) {
  if (!request || !row || !entry || activeEntry !== entry) return false;
  const exactSession = exactText(sessionId);
  const exactAttempt = exactText(launchAttemptId);
  const exactPid = positiveInteger(pid);
  return positiveInteger(row.id) === request.queueRowId
    && positiveInteger(entry.queueRowId) === request.queueRowId
    && exactText(row.project) === request.project
    && exactText(entry.slug) === request.project
    && exactSession === request.sessionId
    && exactText(entry.sessionId) === request.sessionId
    && exactAttempt === request.launchAttemptId
    && rowAttemptId(row) === request.launchAttemptId
    && entryAttemptId(entry) === request.launchAttemptId
    && exactPid === request.originalPid;
}

/**
 * The broker is the normal signal transport, but its volatile grant cache is
 * not the final authority for a watchdog-dead run. Permit one direct-signal
 * retry only when the watchdog persisted its complete quiet-source proof and
 * the primary failure is specifically a broker grant refusal. The caller must
 * still invoke the durable ownership authority again before sending a signal.
 */
export function planLivenessWatchdogDurableReproof({
  request,
  terminationResult,
} = {}) {
  if (request?.kind !== 'liveness-watchdog') {
    return { action: 'refuse', reason: 'not-liveness-watchdog' };
  }
  const evidence = request.event?.evidence;
  const quietSources = Array.isArray(evidence?.quietSignalSources)
    ? new Set(evidence.quietSignalSources.map(exactText))
    : new Set();
  const requiredSources = ['pty-output', 'worktree-write', 'child-process-spawn'];
  const completeQuietProof = evidence?.allActivitySignalsQuiet === true
    && evidence?.worktreeObservationComplete === true
    && Number(evidence?.activeSignalCount) === 0
    && Number(evidence?.livenessAgeMinutes) >= Number(evidence?.livenessWindowMinutes)
    && Number(evidence?.livenessWindowMinutes) > 0
    && requiredSources.every(source => quietSources.has(source));
  if (!completeQuietProof) {
    return { action: 'refuse', reason: 'watchdog-quiet-proof-incomplete' };
  }
  const attempts = Array.isArray(terminationResult?.evidence?.signalAttempts)
    ? terminationResult.evidence.signalAttempts
    : [];
  const brokerRefusals = attempts
    .map(attempt => attempt?.brokerEvidence?.reason)
    .filter(reason => BROKER_GRANT_REFUSAL_REASONS.has(reason));
  if (terminationResult?.ok === true || brokerRefusals.length === 0) {
    return { action: 'refuse', reason: 'broker-grant-refusal-not-proven' };
  }
  return {
    action: 'durable-reproof',
    reason: 'watchdog-dead-broker-grant-refused',
    brokerRefusals,
  };
}

export function planLiveMonitorTermination({
  row,
  entry,
  activeEntry,
  sessionId,
  launchAttemptId,
  kind,
  reason,
  provider = null,
  quotaText = '',
  event = null,
  requestedAt = null,
} = {}) {
  const existing = entry?._liveMonitorTermination || null;
  if (existing) {
    if (requestMatchesIdentity(existing, {
      row,
      entry,
      activeEntry,
      sessionId,
      launchAttemptId,
      pid: existing.originalPid,
    })) {
      return { action: 'duplicate', request: existing };
    }
    return { action: 'refuse', reason: 'conflicting-termination-request' };
  }

  const normalizedKind = exactText(kind).toLowerCase();
  const normalizedReason = exactText(reason);
  const exactSession = exactText(sessionId);
  const exactAttempt = exactText(launchAttemptId);
  const entryPid = positiveInteger(entry?.pid);
  if (!LIVE_MONITOR_TERMINATION_KINDS.has(normalizedKind)) {
    return { action: 'refuse', reason: 'unknown-monitor-kind' };
  }
  if (!normalizedReason) return { action: 'refuse', reason: 'missing-reason' };
  if (!row || !entry || activeEntry !== entry) {
    return { action: 'refuse', reason: 'active-entry-mismatch' };
  }
  if (String(row.status || '').toLowerCase() !== 'running') {
    return { action: 'refuse', reason: 'row-not-running' };
  }
  if (entry.exitCode !== null) return { action: 'refuse', reason: 'exit-already-observed' };
  if (!positiveInteger(row.id) || positiveInteger(entry.queueRowId) !== positiveInteger(row.id)) {
    return { action: 'refuse', reason: 'queue-row-mismatch' };
  }
  if (!exactText(row.project) || exactText(row.project) !== exactText(entry.slug)) {
    return { action: 'refuse', reason: 'project-mismatch' };
  }
  if (!exactSession || exactText(entry.sessionId) !== exactSession) {
    return { action: 'refuse', reason: 'session-mismatch' };
  }
  if (!exactAttempt || rowAttemptId(row) !== exactAttempt || entryAttemptId(entry) !== exactAttempt) {
    return { action: 'refuse', reason: 'launch-attempt-mismatch' };
  }
  if (!entryPid || rowOwnerPid(row) !== entryPid || rowOwnerSession(row) !== exactSession) {
    return { action: 'refuse', reason: 'durable-owner-mismatch' };
  }

  return {
    action: 'terminate',
    request: {
      version: 1,
      kind: normalizedKind,
      reason: normalizedReason,
      project: exactText(row.project),
      queueRowId: positiveInteger(row.id),
      sessionId: exactSession,
      launchAttemptId: exactAttempt,
      originalPid: entryPid,
      provider: exactText(provider) || null,
      quotaText: String(quotaText || ''),
      event: event && typeof event === 'object' ? { ...event } : null,
      requestedAt: requestedAt || new Date().toISOString(),
      killAttempted: false,
      killSent: false,
      exitObserved: false,
      postSettlementDone: false,
    },
  };
}

export function revalidateLiveMonitorTermination({
  request,
  row,
  entry,
  activeEntry,
  sessionId,
  launchAttemptId,
} = {}) {
  if (!requestMatchesIdentity(request, {
    row,
    entry,
    activeEntry,
    sessionId,
    launchAttemptId,
    pid: entry?.pid,
  })) {
    return { ok: false, reason: 'identity-mismatch' };
  }
  if (entry?._liveMonitorTermination !== request) {
    return { ok: false, reason: 'request-not-latched' };
  }
  if (entry.exitCode !== null) return { ok: false, reason: 'exit-already-observed' };
  if (String(row.status || '').toLowerCase() !== 'running') {
    return { ok: false, reason: 'row-not-running' };
  }
  if (rowOwnerPid(row) !== request.originalPid || rowOwnerSession(row) !== request.sessionId) {
    return { ok: false, reason: 'durable-owner-mismatch' };
  }
  return { ok: true, request };
}

export async function executeLatchedLiveMonitorTermination({
  entry,
  request,
  revalidate,
  terminate,
} = {}) {
  if (!entry || !request || entry._liveMonitorTermination !== request) {
    return { ok: false, reason: 'request-not-latched' };
  }
  const exact = typeof revalidate === 'function' ? revalidate() : { ok: false, reason: 'missing-revalidation' };
  if (!exact?.ok) return { ok: false, reason: exact?.reason || 'revalidation-failed' };
  if (request.killAttempted) return { ok: true, duplicate: true, request };
  request.killAttempted = true;
  try {
    const accepted = await terminate(request.originalPid);
    if (accepted !== true && request.exitObserved !== true) {
      request.killAttempted = false;
      if (entry._liveMonitorTermination === request) delete entry._liveMonitorTermination;
      return { ok: false, reason: 'kill-not-accepted', request };
    }
    request.killSent = true;
    return { ok: true, duplicate: false, request };
  } catch (error) {
    if (request.exitObserved === true) {
      request.killSent = true;
      request.killError = error?.message || String(error);
      return {
        ok: true,
        duplicate: false,
        acceptedByObservedExit: true,
        request,
      };
    }
    request.killAttempted = false;
    request.killError = error?.message || String(error);
    if (entry._liveMonitorTermination === request) delete entry._liveMonitorTermination;
    return { ok: false, reason: 'kill-failed', error: request.killError, request };
  }
}

export function matchLiveMonitorTerminationAtExit({
  row,
  entry,
  activeEntry,
  sessionId,
  launchAttemptId,
  exitedPid,
} = {}) {
  const request = entry?._liveMonitorTermination || null;
  if (!requestMatchesIdentity(request, {
    row,
    entry,
    activeEntry,
    sessionId,
    launchAttemptId,
    pid: exitedPid,
  })) {
    return { ok: false, reason: 'identity-mismatch', request };
  }
  if (entry?._liveMonitorTermination !== request) {
    return { ok: false, reason: 'request-not-latched', request };
  }
  return { ok: true, request };
}

export function resolveLiveMonitorExitForCoordinator({
  rawExitCode,
  rawSignal,
  request,
  row,
} = {}) {
  if (!request) {
    return {
      exitCode: rawExitCode,
      signal: rawSignal,
      forcedFailure: false,
      completedEvidenceWon: false,
    };
  }
  // Stage C2 — completion authority inverts to durable evidence. A VERIFIED
  // PROMPT-OWNED COMMIT is what proves the run delivered; report_status is one
  // corroborating source and it is not always present (a run settled on commit
  // evidence never had a report at all) nor always faithful (queue.js overwrites
  // it to "Partial" whenever remote containment is unproven). Keying the "the
  // run completed despite the monitor kill" decision on it discarded delivered
  // work over a field that describes publication, not delivery.
  const reportStatus = exactText(row?.report_status ?? row?.reportStatus).toLowerCase();
  const verifiedCommit = exactText(row?.commit_verified_hash ?? row?.commitVerifiedHash);
  const completedEvidenceWon = /^[a-f0-9]{7,64}$/i.test(verifiedCommit)
    && reportStatus !== 'partial'
    && reportStatus !== 'failed';
  if (completedEvidenceWon) {
    return {
      exitCode: 0,
      signal: null,
      forcedFailure: false,
      completedEvidenceWon: true,
    };
  }
  if (rawSignal || Number(rawExitCode) !== 0) {
    return {
      exitCode: rawExitCode,
      signal: rawSignal,
      forcedFailure: false,
      completedEvidenceWon: false,
    };
  }
  return {
    exitCode: 124,
    signal: null,
    forcedFailure: true,
    completedEvidenceWon: false,
  };
}

export function planLiveMonitorPostSettlement({ row, request } = {}) {
  if (!row || !request) return { action: 'wait', reason: 'missing-state' };
  if (request.postSettlementDone) return { action: 'duplicate', request };
  if (positiveInteger(row.id) !== request.queueRowId
      || exactText(row.project) !== request.project) {
    return { action: 'refuse', reason: 'row-identity-mismatch' };
  }
  const currentAttempt = rowAttemptId(row);
  if (currentAttempt && currentAttempt !== request.launchAttemptId) {
    return { action: 'refuse', reason: 'launch-attempt-mismatch' };
  }
  const status = String(row.status || '').trim().toLowerCase();
  if (!TERMINAL_STATUSES.has(status)) {
    return { action: 'wait', reason: 'canonical-settlement-pending' };
  }
  return {
    action: 'settle',
    request,
    status,
    surfaceRecoveredWork: status === 'failed',
    quotaFallback: status === 'failed' && ['quota', 'auth', 'startup_failure'].includes(request.kind),
    dropOrphanedAutostash: status === 'failed',
    broadcastMonitorEvent: true,
  };
}
