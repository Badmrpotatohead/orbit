import { describeVerifiedTerminationRefusal } from './verified-process-runtime.js';

export const PARKED_PTY_CLOSE_MAX_ATTEMPTS = 3;

function positiveInteger(value) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function closePreconditions(entry, pid, isProcessAlive) {
  const child = entry?._child || null;
  let processAlive = false;
  if (pid) {
    try { processAlive = isProcessAlive(pid) === true; } catch { processAlive = false; }
  }
  return {
    child,
    diagnostic: [
      `_requestPtyCompletionClose=${typeof child?._requestPtyCompletionClose === 'function' ? 'present' : 'absent'}`,
      `_child=${child ? 'present' : 'absent'}`,
      `isProcessAlive=${processAlive}`,
      `pid=${pid || 'missing'}`,
    ].join(' '),
  };
}

/**
 * Request one verified parked-PTY termination attempt.
 *
 * This helper deliberately does not finalize the queue row. The ordinary
 * process-exit coordinator remains the only settlement owner. It also never
 * signals a bare PID: terminateIdentity must re-prove the durable queue/PID
 * identity before killImpl can be invoked.
 */
export async function requestVerifiedParkedPtyClose({
  entry,
  queueRowId,
  reason,
  detectorExitCode,
  currentOwner,
  db,
  terminateIdentity,
  signalVerifiedRunner,
  isProcessAlive,
  graceMs,
  log = () => {},
  maxAttempts = PARKED_PTY_CLOSE_MAX_ATTEMPTS,
}) {
  if (!entry || entry._ptyDetectorCloseRequested) return { ok: false, reason: 'inactive' };
  if (entry._ptyDetectorCloseInFlight) return { ok: false, reason: 'close-in-flight' };
  if (entry._ptyDetectorCloseExhausted) return { ok: false, reason: 'attempts-exhausted' };
  if (typeof currentOwner === 'function' && !currentOwner(entry)) {
    return { ok: false, reason: 'stale-owner' };
  }

  const boundedMaxAttempts = Math.max(1, Number(maxAttempts) || PARKED_PTY_CLOSE_MAX_ATTEMPTS);
  const attempt = Math.min(
    boundedMaxAttempts,
    Math.max(0, Number(entry._ptyDetectorCloseAttempts) || 0) + 1,
  );
  entry._ptyDetectorCloseAttempts = attempt;

  const pid = positiveInteger(entry.pid) || positiveInteger(entry?._child?.pid);
  const queueId = positiveInteger(queueRowId);
  const { diagnostic } = closePreconditions(entry, pid, isProcessAlive);
  const mechanismAvailable = !!queueId && !!pid && typeof terminateIdentity === 'function';

  if (!mechanismAvailable) {
    const retry = attempt < boundedMaxAttempts;
    log(`[agent-pty] q${queueRowId ?? 'n/a'}: parked evidence close attempt ${attempt}/${boundedMaxAttempts} has NO TERMINATION MECHANISM (${diagnostic} terminateVerifiedRunnerIdentity=${typeof terminateIdentity === 'function' ? 'present' : 'absent'}); _ptyDetectorCloseRequested remains clear`);
    if (!retry) {
      entry._ptyDetectorCloseExhausted = true;
      log(`[agent-pty] q${queueRowId ?? 'n/a'}: parked evidence close retries exhausted after ${attempt} attempts; process-exit finalization remains pending`);
    }
    return { ok: false, reason: 'no-termination-mechanism', retry, attempt, diagnostic };
  }

  entry._ptyDetectorCloseInFlight = true;
  log(`[agent-pty] q${queueId}: parked evidence close attempt ${attempt}/${boundedMaxAttempts} invoking verified termination (${reason}; ${diagnostic})`);
  try {
    const result = await terminateIdentity(db, { queueRowId: queueId, pid }, {
      reason: `parked evidence settled (${reason})`,
      policy: 'parked-pty-completion',
      graceMs,
      log,
      killImpl: (ownedPid, signal) => signalVerifiedRunner(entry, ownedPid, signal, `parked evidence settled (${reason})`),
    });

    if (typeof currentOwner === 'function' && !currentOwner(entry)) {
      log(`[agent-pty] q${queueId}: parked evidence close attempt ${attempt}/${boundedMaxAttempts} completed after owner/attempt changed; detector state was not latched`);
      return { ok: false, reason: 'stale-owner-after-termination', retry: false, attempt, result };
    }

    if (result?.ok) {
      entry._ptyDetectorCloseReason = reason;
      entry._ptyDetectorExitCode = Number.isInteger(detectorExitCode) ? detectorExitCode : 0;
      entry._ptyDetectorCloseRequested = true;
      const outcome = result.alreadyGone
        ? 'process confirmed gone'
        : result.evidence?.forceKilled
          ? 'SIGKILL escalation exhausted'
          : 'SIGTERM termination confirmed';
      log(`[agent-pty] q${queueId}: parked evidence close attempt ${attempt}/${boundedMaxAttempts} accepted; ${outcome}; process exit owns finalization`);
      return { ok: true, attempt, result, outcome };
    }

    const retry = attempt < boundedMaxAttempts;
    // #7222 -- a refusal names the exact ownership-grant disagreement rather
    // than only the outcome. The run is NOT settled here either way: the
    // detector flag stays clear, ownership stays held, and finalization waits
    // for a real process exit.
    const cleanupFailure = describeVerifiedTerminationRefusal(result);
    log(`[agent-pty] q${queueId}: parked evidence close attempt ${attempt}/${boundedMaxAttempts} failed (${result?.reason || 'verified termination refused'}); ${diagnostic}; _ptyDetectorCloseRequested remains clear`);
    if (cleanupFailure?.mismatchedFields?.length) {
      log(`[agent-pty] q${queueId}: parked evidence close cleanup failure ${JSON.stringify(cleanupFailure)}`);
    }
    if (!retry) {
      entry._ptyDetectorCloseExhausted = true;
      log(`[agent-pty] q${queueId}: parked evidence close retries exhausted after ${attempt} attempts; process-exit finalization remains pending`);
    }
    return { ok: false, reason: result?.reason || 'verified-termination-refused', retry, attempt, result, cleanupFailure };
  } catch (error) {
    const retry = attempt < boundedMaxAttempts;
    log(`[agent-pty] q${queueId}: parked evidence close attempt ${attempt}/${boundedMaxAttempts} threw (${error?.message || error}); ${diagnostic}; _ptyDetectorCloseRequested remains clear`);
    if (!retry) {
      entry._ptyDetectorCloseExhausted = true;
      log(`[agent-pty] q${queueId}: parked evidence close retries exhausted after ${attempt} attempts; process-exit finalization remains pending`);
    }
    return { ok: false, reason: 'verified-termination-threw', retry, attempt, error };
  } finally {
    entry._ptyDetectorCloseInFlight = false;
  }
}
