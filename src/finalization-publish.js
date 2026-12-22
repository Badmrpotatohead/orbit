import { normalizeGitPublishPolicy } from './git-publish-state.js';
import { projectConfigForPublicationContract } from './publication-contract.js';
import { guardCommittedBootIntegrity } from './boot-integrity-guard.js';
import { runSerializedPublication } from './repository-publication-queue.js';
import { observeJobLifecycleEvent } from './job-lifecycle-ledger.js';
import { PUBLICATION_SHADOW_EVENTS } from './publication-shadow.js';
import {
  observeAutoPush,
  observeBoundedPublisher,
  observeNormalPublication,
} from './publication-shadow-adapters.js';
import {
  authorizePublicationMutation,
  awaitDeferredPublicationWriterIdentity,
  completePublicationMutation,
  IDENTITY_HYDRATION_PENDING_REASON,
  writerGatePermitsMutation,
  publicationWriterGateRuntime,
  LANE_MODES,
  WRITER_GATE_RESULTS,
} from './publication-writer-gate.js';
import { ProductPublicationAuthorityStore } from './product-publication-authority.js';
import { recoverNonFastForwardPush } from './auto-push-divergence-recovery.js';
import { PublicationWorkspaceStore, _publicationWorkspaceInternals } from './publication-workspace.js';

// Accessed lazily: this module and publication-workspace.js sit in an ESM
// import cycle, and entering the cycle through this module leaves the frozen
// internals object uninitialized at top-level evaluation time.
const comparableWorkspacePath = (p) => _publicationWorkspaceInternals.comparablePath(p);

/**
 * #7577 — the writer gate's refusal, named.
 *
 * Measured 2026-09-16: q12203 #7567, q12210 #7569 and q12209 #7568 each settled
 * with
 *   "[finalize-trace] qN event=publish-result detail=decision=blocked
 *    attempted=false reason=publication writer gate refused mutation
 *    (authority_unavailable) persisted=false"
 * and nothing else. `authority_unavailable` is returned by at least three
 * distinct gate conditions, so the cause could not be named from the log, and
 * the decision carried no identity fields at all. This reads the gate's own
 * fields (plus the lane the runtime holds for that identity when one is known)
 * into ONE record that the trace, the row and the operator can share.
 */
export function describeWriterGateRefusal(writerGate, { runtime = publicationWriterGateRuntime() } = {}) {
  const gate = writerGate || {};
  const repositoryIdentity = String(gate.repositoryIdentity || '').trim() || null;
  let laneMode = null;
  let laneGeneration = null;
  if (repositoryIdentity && typeof runtime?.store?.latestLane === 'function') {
    try {
      const lane = runtime.store.latestLane(repositoryIdentity);
      laneMode = lane?.mode || null;
      laneGeneration = lane?.generation ?? null;
    } catch {
      // The refusal is already known. An unreadable lane is not a new one, and
      // failing to enrich it must never replace the gate's own answer.
    }
  }
  const generation = gate.generation ?? laneGeneration ?? null;
  return {
    result: gate.result || null,
    reason: gate.reason || null,
    diagnosticId: gate.diagnosticId || null,
    deferred: gate.deferred === true,
    writerSite: gate.writerSite || null,
    repositoryPath: gate.repositoryPath || null,
    repositoryIdentity,
    laneMode,
    laneGeneration,
    generation,
  };
}

/** One-line human form of a refusal that names the condition, not just the label. */
export function publicationRefusalText(refusal) {
  if (!refusal) return 'unrecorded';
  const parts = [String(refusal.result || 'unknown')];
  if (refusal.reason) parts.push(refusal.reason);
  parts.push(`lane=${refusal.laneMode || 'none'}@${refusal.laneGeneration ?? 'none'}`);
  parts.push(`identity=${refusal.repositoryIdentity || 'none'}`);
  if (refusal.repositoryPath) parts.push(`path=${refusal.repositoryPath}`);
  return parts.join(' ');
}

/**
 * The `publish-result` trace suffix for a decision that carries a gate refusal.
 * Empty for every other decision, so the existing trace text is unchanged
 * unless the publication writer gate actually refused.
 */
export function publicationGateTraceSuffix(publishDecision = {}) {
  const refusal = publishDecision?.writerGateRefusal || null;
  if (!refusal) return '';
  return ` gate=${refusal.result || 'unknown'}:${refusal.reason || 'unrecorded'}`
    + ` lane=${refusal.laneMode || 'none'}@${refusal.laneGeneration ?? 'none'}`
    + ` identity=${refusal.repositoryIdentity || 'none'}`;
}

/**
 * Phase 3 cutover routing (single-publication-authority-stabilization-spec-v2):
 * when a repository's writer-gate lane has been reviewed and cut over to
 * 'authority' mode, this is the ONE place a settled run's publication is
 * routed to src/product-publication-authority.js instead of the legacy
 * writer. It reuses the existing #6613 lane-mode reader
 * (`publicationWriterGateRuntime().store.latestLane`) rather than adding a
 * new one, and it requests the writer-gate permit itself through the SAME
 * gate the legacy writer already goes through (requestedWriter: 'authority').
 *
 * Phase 4 is now unfrozen (spec v2 "Phase gates": the natural canary — BLC
 * #1243 — and the performance-authority receipts have both landed; see
 * context/pipeline-program-record.md §2). This is therefore the REAL
 * authority publish: claim -> authorize -> workspace-exclusive CAS push
 * (reusing src/auto-push-divergence-recovery.js's proven remote-head CAS +
 * exact-reachability machinery, the same shape the canary exercised) ->
 * durable receipt set -> lease release. Any step failing returns ok:false
 * with an honest, attributable reason; there is no fallback to the legacy
 * writer, ever — the only rollback lever is the lane mode itself, flipped by
 * a human review.
 */
async function defaultAuthorityPublish({
  db,
  repositoryIdentity,
  project,
  queueRowId,
  runId,
  promptNumber,
  sourceCommit,
  targetRemote,
  targetRef,
  ownerIdentity,
  worktreePath,
  runGit,
} = {}) {
  let store;
  try {
    store = new ProductPublicationAuthorityStore(db);
  } catch (error) {
    return { ok: false, reason: `product-publication-authority store unavailable: ${error?.message || error}` };
  }
  const claimInput = {
    repositoryIdentity, project, queueRowId, runId, promptNumber,
    sourceCommit, targetRemote, targetRef, ownerIdentity, worktreePath,
  };
  let claimResult;
  try {
    claimResult = store.claim(claimInput);
  } catch (error) {
    return { ok: false, reason: `product-publication-authority claim rejected: ${error?.message || error}` };
  }
  if (!claimResult?.ok) {
    return { ok: false, reason: `product-publication-authority-lease-unavailable: ${claimResult?.reason || 'unknown'}` };
  }
  const lease = claimResult.lease;

  let authorization;
  try {
    authorization = store.authorize({ leaseId: lease.leaseId, ...claimInput });
  } catch (error) {
    return { ok: false, leaseId: lease.leaseId, reason: `product-publication-authority authorize rejected: ${error?.message || error}` };
  }
  if (!authorization?.ok) {
    return {
      ok: false,
      leaseId: lease.leaseId,
      reason: `product-publication-authority publication failed closed: authorize refused (${authorization?.reason || 'unknown'})`,
    };
  }

  if (typeof runGit !== 'function') {
    return {
      ok: false,
      leaseId: lease.leaseId,
      reason: 'product-publication-authority publication failed closed: no injected git implementation supplied',
    };
  }

  const branch = String(targetRef || '').replace(/^refs\/heads\//, '');
  const upstreamRef = `${targetRemote}/${branch}`;
  const gitCall = (args, options = {}) => runGit(args, { cwd: worktreePath, timeoutMs: 15_000, timeout: 15_000, ...options });

  // A repo with no remote configured (e.g. canary-a, q11067) can never
  // satisfy recoverNonFastForwardPush's remote-head CAS -- that machinery
  // requires a real `git fetch`/`git ls-remote` target. Detect this BEFORE
  // attempting any fetch/CAS/push using the same `git remote get-url --all`
  // probe src/authoritative-publication-resolver.js already uses to decide
  // whether a repository requires remote reconciliation at all. For a
  // remoteless repo the local canonical ref IS the ground truth: this
  // verifies (does not re-mutate) that the attributed commit already reached
  // it -- Part 1's authority-routed local-canonical integration is what put
  // it there -- and records an explicitly honest `remote: 'none'` receipt.
  // No push is attempted, no push failure is fabricated, and a repo WITH a
  // remote configured is entirely unaffected: it always falls through to the
  // existing CAS push path below, unchanged.
  let remoteConfigured = true;
  try {
    const remoteProbe = await gitCall(['remote', 'get-url', '--all', targetRemote]);
    const status = typeof remoteProbe?.status === 'number' ? remoteProbe.status : (remoteProbe?.ok === true ? 0 : 1);
    remoteConfigured = status === 0 && String(remoteProbe?.stdout || '').trim().length > 0;
  } catch (error) {
    remoteConfigured = false;
  }

  let recovery;
  if (!remoteConfigured) {
    let localTipResult;
    try {
      localTipResult = await gitCall(['rev-parse', '--verify', `${targetRef}^{commit}`]);
    } catch (error) {
      return {
        ok: false,
        leaseId: lease.leaseId,
        reason: `product-publication-authority publication failed closed: remoteless local canonical tip unreadable (${error?.message || error})`,
      };
    }
    const localTip = String(localTipResult?.stdout || '').trim().toLowerCase();
    const localTipStatus = typeof localTipResult?.status === 'number' ? localTipResult.status : (localTipResult?.ok === true ? 0 : 1);
    if (localTipStatus !== 0 || !/^[0-9a-f]{40}$/.test(localTip)) {
      return {
        ok: false,
        leaseId: lease.leaseId,
        reason: `product-publication-authority publication failed closed: remoteless local canonical tip unreadable for ${targetRef}`,
      };
    }
    let reachable;
    try {
      reachable = await gitCall(['merge-base', '--is-ancestor', sourceCommit, localTip]);
    } catch (error) {
      return {
        ok: false,
        leaseId: lease.leaseId,
        reason: `product-publication-authority publication failed closed: remoteless reachability check threw (${error?.message || error})`,
      };
    }
    const reachableStatus = typeof reachable?.status === 'number' ? reachable.status : (reachable?.ok === true ? 0 : 1);
    if (reachableStatus !== 0) {
      return {
        ok: false,
        leaseId: lease.leaseId,
        reason: `product-publication-authority publication failed closed: remoteless repository, and attributed commit ${sourceCommit} is not reachable from local canonical ${targetRef} (${localTip})`,
      };
    }
    // Verification, not mutation: local canonical already contains the
    // attributed commit (Part 1's authority-routed integration put it
    // there). The receipt-agreement contract (verifyProductPublicationReceiptAgreement
    // in src/product-publication-authority.js) structurally requires a
    // consistent before/after "head" observation; for a remoteless repo the
    // local canonical tip fills that role honestly -- it is read once, not
    // fetched, and `remote: 'none'` / `fetchedImmediatelyBeforePush: false`
    // make that explicit in the durable evidence rather than fabricating a
    // remote-head CAS that could never have happened.
    recovery = {
      ok: true,
      remote: 'none',
      remoteHeadCas: {
        remote: 'none',
        fetchedImmediatelyBeforePush: false,
        expectedRemoteHead: localTip,
        observedBefore: localTip,
        observedAfter: localTip,
        staleRejected: true,
        verified: true,
      },
      integratedReachability: {
        verified: true, remote: 'none', ref: targetRef, observedRemoteHead: localTip,
        containsCommit: sourceCommit, integratedCommit: sourceCommit, localOnly: true,
      },
    };
  } else {
    try {
      recovery = await recoverNonFastForwardPush({
        runGit: gitCall,
        commit: sourceCommit,
        publishTip: sourceCommit,
        advanceLocalRef: false,
        remote: targetRemote,
        branch,
        upstreamRef,
      });
    } catch (error) {
      return {
        ok: false,
        leaseId: lease.leaseId,
        reason: `product-publication-authority publication failed closed: push threw (${error?.message || error})`,
      };
    }
    if (!recovery?.ok) {
      return {
        ok: false,
        leaseId: lease.leaseId,
        reason: `product-publication-authority publication failed closed: push (${recovery?.category || 'unknown'}) ${recovery?.reason || 'no reason reported'}`,
        pushEvidence: recovery,
      };
    }
  }

  // targetRemote stays the configured remote name (matching the lease's
  // claim identity, which the receipt-agreement contract requires verbatim)
  // even when unreachable -- the honest "no remote" evidence lives in
  // publication.remoteHeadCas.remote / integratedReachability.remote above,
  // which are NOT part of the identity comparison.
  const receiptBase = {
    project, queueRowId, runId, promptNumber,
    sourceCommit, integratedCommit: sourceCommit,
    targetRemote, targetRef, ownerIdentity, worktreePath,
    finalState: 'SHIPPED',
  };
  const publication = {
    ...receiptBase,
    remoteHeadCas: recovery.remoteHeadCas,
    integratedReachability: recovery.integratedReachability,
  };
  let recorded;
  try {
    recorded = store.recordReceiptSet({
      leaseId: lease.leaseId,
      publication,
      completion: { ...receiptBase },
      terminalSettlement: { ...receiptBase },
    });
  } catch (error) {
    return {
      ok: false,
      leaseId: lease.leaseId,
      reason: `product-publication-authority publication failed closed: receipt set threw after a verified push (${error?.message || error})`,
      pushEvidence: recovery,
    };
  }
  if (!recorded?.ok) {
    return {
      ok: false,
      leaseId: lease.leaseId,
      reason: `product-publication-authority publication failed closed: receipt set disagreement after a verified push (${(recorded?.failures || []).join(', ') || recorded?.reason || 'unknown'})`,
      pushEvidence: recovery,
    };
  }

  let releaseWarning = null;
  try {
    const released = store.release({ leaseId: lease.leaseId, ...claimInput });
    if (!released?.ok) releaseWarning = released?.reason || 'lease-release-refused';
  } catch (error) {
    releaseWarning = error?.message || String(error);
  }

  return {
    ok: true,
    leaseId: lease.leaseId,
    receiptIds: recorded.receipts.map(item => ({ receiptId: item.receiptId, kind: item.kind })),
    identity: recorded.identity,
    publishedTip: sourceCommit,
    remoteHeadCas: recovery.remoteHeadCas,
    integratedReachability: recovery.integratedReachability,
    ...(releaseWarning ? { releaseWarning } : {}),
    reason: remoteConfigured
      ? 'product-publication-authority publication shipped: claim -> authorize -> CAS push -> receipt set recorded'
        + (releaseWarning ? ` (lease release warning: ${releaseWarning})` : '')
      : 'product-publication-authority publication shipped: claim -> authorize -> verified local canonical (remote: none) -> receipt set recorded'
        + (releaseWarning ? ` (lease release warning: ${releaseWarning})` : ''),
  };
}

/**
 * Minimal, honest derivation of authority-mode workspace eligibility from the
 * #6600 publication workspace contract's OWN durable evidence
 * (src/publication-workspace.js `PublicationWorkspaceStore`): the workspace
 * contract records a generation only after `admitPublicationWorkspace` ran
 * the exclusive-workspace admission checks the canary itself satisfied. This
 * never live-inspects the workspace or process table here — it only reads
 * the already-recorded admission proof for the exact repository, generation,
 * and path the writer-gate lane expects. No evidence recorded means
 * ineligible; there is no hardcoded-true path.
 */
export function deriveAuthorityWorkspaceEligibility({ db, repositoryIdentity, worktreePath = null, workspaceGeneration } = {}) {
  // worktreePath is an optional assertion: callers that operate inside a
  // specific checkout pass it and it must match the admitted workspace.
  // Callers that merely need "is the admitted workspace still proven"
  // (integration retry sites, which run from the project root) omit it and
  // the generation's own recorded path stands.
  const generationNumber = Number(workspaceGeneration);
  if (!db || !repositoryIdentity || !Number.isSafeInteger(generationNumber) || generationNumber <= 0) {
    return { eligible: false, reason: 'authority-workspace-evidence-incomplete' };
  }
  let store;
  try {
    store = new PublicationWorkspaceStore(db);
  } catch (error) {
    return { eligible: false, reason: `publication-workspace-store-unavailable: ${error?.message || error}` };
  }
  let generation;
  try {
    generation = store.latestGeneration(repositoryIdentity);
  } catch (error) {
    return { eligible: false, reason: `publication-workspace-generation-unreadable: ${error?.message || error}` };
  }
  if (!generation) return { eligible: false, reason: 'no-publication-workspace-generation-recorded' };
  if (Number(generation.generation) !== generationNumber) {
    return { eligible: false, reason: `publication-workspace-generation-mismatch: expected ${generationNumber}, recorded ${generation.generation}` };
  }
  if (worktreePath !== null
      && comparableWorkspacePath(generation.workspacePath) !== comparableWorkspacePath(worktreePath)) {
    return { eligible: false, reason: 'publication-workspace-path-mismatch' };
  }
  if (generation.admittedProof?.eligible !== true) {
    return { eligible: false, reason: 'publication-workspace-admission-not-proven-eligible' };
  }
  return { eligible: true, reason: 'publication-workspace-admission-proven', generationId: generation.generationId };
}

function explicitReason(push, projectConfig) {
  const policy = normalizeGitPublishPolicy(projectConfig || {});
  if (push?.reason) return String(push.reason);
  if (push?.attempted === false && push?.category === 'no-upstream' && policy.mode !== 'push-upstream') {
    return `git-publish policy mode "${policy.mode}" does not allow automatic push`;
  }
  if (push?.attempted === false) return push?.category || 'automatic push was skipped';
  if (push?.attempted === true && push?.exitCode !== 0) return push?.category || `push exited with code ${push?.exitCode ?? 'unknown'}`;
  if (push?.attempted === true) return 'push completed; remote ancestry verification remains authoritative';
  return 'publisher returned no explicit push decision';
}

function decisionKind(push) {
  if (['publish-exception', 'missing-publish-decision'].includes(push?.category)) return 'failed';
  if (push?.attempted !== true) return 'skipped';
  return push?.exitCode === 0 ? 'attempted' : 'failed';
}

function exceptionPushResult(error) {
  return {
    attempted: false,
    startedAt: null,
    finishedAt: null,
    remote: null,
    branch: null,
    refspec: null,
    exitCode: null,
    signal: null,
    timedOut: false,
    category: 'publish-exception',
    stderrSummary: '',
    reason: `publisher threw before returning a decision: ${error?.message || error}`,
  };
}

/**
 * Publish the commit attributed to a finishing run. Commit origin is diagnostic
 * only: agent-created and Orbit-created commits deliberately take this same path.
 */
export async function publishAttributedFinalizationCommit({
  rowId,
  slug,
  attributedCommit,
  commitOrigin = 'agent',
  worktreePath,
  projectConfig = {},
  publicationContract = null,
  publishCommit,
  persistPushResult,
  log = () => {},
  runGit,
  checkBootIntegrity = guardCommittedBootIntegrity,
  publicationTurnHeld = false,
  publicationTurnTimeoutMs,
  publicationTurnPollMs,
  publicationLockStaleMs,
  publicationRetryMs,
  onPublicationSettled = async () => {},
  shadowRow = null,
  shadowAttemptId = null,
  shadowWriterAttemptId = null,
  authorityWorkspaceEligible,
  authorityPublish = defaultAuthorityPublish,
} = {}) {
  if (typeof persistPushResult !== 'function') throw new TypeError('persistPushResult is required');
  const commit = String(attributedCommit || '').trim();
  const observeResult = (decision, push = {}, reason = null) => observeJobLifecycleEvent({
    queueRowId: rowId, projectSlug: slug, eventType: 'publication_result',
    idempotencyKey: `publication-result:${rowId}:${commit || 'none'}:${decision}:${push?.category || reason || 'none'}`,
    sourceSubsystem: 'finalization-publish', taskCommitSha: commit || null,
    publicationRemote: push?.remote, publicationRef: push?.branch || push?.refspec,
    publicationResult: decision, reason: reason || push?.reason || push?.category,
  });
  if (!commit) {
    const push = {
      attempted: false,
      startedAt: null,
      finishedAt: null,
      remote: null,
      branch: null,
      refspec: null,
      exitCode: null,
      signal: null,
      timedOut: false,
      category: 'no-attributable-commit',
      reason: 'Publication was skipped because this run has no attributable commit',
    };
    await persistPushResult(rowId, push);
    observeResult('skipped', push);
    log(`[publish] ${slug} q${rowId}: skipped reason=no-attributable-commit`);
    return { published: false, decision: 'skipped', reason: 'no-attributable-commit', push };
  }
  if (typeof publishCommit !== 'function') throw new TypeError('publishCommit is required');

  const integrity = await checkBootIntegrity({
    projectRoot: worktreePath,
    attributedCommit: commit,
    runGit,
    log,
  });
  if (!integrity?.ok) {
    const push = {
      attempted: false,
      category: 'dangling-local-import',
      reason: integrity?.reason || 'committed boot integrity check failed',
      ...(Array.isArray(integrity?.concerns) && integrity.concerns.length > 0
        ? { bootIntegrityConcerns: integrity.concerns }
        : {}),
    };
    await persistPushResult(rowId, push);
    observeResult('blocked', push);
    log(`[publish] ${slug} q${rowId}: blocked commit=${commit} reason=${push.reason}`);
    return { published: false, decision: 'blocked', reason: push.reason, outcome: null, push, integrity };
  }
  // Posture (CLAUDE.md): an inspection that could not READ the commit is a
  // recorded concern, not a block. The concern rides along on the persisted
  // push outcome so the row stays auditable rather than silently proceeding.
  const integrityConcerns = Array.isArray(integrity?.concerns) ? integrity.concerns : [];
  if (integrityConcerns.length > 0) {
    for (const concern of integrityConcerns) {
      log(`[boot-integrity] PROCEED concern=${concern.kind || 'inspection-failed'} reason=${concern.reason || 'unreadable diagnostic'}`);
    }
  }
  const shipCommit = String(integrity.shipCommit || commit).trim();
  const effectiveProjectConfig = projectConfigForPublicationContract(projectConfig, publicationContract);
  const publicationPolicy = normalizeGitPublishPolicy(effectiveProjectConfig);
  const publicationUpstreamRef = `${String(publicationPolicy.remote || 'origin').trim() || 'origin'}/${String(publicationPolicy.branch || 'master').trim() || 'master'}`;
  const shadowTargetRemote = String(publicationPolicy.remote || 'origin').trim() || 'origin';
  const shadowTargetBranch = String(publicationPolicy.branch || 'master').trim() || 'master';
  const shadowBase = {
    repositoryPath: worktreePath,
    project: slug,
    queueRowId: Number(rowId),
    attemptId: shadowAttemptId || shadowRow?.owner_session_id || shadowRow?.sandbox_session_id || `attempt-${Number(shadowRow?.fallback_attempt || 0) + 1}`,
    candidateCommit: shipCommit,
    targetRemote: shadowTargetRemote,
    targetRef: `refs/heads/${shadowTargetBranch}`,
    baselineCommit: shadowRow?.integration_base_hash || shadowRow?.initial_head || null,
    row: shadowRow,
  };
  observeNormalPublication({
    ...shadowBase,
    sourceSite: 'finalization-publish:publication-requested',
    eventType: PUBLICATION_SHADOW_EVENTS.PUBLICATION_REQUESTED,
    observationKey: `publication-requested:${rowId}:${shipCommit}:${shadowTargetRemote}:${shadowTargetBranch}`,
    payload: { commitOrigin, publicationTurnHeld: publicationTurnHeld === true },
  });

  // #7240 — there is no deferred branch any more. The durable publication
  // queue, its drain and its retry timers are gone; a project whose policy
  // requires Orbit to push gets ONE direct attempt below and its result is
  // recorded on the row. Everything else is the agent's own push, which
  // settlement OBSERVES via a single ancestry check.
  const executeAuthorityRoutedPublication = async ({ writerGate, lane, runtime }) => {
    // #6600 workspace contract: an explicit caller-supplied value (used by
    // tests and by any future orchestration that already ran admission
    // itself) is honored as-is; otherwise this derives eligibility from the
    // durable workspace-admission evidence rather than defaulting to false
    // OR true.
    const workspaceEligibility = authorityWorkspaceEligible === undefined
      ? deriveAuthorityWorkspaceEligibility({
          db: runtime.store.db,
          repositoryIdentity: writerGate.repositoryIdentity,
          worktreePath,
          workspaceGeneration: lane.workspaceGeneration,
        })
      : { eligible: authorityWorkspaceEligible === true, reason: 'caller-supplied-authority-workspace-eligibility' };
    const authorityGate = authorizePublicationMutation({
      repositoryPath: worktreePath,
      writerSite: 'finalization-publish:executePublication',
      requestedWriter: 'authority',
      authorityGeneration: lane.authorityGeneration,
      workspaceGeneration: lane.workspaceGeneration,
      workspaceEligible: workspaceEligibility.eligible === true,
    });
    if (!writerGatePermitsMutation(authorityGate)) {
      const authorityRefusal = describeWriterGateRefusal(authorityGate);
      const push = {
        attempted: false,
        category: 'product-publication-authority-permit-refused',
        reason: `publication writer gate refused authority mutation (${publicationRefusalText(authorityRefusal)}); workspace-eligibility=${workspaceEligibility.eligible === true} (${workspaceEligibility.reason})`,
        writerGate: authorityRefusal,
      };
      await persistPushResult(rowId, push);
      observeResult('blocked', push);
      log(`[publish] ${slug} q${rowId}: blocked commit=${commit} reason=${push.reason}`);
      return {
        published: false,
        decision: 'blocked',
        reason: push.reason,
        outcome: null,
        push,
        integrity,
        shipCommit,
        writerGate: authorityGate,
        writerGateRefusal: authorityRefusal,
      };
    }
    let gateOutcome = 'authority-publication-refused';
    try {
      const authorityResult = await authorityPublish({
        db: runtime.store.db,
        repositoryIdentity: authorityGate.repositoryIdentity,
        project: slug,
        queueRowId: Number(rowId),
        runId: shadowBase.attemptId,
        promptNumber: Number(shadowRow?.authoritative_prompt_number ?? shadowRow?.prompt_number ?? rowId),
        sourceCommit: shipCommit,
        targetRemote: shadowBase.targetRemote,
        targetRef: shadowBase.targetRef,
        ownerIdentity: shadowRow?.owner_session_id || shadowRow?.sandbox_session_id || `finalization-publish:q${rowId}`,
        worktreePath,
        runGit,
      });
      const authorityOk = authorityResult?.ok === true;
      const push = {
        attempted: false,
        startedAt: null,
        finishedAt: null,
        remote: shadowBase.targetRemote,
        branch: null,
        refspec: null,
        exitCode: null,
        signal: null,
        timedOut: false,
        category: authorityOk ? 'product-publication-authority-shipped' : 'product-publication-authority-failed-closed',
        reason: authorityResult?.reason || (authorityOk ? 'authority publication succeeded' : 'authority publication failed closed'),
        ...(integrityConcerns.length > 0 ? { bootIntegrityConcerns: integrityConcerns } : {}),
      };
      await persistPushResult(rowId, push);
      const decision = authorityOk ? 'attempted' : 'failed';
      observeResult(decision, push);
      log(`[publish] ${slug} q${rowId}: ${decision} origin=${commitOrigin} commit=${commit} shipCommit=${shipCommit} lane=authority reason=${push.reason}`);
      gateOutcome = authorityOk ? 'authority-publication-complete' : 'authority-publication-failed';
      return {
        published: authorityOk,
        decision,
        outcome: authorityResult,
        push,
        integrity,
        shipCommit,
        writerGate: authorityGate,
      };
    } finally {
      completePublicationMutation(authorityGate, gateOutcome);
    }
  };

  const executePublication = async () => {
    // #7577 — a repository path the gate has never seen is answered with a
    // DEFERRAL (`authority_unavailable` / 'repository identity hydration
    // pending') while the identity hydration it started is still running.
    // Finalization runs exactly one publish attempt per run, so treating that
    // one deferred answer as a verdict refused every Antigravity run on
    // 2026-09-16: their publish tree is the run's own sandbox worktree
    // (`_executionRoot`), a path Orbit had never told the gate about, while
    // pooled Codex runs publish from the configured project root the lane was
    // registered for. Waiting for that hydration and re-asking the SAME gate
    // is not an exemption: every lane guard still decides the second answer,
    // and an unknown repository still ends at `durable-lane-mode-missing`.
    const requestWriterGate = async (request) => {
      let gate = authorizePublicationMutation(request);
      if (gate?.enforced === true
          && gate?.result === WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE
          && gate?.reason === IDENTITY_HYDRATION_PENDING_REASON) {
        const deferred = await awaitDeferredPublicationWriterIdentity({ repositoryPath: request?.repositoryPath });
        if (deferred?.ok) gate = authorizePublicationMutation(request);
      }
      return gate;
    };
    const writerGate = await requestWriterGate({
      repositoryPath: worktreePath,
      writerSite: 'finalization-publish:executePublication',
    });
    if (writerGate?.enforced === true && writerGate?.result === WRITER_GATE_RESULTS.PROPOSAL_ONLY) {
      // Reuse the #6613 lane-mode reader (latestLane) rather than a new one:
      // PROPOSAL_ONLY here can mean either a true proposal-only lane, or an
      // authority lane refusing the legacy writer ("legacy writer disabled
      // for authority lane") — only the latter routes to the authority.
      const runtime = publicationWriterGateRuntime();
      const lane = runtime?.store?.latestLane?.(writerGate.repositoryIdentity);
      if (lane?.mode === LANE_MODES.AUTHORITY) {
        return executeAuthorityRoutedPublication({ writerGate, lane, runtime });
      }
    }
    if (!writerGatePermitsMutation(writerGate)) {
      // #7577 — a refused publication is a recorded outcome, not a silence.
      // The old branch returned `push: null`, so `persistPushResult` never ran
      // (`persisted=false` in every trace above), the row kept no reason, and
      // the only copy on it was the downstream "not integrated" verdict.
      const refusal = describeWriterGateRefusal(writerGate);
      const push = {
        attempted: false,
        startedAt: null,
        finishedAt: null,
        remote: null,
        branch: null,
        refspec: null,
        exitCode: null,
        signal: null,
        timedOut: false,
        category: 'publication-writer-gate-refused',
        reason: `publication writer gate refused mutation (${publicationRefusalText(refusal)})`,
        writerGate: refusal,
      };
      await persistPushResult(rowId, push);
      observeResult('blocked', push);
      log(`[publish] ${slug} q${rowId}: blocked commit=${commit} reason=${push.reason}`);
      return {
        published: false,
        decision: 'blocked',
        reason: push.reason,
        outcome: null,
        push,
        integrity,
        shipCommit,
        writerGate,
        writerGateRefusal: refusal,
      };
    }
    let gateOutcome = 'finalization-publication-refused';
    try {
    observeJobLifecycleEvent({
      queueRowId: rowId, projectSlug: slug, eventType: 'publication_attempt',
      idempotencyKey: `publication-attempt:${rowId}:${shipCommit}`,
      sourceSubsystem: 'finalization-publish', taskCommitSha: shipCommit,
    });
    observeBoundedPublisher({
      ...shadowBase,
      sourceSite: 'finalization-publish:writer-attempted',
      eventType: PUBLICATION_SHADOW_EVENTS.WRITER_ATTEMPTED,
      observationKey: `publication-writer:${rowId}:${shipCommit}:${shadowWriterAttemptId || 'current'}`,
      payload: { writer: 'finalization-publish', commitOrigin, publicationTurnHeld: publicationTurnHeld === true },
    });
    let outcome = null;
    let push = null;
    try {
      outcome = await publishCommit({
        worktreePath,
        commitResult: { commitHash: shipCommit },
        projectConfig: effectiveProjectConfig,
        runGit,
      });
      push = outcome?.push && typeof outcome.push === 'object'
        ? { ...outcome.push }
        : {
            attempted: false,
            category: 'missing-publish-decision',
            reason: 'publisher returned without a structured push decision',
          };
    } catch (error) {
      push = exceptionPushResult(error);
    }

    push.reason = explicitReason(push, effectiveProjectConfig);
    if (integrityConcerns.length > 0) push.bootIntegrityConcerns = integrityConcerns;
    await persistPushResult(rowId, push);
    const decision = decisionKind(push);
    observeResult(decision, push);
    if (push?.attempted === true) {
      observeAutoPush({
        ...shadowBase,
        sourceSite: 'finalization-publish:push-attempted',
        eventType: PUBLICATION_SHADOW_EVENTS.PUSH_ATTEMPTED,
        observationKey: `publication-push-attempted:${rowId}:${shipCommit}:${shadowWriterAttemptId || push.startedAt || 'current'}`,
        payload: { writer: 'finalization-publish', decision, push },
      });
    }
    if (push?.confirmed === true || push?.ok === true || outcome?.remoteVerified === true) {
      observeAutoPush({
        ...shadowBase,
        sourceSite: 'finalization-publish:push-confirmed',
        eventType: PUBLICATION_SHADOW_EVENTS.PUSH_CONFIRMED,
        observationKey: `publication-push-confirmed:${rowId}:${shipCommit}:${shadowTargetRemote}:${shadowTargetBranch}`,
        payload: { writer: 'finalization-publish', decision, upstreamCommit: shipCommit, push },
      });
    }
    log(`[publish] ${slug} q${rowId}: ${decision} origin=${commitOrigin} commit=${commit} shipCommit=${shipCommit} attempted=${push.attempted === true} reason=${push.reason}`);
    gateOutcome = decision === 'failed' ? 'finalization-publication-failed' : 'finalization-publication-complete';
    return { published: true, decision, outcome, push, integrity, shipCommit };
    } finally {
      completePublicationMutation(writerGate, gateOutcome);
    }
  };

  if (publicationTurnHeld) return executePublication();
  const serialized = await runSerializedPublication({
    repositoryRoot: worktreePath,
    queueRowId: rowId,
    timeoutMs: publicationTurnTimeoutMs,
    pollMs: publicationTurnPollMs,
    staleMs: publicationLockStaleMs,
    publish: executePublication,
  });
  if (serialized.ok) return serialized.result;
  const push = {
    attempted: false,
    category: 'publication-turn-timeout',
    reason: `Timed out after ${serialized.waitedMs}ms waiting for serialized repository publication`,
    timedOut: true,
    ownerQueueRowId: serialized.ownerQueueRowId,
    ...(integrityConcerns.length > 0 ? { bootIntegrityConcerns: integrityConcerns } : {}),
  };
  await persistPushResult(rowId, push);
  observeResult('skipped', push);
  return { published: false, decision: 'skipped', outcome: null, push, integrity, shipCommit, retryable: true };
}
