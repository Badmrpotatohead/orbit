function positivePid(value) {
  const pid = Number(value);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

export function planPtyReportDetectorIdentity({
  queueRowId,
  sessionId,
  row,
  entry,
  activeEntry,
  wrappedChild,
  cleanupStarted = false,
  ptyClosed = false,
} = {}) {
  if (!queueRowId || !sessionId || !wrappedChild) {
    return { ok: false, reason: 'pty-owner-not-registered', retryable: true };
  }
  if (cleanupStarted || ptyClosed) {
    return { ok: false, reason: 'pty-closing' };
  }
  if (!entry || activeEntry !== entry) {
    return { ok: false, reason: 'active-entry-missing', retryable: !activeEntry };
  }
  // q11079: a row read that loses a race with a concurrent write is TRANSIENT.
  // Without `retryable` the caller's verification chain returned without
  // re-arming, abandoning an already-latched completion report forever — the
  // row read `running` for 36 minutes with its work fully integrated and
  // settled only when the agent process happened to exit.
  if (!row) return { ok: false, reason: 'queue-row-missing', retryable: true };
  const child = entry._child || null;
  const ownerPid = positivePid(row.owner_pid);
  const entryPid = positivePid(entry.pid);
  const childPid = positivePid(child?.pid);
  const launchAttemptId = String(row.launch_attempt_id || '');
  if (
    entry.exitCode !== null
    || entry._tombstoned === true
    || entry._ptyMode !== true
    || child !== wrappedChild
    || child?._ptyMode !== true
    || Number(row.id) !== Number(queueRowId)
    || Number(entry.queueRowId) !== Number(queueRowId)
    || String(entry.slug || '') !== String(row.project || '')
    || String(entry.sessionId || '') !== String(sessionId)
    || String(row.owner_session_id || '') !== String(sessionId)
    || !launchAttemptId
    || String(entry.launchAttemptId || '') !== launchAttemptId
    || ownerPid == null
    || ownerPid !== entryPid
    || ownerPid !== childPid
  ) {
    return { ok: false, reason: 'pty-owner-identity-mismatch' };
  }
  if (
    String(row.status || '').toLowerCase() !== 'running'
    || row.verdict
    || Number(row.cancelled_by_user || 0) !== 0
    || entry._operatorCancellationRequest
    || entry._liveMonitorTermination
    || entry._provenDeadAwaitingInput
  ) {
    return { ok: false, reason: 'terminal-owner-precedence' };
  }
  return {
    ok: true,
    row,
    entry,
    child,
    request: Object.freeze({
      queueRowId: Number(queueRowId),
      project: String(row.project),
      ownerPid,
      ownerSessionId: String(sessionId),
      launchAttemptId,
    }),
  };
}

export function samePtyReportDetectorIdentity(left, right) {
  return (
    left?.ok === true
    && right?.ok === true
    && left.entry === right.entry
    && left.child === right.child
    && left.request.queueRowId === right.request.queueRowId
    && left.request.project === right.request.project
    && left.request.ownerPid === right.request.ownerPid
    && left.request.ownerSessionId === right.request.ownerSessionId
    && left.request.launchAttemptId === right.request.launchAttemptId
  );
}

export function planPtyReportDetectorEvidence({
  normalizedStatus,
  reportedCommitKind,
  commitlessExpected = false,
} = {}) {
  const status = String(normalizedStatus || '').trim().toLowerCase();
  const commitKind = String(reportedCommitKind || '').trim().toLowerCase();
  if (status === 'partial' || status === 'failed') {
    return { action: 'persist', evidenceKind: status, requiresCommitVerification: false };
  }
  if (commitKind === 'none' && commitlessExpected === true) {
    return { action: 'persist', evidenceKind: 'commitless', requiresCommitVerification: false };
  }
  if (commitKind === 'hash') {
    return { action: 'verify-commit', evidenceKind: 'owned-commit', requiresCommitVerification: true };
  }
  return { action: 'park', reason: `successful-report-${commitKind || 'missing'}-commit` };
}
