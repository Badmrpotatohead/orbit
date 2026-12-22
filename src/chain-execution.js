// #6025 — chain execution glue: the ONLY module the dispatcher and finalizer
// call for chain members. Heavy logic lives here so the server.js edits stay
// surgical (a fragile, 50k-line dispatch path is not the place for policy).
//
// Dispatch-side contract (resolveChainExecutionContext):
//   - a row that is NOT a declared chain member returns { active: false } and
//     the dispatch path proceeds byte-identically to today,
//   - a chain member NEVER falls back to an ephemeral worktree: on any
//     refusal the row is deferred (disposition 'retry') or parked
//     (disposition 'hold'), and the workspace is left untouched,
//   - claim (lease + eligibility + chainVersion) happens through the same
//     atomic claimChainMemberLaunch used everywhere else,
//   - an undeclared-attachment eligibility failure INVALIDATES the chain
//     (eligible -> invalidated, offending edge recorded) per the #6020
//     contract, then holds the row.
//
// Finalize-side contract (finalizeChainMemberRun):
//   - runs at the same post-exit seam as isolated-run integration, BEFORE the
//     authoritative status write,
//   - per-member integration does not exist: nothing here touches the
//     canonical ref; the member's commits stay on the chain branch,
//   - currentHead advances only when the worktree HEAD is a commit that
//     DESCENDS from the recorded head (crash-safe: anything else quarantines
//     loudly instead of guessing),
//   - the lease is always released; the workspace files are never touched.

import { existsSync } from 'node:fs';
import { defaultRunGit } from './worktree-run-isolation.js';
import {
  chainForMemberRow,
  chainBranchName,
  invalidateChain,
  chainWorkspacePermitted,
} from './chain-lifecycle.js';
import {
  getChainWorkspace,
  declareChainWorkspace,
  claimChainMemberLaunch,
  releaseChainLease,
  evaluateChainLinearEligibility,
} from './chain-eligibility.js';
import {
  provisionChainWorkspace,
  verifyChainWorkspaceForReuse,
  captureChainBoundary,
  advanceChainHead,
} from './chain-workspace.js';
import { CHAIN_COPY, quarantineChainWorkspace } from './chain-recovery.js';
import {
  PROCESS_IDENTITY_RESULTS,
  verifyProcessIdentity,
} from './process-identity-authority.js';

const RETRY_CONDITIONS = new Set(['lease-held', 'chain-version-changed']);

function storedChainProcessIdentity(value) {
  if (value == null || value === '') return null;
  try {
    const parsed = JSON.parse(String(value));
    if (typeof parsed === 'string') return parsed;
  } catch { /* legacy rows may already contain the unquoted identity */ }
  return String(value);
}

export async function resolveChainExecutionContextAsync(options = {}) {
  const chain = chainForMemberRow(options.db, options.row?.id);
  if (!chain) return { active: false };
  const workspace = getChainWorkspace(options.db, chain.chainId);
  let isProcessLive = options.isProcessLive || null;
  if (workspace?.lease?.leaseToken) {
    const expectedStartedAt = storedChainProcessIdentity(workspace.lease.processIdentity);
    const pid = Number(/^([0-9]+):/.exec(expectedStartedAt || '')?.[1]);
    const result = await (options.verifyOwner || verifyProcessIdentity)({ pid, expectedStartedAt });
    const preserve = result !== PROCESS_IDENTITY_RESULTS.DEAD && result !== PROCESS_IDENTITY_RESULTS.PID_REUSED;
    isProcessLive = () => preserve;
  }
  return resolveChainExecutionContext({ ...options, isProcessLive });
}

/**
 * Returns one of:
 *   { active: false }                                   — not a chain member
 *   { active: true, refused: true, condition, disposition: 'retry'|'hold', copy }
 *   { active: true, refused: false, chainId, leaseToken, worktreePath,
 *     chainRecordMode: 'persistent_worktree', chainVersion, branchName }
 */
export function resolveChainExecutionContext({
  db, row, projectRoot, projectEntry, canonicalRef,
  bootId = null, processIdentity = null, isProcessLive = null, runGit = defaultRunGit,
}) {
  const chain = chainForMemberRow(db, row.id);
  if (!chain) return { active: false };

  const refuse = (condition, disposition, copy = null, detail = null) => ({
    active: true, refused: true, chainId: chain.chainId, condition, disposition, copy, detail,
  });

  if (!chainWorkspacePermitted(projectEntry)) {
    return refuse('setting-disabled', 'hold', 'This prompt belongs to a chain, but chain workspaces are not enabled for this project.');
  }
  if (chain.state === 'invalidated') return refuse('chain-invalidated', 'hold', CHAIN_COPY.invalidated);
  if (chain.state === 'cancelled') return refuse('chain-cancelled', 'hold', CHAIN_COPY.failure);

  // Eligibility runs inside the claim too (transactionally); this early pass
  // exists so an undeclared attachment can invalidate BEFORE a lease is taken.
  const eligibility = evaluateChainLinearEligibility(db, chain.chainId);
  if (!eligibility.eligible) {
    if (eligibility.condition === 'undeclared-attachment') {
      invalidateChain(db, chain.chainId, { reason: 'dependency structure changed', offendingEdge: eligibility.detail });
      return refuse('chain-invalidated', 'hold', CHAIN_COPY.invalidated, eligibility.detail);
    }
    return refuse(`ineligible:${eligibility.condition}`, 'hold', CHAIN_COPY.failure, eligibility.detail);
  }

  if (!getChainWorkspace(db, chain.chainId)) {
    declareChainWorkspace(db, {
      chainId: chain.chainId, projectId: chain.projectId, branchName: chainBranchName(chain.chainId),
    });
  }

  const claim = claimChainMemberLaunch(db, {
    chainId: chain.chainId,
    memberRowId: row.id,
    expectedChainVersion: chain.chainVersion,
    bootId,
    processIdentity,
    isProcessLive,
    // The queue's own claim already moved this row to 'launching'; accept it.
    isRowRunnable: candidate => {
      const s = String(candidate?.status || '').toLowerCase();
      return s === 'launching' || s === 'pending' || s.startsWith('approved') || s === 'staged-approved' || s === 'waiting';
    },
  });
  if (!claim.ok) {
    const disposition = RETRY_CONDITIONS.has(claim.condition) ? 'retry' : 'hold';
    const copy = claim.condition === 'manual-inspection-lease' ? CHAIN_COPY.manualInspection
      : claim.condition === 'predecessor-not-succeeded' ? CHAIN_COPY.failure
        : null;
    return refuse(claim.condition, disposition, copy, claim.detail);
  }

  // Workspace: reuse-verify an existing tree (hard failure = hold + release,
  // never a silent reset) or provision a fresh one.
  const release = () => releaseChainLease(db, { chainId: chain.chainId, leaseToken: claim.leaseToken });
  const workspace = getChainWorkspace(db, chain.chainId);
  try {
    if (workspace.worktreePath && existsSync(workspace.worktreePath)) {
      const verdict = verifyChainWorkspaceForReuse({ db, projectRoot, chainId: chain.chainId, runGit });
      if (!verdict.ok) {
        release();
        quarantineChainWorkspace(db, { chainId: chain.chainId, reason: `reuse verification failed: ${verdict.failures.join('; ')}` });
        return refuse('reuse-verification-failed', 'hold', CHAIN_COPY.failure, verdict.failures.join('; '));
      }
    } else {
      provisionChainWorkspace({
        db, projectRoot, chainId: chain.chainId, projectId: chain.projectId,
        canonicalRef, provisionedModel: row.model || null, runGit,
      });
    }
  } catch (err) {
    release();
    return refuse('provisioning-failed', 'retry', null, err.message);
  }

  const provisioned = getChainWorkspace(db, chain.chainId);
  return {
    active: true,
    refused: false,
    chainId: chain.chainId,
    leaseToken: claim.leaseToken,
    worktreePath: provisioned.worktreePath,
    branchName: provisioned.branchName,
    chainRecordMode: chain.mode,
    chainVersion: chain.chainVersion,
  };
}

/**
 * Post-exit finalization for a chain member. Never touches workspace files,
 * never merges anything, always releases the run lease. Returns a summary the
 * dispatcher logs; `advanced` says whether currentHead moved.
 */
export function finalizeChainMemberRun({ db, row, chainCtx, runGit = defaultRunGit }) {
  const chainId = chainCtx.chainId;
  const workspace = getChainWorkspace(db, chainId);
  const release = (newHead = null) => releaseChainLease(db, { chainId, leaseToken: chainCtx.leaseToken, newHead });
  if (!workspace?.worktreePath || !existsSync(workspace.worktreePath)) {
    release();
    return { ok: false, advanced: false, reason: 'workspace-missing' };
  }
  const head = runGit(workspace.worktreePath, ['rev-parse', 'HEAD'], { timeout: 10_000 });
  if (!head.ok) {
    release();
    quarantineChainWorkspace(db, { chainId, reason: `HEAD unreadable at finalize for row ${row.id}` });
    return { ok: false, advanced: false, reason: 'head-unreadable' };
  }
  const actualHead = head.stdout.trim().toLowerCase();
  const recorded = String(workspace.currentHead || '').toLowerCase();

  if (recorded && actualHead === recorded) {
    // No new commits. Not this module's place to judge the run — the verdict
    // pipeline decides; the workspace simply has nothing to record.
    release();
    return { ok: true, advanced: false, reason: 'no-new-commits' };
  }
  if (recorded) {
    const descends = runGit(workspace.worktreePath, ['merge-base', '--is-ancestor', recorded, actualHead], { timeout: 15_000 });
    if (!descends.ok) {
      release();
      quarantineChainWorkspace(db, { chainId, reason: `finalize: HEAD ${actualHead.slice(0, 12)} does not descend from recorded ${recorded.slice(0, 12)} (row ${row.id})` });
      return { ok: false, advanced: false, reason: 'head-diverged', copy: CHAIN_COPY.stale };
    }
  }
  // New descending work: boundary first (INSERT-only; a failure pauses),
  // then head advance under the lease, then release carrying the new head.
  const boundary = captureChainBoundary({ db, chainId, memberRowId: row.id, worktreePath: workspace.worktreePath, runGit });
  if (!boundary.ok) {
    release();
    quarantineChainWorkspace(db, { chainId, reason: `boundary snapshot failed at finalize for row ${row.id}: ${boundary.error}` });
    return { ok: false, advanced: false, reason: 'boundary-capture-failed' };
  }
  const advance = advanceChainHead(db, { chainId, leaseToken: chainCtx.leaseToken, verifiedHead: actualHead });
  release(advance.ok ? actualHead : null);
  if (!advance.ok) return { ok: false, advanced: false, reason: advance.reason };
  return { ok: true, advanced: true, newHead: actualHead, boundaryId: boundary.record?.capturedAt };
}
