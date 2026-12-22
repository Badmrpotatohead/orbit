import { currentShadowServerInstanceId } from './job-lifecycle-ledger.js';
import { createProcessLease } from './process-lease-authority.js';
import { liveRegisteredProcessHandle, processStartIdentityAsync } from './process-identity-authority.js';
import {
  canonicalOwnershipGrant,
  describeOwnershipTupleMismatch,
} from './ownership-grant-comparator.js';
import {
  OWNERSHIP_STATES,
  attachProcessIdentity,
  attachProcessStartIdentity,
  establishLaunchIntent,
  mintProcessOwnershipGrant,
  readActiveProcessOwnershipGrant,
  readProcessRuntimeBudget,
  reconcilePriorInstanceProcesses,
  releaseProcessOwnership,
  terminateVerifiedOrbitProcess,
} from './verified-process-ownership.js';

function positiveInteger(value) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function requiredText(value) {
  const text = String(value || '').trim();
  return text || null;
}

const UNKNOWN_CLEANUP_REASON = /(?:unknown|indeterminate|unavailable|live-verified-ownership-required|durable-runner-identity-required|missing-ownership-record)/i;
const FAILED_CLEANUP_REASON = /(?:not-accepted|database-error|failed|exception)/i;

const BROKER_GRANT_REFUSALS = new Set([
  'termination-grant-missing',
  'termination-grant-mismatched',
  'termination-grant-invalid',
  'termination-grant-missing-or-mismatched',
]);

/**
 * Turn a refused verified termination into something an operator can act on.
 *
 * A broker grant refusal used to surface as the bare string
 * `force-signal-not-accepted`, which says only that the kill did not happen. The
 * broker already reports WHICH grant fields disagreed and what each side holds;
 * this lifts that out of the per-signal evidence so the cleanup log, the parked
 * close log and the shutdown survivor list all name the exact mismatch.
 *
 * It never softens the outcome: a described mismatch is still a refusal, the
 * ownership record is still retained, and the process is still assumed alive.
 */
export function describeVerifiedTerminationRefusal(result) {
  if (!result || result.ok === true) return null;
  const attempts = Array.isArray(result.evidence?.signalAttempts) ? result.evidence.signalAttempts : [];
  const grantRefusals = attempts
    .filter(attempt => BROKER_GRANT_REFUSALS.has(String(attempt?.brokerEvidence?.reason || '')))
    .map(attempt => ({
      signal: attempt.signal || null,
      reason: attempt.brokerEvidence.reason,
      mismatches: Array.isArray(attempt.brokerEvidence.mismatches) ? [...attempt.brokerEvidence.mismatches] : [],
      suppliedOwnership: attempt.brokerEvidence.suppliedOwnership || null,
      brokerOwnership: attempt.brokerEvidence.brokerOwnership || null,
    }));
  const tupleMismatch = Array.isArray(result.evidence?.mismatches) && result.evidence.mismatches.length
    ? [...result.evidence.mismatches]
    : null;
  if (!grantRefusals.length && !tupleMismatch) {
    return { reason: result.reason || 'verified-termination-refused', ownershipRetained: true };
  }
  const fields = [...new Set([
    ...(tupleMismatch || []),
    ...grantRefusals.flatMap(refusal => refusal.mismatches),
  ])];
  return {
    reason: result.reason || 'verified-termination-refused',
    ownershipRetained: true,
    processAssumedAlive: true,
    mismatchedFields: fields,
    grantRefusals,
    // Deliberately imperative: this is the line an operator reads in the log.
    action: fields.length
      ? `Ownership grant disagreement on ${fields.join(', ')}. The process is still owned and still assumed alive; do not settle or free its slot. Let it finish, stop it from the runtime review, or end the OS process directly.`
      : 'Verified termination was refused. The process is still owned and still assumed alive; do not settle or free its slot.',
  };
}

/**
 * Build the inspectable shutdown result consumed by Electron before it stops
 * the exact Orbit server process. Refusal and uncertainty are safe survivor
 * decisions, not permission to widen the signal to the server's descendants.
 */
export function aggregateVerifiedRunnerCleanup(decisions = []) {
  const aggregate = {
    total: decisions.length,
    verifiedTermination: [],
    alreadyGone: [],
    refused: [],
    unknown: [],
    failed: [],
    survivors: [],
  };

  for (const decision of decisions) {
    const result = decision?.result || {};
    let outcome;
    if (result.ok === true && result.alreadyGone === true) outcome = 'alreadyGone';
    else if (result.ok === true) outcome = 'verifiedTermination';
    else if (FAILED_CLEANUP_REASON.test(String(result.reason || ''))) outcome = 'failed';
    else if (UNKNOWN_CLEANUP_REASON.test(String(result.reason || ''))) outcome = 'unknown';
    else outcome = 'refused';

    const refusal = ['verifiedTermination', 'alreadyGone'].includes(outcome)
      ? null
      : describeVerifiedTerminationRefusal(result);
    const evidence = {
      sessionId: decision?.sessionId || null,
      queueRowId: positiveInteger(decision?.queueRowId),
      pid: positiveInteger(decision?.pid),
      outcome,
      reason: result.reason || (result.ok ? 'verified-termination-requested' : 'ownership-refused'),
      evidence: result.evidence || null,
      ...(refusal ? { cleanupFailure: refusal } : {}),
    };
    aggregate[outcome].push(evidence);
    if (!['verifiedTermination', 'alreadyGone'].includes(outcome)) {
      aggregate.survivors.push(evidence);
    }
  }

  return {
    ...aggregate,
    preservedSurvivors: [...aggregate.survivors],
    grantMismatches: aggregate.survivors
      .filter(survivor => survivor.cleanupFailure?.mismatchedFields?.length)
      .map(survivor => ({
        sessionId: survivor.sessionId,
        queueRowId: survivor.queueRowId,
        pid: survivor.pid,
        mismatchedFields: survivor.cleanupFailure.mismatchedFields,
        action: survivor.cleanupFailure.action,
      })),
    complete: aggregate.survivors.length === 0,
  };
}

export function prepareVerifiedRunnerLaunch(db, {
  queueRowId,
  project,
  runToken,
  launchAttemptId,
  sessionId,
  runnerType,
  maxDurationMs,
  now = Date.now(),
  serverInstanceId = currentShadowServerInstanceId,
  isProcessLive,
} = {}) {
  const identity = {
    queueRowId: positiveInteger(queueRowId),
    project: requiredText(project),
    runToken: requiredText(runToken),
    launchAttemptId: requiredText(launchAttemptId),
    sessionId: requiredText(sessionId),
    runnerType: requiredText(runnerType),
    serverInstanceId: requiredText(serverInstanceId),
  };
  const missing = Object.entries(identity).filter(([, value]) => value == null).map(([key]) => key);
  if (missing.length) return { ok: false, reason: `missing-launch-identity:${missing.join(',')}` };

  const lease = createProcessLease({
    queueRowId: identity.queueRowId,
    maxDurationMs,
    startedAt: new Date(typeof now === 'number' ? now : Date.parse(now)).toISOString(),
    serverInstanceId: identity.serverInstanceId,
  });
  const established = establishLaunchIntent(db, {
    ...identity,
    leaseDeadline: lease.absoluteDeadline,
    maxAttemptDeadline: lease.absoluteDeadline,
    maxDurationMs: lease.maxDurationMs,
    now,
    isProcessLive,
  });
  if (!established.ok) return established;
  lease.absoluteDeadline = established.leaseDeadline;
  lease.maxDurationMs = established.configuredBudgetMs;
  return { ok: true, identity, lease, intentToken: established.intentToken, registered: false };
}

/**
 * The one authoritative ownership grant for a launch attempt.
 *
 * Every producer -- inspection, broker installation, registration and verified
 * termination -- derives its tuple from here, so there is exactly one place a
 * deadline can come from and no path on which registration can invent a second
 * one from the clock (#7222).
 */
export function authoritativeLaunchGrant(prepared, proof) {
  if (!prepared?.ok || !prepared.identity || !prepared.lease) return null;
  return canonicalOwnershipGrant({
    ...prepared.identity,
    intentToken: prepared.intentToken,
    pid: positiveInteger(proof?.pid),
    processStartIdentity: requiredText(proof?.processStartIdentity) || '',
    leaseDeadline: prepared.lease.absoluteDeadline,
    maxAttemptDeadline: prepared.lease.absoluteDeadline,
  });
}

/** Cheapest possible liveness signal: no subprocess, no inspector, no cache. */
function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return error?.code === 'EPERM';
  }
}

export async function inspectVerifiedRunnerProcess(prepared, {
  pid,
  inspectIdentity = processStartIdentityAsync,
  hasLiveHandle = liveRegisteredProcessHandle,
  isPidAlive = pidIsAlive,
  now = Date.now(),
} = {}) {
  if (!prepared?.ok || prepared.registered) return { ok: false, reason: 'valid-unregistered-launch-intent-required' };
  const numericPid = positiveInteger(pid);
  if (!numericPid) return { ok: false, reason: 'positive-process-pid-required' };
  const runToken = requiredText(prepared.identity?.runToken);
  const observedAt = new Date(typeof now === 'number' ? now : Date.parse(now)).toISOString();

  // FAIL-CLOSED IS THE POINT (#6475b), AND IT IS SATISFIED BY BETTER EVIDENCE.
  //
  // The rule this gate enforces is "a launch may only register against proof
  // that this pid is the process Orbit just created". The OS start timestamp was
  // one way to obtain that proof, not the proof itself -- and on Windows it is
  // the expensive, remote, serialized way: an out-of-process PowerShell
  // inspector answering one request at a time at ~600ms, whose 5s request
  // timeout tears down its whole helper generation and rejects every request in
  // flight with it. On 2026-08-29 that refused every launch across six projects
  // while the agents were already doing real work.
  //
  // Orbit already holds something strictly better and free: the OS child handle
  // from its own spawn. While that handle is open the OS cannot recycle the pid,
  // so the answer is local and certain. Tier 1 requires BOTH the run token and a
  // live handle, so a stale token, a dead handle, and a recycled pid all still
  // refuse.
  //
  // The handle is boot-scoped. The OS start identity is still what answers
  // cross-boot questions once the handles are gone, so it is stamped onto the
  // row LAZILY, after registration, off the launch path (see
  // commitVerifiedRunnerProcess). Nothing retries that stamp: if it never lands,
  // the honest consequence is that a process from a dead boot cannot be proven
  // and is left alone -- exactly what happens today.
  if (runToken && hasLiveHandle({ pid: numericPid, registrationToken: runToken })) {
    return {
      ok: true,
      proof: Object.freeze({
        pid: numericPid,
        processStartIdentity: null,
        handleRegistrationToken: runToken,
        evidence: 'live-child-handle',
        observedAt,
      }),
      // Empty processStartIdentity, never fabricated: this launch has not been
      // stamped yet. The broker treats the grant tuple as an opaque identity
      // and is fenced by intentToken/launchAttemptId/sessionId/runToken/pid.
      grant: authoritativeLaunchGrant(prepared, { pid: numericPid }),
    };
  }

  // No handle (a caller that did not spawn this process, or a different boot).
  // Fall back to the OS inspector -- ONE probe, no retry. The four-attempt loop
  // that used to live here existed only because a single slow inspector answer
  // refused a demonstrably-live child; the handle now answers that case without
  // asking the inspector at all.
  const probe = await inspectIdentity(numericPid, { withDetail: true });
  const processStartIdentity = typeof probe === 'string' || probe == null ? probe : probe.identity;
  const identityDetail = probe && typeof probe === 'object' ? (probe.reason ?? null) : null;
  if (!processStartIdentity) {
    const pidGone = !isPidAlive(numericPid);
    return {
      ok: false,
      reason: 'process-start-identity-unavailable',
      // Carried so the refusal can say WHY. Without it, "the inspector timed
      // out" and "the process was already gone" are indistinguishable in the
      // operator log, which is exactly how this defect stayed unexplained.
      detail: pidGone ? `pid-exited-during-probe:${identityDetail || 'unknown'}` : (identityDetail || 'unknown'),
      attempts: 1,
    };
  }
  return {
    ok: true,
    proof: Object.freeze({
      pid: numericPid,
      processStartIdentity,
      evidence: 'os-process-start-identity',
      observedAt,
    }),
    grant: authoritativeLaunchGrant(prepared, { pid: numericPid, processStartIdentity }),
  };
}

export async function verifyExactRunnerProcessIdentity(proof, {
  inspectIdentity = processStartIdentityAsync,
  isPidAlive = pidIsAlive,
  hasLiveHandle = liveRegisteredProcessHandle,
} = {}) {
  const pid = positiveInteger(proof?.pid);
  const expected = requiredText(proof?.processStartIdentity);
  const handleToken = requiredText(proof?.handleRegistrationToken);
  if (!pid || (!expected && !handleToken)) return { ok: false, live: null, reason: 'exact-process-proof-required' };
  // Same-boot proof first, for the same reason registration prefers it: the
  // open child handle answers locally and certainly, and the inspector cannot
  // improve on it.
  if (handleToken && hasLiveHandle({ pid, registrationToken: handleToken })) {
    return { ok: true, live: true, conclusivelyDead: false, reason: 'exact-process-handle-live' };
  }
  if (!isPidAlive(pid)) return { ok: true, live: false, conclusivelyDead: true, reason: 'exact-process-dead' };
  // The handle is gone but the pid is not. Without a stored OS identity there is
  // nothing left to compare, so refuse rather than guess.
  if (!expected) return { ok: false, live: null, reason: 'process-start-identity-unknown', detail: 'handle-released-before-stamp' };
  const observed = await inspectIdentity(pid, { withDetail: true, forceRefresh: true });
  const identity = typeof observed === 'string' || observed == null ? observed : observed.identity;
  const detail = observed && typeof observed === 'object' ? observed.reason : null;
  if (!identity) {
    return { ok: false, live: null, reason: 'process-start-identity-unknown', detail: detail || 'unknown' };
  }
  if (identity !== expected) {
    return {
      ok: true,
      live: false,
      conclusivelyDead: true,
      pidReused: true,
      reason: 'process-start-identity-mismatch',
      observedIdentity: identity,
    };
  }
  return { ok: true, live: true, conclusivelyDead: false, reason: 'exact-process-identity-live', observedIdentity: identity };
}

export function commitVerifiedRunnerProcess(db, prepared, proof, {
  registrationEvidence,
  // The exact grant the broker was asked to install. Registration commits
  // against THIS tuple or refuses; it never derives a fresh one (#7222).
  authoritativeGrant = null,
  now = Date.now(),
  // Lazy stamping is a single fire-and-forget attempt, never a retry loop, a
  // watcher, or a sweep (Constitution 1.2). Tests pass false.
  stampProcessStartIdentity = true,
  inspectIdentity = processStartIdentityAsync,
} = {}) {
  if (!prepared?.ok || prepared.registered) return { ok: false, reason: 'valid-unregistered-launch-intent-required' };
  const numericPid = positiveInteger(proof?.pid);
  const processStartIdentity = requiredText(proof?.processStartIdentity);
  const handleRegistrationToken = requiredText(proof?.handleRegistrationToken);
  // Registration commits on pid + (OS start identity OR live handle + run
  // token). It never commits on pid alone.
  if (!numericPid || (!processStartIdentity && !handleRegistrationToken)) {
    return { ok: false, reason: 'exact-process-proof-required' };
  }
  if (!processStartIdentity && handleRegistrationToken !== requiredText(prepared.identity?.runToken)) {
    return { ok: false, reason: 'exact-process-proof-required' };
  }
  const derivedGrant = authoritativeLaunchGrant(prepared, proof);
  const suppliedGrant = authoritativeGrant ? canonicalOwnershipGrant(authoritativeGrant) : null;
  if (authoritativeGrant && !suppliedGrant) {
    return { ok: false, reason: 'authoritative-ownership-grant-required' };
  }
  const grant = suppliedGrant || derivedGrant;
  if (!grant) return { ok: false, reason: 'authoritative-ownership-grant-required' };
  if (suppliedGrant) {
    const supplyDivergence = describeOwnershipTupleMismatch(suppliedGrant, derivedGrant);
    if (supplyDivergence) {
      return {
        ok: false,
        reason: 'authoritative-ownership-grant-mismatch',
        mismatches: supplyDivergence.fields,
        detail: supplyDivergence.detail,
      };
    }
  }
  const attached = attachProcessIdentity(db, {
    queueRowId: prepared.identity.queueRowId,
    intentToken: prepared.intentToken,
    pid: numericPid,
    processStartIdentity: processStartIdentity || null,
    registrationEvidence: {
      ...registrationEvidence,
      intentToken: prepared.intentToken,
      processProofEvidence: proof?.evidence || (processStartIdentity ? 'os-process-start-identity' : 'live-child-handle'),
      processHandleProof: processStartIdentity ? false : true,
    },
    authoritativeGrant: grant,
    now,
  });
  if (!attached.ok) return attached;
  // Identity comes from the grant; only the accounting fields come from the
  // registration write. If those two ever disagreed the broker would refuse
  // every later signal, so assert it here instead of discovering it at kill
  // time.
  const ownership = Object.freeze({
    ...grant,
    leaseDeadline: attached.leaseDeadline,
    maxAttemptDeadline: attached.maxAttemptDeadline,
    configuredBudgetMs: attached.runtimeBudget.configuredBudgetMs,
    cumulativeConsumedRuntimeMs: attached.runtimeBudget.cumulativeConsumedRuntimeMs,
    activeIntervalStartedAt: attached.runtimeBudget.activeIntervalStartedAt,
  });
  const registrationDivergence = describeOwnershipTupleMismatch(ownership, grant);
  if (registrationDivergence) {
    return {
      ok: false,
      reason: 'registration-grant-divergence',
      mismatches: registrationDivergence.fields,
      detail: registrationDivergence.detail,
    };
  }
  prepared.registered = true;
  prepared.lease.startedAt = attached.runtimeBudget.activeIntervalStartedAt;
  prepared.lease.absoluteDeadline = attached.leaseDeadline;
  prepared.ownership = ownership;
  if (!processStartIdentity && stampProcessStartIdentity !== false) {
    void stampVerifiedRunnerProcessIdentity(db, prepared.ownership, { inspectIdentity }).catch(() => {});
  }
  return { ok: true, ownership: prepared.ownership, grant, grantFingerprint: attached.grantFingerprint || null };
}

/**
 * Fill in the OS start identity AFTER the row exists, off the launch path.
 *
 * It is only needed to answer cross-boot questions once the child handles are
 * gone; nothing on this boot waits for it. One probe, one guarded write, no
 * retry -- if it never lands, a process from a dead boot cannot be proven and is
 * left alone, which is already what happens today.
 */
export async function stampVerifiedRunnerProcessIdentity(db, ownership, {
  inspectIdentity = processStartIdentityAsync,
} = {}) {
  const pid = positiveInteger(ownership?.pid);
  const queueRowId = positiveInteger(ownership?.queueRowId);
  const intentToken = requiredText(ownership?.intentToken);
  if (!pid || !queueRowId || !intentToken) return { ok: false, reason: 'exact-process-proof-required' };
  const probe = await inspectIdentity(pid, { withDetail: true });
  const identity = typeof probe === 'string' || probe == null ? probe : probe.identity;
  if (!identity) {
    return { ok: false, reason: 'process-start-identity-unavailable', detail: (probe && typeof probe === 'object' ? probe.reason : null) || 'unknown' };
  }
  return attachProcessStartIdentity(db, { queueRowId, intentToken, pid, processStartIdentity: identity });
}

export async function registerVerifiedRunnerProcess(db, prepared, options = {}) {
  const inspected = options.processIdentityProof
    ? { ok: true, proof: options.processIdentityProof }
    : await inspectVerifiedRunnerProcess(prepared, options);
  if (!inspected.ok) return inspected;
  return commitVerifiedRunnerProcess(db, prepared, inspected.proof, {
    ...options,
    authoritativeGrant: options.authoritativeGrant
      || inspected.grant
      || authoritativeLaunchGrant(prepared, inspected.proof),
  });
}

export async function terminateVerifiedRunnerIdentity(db, {
  queueRowId,
  pid,
}, {
  reason,
  policy,
  killImpl,
  forceKillImpl,
  verifyImpl,
  graceMs,
  log,
  revalidate,
} = {}) {
  const numericQueueRowId = positiveInteger(queueRowId);
  const numericPid = positiveInteger(pid);
  if (!numericQueueRowId || !numericPid) return { ok: false, reason: 'durable-runner-identity-required' };
  return terminateVerifiedOrbitProcess(db, {
    queueRowId: numericQueueRowId,
    pid: numericPid,
    reason,
    policy,
    killImpl,
    forceKillImpl,
    verifyImpl,
    graceMs,
    log,
    revalidate,
  });
}

export function releaseVerifiedRunnerProcess(db, ownership, reason = 'process-exited', { now = Date.now() } = {}) {
  const normalized = ownership?.registered && ownership?.ownership
    ? ownership.ownership
    : ownership?.identity
      ? { ...ownership.identity, intentToken: ownership.intentToken }
    : ownership;
  if (!normalized?.queueRowId) return { ok: false, reason: 'ownership-required' };
  return releaseProcessOwnership(db, {
    ...normalized,
    pid: normalized.pid || null,
    reason,
    now,
  });
}

export function readVerifiedRunnerRuntimeBudget(db, ownership, { now = Date.now() } = {}) {
  if (!ownership?.queueRowId || !ownership?.pid) {
    return { ok: false, reason: 'live-verified-ownership-required' };
  }
  return readProcessRuntimeBudget(db, {
    queueRowId: ownership.queueRowId,
    pid: ownership.pid,
    expectedOwnership: ownership,
    now,
  });
}

export function recoverVerifiedRunnerOwnership(db, {
  queueRowId, pid, serverInstanceId = currentShadowServerInstanceId, allowReleased = false,
} = {}) {
  return readActiveProcessOwnershipGrant(db, { queueRowId, pid, serverInstanceId, allowReleased });
}

export async function terminateVerifiedRunnerEntry(db, entry, {
  reason,
  policy,
  killImpl,
  forceKillImpl,
  verifyImpl,
  graceMs,
  log,
} = {}) {
  const ownership = entry?._verifiedOwnership || null;
  const pid = positiveInteger(entry?.pid);
  if (!ownership || !pid) return { ok: false, reason: 'live-verified-ownership-required' };
  return terminateVerifiedOrbitProcess(db, {
    queueRowId: ownership.queueRowId,
    pid,
    reason,
    policy,
    expectedOwnership: ownership,
    killImpl,
    forceKillImpl,
    verifyImpl,
    graceMs,
    log,
  });
}

export async function reconcileVerifiedRunnerProcesses(db, {
  serverInstanceId = currentShadowServerInstanceId,
  verifyImpl,
  killImpl,
  forceKillImpl,
  graceMs,
  maxReconcileMs,
  log,
  // Adoption is the default: see reconcilePriorInstanceProcesses. Only a
  // verified-owned, live, unexpired process ever reaches this predicate.
  canAdopt = () => true,
  preserveRegistrationOwner = () => false,
  deferToExitDelivery = () => false,
  onAdopt,
  onRuntimeReviewRequired,
} = {}) {
  return reconcilePriorInstanceProcesses(db, {
    serverInstanceId,
    verifyImpl,
    killImpl,
    forceKillImpl,
    graceMs,
    maxReconcileMs,
    log,
    canAdopt,
    preserveRegistrationOwner,
    deferToExitDelivery,
    onAdopt,
    onRuntimeReviewRequired,
  });
}

export { OWNERSHIP_STATES, mintProcessOwnershipGrant };
