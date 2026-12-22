import {
  getLaunchAttempt,
  markLaunchAttemptReconciliationBlocked,
  transitionLaunchAttemptAuthority,
} from './launch-attempt-settlement.js';
import {
  commitVerifiedRunnerProcess,
  inspectVerifiedRunnerProcess,
  mintProcessOwnershipGrant,
  verifyExactRunnerProcessIdentity,
} from './verified-process-runtime.js';
import { describeOwnershipTupleMismatch } from './ownership-grant-comparator.js';
import { recordBrokerProcessOwner } from './broker-exit-delivery.js';

const DEFAULT_RECONCILIATION_TIMEOUT_MS = 30_000;
const DEFAULT_RECONCILIATION_POLL_MS = 100;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function defaultEmit(event) {
  console.log(`[launch-authority] ${JSON.stringify(event)}`);
}

function transition(db, identity, options, emit) {
  return transitionLaunchAttemptAuthority(db, {
    queueRowId: identity.queueRowId,
    launchAttemptId: identity.launchAttemptId,
    emit,
    ...options,
  });
}

async function verifyExactUntilSettled(proof, {
  verifyExactIdentity,
  deadlineAt,
  pollMs,
} = {}) {
  let last = null;
  do {
    last = await verifyExactIdentity(proof);
    if (last.live === true || last.conclusivelyDead === true) return last;
    if (Date.now() >= deadlineAt) break;
    await sleep(pollMs);
  } while (Date.now() < deadlineAt);
  return last || { ok: false, live: null, reason: 'process-identity-unavailable' };
}

/**
 * Does this broker answer actually acknowledge the grant we issued?
 *
 * An `accepted: true` on its own is not enough. #7222 -- a late or replayed
 * answer can arrive for a different control request, and a broker that
 * installed a different tuple would report acceptance of THAT tuple. Reconcile
 * the same request id, the same canonical payload hash, and (when the broker
 * echoes it) the same immutable attempt deadline before anything is declared
 * registered. Anything ambiguous is refused, never tolerated.
 */
function acknowledgementMatchesIssuedGrant(outcome, issued, grant) {
  if (outcome?.accepted !== true) return { ok: false, reason: 'grant-not-accepted' };
  if (!issued?.requestId || !issued?.payloadHash) {
    return { ok: false, reason: 'grant-request-not-issued' };
  }
  const requestId = String(outcome.requestId ?? '');
  const payloadHash = String(outcome.payloadHash ?? '');
  if (requestId && requestId !== String(issued.requestId)) {
    return { ok: false, reason: 'grant-acknowledgement-request-mismatch' };
  }
  if (payloadHash && payloadHash !== String(issued.payloadHash)) {
    return { ok: false, reason: 'grant-acknowledgement-payload-mismatch' };
  }
  const acknowledgedDeadline = String(outcome.maxAttemptDeadline ?? '');
  if (acknowledgedDeadline && acknowledgedDeadline !== String(grant.maxAttemptDeadline)) {
    return { ok: false, reason: 'grant-acknowledgement-deadline-mismatch' };
  }
  return { ok: true };
}

/**
 * Install and reconcile the PTY ownership grant before process registration.
 * Its deadline schedules a durable runtime review; it does not grant the broker
 * permission to terminate an owned process. This function never calls ordinary
 * queue failure counters.
 */
export async function establishPtyGrantAuthority({
  db,
  queueRowId,
  launchAttemptId,
  pty,
  prepared,
  pid,
  registrationEvidence = null,
  inspectProcess = inspectVerifiedRunnerProcess,
  verifyExactIdentity = verifyExactRunnerProcessIdentity,
  commitRegistration = commitVerifiedRunnerProcess,
  reconciliationTimeoutMs = DEFAULT_RECONCILIATION_TIMEOUT_MS,
  reconciliationPollMs = DEFAULT_RECONCILIATION_POLL_MS,
  emit = defaultEmit,
} = {}) {
  const identity = { queueRowId: Number(queueRowId), launchAttemptId: String(launchAttemptId || '') };
  if (!db || !identity.queueRowId || !identity.launchAttemptId || !pty || !prepared?.ok) {
    return { ok: false, terminal: false, reason: 'invalid-pty-grant-authority-input' };
  }

  const spawned = transition(db, identity, {
    expectedState: 'CLAIMED',
    nextState: 'SPAWNED_UNGRANTED',
    pid,
    brokerSessionId: pty._brokerSessionId,
    brokerGeneration: pty._brokerGeneration,
    reasonCode: 'exact-pty-child-spawned',
  }, emit);
  if (!spawned.ok) return { ok: false, terminal: false, reason: spawned.reason, attempt: spawned.attempt };

  const inspected = await inspectProcess(prepared, { pid });
  if (!inspected.ok) {
    const exactDead = String(inspected.detail || '').startsWith('pid-exited-during-probe:');
    if (exactDead) {
      const dead = transition(db, identity, {
        expectedState: 'SPAWNED_UNGRANTED',
        nextState: 'DEAD_RETRYABLE',
        pid,
        processStartIdentityResult: inspected.reason,
        reasonCode: 'exact-child-died-before-grant',
        settlementResult: 'retryable',
      }, emit);
      return { ok: false, terminal: true, retryable: true, reason: inspected.reason, detail: inspected.detail ?? null, attempts: inspected.attempts ?? null, attempt: dead.attempt };
    }
    // detail/attempts are carried through so the operator log can distinguish a
    // slow inspector from a process that was already gone (2026-08-29).
    return { ok: false, terminal: false, blocked: true, reason: inspected.reason, detail: inspected.detail ?? null, attempts: inspected.attempts ?? null, attempt: getLaunchAttempt(db, identity.queueRowId, identity.launchAttemptId) };
  }

  // ONE GRANT, MINTED AND PERSISTED BEFORE THE BROKER EVER SEES IT (#7222).
  // Everything downstream -- the broker's installed tuple, the durable
  // ownership row, the in-memory ownership handed to the terminator -- is this
  // exact object. Registration is fenced against its fingerprint and cannot
  // recompute a second one from the clock.
  const minted = mintProcessOwnershipGrant(db, {
    queueRowId: identity.queueRowId,
    intentToken: prepared.intentToken,
    grant: inspected.grant,
  });
  if (!minted.ok) {
    const blockedMint = markLaunchAttemptReconciliationBlocked(db, {
      ...identity,
      reasonCode: minted.reason,
      reconciliationAttempt: 1,
      emit,
    });
    return {
      ok: false,
      terminal: false,
      blocked: true,
      reason: minted.reason,
      detail: minted.detail ?? null,
      mismatches: minted.mismatches ?? null,
      attempt: blockedMint.attempt,
    };
  }
  const authoritativeGrant = minted.grant;

  let grantPending = null;
  let issuedRequest = null;
  const grantResult = await pty.installTerminationGrant(authoritativeGrant, {
    onIssued(request) {
      issuedRequest = { requestId: request.requestId, payloadHash: request.payloadHash };
      grantPending = transition(db, identity, {
        expectedState: 'SPAWNED_UNGRANTED',
        nextState: 'GRANT_PENDING',
        brokerSessionId: request.brokerSessionId,
        brokerGeneration: request.brokerGeneration,
        requestId: request.requestId,
        payloadHash: request.payloadHash,
        pid: request.pid,
        processStartIdentityResult: 'exact-process-identity-probed',
        runTokenFingerprint: request.runTokenFingerprint,
        grantFingerprint: request.grantFingerprint,
        reasonCode: 'durable-grant-request-issued',
      }, emit);
      if (!grantPending.ok) throw new Error(grantPending.reason);
    },
  });
  if (!grantPending?.ok) {
    return { ok: false, terminal: false, blocked: true, reason: grantResult?.reason || 'grant-request-not-issued', attempt: getLaunchAttempt(db, identity.queueRowId, identity.launchAttemptId) };
  }

  let authorityState = 'GRANT_PENDING';
  let outcome = grantResult;
  let reconciliationAttempt = 0;
  const deadlineAt = Date.now() + Math.max(1, Number(reconciliationTimeoutMs) || DEFAULT_RECONCILIATION_TIMEOUT_MS);

  if (outcome?.accepted !== true) {
    const reconciling = transition(db, identity, {
      expectedState: 'GRANT_PENDING',
      nextState: 'RECONCILING',
      reasonCode: outcome?.accepted === false ? 'broker-grant-rejected-reconcile-child' : outcome?.reason || 'broker-control-ambiguous',
      reconciliationAttempt: 1,
    }, emit);
    if (!reconciling.ok) return { ok: false, terminal: false, blocked: true, reason: reconciling.reason, attempt: reconciling.attempt };
    authorityState = 'RECONCILING';
  }

  while (outcome?.accepted == null && Date.now() < deadlineAt) {
    reconciliationAttempt += 1;
    outcome = await pty.queryControlResult(
      issuedRequest?.requestId ?? grantResult.requestId,
      issuedRequest?.payloadHash ?? grantResult.payloadHash,
      Math.min(2_000, Math.max(1, deadlineAt - Date.now())),
    );
    if (outcome?.pending !== true && outcome?.accepted != null) break;
    await sleep(Math.min(reconciliationPollMs, Math.max(1, deadlineAt - Date.now())));
  }

  if (outcome?.accepted === true) {
    const acknowledgement = acknowledgementMatchesIssuedGrant(outcome, issuedRequest ?? {
      requestId: grantResult?.requestId,
      payloadHash: grantResult?.payloadHash,
    }, authoritativeGrant);
    if (!acknowledgement.ok) {
      const ambiguous = markLaunchAttemptReconciliationBlocked(db, {
        ...identity,
        reasonCode: acknowledgement.reason,
        reconciliationAttempt: Math.max(1, reconciliationAttempt),
        emit,
      });
      return {
        ok: false,
        terminal: false,
        blocked: true,
        reason: acknowledgement.reason,
        grant: outcome,
        attempt: ambiguous.attempt,
      };
    }
    recordBrokerProcessOwner(db, { grant: authoritativeGrant,
      brokerSessionId: pty._brokerSessionId, brokerGeneration: pty._brokerGeneration,
      contract: pty._brokerExitContract });
    const liveness = await verifyExactUntilSettled(inspected.proof, {
      verifyExactIdentity,
      deadlineAt,
      pollMs: reconciliationPollMs,
    });
    if (liveness.live === true) {
      const registered = commitRegistration(db, prepared, inspected.proof, {
        registrationEvidence,
        authoritativeGrant,
      });
      if (!registered.ok) {
        if (authorityState === 'GRANT_PENDING') {
          transition(db, identity, {
            expectedState: 'GRANT_PENDING',
            nextState: 'RECONCILING',
            reasonCode: 'grant-accepted-registration-ambiguous',
            reconciliationAttempt: Math.max(1, reconciliationAttempt),
          }, emit);
          authorityState = 'RECONCILING';
        }
        markLaunchAttemptReconciliationBlocked(db, {
          ...identity,
          reasonCode: registered.reason,
          reconciliationAttempt: Math.max(1, reconciliationAttempt),
          emit,
        });
        return { ok: false, terminal: false, blocked: true, reason: registered.reason, grant: outcome, liveness };
      }
      // The runner is "registered" only once the durable ownership matches the
      // acknowledged grant exactly. A divergence here would be invisible until
      // the first kill was refused, so it fails closed instead, keeping the
      // attempt in reconciliation with ownership retained.
      const divergence = describeOwnershipTupleMismatch(registered.ownership, authoritativeGrant);
      if (divergence) {
        markLaunchAttemptReconciliationBlocked(db, {
          ...identity,
          reasonCode: 'registered-grant-divergence',
          reconciliationAttempt: Math.max(1, reconciliationAttempt),
          emit,
        });
        return {
          ok: false,
          terminal: false,
          blocked: true,
          reason: 'registered-grant-divergence',
          detail: divergence.detail,
          mismatches: divergence.fields,
          grant: outcome,
          liveness,
        };
      }
      const running = transition(db, identity, {
        expectedState: authorityState,
        nextState: 'RUNNING_REGISTERED',
        processStartIdentityResult: liveness.reason,
        reasonCode: authorityState === 'RECONCILING' ? 'late-grant-accepted-exact-runner-live' : 'grant-accepted-exact-runner-live',
        reconciliationAttempt,
        settlementResult: 'running-registered',
      }, emit);
      return { ok: running.ok, terminal: running.ok, running: running.ok, reason: running.reason, ownership: registered.ownership, grant: outcome, liveness, attempt: running.attempt };
    }
    if (liveness.conclusivelyDead === true) {
      if (authorityState === 'GRANT_PENDING') {
        transition(db, identity, {
          expectedState: 'GRANT_PENDING',
          nextState: 'RECONCILING',
          reasonCode: 'grant-accepted-child-liveness-check',
          reconciliationAttempt: Math.max(1, reconciliationAttempt),
        }, emit);
        authorityState = 'RECONCILING';
      }
      const dead = transition(db, identity, {
        expectedState: authorityState,
        nextState: 'DEAD_RETRYABLE',
        processStartIdentityResult: liveness.reason,
        reasonCode: liveness.pidReused ? 'exact-child-dead-pid-reused' : 'accepted-grant-exact-child-dead',
        reconciliationAttempt,
        settlementResult: 'retryable',
      }, emit);
      return { ok: false, terminal: true, retryable: true, reason: dead.reason, grant: outcome, liveness, attempt: dead.attempt };
    }
  }

  if (outcome?.accepted === false) {
    const abort = await pty.kill('SIGTERM', {
      queueRowId: identity.queueRowId,
      launchAttemptId: identity.launchAttemptId,
      grantFingerprint: grantPending.attempt?.grant_fingerprint || minted.grantFingerprint,
    });
    const liveness = await verifyExactUntilSettled(inspected.proof, {
      verifyExactIdentity,
      deadlineAt,
      pollMs: reconciliationPollMs,
    });
    if (liveness.conclusivelyDead === true) {
      const dead = transition(db, identity, {
        expectedState: 'RECONCILING',
        nextState: 'DEAD_RETRYABLE',
        processStartIdentityResult: liveness.reason,
        reasonCode: 'rejected-grant-exact-child-dead',
        reconciliationAttempt: Math.max(1, reconciliationAttempt),
        settlementResult: 'retryable',
      }, emit);
      return { ok: false, terminal: true, retryable: true, reason: dead.reason, grant: outcome, abort, liveness, attempt: dead.attempt };
    }
  }

  if (authorityState === 'GRANT_PENDING') {
    const reconciling = transition(db, identity, {
      expectedState: 'GRANT_PENDING',
      nextState: 'RECONCILING',
      reasonCode: outcome?.reason || 'accepted-grant-process-identity-unknown',
      reconciliationAttempt: Math.max(1, reconciliationAttempt),
    }, emit);
    if (reconciling.ok) authorityState = 'RECONCILING';
  }
  const blocked = markLaunchAttemptReconciliationBlocked(db, {
    ...identity,
    reasonCode: outcome?.reason || 'broker-authority-unavailable',
    reconciliationAttempt: Math.max(1, reconciliationAttempt),
    emit,
  });
  return {
    ok: false,
    terminal: false,
    blocked: true,
    reconciliation: true,
    reason: 'RECONCILING_BLOCKED',
    grant: outcome,
    attempt: blocked.attempt,
  };
}

export const PTY_GRANT_RECONCILIATION_OUTCOME = 'BROKER_RECONCILIATION';
