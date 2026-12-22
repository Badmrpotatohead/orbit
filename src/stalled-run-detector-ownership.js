import { registeredOwnershipProcessProof } from './ownership-grant-comparator.js';

const TERMINAL_STATUSES = new Set([
  'completed',
  'partial',
  'failed',
  'evidence_incomplete',
  'evidence_conflict',
  'cancelled',
  'superseded',
  'replaced',
  'timeout',
  'launch_failed',
]);

function positiveInteger(value) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function normalizedText(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

function timestampMs(value) {
  if (value == null || value === '') return null;
  if (Number.isFinite(Number(value))) return Number(value);
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function metadataObject(row) {
  if (row?.metadata && typeof row.metadata === 'object') return row.metadata;
  try { return row?.metadata ? JSON.parse(row.metadata) : {}; } catch { return {}; }
}

function launchAnchorMs(row) {
  const metadata = metadataObject(row);
  return timestampMs(row?.state_entered_at)
    ?? timestampMs(metadata?.launchAcceptedAt)
    ?? timestampMs(metadata?.launch_accepted_at);
}

function terminalOwnerPresent(entry) {
  if (entry?._operatorCancellationRequest
    || entry?._liveMonitorTermination
    || entry?._provenDeadAwaitingInput
    || entry?._normalExitCoordinatorStarted
    || entry?._completionSignalFired
    || entry?._ptyDetectorCloseRequested) return true;
  try {
    return entry?._child?._ptyCompletionReportRequestedClose?.() === true;
  } catch {
    return true;
  }
}

export function planStalledRunDetectorOwnership({
  row,
  entry = null,
  activeEntry = null,
  processRows = [],
  registeredOwner = null,
  sessionId = null,
  cleanupStarted = false,
  ptyClosed = false,
  launchWindowSkewMs = 30_000,
  expectedStatus = 'running',
} = {}) {
  if (!row?.id || !row?.project) return { ok: false, reason: 'queue-row-missing' };
  const preTerminalStatus = normalizedText(expectedStatus)?.toLowerCase() || 'running';
  const rowStatus = normalizedText(row.status)?.toLowerCase();
  if (!['running', 'awaiting_input'].includes(preTerminalStatus)) {
    return { ok: false, reason: 'unsupported-pre-terminal-status' };
  }
  if (rowStatus !== preTerminalStatus || row.verdict) {
    return {
      ok: false,
      reason: preTerminalStatus === 'running' ? 'row-not-running' : 'row-status-mismatch',
    };
  }
  if (row.cancelled_by_user) {
    return { ok: false, reason: 'terminal-owner-precedence' };
  }
  // A terminal coordinator flag says who may SETTLE the row; it is not proof
  // that the owner process is alive. Preserve the flag on the accepted
  // identity so the caller can require stronger Git evidence before it acts,
  // while still allowing one exact PID-identity probe to prove the owner gone.
  const terminalOwnerPrecedence = terminalOwnerPresent(entry);
  if (cleanupStarted || ptyClosed) return { ok: false, reason: 'cleanup-owner-precedence' };

  const queueRowId = positiveInteger(row.id);
  const project = normalizedText(row.project)?.toLowerCase();
  const expectedSessionId = normalizedText(row.owner_session_id || sessionId);
  const launchAttemptId = normalizedText(row.launch_attempt_id);
  const ownerPid = positiveInteger(row.owner_pid);
  const anchorMs = launchAnchorMs(row);
  if (!queueRowId || !project || !expectedSessionId || !launchAttemptId || !ownerPid || anchorMs == null) {
    return { ok: false, reason: 'durable-owner-incomplete' };
  }
  if (sessionId && normalizedText(sessionId) !== expectedSessionId) {
    return { ok: false, reason: 'session-mismatch' };
  }

  let child = null;
  if (entry) {
    if (activeEntry !== entry) return { ok: false, reason: 'active-entry-replaced' };
    child = entry._child || null;
    // #7227 — `entry.pid` is the exact identity this SAME registration wrote
    // into `prompts.owner_pid` (see the `activeCodeProcesses.set(...)` entry
    // registration and its paired `markLaunchRunning`/write-ahead call): it is
    // frozen at registration and is the durable owner this function exists to
    // prove dead. `child` (`entry._child`) is the PTY/job process object Orbit
    // spawned to host that owner. Canary evidence (2026-09-06, q11699-q11716)
    // showed a live PTY/job wrapper can keep running as a job holder long
    // after the agent process the broker granted ownership of has exited
    // (`[process-tree] closing job=... holder=<wrapper> ... assigned=<agent>`
    // in orbit.log) — the wrapper and the granted owner are not required to be
    // the same OS process. Requiring `child.pid` to ALSO equal `ownerPid`
    // made this identity check permanently fail once the wrapper's live pid
    // diverged from the granted owner recorded on the row: every sweep spent
    // ~20s apart logged `active-entry-identity-mismatch` for the life of the
    // row, and slot return had to wait on a much later forced-removal
    // backstop instead of the first sweep after exit. `entry.pid` alone is
    // both necessary and sufficient here — it is exactly the identity the
    // broker granted and the row records — so the wrapper's own live pid is
    // no longer part of the identity fence. A replaced/rotated `child` is
    // still caught above by `activeEntry !== entry`, and by the
    // session/launch-attempt/queue-row checks below.
    //
    // #7236 — #7227 removed the wrapper's live pid from the fence, but every
    // exit handler still nulls `entry.pid` the instant the agent exits (so a
    // live OS pid probe can never be run against it again). That made a
    // provably-dead owner permanently indistinguishable from an ambiguous one:
    // `null !== ownerPid` tripped `active-entry-identity-mismatch` forever,
    // and the row could only be settled via the forced-removal backstop
    // 900s later. The exit handlers now record the identity they just tore
    // down onto `entry.exitedPid` in the same statement that nulls
    // `entry.pid` (see the sites nulling `entry.pid` throughout src/server.js).
    // `exitedPid` is written ONLY at the moment Orbit itself observed the
    // process exit, so accepting it here does not weaken the fence — it is
    // still exactly the identity the broker granted, just captured before it
    // was cleared. Prefer `exitedPid` when present; fall back to the live
    // `pid` otherwise.
    const entryIdentityPid = positiveInteger(entry.exitedPid) ?? positiveInteger(entry.pid);
    if (positiveInteger(entry.queueRowId) !== queueRowId
        || normalizedText(entry.project || entry.slug || row.project)?.toLowerCase() !== project
        || normalizedText(entry.sessionId || entry.id || expectedSessionId) !== expectedSessionId
        || normalizedText(entry.launchAttemptId || entry.launch_attempt_id) !== launchAttemptId
        || entryIdentityPid !== ownerPid) {
      return { ok: false, reason: 'active-entry-identity-mismatch' };
    }
  } else if (activeEntry) {
    return { ok: false, reason: 'active-entry-ambiguous' };
  }

  const skewMs = Math.max(0, Number(launchWindowSkewMs) || 0);
  const proof = registeredOwnershipProcessProof(registeredOwner);
  const expectedRunToken = row.run_token || metadataObject(row)?.canonicalRunIdentity?.runToken;
  const acceptedHandleProof = proof?.handleRegistrationToken
    && proof.grant.queueRowId === queueRowId && proof.grant.project.toLowerCase() === project
    && proof.grant.launchAttemptId === launchAttemptId && proof.grant.sessionId === expectedSessionId
    && proof.grant.pid === ownerPid
    && (!expectedRunToken || expectedRunToken === proof.grant.runToken);
  const entryStartedAtMs = entry ? timestampMs(entry.startTime) : null;
  const matches = (Array.isArray(processRows) ? processRows : []).filter(processRow => {
    const processStartedAtMs = timestampMs(processRow?.started_at_ms);
    // os_start_identity exists to defeat PID reuse while a process may still
    // be *live*. A row that already carries a recorded exit needs no such
    // proof: Orbit itself observed the exit, so there is no live process left
    // to be confused with. Require the identity only when no exit is recorded.
    const hasRecordedExit = Boolean(processRow?.exited_at || processRow?.exit_code != null || processRow?.exit_signal);
    if (positiveInteger(processRow?.queue_row_id) !== queueRowId
        || normalizedText(processRow?.project)?.toLowerCase() !== project
        || normalizedText(processRow?.session_id) !== expectedSessionId
        || positiveInteger(processRow?.pid) !== ownerPid
        || (!hasRecordedExit && !normalizedText(processRow?.os_start_identity) && !acceptedHandleProof)
        || processStartedAtMs == null
        || Math.abs(processStartedAtMs - anchorMs) > skewMs) {
      return false;
    }
    return entryStartedAtMs == null || Math.abs(processStartedAtMs - entryStartedAtMs) <= skewMs;
  });
  if (matches.length !== 1) {
    return { ok: false, reason: matches.length ? 'process-registry-ambiguous' : 'process-registry-unbound' };
  }
  const processRow = matches[0];
  const processRowId = positiveInteger(processRow.id);
  if (!processRowId) return { ok: false, reason: 'process-registry-id-missing' };
  return {
    ok: true,
    terminalOwnerPrecedence,
    row,
    entry,
    child,
    processRow,
    handleRegistrationToken: acceptedHandleProof ? proof.handleRegistrationToken : null,
    registrationProof: acceptedHandleProof ? JSON.stringify(proof.grant) : null,
    request: {
      queueRowId,
      project,
      sessionId: expectedSessionId,
      launchAttemptId,
      ownerPid,
      processRowId,
      processStartedAtMs: timestampMs(processRow.started_at_ms),
      osStartIdentity: normalizedText(processRow.os_start_identity),
      preTerminalStatus,
    },
  };
}

export function sameStalledRunDetectorOwnership(before, after) {
  if (!before?.ok || !after?.ok
      || before.entry !== after.entry
      || before.child !== after.child
      || before.terminalOwnerPrecedence !== after.terminalOwnerPrecedence
      || before.registrationProof !== after.registrationProof) return false;
  const left = before.request;
  const right = after.request;
  return Object.keys(left).every(key => left[key] === right[key]);
}

export function classifyStalledRunLiveness({ ownership, processComparison } = {}) {
  if (!ownership?.ok) return { verdict: 'unknown', reason: ownership?.reason || 'ownership-unproven' };
  const processRow = ownership.processRow || {};
  if (processRow.exited_at || processRow.exit_code != null || processRow.exit_signal) {
    return {
      verdict: 'dead',
      reason: 'durable-exit-record',
      request: ownership.request,
    };
  }
  if (processComparison?.verdict === 'alive') {
    return { verdict: 'alive', signal: processComparison.signal || 'pid-identity', request: ownership.request };
  }
  if (processComparison?.verdict === 'ended') {
    return { verdict: 'dead', reason: processComparison.reason, request: ownership.request };
  }
  return {
    verdict: 'unknown',
    reason: processComparison?.reason || 'process-identity-unproven',
    request: ownership.request,
  };
}

/**
 * Convert the exact-process probe into the three states consumed by saved-report
 * recovery.  The signals are intentionally explicit:
 *   - alive: an in-memory child is executing, or the exact PID/start identity
 *     matched;
 *   - dead: the durable registry recorded exit, the exact PID ended, or the row
 *     has left `running` and there is no executing in-memory child;
 *   - unknown: ownership/identity changed, was ambiguous, or timed out while the
 *     row still claims to be running.
 *
 * Checking `activeEntryLive` first is the fence that prevents a stale status
 * transition from resolving a genuinely live process out from under its owner.
 */
export function classifySavedReportProcessLiveness({
  row,
  probeResult,
  activeEntryLive = false,
  expectedStatus = 'running',
} = {}) {
  if (activeEntryLive === true) {
    return {
      verdict: 'alive',
      signal: 'active-entry-child',
      observedAtMs: probeResult?.observedAtMs ?? Date.now(),
    };
  }
  if (probeResult?.verdict === 'alive' || probeResult?.verdict === 'dead') return probeResult;

  const rowStatus = normalizedText(row?.status)?.toLowerCase();
  const expected = normalizedText(expectedStatus)?.toLowerCase() || 'running';
  if (probeResult?.reason === 'row-not-running'
      && expected === 'running'
      && rowStatus !== 'running') {
    return {
      verdict: 'dead',
      reason: 'row-not-running',
      signal: 'non-running-row-without-live-entry',
      observedAtMs: probeResult?.observedAtMs ?? Date.now(),
    };
  }
  return probeResult?.verdict === 'unknown'
    ? probeResult
    : {
        verdict: 'unknown',
        reason: probeResult?.reason || 'process-identity-unproven',
        observedAtMs: probeResult?.observedAtMs ?? Date.now(),
      };
}

export function savedReportResolutionLivenessGuard(liveness) {
  if (liveness?.verdict === 'dead') return { allowed: true, liveness };
  return {
    allowed: false,
    liveness,
    error: liveness?.verdict === 'alive'
      ? 'This prompt still has a live agent process and cannot be resolved from a saved report.'
      : 'Orbit cannot prove that this prompt’s exact process has exited, so saved-report resolution remains blocked.',
  };
}

export function classifyDifferentAttemptShippedEvidence({
  row,
  shippedEvidence,
  commitOwnership,
  ownerRow,
} = {}) {
  const queueRowId = positiveInteger(row?.id);
  const ownerQueueRowId = positiveInteger(commitOwnership?.queue_row_id);
  const commit = normalizedText(shippedEvidence?.commit)?.toLowerCase();
  const ownedCommit = normalizedText(commitOwnership?.commit_hash)?.toLowerCase();
  const project = normalizedText(row?.project)?.toLowerCase();
  const ownedProject = normalizedText(commitOwnership?.project)?.toLowerCase();
  const ownerProject = normalizedText(ownerRow?.project)?.toLowerCase();
  const launchAttemptId = normalizedText(row?.launch_attempt_id);
  const ownerLaunchAttemptId = normalizedText(ownerRow?.launch_attempt_id);
  const shippedPromptNumber = normalizedText(shippedEvidence?.number)?.toLowerCase();
  const ownerPromptNumber = normalizedText(
    commitOwnership?.authoritative_prompt_number
      || commitOwnership?.prompt_number
      || ownerRow?.authoritative_prompt_number
      || ownerRow?.prompt_number,
  )?.toLowerCase();

  if (!queueRowId || !ownerQueueRowId || !commit || !ownedCommit || !project
      || !launchAttemptId || !ownerLaunchAttemptId || !shippedPromptNumber || !ownerPromptNumber) {
    return { superseded: false, reason: 'different-attempt-evidence-incomplete' };
  }
  if (commit !== ownedCommit
      || project !== ownedProject
      || project !== ownerProject
      || positiveInteger(ownerRow?.id) !== ownerQueueRowId
      || shippedPromptNumber !== ownerPromptNumber) {
    return { superseded: false, reason: 'different-attempt-evidence-mismatch' };
  }
  if (ownerQueueRowId === queueRowId || ownerLaunchAttemptId === launchAttemptId) {
    return { superseded: false, reason: 'commit-owned-by-current-attempt' };
  }
  return {
    superseded: true,
    evidence: {
      ...shippedEvidence,
      ownerQueueRowId,
      ownerLaunchAttemptId,
      ownershipSource: normalizedText(commitOwnership?.ownership_source),
    },
  };
}

export function planStalledRunSettlementCleanup({
  receipt,
  row,
  entry,
  expectedEntry,
  history,
  alreadyCleanedReceiptId = null,
} = {}) {
  if (!receipt?.receiptId || receipt.receiptId === alreadyCleanedReceiptId) {
    return { ok: false, reason: receipt?.receiptId ? 'cleanup-already-applied' : 'receipt-missing' };
  }
  if (entry !== expectedEntry) return { ok: false, reason: 'active-entry-replaced' };
  const rowStatus = normalizedText(row?.status)?.toLowerCase();
  const reason = (() => {
    try { return row?.terminal_reason && typeof row.terminal_reason === 'object' ? row.terminal_reason : JSON.parse(row?.terminal_reason || '{}'); }
    catch { return {}; }
  })();
  if (positiveInteger(row?.id) !== receipt.queueRowId
      || normalizedText(row?.project)?.toLowerCase() !== receipt.project
      || normalizedText(row?.launch_attempt_id) !== receipt.launchAttemptId
      || !TERMINAL_STATUSES.has(rowStatus)
      || normalizedText(row?.verdict) !== receipt.verdict
      || normalizedText(row?.verdict_source) !== receipt.verdictSource
      || Number(row?.verdict_write_seq) !== receipt.writeSeq
      || reason?.evidence?.settlementReceiptId !== receipt.receiptId
      || positiveInteger(reason?.evidence?.ownerPid) !== receipt.ownerPid
      || normalizedText(reason?.evidence?.sessionId) !== receipt.sessionId
      || positiveInteger(reason?.evidence?.processRowId) !== receipt.processRowId) {
    return { ok: false, reason: 'settlement-receipt-mismatch' };
  }
  if (!history
      || Number(history.write_seq) !== receipt.writeSeq
      || normalizedText(history.event_type) !== receipt.eventType
      || normalizedText(history.transition_key) !== receipt.transitionKey
      || normalizedText(history.new_verdict) !== receipt.verdict) {
    return { ok: false, reason: 'settlement-history-mismatch' };
  }
  return { ok: true, receiptId: receipt.receiptId };
}
