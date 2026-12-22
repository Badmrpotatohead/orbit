import { hasActiveEvidenceReconciliation } from './pipeline-item-contract.js';

const clean = value => String(value ?? '').trim();

export const CLI_SESSION_LIFECYCLE = Object.freeze({
  LIVE: 'live',
  RECONNECTING: 'reconnecting',
  DEGRADED: 'degraded',
  FINALIZING: 'finalizing',
  COMPLETED: 'completed',
});

const TERMINAL_QUEUE_STATUSES = new Set([
  'completed',
  'partial',
  'failed',
  'failed_setup',
  'launch_failed',
  'cancelled',
  'canceled',
  'superseded',
  'applied_cancelled',
  'integrated_not_published',
]);

const FINALIZING_QUEUE_STATUSES = new Set([
  'finalizing',
  'finalizing_blocked',
  'evidence_incomplete',
  'verification_failed',
]);

export function cliSessionGeneration({ sessionId = null, activeEntry = null, queueRow = null } = {}) {
  const attempt = clean(
    activeEntry?.launchAttemptId
    ?? activeEntry?.launch_attempt_id
    ?? queueRow?.launch_attempt_id
    ?? queueRow?.launchAttemptId,
  );
  if (attempt) return attempt;
  const registeredAt = Number(activeEntry?._registeredAtMs ?? activeEntry?.startTime ?? 0);
  return registeredAt > 0 ? `${clean(sessionId) || 'session'}:${registeredAt}` : (clean(sessionId) || null);
}

export function isDurableCliTerminalRow(queueRow) {
  if (!queueRow) return false;
  if (clean(queueRow.status).toLowerCase() === 'evidence_incomplete') return !hasActiveEvidenceReconciliation(queueRow);
  return TERMINAL_QUEUE_STATUSES.has(clean(queueRow.status).toLowerCase());
}

/**
 * Resolve the viewer lifecycle without treating an in-memory inventory gap as
 * terminal evidence. A durable queue verdict is the terminal authority; a live
 * OS process always fences an older/delayed terminal projection.
 */
export function resolveCliSessionLifecycle({
  sessionId = null,
  activeEntry = null,
  queueRow = null,
  pidAlive = null,
  proposedEvent = null,
  proposedGeneration = null,
} = {}) {
  const queueStatus = clean(queueRow?.status).toLowerCase() || null;
  const queueTerminal = isDurableCliTerminalRow(queueRow);
  const generation = cliSessionGeneration({ sessionId, activeEntry, queueRow });
  const eventGeneration = clean(proposedGeneration ?? proposedEvent?.generation) || null;
  const staleGeneration = !!(eventGeneration && generation && eventGeneration !== generation);
  const pid = Number(
    activeEntry?.pid
    ?? queueRow?.owner_pid
    ?? queueRow?.process_pid
    ?? queueRow?.pid,
  );
  const hasTrackedPid = Number.isInteger(pid) && pid > 0;
  const verifiedAlive = pidAlive === true;
  const verifiedDead = hasTrackedPid && pidAlive === false;
  const processExitObserved = activeEntry?.exitCode !== null
    && activeEntry?.exitCode !== undefined;

  let state;
  let reason;
  let authority;

  if (verifiedAlive) {
    state = CLI_SESSION_LIFECYCLE.LIVE;
    reason = queueTerminal ? 'live-pid-fences-terminal-projection' : 'verified-live-process';
    authority = 'os-process-identity';
  } else if (FINALIZING_QUEUE_STATUSES.has(queueStatus) && !queueTerminal) {
    state = CLI_SESSION_LIFECYCLE.FINALIZING;
    reason = 'durable-finalization-not-settled';
    authority = 'queue-finalization';
  } else if (queueTerminal && !verifiedAlive) {
    state = CLI_SESSION_LIFECYCLE.COMPLETED;
    reason = 'durable-terminal-queue-row';
    authority = 'queue-terminal-record';
  } else if (processExitObserved || verifiedDead) {
    state = CLI_SESSION_LIFECYCLE.FINALIZING;
    reason = 'process-ended-terminal-authority-pending';
    authority = processExitObserved ? 'process-exit-observation' : 'os-process-identity';
  } else if (!activeEntry && queueRow) {
    state = CLI_SESSION_LIFECYCLE.RECONNECTING;
    reason = 'process-inventory-gap';
    authority = 'durable-queue-row';
  } else if (activeEntry && hasTrackedPid && pidAlive == null) {
    state = CLI_SESSION_LIFECYCLE.DEGRADED;
    reason = 'process-liveness-unavailable';
    authority = 'tracked-process-inventory';
  } else if (activeEntry) {
    state = CLI_SESSION_LIFECYCLE.RECONNECTING;
    reason = 'process-registration-incomplete';
    authority = 'tracked-process-inventory';
  } else {
    state = CLI_SESSION_LIFECYCLE.DEGRADED;
    reason = 'session-authority-unavailable';
    authority = 'none';
  }

  const terminal = state === CLI_SESSION_LIFECYCLE.COMPLETED;
  const rejectedTerminalEvent = staleGeneration
    ? 'stale-session-generation'
    : (!terminal && proposedEvent ? `authority-state-${state}` : null);

  return {
    sessionId: clean(sessionId) || null,
    state,
    terminal,
    allowTerminalEvent: terminal && !staleGeneration,
    reason,
    authority,
    queueStatus,
    queueTerminal,
    pid: hasTrackedPid ? pid : null,
    pidAlive: hasTrackedPid ? pidAlive : null,
    generation,
    proposedEventType: clean(proposedEvent?.type) || null,
    proposedGeneration: eventGeneration,
    rejectedTerminalEvent,
  };
}
