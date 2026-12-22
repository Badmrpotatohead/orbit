// #6024 — chain integration: mergeability pre-check, Orbit-performed merge,
// Apollo conflict path, ancestor-based integration detection.
//
// Merge construction never touches the canonical checkout. It happens in a
// DEDICATED scratch worktree (.worktrees/chain-merge-<chainId>, never a pool
// slot, removed after use regardless of outcome). Publication then uses the
// shared guarded publisher: a checked-out target fast-forwards its ref, index,
// and files together; a target checked out on another branch remains untouched.
//
// Merge is USER-INITIATED. Nothing here runs at chain close automatically: a
// staged campaign's output reaching the main branch without anyone looking is
// a worse failure than the friction it saves.
//
// Integration state is DERIVED, never asserted:
//   git merge-base --is-ancestor orbit/chain-<chainId> <canonicalBranch>
// re-checked on chain render and after any merge attempt. There is no manual
// "mark integrated" control anywhere in this series.

import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { defaultRunGit, RUN_WORKTREE_DIRNAME } from './worktree-run-isolation.js';
import { chainBranchName, assertValidChainId, detectChainIntegration, getChain, reconcileChainCompletionState } from './chain-lifecycle.js';
import { getChainWorkspace } from './chain-eligibility.js';
import { CHAIN_COPY } from './chain-recovery.js';
import { publishCanonicalCommit } from './canonical-ref-publisher.js';
import { reconcileCanonicalWorkspace } from './canonical-worktree-sync.js';
import { removeOwnedWorktree } from './worktree-removal-authority.js';

export const CHAIN_MERGE_WORKTREE_PREFIX = 'chain-merge-';

function gitError(label, result) {
  return new Error(`${label}: ${result.stderr || result.stdout || result.error?.message || `exit ${result.status}`}`);
}

async function syncCanonicalCheckoutAfterCas({
  projectRoot,
  project,
  canonicalRef,
  previousTip,
  newTip,
  log,
  syncCanonicalWorktree,
}) {
  try {
    return await syncCanonicalWorktree({
      projectRoot,
      project,
      canonicalRef,
      previousTip,
      newTip,
      log,
    });
  } catch (error) {
    log(`[integration] canonical-worktree-sync error=${error?.message || error}`);
    return { syncedPaths: [], skippedPaths: [], error: error?.message || String(error) };
  }
}

export function chainMergeWorktreePath(projectRoot, chainId) {
  return join(resolve(projectRoot), RUN_WORKTREE_DIRNAME, `${CHAIN_MERGE_WORKTREE_PREFIX}${assertValidChainId(chainId)}`);
}

// ── mergeability pre-check (no working tree, no writes, no checkouts) ────────

/**
 * `git merge-tree --write-tree` (git >= 2.38) computes the real merge result
 * entirely in the object database: exit 0 = clean (first line is the merged
 * tree OID), exit 1 = conflicts (conflicted paths listed). Cheap, read-only,
 * safe to run on every chain-state render. The result DRIVES THE UI: a Merge
 * button is offered ONLY when this says clean — never offer an action that is
 * known to fail.
 */
export function precheckChainMerge({ projectRoot, chainId, canonicalRef, runGit = defaultRunGit }) {
  const branch = chainBranchName(chainId);
  const branchProbe = runGit(projectRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { timeout: 10_000 });
  if (!branchProbe.ok) return { ok: false, reason: 'chain-branch-missing', branch };
  const tip = runGit(projectRoot, ['rev-parse', `${canonicalRef}^{commit}`], { timeout: 10_000 });
  if (!tip.ok) return { ok: false, reason: 'canonical-unresolvable' };
  const canonicalTip = tip.stdout.trim().toLowerCase();

  // Already an ancestor → nothing to merge; report integrated.
  const already = runGit(projectRoot, ['merge-base', '--is-ancestor', branch, canonicalTip], { timeout: 15_000 });
  if (already.ok) return { ok: true, clean: true, alreadyIntegrated: true, canonicalTip, branch };

  const mergeTree = runGit(projectRoot, ['merge-tree', '--write-tree', '--name-only', canonicalTip, branch], { timeout: 120_000, trimOutput: false });
  if (mergeTree.status !== 0 && mergeTree.status !== 1) {
    return { ok: false, reason: 'merge-tree-unsupported-or-failed', detail: mergeTree.stderr || `exit ${mergeTree.status}` };
  }
  const lines = String(mergeTree.stdout).split(/\r?\n/).filter(Boolean);
  if (mergeTree.status === 0) {
    return { ok: true, clean: true, mergedTreeOid: lines[0] || null, canonicalTip, branch };
  }
  return { ok: true, clean: false, conflictFiles: lines.slice(1), canonicalTip, branch };
}

// ── scratch worktree management (never a pool slot; always removed) ──────────

function addScratchWorktree({ projectRoot, chainId, atCommit, runGit }) {
  const path = chainMergeWorktreePath(projectRoot, chainId);
  if (existsSync(path)) {
    // a previous attempt died mid-flight; a scratch tree carries nothing of
    // value by contract, so recreate it fresh
    removeScratchWorktree({ projectRoot, chainId, runGit });
  }
  mkdirSync(dirname(path), { recursive: true });
  const add = runGit(projectRoot, ['worktree', 'add', '--detach', path, atCommit], { timeout: 120_000 });
  if (!add.ok) throw gitError('scratch merge worktree could not be provisioned', add);
  return path;
}

export function removeScratchWorktree({ projectRoot, chainId, runGit = defaultRunGit }) {
  const path = chainMergeWorktreePath(projectRoot, chainId);
  if (!existsSync(path)) return { ok: true, removed: false };
  return removeOwnedWorktree({
    projectRoot,
    worktreePath: path,
    force: true, // dedicated scratch merge tree; branch is the durable source
    ownership: { rowActive: false, ownerPid: null, ownerProcessStartedAt: null },
    runGit,
    timeout: 60_000,
  });
}

// ── clean merge (user-initiated) ─────────────────────────────────────────────

/**
 * Atomic from the user's perspective: either the canonical ref advanced (via
 * compare-and-swap against the tip the pre-check observed) and the chain
 * reports integrated, or NOTHING changed and the result says why. Candidate
 * construction never uses the canonical checkout. Guarded publication updates
 * it only when it has the canonical ref checked out and preserves pre-existing
 * non-overlapping dirt. The scratch worktree is removed on success AND failure.
 */
export async function performCleanChainMerge({
  db, projectRoot, project = null, chainId, canonicalRef, memberStatuses = null,
  runGit = defaultRunGit, log = () => {}, syncCanonicalWorktree = reconcileCanonicalWorkspace,
}) {
  const pre = precheckChainMerge({ projectRoot, chainId, canonicalRef, runGit });
  if (!pre.ok) return { ok: false, reason: pre.reason, detail: pre.detail, changed: false };
  if (pre.alreadyIntegrated) return { ok: true, changed: false, alreadyIntegrated: true };
  if (!pre.clean) {
    return { ok: false, reason: 'conflicts', conflictFiles: pre.conflictFiles, changed: false, offerApollo: true };
  }
  const branch = pre.branch;
  let scratch = null;
  try {
    scratch = addScratchWorktree({ projectRoot, chainId, atCommit: pre.canonicalTip, runGit });
    const merge = runGit(scratch, ['-c', 'user.name=Orbit', '-c', 'user.email=orbit@sivants.local',
      'merge', '--no-ff', '-m', `[Orbit] Merge chain ${branch} into ${canonicalRef.replace(/^refs\/heads\//, '')}`, branch], { timeout: 300_000 });
    if (!merge.ok) return { ok: false, reason: 'merge-failed-despite-precheck', detail: merge.stderr || merge.stdout, changed: false };
    const merged = runGit(scratch, ['rev-parse', 'HEAD'], { timeout: 10_000 });
    if (!merged.ok) return { ok: false, reason: 'merge-commit-unreadable', changed: false };
    const cas = publishCanonicalCommit({
      projectRoot, canonicalRef, newCommit: merged.stdout.trim(), expectedOldCommit: pre.canonicalTip,
      caller: `chain-integration:${chainId}:clean`, runGit, timeout: 15_000,
    });
    if (!cas.ok) {
      return {
        ok: false,
        reason: cas.code === 'CANONICAL_OVERLAY_GUARD' ? 'canonical-overlay-guard' : 'canonical-advanced-during-merge',
        code: cas.code || null,
        detail: cas.stderr || 'the canonical tip moved after the pre-check; nothing was changed — re-run the merge',
        changed: false,
      };
    }
    const canonicalWorktreeSync = await syncCanonicalCheckoutAfterCas({
      projectRoot,
      project,
      canonicalRef,
      previousTip: pre.canonicalTip,
      newTip: merged.stdout.trim(),
      log,
      syncCanonicalWorktree,
    });
    const probe = () => detectChainIntegration({ projectRoot, chainId, canonicalRef, runGit });
    let chainState = null;
    if (db && memberStatuses) {
      chainState = reconcileChainCompletionState(db, chainId, { memberStatuses, integrationProbe: probe });
    }
    const detection = probe();
    return {
      ok: true,
      changed: true,
      mergedCommit: merged.stdout.trim(),
      integrated: detection.integrated,
      chainState: chainState?.state ?? null,
      canonicalWorktreeSync,
    };
  } finally {
    removeScratchWorktree({ projectRoot, chainId, runGit });
  }
}

// ── conflict path: Apollo ────────────────────────────────────────────────────

/**
 * When the pre-check reports conflicts, no merge is offered — Apollo is.
 * Apollo already has the rails this needs (tool registry, approval modes,
 * blocklist, path-safety, secret-scan); this builds the request that routes
 * conflict resolution through them instead of a bespoke merge surface. Apollo
 * works in the DEDICATED merge worktree (provisioned here with the conflicted
 * --no-commit merge state), never the canonical checkout; its result goes
 * through resolveApolloMergeOutcome below — the same CAS advance as the clean
 * path. If Apollo cannot resolve, the branch stays intact and the chain stays
 * completed_unintegrated: nothing is lost and nothing is destroyed by a
 * failed attempt.
 */
export function prepareApolloConflictResolution({ projectRoot, chainId, canonicalRef, runGit = defaultRunGit }) {
  const pre = precheckChainMerge({ projectRoot, chainId, canonicalRef, runGit });
  if (!pre.ok) return { ok: false, reason: pre.reason };
  if (pre.clean) return { ok: false, reason: 'no-conflicts', detail: 'use performCleanChainMerge' };
  let scratch;
  try {
    scratch = addScratchWorktree({ projectRoot, chainId, atCommit: pre.canonicalTip, runGit });
  } catch (err) {
    return { ok: false, reason: 'scratch-provision-failed', detail: err.message };
  }
  const merge = runGit(scratch, ['merge', '--no-commit', '--no-ff', pre.branch], { timeout: 300_000 });
  // exit != 0 is EXPECTED here (conflicts); the worktree now holds the
  // conflicted state for Apollo to resolve.
  void merge;
  return {
    ok: true,
    apolloRequest: {
      kind: 'chain-merge-conflict-resolution',
      chainId: String(chainId),
      worktreePath: scratch,
      // path-safety rail: Apollo's writes are confined to the scratch tree
      allowedRoot: scratch,
      canonicalRef,
      chainBranch: pre.branch,
      observedCanonicalTip: pre.canonicalTip,
      conflictFiles: pre.conflictFiles,
      instructions: 'Resolve every conflicted file, git add each resolution, and stop. Do not commit; do not touch anything outside the worktree. Orbit performs the commit and the canonical ref advance.',
    },
  };
}

/**
 * Called after Apollo finishes (or fails). Success requires zero remaining
 * conflict markers in the index; then commit in the scratch tree and CAS the
 * canonical ref exactly like the clean path. On failure or abandonment:
 * scratch tree removed, chain branch intact, chain state unchanged — say so.
 */
export async function resolveApolloMergeOutcome({
  db, projectRoot, project = null, chainId, canonicalRef, apolloSucceeded, memberStatuses = null,
  runGit = defaultRunGit, log = () => {}, syncCanonicalWorktree = reconcileCanonicalWorkspace,
}) {
  const scratch = chainMergeWorktreePath(projectRoot, chainId);
  try {
    if (!apolloSucceeded) {
      return {
        ok: false, reason: 'apollo-could-not-resolve', changed: false,
        copy: 'Apollo could not resolve the conflicts. The chain branch is intact and nothing was destroyed by the attempt; the chain remains completed but unmerged. You can review the branch or try again.',
      };
    }
    if (!existsSync(scratch)) return { ok: false, reason: 'scratch-missing', changed: false };
    const unmerged = runGit(scratch, ['diff', '--name-only', '--diff-filter=U'], {
      timeout: 30_000,
      retainFullOutput: true,
    });
    if (!unmerged.ok || unmerged.stdout.trim()) {
      return { ok: false, reason: 'conflicts-remain', detail: unmerged.stdout.trim(), changed: false };
    }
    const tipNow = runGit(projectRoot, ['rev-parse', `${canonicalRef}^{commit}`], { timeout: 10_000 });
    if (!tipNow.ok) return { ok: false, reason: 'canonical-unresolvable', changed: false };
    const base = runGit(scratch, ['rev-parse', 'HEAD'], { timeout: 10_000 });
    if (!base.ok || base.stdout.trim().toLowerCase() !== tipNow.stdout.trim().toLowerCase()) {
      return { ok: false, reason: 'canonical-advanced-during-resolution', changed: false, detail: 'nothing was changed — re-run the conflict flow against the new tip' };
    }
    const commit = runGit(scratch, ['-c', 'user.name=Orbit', '-c', 'user.email=orbit@sivants.local',
      'commit', '--no-verify', '-m', `[Orbit] Merge chain ${chainBranchName(chainId)} into ${canonicalRef.replace(/^refs\/heads\//, '')} (Apollo-resolved conflicts)`], { timeout: 60_000 });
    if (!commit.ok) return { ok: false, reason: 'merge-commit-failed', detail: commit.stderr, changed: false };
    const merged = runGit(scratch, ['rev-parse', 'HEAD'], { timeout: 10_000 });
    const cas = publishCanonicalCommit({
      projectRoot, canonicalRef, newCommit: merged.stdout.trim(), expectedOldCommit: tipNow.stdout.trim(),
      caller: `chain-integration:${chainId}:apollo`, runGit, timeout: 15_000,
    });
    if (!cas.ok) {
      return {
        ok: false,
        reason: cas.code === 'CANONICAL_OVERLAY_GUARD' ? 'canonical-overlay-guard' : 'canonical-advanced-during-merge',
        code: cas.code || null,
        detail: cas.stderr || null,
        changed: false,
      };
    }
    const canonicalWorktreeSync = await syncCanonicalCheckoutAfterCas({
      projectRoot,
      project,
      canonicalRef,
      previousTip: tipNow.stdout.trim(),
      newTip: merged.stdout.trim(),
      log,
      syncCanonicalWorktree,
    });
    const probe = () => detectChainIntegration({ projectRoot, chainId, canonicalRef, runGit });
    if (db && memberStatuses) reconcileChainCompletionState(db, chainId, { memberStatuses, integrationProbe: probe });
    return { ok: true, changed: true, mergedCommit: merged.stdout.trim(), integrated: probe().integrated, canonicalWorktreeSync };
  } finally {
    removeScratchWorktree({ projectRoot, chainId, runGit });
  }
}

// ── UI state (re-derived on every render) ────────────────────────────────────

export function chainIntegrationUiState(db, { projectRoot, chainId, canonicalRef, runGit = defaultRunGit }) {
  const chain = getChain(db, chainId);
  if (!chain) return { state: 'unknown-chain', offerMergeButton: false, offerApollo: false };
  const workspace = getChainWorkspace(db, chainId);
  const branch = workspace?.branchName || chainBranchName(chainId);
  const target = String(canonicalRef).replace(/^refs\/heads\//, '');
  const detection = detectChainIntegration({ projectRoot, chainId, canonicalRef, runGit });
  if (detection.integrated) {
    return { state: 'integrated', offerMergeButton: false, offerApollo: false, copy: CHAIN_COPY.integrated(branch, target) };
  }
  const pre = precheckChainMerge({ projectRoot, chainId, canonicalRef, runGit });
  if (pre.ok && pre.clean) {
    return {
      state: 'completed_unintegrated_mergeable',
      offerMergeButton: true, offerApollo: false,
      copy: CHAIN_COPY.completionMergeable(chain.orderedMemberIds.length, branch, target),
    };
  }
  if (pre.ok && !pre.clean) {
    return {
      state: 'completed_unintegrated_conflicting',
      offerMergeButton: false, offerApollo: true,
      conflictFiles: pre.conflictFiles,
      copy: CHAIN_COPY.completionConflicting(branch, target),
    };
  }
  return { state: 'precheck-unavailable', offerMergeButton: false, offerApollo: false, detail: pre.reason };
}
