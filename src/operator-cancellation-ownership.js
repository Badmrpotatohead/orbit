function text(value) {
  return String(value ?? '').trim();
}

function number(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function launchAttemptMatches(row, entry, expectedLaunchAttemptId = null) {
  const rowAttempt = text(row?.launch_attempt_id);
  const entryAttempt = text(entry?.launchAttemptId);
  const expectedAttempt = text(expectedLaunchAttemptId);
  if (!rowAttempt || !entryAttempt || entryAttempt !== rowAttempt) return false;
  if (expectedAttempt && entryAttempt !== expectedAttempt) return false;
  return true;
}

export function planLiveOperatorCancellation({
  row,
  entry,
  activeEntry,
  sessionId,
  kind,
  message,
  archiveRowOnExit = false,
} = {}) {
  const rowId = number(row?.id);
  const entryRowId = number(entry?.queueRowId);
  const originalPid = number(entry?.pid);
  const ownerSessionId = text(row?.owner_session_id);
  const expectedSessionId = text(sessionId);
  if (!rowId || rowId !== entryRowId || !expectedSessionId) {
    return { ok: false, reason: 'row-or-session-mismatch' };
  }
  if (activeEntry !== entry || text(entry?.sessionId) !== expectedSessionId) {
    return { ok: false, reason: 'active-entry-mismatch' };
  }
  if (text(row?.project) !== text(entry?.slug)) {
    return { ok: false, reason: 'project-mismatch' };
  }
  if (ownerSessionId && ownerSessionId !== expectedSessionId) {
    return { ok: false, reason: 'owner-session-mismatch' };
  }
  if (!launchAttemptMatches(row, entry)) {
    return { ok: false, reason: 'launch-attempt-mismatch' };
  }
  if (entry?.exitCode !== null || !originalPid || originalPid <= 0) {
    return { ok: false, reason: 'process-not-live' };
  }

  const existing = entry?._operatorCancellationRequest;
  if (existing) {
    const same = number(existing.queueRowId) === rowId
      && text(existing.sessionId) === expectedSessionId
      && text(existing.launchAttemptId) === text(entry.launchAttemptId)
      && number(existing.originalPid) === originalPid;
    return same
      ? { ok: true, duplicate: true, request: existing }
      : { ok: false, reason: 'different-cancellation-request' };
  }

  return {
    ok: true,
    duplicate: false,
    request: {
      kind: text(kind) || 'cancel',
      message: text(message) || 'Cancelled by user.',
      queueRowId: rowId,
      project: text(row.project),
      sessionId: expectedSessionId,
      launchAttemptId: text(entry.launchAttemptId),
      originalPid,
      killRequested: true,
      archiveRowOnExit: archiveRowOnExit === true,
    },
  };
}

export function matchOperatorCancellationSettlement({
  row,
  entry,
  activeEntry,
  sessionId,
  launchAttemptId = null,
  exitedPid = null,
} = {}) {
  const request = entry?._operatorCancellationRequest;
  const expectedSessionId = text(sessionId);
  const expectedAttempt = text(launchAttemptId);
  const observedPid = number(exitedPid);
  if (!request || activeEntry !== entry || !expectedSessionId) {
    return { ok: false, reason: 'no-current-request' };
  }
  if (text(request.sessionId) !== expectedSessionId
      || text(entry?.sessionId) !== expectedSessionId) {
    return { ok: false, reason: 'session-mismatch' };
  }
  if (number(request.queueRowId) !== number(entry?.queueRowId)
      || number(request.originalPid) <= 0
      || observedPid <= 0
      || observedPid !== number(request.originalPid)) {
    return { ok: false, reason: 'entry-mismatch' };
  }
  if (!expectedAttempt
      || !text(request.launchAttemptId)
      || text(request.launchAttemptId) !== text(entry?.launchAttemptId)
      || text(request.launchAttemptId) !== expectedAttempt) {
    return { ok: false, reason: 'launch-attempt-mismatch' };
  }

  if (!row) {
    return { ok: true, rowMissing: true, archiveRowOnExit: false, request };
  }
  if (number(row.id) !== number(request.queueRowId)
      || text(row.project) !== text(request.project)) {
    return { ok: false, reason: 'row-mismatch' };
  }
  if (!['cancelled', 'superseded'].includes(text(row.status).toLowerCase())
      || !launchAttemptMatches(row, entry, launchAttemptId)) {
    return { ok: false, reason: 'row-not-cancelled-or-attempt-mismatch' };
  }
  const ownerSessionId = text(row.owner_session_id);
  if (ownerSessionId && ownerSessionId !== expectedSessionId) {
    return { ok: false, reason: 'owner-session-mismatch' };
  }
  return {
    ok: true,
    rowMissing: false,
    archiveRowOnExit: request.archiveRowOnExit === true && text(row.status).toLowerCase() === 'cancelled',
    request,
  };
}
