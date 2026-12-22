function timestampMs(value) {
  const parsed = new Date(value || '').getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

// Pure ordered policy used by the #5563 coordinator tick and its fixtures.
// Owner liveness always wins; report and verified git evidence are observed
// before any deadline-based recovery is allowed.
export function evaluateCompletionLifecycleRow(row, {
  ownerAlive = false,
  nowMs = Date.now(),
} = {}) {
  if (ownerAlive) {
    return { action: 'hold-live-owner', ownerAlive: true, reportReceived: false, gitVerified: false, deadlinePassed: false };
  }
  const reportReceived = !!row?.report_seen_at;
  const gitVerified = /^[a-f0-9]{7,64}$/i.test(String(row?.commit_verified_hash || '').trim());
  const deadline = timestampMs(row?.state_deadline_at || row?.finalizing_deadline_at);
  const deadlinePassed = deadline == null || deadline <= nowMs;
  const recheck = timestampMs(row?.next_recheck_at);
  // null = NOTHING scheduled, not "due now". The terminal/max-attempts path
  // clears next_recheck_at; reading null as due re-ran the recheck every tick,
  // stamped over the terminal marker, and spammed a notification per lap
  // (imagestudio #633 reached "check 60 of 3"). Unscheduled non-terminal rows
  // are re-armed by the reconciler, not run directly.
  const recheckDue = recheck != null && recheck <= nowMs;
  const status = String(row?.status || '').toLowerCase();

  // A launching row has not registered its child process yet, so owner_pid is
  // intentionally empty. Its launch-attempt lease and stage deadlines are
  // governed by the launch recovery subsystem. Treating that expected owner
  // gap as a completed-process gap lets this reconciler move the row into
  // FINALIZING while repository preflight is still running.
  if (status === 'launching' && String(row?.launch_attempt_id || '').trim()) {
    return {
      action: 'wait',
      ownerAlive: false,
      reportReceived,
      gitVerified,
      deadlinePassed: false,
      recheckDue,
      launchAttemptActive: true,
    };
  }

  if (status === 'evidence_incomplete') {
    return { action: recheckDue ? 'run-evidence-recheck' : 'wait', ownerAlive: false, reportReceived, gitVerified, deadlinePassed, recheckDue };
  }
  // finalizing_blocked used to fall through to wait. Nothing selected those
  // rows, so an expired deadline never ran (orbit #6394 / q10628).
  if (status === 'finalizing' || status === 'finalizing_blocked') {
    return { action: 'settle-finalizing', ownerAlive: false, reportReceived, gitVerified, deadlinePassed, recheckDue };
  }
  if (['launching', 'running'].includes(status) && (reportReceived || gitVerified || deadlinePassed)) {
    return { action: 'enter-finalizing', ownerAlive: false, reportReceived, gitVerified, deadlinePassed, recheckDue };
  }
  return { action: 'wait', ownerAlive: false, reportReceived, gitVerified, deadlinePassed, recheckDue };
}
