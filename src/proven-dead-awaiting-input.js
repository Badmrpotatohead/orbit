const TERMINAL_STATUSES = new Set([
  'completed',
  'failed',
  'partial',
  'cancelled',
  'superseded',
  'launch_failed',
]);

export const PROVEN_DEAD_AWAITING_INPUT_REASON = 'Interactive session died while awaiting user input';

export function shouldPreserveProvenDeadAwaitingInputFailure({
  evidence,
  completionState,
  completionCommit,
  storedAttributedCommit,
} = {}) {
  const commitHash = value => /^[a-f0-9]{7,64}$/i.test(String(value || '').trim());
  return !!evidence
    && String(completionState || '').trim().toUpperCase() === 'FAILED'
    && !commitHash(completionCommit)
    && !commitHash(storedAttributedCommit);
}

export function provenDeadAwaitingInputTerminalError(reason) {
  return String(reason?.state || '').trim().toUpperCase() === 'FAILED'
    && reason?.evidence?.source === 'proven-dead-awaiting-input'
    && reason?.evidence?.observedDeadAwaitingInput?.reason === PROVEN_DEAD_AWAITING_INPUT_REASON
    ? PROVEN_DEAD_AWAITING_INPUT_REASON
    : null;
}

function positiveInteger(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function exactText(value) {
  return String(value ?? '').trim();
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

function rowQuestion(row) {
  return row?.needs_input_question == null ? null : String(row.needs_input_question);
}

function rowRaw(row) {
  return row?.needs_input_raw == null ? null : String(row.needs_input_raw);
}

function terminalRequestOwnsAttempt({
  entry,
  operatorCancellationObserved = false,
  liveMonitorTerminationObserved = false,
  completionReportTeardown = false,
  parkedDetectorTeardown = false,
} = {}) {
  return operatorCancellationObserved === true
    || liveMonitorTerminationObserved === true
    || completionReportTeardown === true
    || parkedDetectorTeardown === true
    || !!entry?._operatorCancellationRequest
    || !!entry?._liveMonitorTermination;
}

function exactIdentity(request, {
  row,
  entry,
  activeEntry,
  child,
  sessionId,
  launchAttemptId,
  pid,
} = {}) {
  if (!request || !row || !entry || !child) return false;
  const exactSession = exactText(sessionId);
  const exactAttempt = exactText(launchAttemptId);
  const exactPid = positiveInteger(pid);
  return activeEntry === entry
    && entry._child === child
    && entry._ptyMode === true
    && child._ptyMode === true
    && positiveInteger(row.id) === request.queueRowId
    && positiveInteger(entry.queueRowId) === request.queueRowId
    && exactText(row.project) === request.project
    && exactText(entry.slug) === request.project
    && exactSession === request.sessionId
    && exactText(entry.sessionId) === request.sessionId
    && exactAttempt === request.launchAttemptId
    && rowAttemptId(row) === request.launchAttemptId
    && entryAttemptId(entry) === request.launchAttemptId
    && exactPid === request.originalPid
    && positiveInteger(child.pid) === request.originalPid
    && positiveInteger(entry.pid) === request.originalPid
    && rowOwnerPid(row) === request.originalPid
    && rowOwnerSession(row) === request.sessionId;
}

export function planProvenDeadAwaitingInputHandoff({
  row,
  entry,
  activeEntry,
  child,
  sessionId,
  launchAttemptId,
  confirmedDead = false,
  exitHandled = false,
  completionReportTeardown = false,
  parkedDetectorTeardown = false,
  requestedAt = null,
} = {}) {
  const existing = entry?._provenDeadAwaitingInput || null;
  if (existing) {
    return exactIdentity(existing, {
      row,
      entry,
      activeEntry,
      child,
      sessionId,
      launchAttemptId,
      pid: existing.originalPid,
    })
      ? { action: 'duplicate', request: existing }
      : { action: 'refuse', reason: 'conflicting-dead-awaiting-request' };
  }
  if (!row || !entry || !child || activeEntry !== entry) {
    return { action: 'refuse', reason: 'active-entry-mismatch' };
  }
  if (typeof entry._handoffProvenDeadAwaitingInput !== 'function') {
    return { action: 'refuse', reason: 'coordinator-handoff-unavailable' };
  }
  if (exitHandled === true || entry.exitCode !== null) {
    return { action: 'refuse', reason: 'exit-already-observed' };
  }
  if (terminalRequestOwnsAttempt({
    entry,
    completionReportTeardown,
    parkedDetectorTeardown,
  })) {
    return { action: 'refuse', reason: 'terminal-request-already-owns-attempt' };
  }
  if (row.cancelled_by_user === true || Number(row.cancelled_by_user) === 1) {
    return { action: 'refuse', reason: 'operator-cancellation-won' };
  }
  if (exactText(row.status).toLowerCase() !== 'awaiting_input' || entry._awaitingInput !== true) {
    return { action: 'refuse', reason: 'not-awaiting-input' };
  }
  if (confirmedDead !== true || Number(entry._deadProbes || 0) < 2 || !entry._deadObservedAt) {
    return { action: 'refuse', reason: 'dead-proof-incomplete' };
  }

  const exactSession = exactText(sessionId);
  const exactAttempt = exactText(launchAttemptId);
  const originalPid = positiveInteger(entry.pid);
  const candidate = {
    version: 1,
    reason: PROVEN_DEAD_AWAITING_INPUT_REASON,
    project: exactText(row.project),
    queueRowId: positiveInteger(row.id),
    sessionId: exactSession,
    launchAttemptId: exactAttempt,
    originalPid,
    question: rowQuestion(row),
    raw: rowRaw(row),
    requestedAt: requestedAt || new Date().toISOString(),
    handoffStarted: false,
    exitObserved: false,
    postSettlementDone: false,
  };
  if (!exactSession || !exactAttempt || !originalPid || !candidate.queueRowId
      || !exactIdentity(candidate, {
        row,
        entry,
        activeEntry,
        child,
        sessionId,
        launchAttemptId,
        pid: originalPid,
      })) {
    return { action: 'refuse', reason: 'exact-identity-mismatch' };
  }
  return { action: 'handoff', request: candidate };
}

export function revalidateProvenDeadAwaitingInputHandoff({
  request,
  row,
  entry,
  activeEntry,
  child,
  sessionId,
  launchAttemptId,
  confirmedDead = false,
  exitHandled = false,
  completionReportTeardown = false,
  parkedDetectorTeardown = false,
} = {}) {
  if (!exactIdentity(request, {
    row,
    entry,
    activeEntry,
    child,
    sessionId,
    launchAttemptId,
    pid: entry?.pid,
  })) {
    return { ok: false, reason: 'identity-mismatch' };
  }
  if (entry?._provenDeadAwaitingInput !== request) {
    return { ok: false, reason: 'request-not-latched' };
  }
  if (exitHandled === true || entry.exitCode !== null) {
    return { ok: false, reason: 'exit-already-observed' };
  }
  if (terminalRequestOwnsAttempt({
    entry,
    completionReportTeardown,
    parkedDetectorTeardown,
  })) {
    return { ok: false, reason: 'terminal-request-already-owns-attempt' };
  }
  if (row.cancelled_by_user === true || Number(row.cancelled_by_user) === 1) {
    return { ok: false, reason: 'operator-cancellation-won' };
  }
  if (exactText(row.status).toLowerCase() !== 'awaiting_input' || entry._awaitingInput !== true) {
    return { ok: false, reason: 'not-awaiting-input' };
  }
  if (rowQuestion(row) !== request.question || rowRaw(row) !== request.raw) {
    return { ok: false, reason: 'awaiting-input-payload-changed' };
  }
  if (confirmedDead !== true || Number(entry._deadProbes || 0) < 2 || !entry._deadObservedAt) {
    return { ok: false, reason: 'dead-proof-no-longer-current' };
  }
  return { ok: true, request };
}

export async function executeLatchedProvenDeadAwaitingInputHandoff({
  entry,
  request,
  revalidate,
  handoff,
} = {}) {
  if (!entry || !request || entry._provenDeadAwaitingInput !== request) {
    return { ok: false, reason: 'request-not-latched' };
  }
  const exact = typeof revalidate === 'function'
    ? revalidate()
    : { ok: false, reason: 'missing-revalidation' };
  if (!exact?.ok) {
    if (entry._provenDeadAwaitingInput === request && request.handoffStarted !== true) {
      delete entry._provenDeadAwaitingInput;
    }
    return { ok: false, reason: exact?.reason || 'revalidation-failed' };
  }
  if (request.handoffStarted) return { ok: true, duplicate: true, request };
  if (typeof handoff !== 'function') {
    delete entry._provenDeadAwaitingInput;
    return { ok: false, reason: 'missing-handoff' };
  }
  request.handoffStarted = true;
  try {
    await handoff();
    return { ok: true, duplicate: false, request };
  } catch (error) {
    request.handoffError = error?.message || String(error);
    return { ok: false, reason: 'handoff-failed', error: request.handoffError, request };
  }
}

export function matchProvenDeadAwaitingInputAtExit({
  row,
  entry,
  activeEntry,
  child,
  sessionId,
  launchAttemptId,
  exitedPid,
  operatorCancellationObserved = false,
  liveMonitorTerminationObserved = false,
  completionReportTeardown = false,
  parkedDetectorTeardown = false,
} = {}) {
  const request = entry?._provenDeadAwaitingInput || null;
  if (terminalRequestOwnsAttempt({
    entry,
    operatorCancellationObserved,
    liveMonitorTerminationObserved,
    completionReportTeardown,
    parkedDetectorTeardown,
  })) {
    return { ok: false, reason: 'higher-priority-terminal-request', request };
  }
  if (!exactIdentity(request, {
    row,
    entry,
    activeEntry,
    child,
    sessionId,
    launchAttemptId,
    pid: exitedPid,
  })) {
    return { ok: false, reason: 'identity-mismatch', request };
  }
  if (exactText(row.status).toLowerCase() !== 'awaiting_input'
      || entry._awaitingInput !== true
      || rowQuestion(row) !== request.question
      || rowRaw(row) !== request.raw) {
    return { ok: false, reason: 'awaiting-input-state-mismatch', request };
  }
  return { ok: true, request };
}

export function planProvenDeadAwaitingInputPostSettlement({ row, request } = {}) {
  if (!row || !request) return { action: 'wait', reason: 'missing-state' };
  if (request.postSettlementDone) return { action: 'duplicate', request };
  if (positiveInteger(row.id) !== request.queueRowId
      || exactText(row.project) !== request.project) {
    return { action: 'refuse', reason: 'row-identity-mismatch' };
  }
  if (rowAttemptId(row) !== request.launchAttemptId) {
    return { action: 'refuse', reason: 'launch-attempt-mismatch' };
  }
  const status = exactText(row.status).toLowerCase();
  if (!TERMINAL_STATUSES.has(status)) {
    return { action: 'wait', reason: 'canonical-settlement-pending' };
  }
  if (status === 'cancelled' || row.cancelled_by_user === true || Number(row.cancelled_by_user) === 1) {
    return { action: 'refuse', reason: 'operator-cancellation-won' };
  }
  if (rowQuestion(row) !== request.question || rowRaw(row) !== request.raw) {
    return { action: 'refuse', reason: 'awaiting-input-payload-changed' };
  }
  return { action: 'settle', request, status };
}
