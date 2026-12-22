import { createProcessIdentity, inspectOwnedProcessTree } from './release-self-build.js';

// Cancellation grace policy. This is a TERMINATION-ESCALATION concept: how long
// a politely-signalled process tree is given to leave before Orbit considers a
// forced kill, and how long a forced kill gets to prove it worked.
//
// It is deliberately NOT the same thing as SELF_BUILD_TIMEOUT_OUTCOME
// (release-self-build.js), which is an EXECUTION-DEADLINE concept describing the
// terminal phase/reason a self-build lands in when its build command runs too
// long. The two express different things and stay separately configurable; they
// share only the evidence vocabulary below.
export const BUILD_CANCELLATION_GRACE_POLICY = Object.freeze({
  graceMs: 5_000,
  forceWaitMs: 5_000,
  pollMs: 100,
});

export const OWNED_TERMINATION_OUTCOMES = Object.freeze({
  ownershipUnavailable: 'ownership-unavailable',
  alreadyExited: 'already-exited',
  refusedBeforeGraceful: 'refused-before-graceful',
  stoppedAfterGraceful: 'stopped-after-graceful',
  stoppedAfterForce: 'stopped-after-force',
  forceKillRefused: 'force-kill-refused',
  unconfirmed: 'termination-unconfirmed',
});

/**
 * Capture the stable process identity of an owned build process AT LAUNCH.
 * Everything the re-validation steps compare against comes from here, so it is
 * recorded once, when the process is known to be ours, and never refreshed from
 * a live lookup afterwards.
 */
export function createOwnedProcessOwnership({
  pid,
  startedAt = null,
  hostIdentity = null,
  processGroup = false,
  groupId = null,
  child = null,
  label = 'command',
  platform = process.platform,
} = {}) {
  const numericPid = Number(pid);
  const safePid = Number.isInteger(numericPid) && numericPid > 0 ? numericPid : null;
  const marker = String(startedAt || '').trim() || null;
  const host = String(hostIdentity || '').trim() || null;
  const identity = safePid && marker && host ? createProcessIdentity(safePid, marker, host) : null;
  const resolvedGroupId = groupId || (safePid ? `tree-root:${safePid}` : null);
  return {
    pid: safePid,
    startedAt: marker,
    identity,
    hostIdentity: host,
    processGroup: processGroup === true,
    groupId: resolvedGroupId,
    child,
    label: String(label || 'command'),
    platform,
    // The exact row shape inspectOwnedProcessTree() validates against.
    identityRow: {
      process_pid: safePid,
      process_started_at: marker,
      process_identity: identity,
      process_group_or_job_id: resolvedGroupId,
      host_platform: platform,
      host_identity: host,
    },
  };
}

function publicOwnership(ownership) {
  return {
    pid: ownership?.pid ?? null,
    startedAt: ownership?.startedAt ?? null,
    identity: ownership?.identity ?? null,
    groupId: ownership?.groupId ?? null,
    label: ownership?.label ?? null,
  };
}

// inspectOwnedProcessTree() answers 'owned' | 'mismatch' | 'unknown'. Only the
// first is permission to act; the rest are sorted into "the process is gone",
// "this is not our process any more", and "we cannot tell".
function classifyTreeInspection(inspection) {
  if (inspection?.verdict === 'owned') return 'owned';
  if (inspection?.verdict === 'mismatch') return 'mismatch';
  if (inspection?.reason === 'recorded_root_not_running') return 'exited';
  return 'indeterminate';
}

/**
 * Re-validate ownership from scratch. Called before the graceful signal AND
 * again immediately before any force kill - never reused across the grace wait,
 * because that is exactly the window in which a PID can be recycled.
 */
async function revalidateOwnership(ownership, stage, {
  platform,
  inspect,
  enumerateProcesses,
  rootPidIsAlive,
  processStartMarker,
}) {
  let inspection;
  try {
    inspection = await inspect(ownership.identityRow, {
      platform,
      ...(enumerateProcesses ? { enumerateProcesses } : {}),
    });
  } catch (error) {
    inspection = {
      verdict: 'unknown',
      reason: `process_tree_inspection_failed:${error?.message || error}`,
      root: publicOwnership(ownership),
      members: [],
      groupId: ownership.groupId,
    };
  }
  let state = classifyTreeInspection(inspection);
  let method = 'process-tree';
  let note = null;

  if (state === 'indeterminate') {
    // The tree inspector cannot render a verdict on this host (unsupported
    // platform, un-enumerable group, or a process recorded before identities
    // were captured). Fall back to a FRESH read of the root PID start marker,
    // taken at this instant - still a re-validation performed now, not a reuse
    // of the pre-grace inspection. It proves the root, not the whole tree, so
    // the evidence says exactly that.
    const alive = rootPidIsAlive(ownership.pid);
    if (!alive) {
      state = 'exited';
      method = 'root-start-marker';
      note = 'root_pid_not_alive';
    } else {
      const liveMarker = processStartMarker(ownership.pid, platform);
      method = 'root-start-marker';
      if (!ownership.startedAt || !liveMarker) {
        state = 'indeterminate';
        note = 'root_start_marker_unavailable';
      } else if (liveMarker !== ownership.startedAt) {
        state = 'mismatch';
        note = 'root_start_marker_changed';
      } else {
        state = 'owned';
        note = 'root_identity_only_descendants_unproven';
      }
    }
  }

  return {
    stage,
    state,
    method,
    note,
    verdict: inspection?.verdict ?? null,
    reason: inspection?.reason ?? null,
    root: inspection?.root ?? null,
    members: inspection?.members ?? [],
    groupId: inspection?.groupId ?? ownership.groupId,
  };
}

/**
 * Terminate an owned build process tree and return structured evidence.
 *
 * This primitive is deliberately mechanical. It signals, waits, re-validates,
 * escalates or refuses, and reports what happened. It does NOT decide what
 * "cancelled" means: the regular-build state machine and the self-build state
 * machine each read this evidence and reach their own conclusion.
 *
 * @param ownership   descriptor from createOwnedProcessOwnership(), captured at launch
 * @param reason      free-text reason recorded in the evidence
 * @param gracePolicy {graceMs, forceWaitMs, pollMs, platform, log}
 * @param hooks       injectable seams (process inspection/signalling/waiting)
 */
export async function terminateOwnedBuildProcessTree(ownership, reason, gracePolicy = {}, hooks = {}) {
  const policy = {
    graceMs: Number.isFinite(gracePolicy.graceMs) ? gracePolicy.graceMs : BUILD_CANCELLATION_GRACE_POLICY.graceMs,
    forceWaitMs: Number.isFinite(gracePolicy.forceWaitMs)
      ? gracePolicy.forceWaitMs
      : BUILD_CANCELLATION_GRACE_POLICY.forceWaitMs,
    pollMs: Number.isFinite(gracePolicy.pollMs) ? gracePolicy.pollMs : BUILD_CANCELLATION_GRACE_POLICY.pollMs,
  };
  const platform = gracePolicy.platform || ownership?.platform || process.platform;
  const log = gracePolicy.log || null;
  const {
    inspect = inspectOwnedProcessTree,
    enumerateProcesses = null,
    rootPidIsAlive = () => false,
    processStartMarker = () => null,
    gracefulStop = () => false,
    forceKill = () => false,
    waitForExit = async () => false,
    isAlive = () => false,
  } = hooks;

  const steps = [];
  const inspections = [];
  const evidence = (outcome, extra = {}) => ({
    reason: String(reason || 'cancellation'),
    outcome,
    terminated: false,
    forceKillAttempted: false,
    forceKillRefused: false,
    refusalReason: null,
    gracefulSignalSent: false,
    gracePolicy: policy,
    ownership: publicOwnership(ownership),
    inspections,
    steps,
    ...extra,
  });

  if (!ownership?.pid) {
    return evidence(OWNED_TERMINATION_OUTCOMES.ownershipUnavailable, {
      refusalReason: 'owned_process_identity_unavailable',
    });
  }

  const revalidateArgs = { platform, inspect, enumerateProcesses, rootPidIsAlive, processStartMarker };

  // STEP 1 - inspect before the graceful signal.
  const before = await revalidateOwnership(ownership, 'pre-graceful', revalidateArgs);
  inspections.push(before);
  if (before.state === 'exited') {
    steps.push({ step: 'pre-graceful-inspection', detail: 'owned process already exited' });
    return evidence(OWNED_TERMINATION_OUTCOMES.alreadyExited, { terminated: true });
  }
  if (before.state !== 'owned') {
    steps.push({ step: 'pre-graceful-inspection', detail: `refused: ${before.state}` });
    return evidence(OWNED_TERMINATION_OUTCOMES.refusedBeforeGraceful, {
      refusalReason: before.note || before.reason || before.state,
    });
  }

  // STEP 2 - graceful signal.
  const target = { pid: ownership.pid, processGroup: ownership.processGroup, child: ownership.child };
  const gracefulSignalSent = gracefulStop(target, { log, platform }) === true;
  steps.push({ step: 'graceful-signal', detail: gracefulSignalSent ? 'sent' : 'not-accepted' });

  // STEP 3 - wait the grace period.
  const stoppedGracefully = await waitForExit(target, {
    timeoutMs: policy.graceMs,
    pollMs: policy.pollMs,
    isAlive,
  });
  if (stoppedGracefully) {
    steps.push({ step: 'grace-wait', detail: 'exited during grace period' });
    return evidence(OWNED_TERMINATION_OUTCOMES.stoppedAfterGraceful, { terminated: true, gracefulSignalSent });
  }
  steps.push({ step: 'grace-wait', detail: 'still present after grace period' });

  // STEP 4 - RE-VALIDATE EXACT IDENTITY IMMEDIATELY BEFORE THE FORCE KILL.
  // This is the whole point of the primitive. The pre-graceful inspection is
  // now stale: the owned root may have exited during the wait and the OS may
  // have handed its PID to an unrelated process. Nothing below may rely on the
  // step-1 result.
  const beforeForce = await revalidateOwnership(ownership, 'pre-force-kill', revalidateArgs);
  inspections.push(beforeForce);
  if (beforeForce.state === 'exited') {
    steps.push({ step: 'pre-force-inspection', detail: 'owned process exited before forced escalation' });
    return evidence(OWNED_TERMINATION_OUTCOMES.alreadyExited, { terminated: true, gracefulSignalSent });
  }
  if (beforeForce.state !== 'owned') {
    steps.push({ step: 'pre-force-inspection', detail: `force kill refused: ${beforeForce.state}` });
    return evidence(OWNED_TERMINATION_OUTCOMES.forceKillRefused, {
      gracefulSignalSent,
      forceKillRefused: true,
      refusalReason: beforeForce.note || beforeForce.reason || beforeForce.state,
    });
  }

  // STEP 5 - force kill, then prove it.
  forceKill(ownership.pid, ownership.child, ownership.label, { log, processGroup: ownership.processGroup });
  steps.push({ step: 'force-kill', detail: 'issued after re-validated ownership' });
  const stoppedAfterForce = await waitForExit(target, {
    timeoutMs: policy.forceWaitMs,
    pollMs: policy.pollMs,
    isAlive,
  });
  if (stoppedAfterForce) {
    steps.push({ step: 'force-wait', detail: 'exited after forced termination' });
    return evidence(OWNED_TERMINATION_OUTCOMES.stoppedAfterForce, {
      terminated: true,
      gracefulSignalSent,
      forceKillAttempted: true,
    });
  }
  steps.push({ step: 'force-wait', detail: 'still present after forced termination' });
  return evidence(OWNED_TERMINATION_OUTCOMES.unconfirmed, {
    gracefulSignalSent,
    forceKillAttempted: true,
    refusalReason: 'force_kill_did_not_confirm_exit',
  });
}
