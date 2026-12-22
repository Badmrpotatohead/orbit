import { buildCanonicalVerdictResult } from './local-commit-verdict.js';
import {
  failedReason,
  statusForTerminalState,
  TERMINAL_STATES,
} from './terminal-reason.js';

function validParkedWork(value) {
  return value
    && typeof value === 'object'
    && typeof value.ref === 'string'
    && value.ref.trim()
    && typeof value.manifestPath === 'string'
    && value.manifestPath.trim();
}

/**
 * An exact commit reachable from the canonical local ref proves successful
 * integration. It proves Shipped only after remote containment is verified.
 */
export function reachableCommitOutcome({
  candidateReason = {},
  reachability,
  bootIntegrity,
  published,
  publishRequired = false,
} = {}) {
  const commit = String(reachability?.hash || '').trim() || null;
  const shortCommit = commit ? commit.slice(0, 8) : null;

  if (bootIntegrity?.ok === false) {
    const state = TERMINAL_STATES.COMMITTED_NEEDS_REPAIR;
    const detail = String(bootIntegrity.reason || 'Committed boot integrity check failed').trim();
    return {
      state,
      canonicalStatus: statusForTerminalState(state),
      reason: {
        ...candidateReason,
        state,
        headline: `Committed work needs repair before it can ship${shortCommit ? ` · ${shortCommit}` : ''}`,
        nextStep: detail,
        retryable: true,
        evidence: {
          ...(candidateReason?.evidence || {}),
          commit,
          commitReachable: true,
          bootIntegrity,
          canonicalVerdict: buildCanonicalVerdictResult({
            terminalState: state,
            commitEvidence: reachability,
          }),
        },
      },
    };
  }

  // #6531 completes the decision recorded in 4a5cd1c7e ("Commit-only local
  // integration remains shipped"): publication is a completion requirement ONLY
  // for projects whose git-publish policy is push-upstream. For commit-only and
  // disabled projects an unproven or absent upstream must never hold a
  // reachable canonical commit below Shipped, so the policy short-circuit is
  // load-bearing — do not delete it back to a bare publish-state comparison.
  const publishComplete = !publishRequired || published?.state === 'SHIPPED';
  const state = publishComplete
    ? TERMINAL_STATES.SHIPPED
    : TERMINAL_STATES.INTEGRATED_NOT_PUBLISHED;
  const canonicalVerdict = buildCanonicalVerdictResult({
    terminalState: state,
    commitEvidence: reachability,
    publishEvidence: published,
  });
  return {
    state,
    canonicalStatus: statusForTerminalState(state),
    reason: {
      ...candidateReason,
      state,
      headline: publishComplete
        ? (String(candidateReason?.state || '').toUpperCase() === TERMINAL_STATES.SHIPPED
            && candidateReason?.headline
            ? candidateReason.headline
            : `Shipped${shortCommit ? ` · ${shortCommit}` : ''}`)
        : `Integrated, not published${shortCommit ? ` · ${shortCommit}` : ''}`,
      evidence: {
        ...(candidateReason?.evidence || {}),
        commit,
        commitReachable: reachability?.reachable === true,
        upstreamRef: published?.upstream?.ref || null,
        publish: published,
        claimedTerminalState: String(candidateReason?.state || '').toUpperCase() || null,
        claimedTerminalHeadline: candidateReason?.headline || null,
        canonicalVerdict,
      },
    },
  };
}

/**
 * A relaunch failure must not erase a safely parked held commit. Returning a
 * COMMIT_HELD reason keeps the recovery sweep active and the dashboard honest.
 */
export function heldRetryLaunchFailureReason(metadata, {
  launchAttemptId = null,
  failureStage = 'process_spawn',
  failureReason = null,
  attempt = null,
  maxAttempts = null,
  failedAt = null,
} = {}) {
  const parkedWork = metadata?.heldCommitRetry?.parkedWork || metadata?.heldCommitParking || null;
  if (!validParkedWork(parkedWork)) return null;
  const heldPaths = Array.isArray(parkedWork.paths) ? parkedWork.paths.filter(Boolean) : [];
  return {
    state: TERMINAL_STATES.COMMIT_HELD,
    headline: `Work is still safely parked; the recovery launch failed after ${attempt || maxAttempts || 1} attempts.`,
    nextStep: 'Orbit will retry the parked-work recovery without rerunning or discarding the completed work.',
    retryable: true,
    evidence: {
      source: 'completion-finalization-coordinator',
      writer: 'launch-retry-coordinator',
      launchAttemptId,
      failureStage: String(failureStage || 'process_spawn'),
      failureReason: failureReason || null,
      attempt,
      maxAttempts,
      failedAt,
      heldPaths,
      parkedWork,
      parkingLocation: parkedWork.manifestPath,
      recoverable: true,
      sharedTreeCleaned: true,
      staleContentCommitted: false,
    },
  };
}

/**
 * Canonical evidence sometimes contains only the generic word "Failed" even
 * though it also stores the exit code or log tail. Preserve that concrete cause
 * in the terminal headline and evidence.
 */
export function specificCanonicalFailureReason(recordedReason, {
  summary = null,
  exitCode = null,
  signal = null,
  logTail = null,
} = {}) {
  const existing = recordedReason && typeof recordedReason === 'object' && !Array.isArray(recordedReason)
    ? recordedReason
    : null;
  const headline = String(existing?.headline || '').trim();
  if (existing && headline && !/^(?:failed|the run failed)\.?$/i.test(headline)) return existing;
  const existingEvidence = existing?.evidence && typeof existing.evidence === 'object'
    ? existing.evidence
    : {};
  const specific = failedReason({
    logTail: logTail || existingEvidence.logTail || summary || '',
    exitCode: exitCode ?? existingEvidence.exitCode ?? null,
    signal: signal ?? existingEvidence.signal ?? null,
  });
  return {
    ...(existing || {}),
    ...specific,
    evidence: {
      ...existingEvidence,
      ...specific.evidence,
    },
  };
}
