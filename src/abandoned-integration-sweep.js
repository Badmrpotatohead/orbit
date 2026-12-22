// src/abandoned-integration-sweep.js
//
// An interrupted run loses its output permanently. Measured 2026-08-18 across
// the 2026-08-17 batch: #6503, #6505 and #6507 each committed real work, each
// had that commit correctly recorded in `prompts.run_commit_hash`, and each was
// then left with `integrated_commit_hash = NULL` and a terminal_reason of
// VERIFIED_SHUTDOWN_INTERRUPTION or NEEDS_RECOVERY. Their lifecycle rows read
// `cleaned` with `cleanup_error = "released atomically with terminal verdict"`:
// the slot was freed and a verdict was written while the integration that the
// verdict describes never ran. Nine such commits were recovered BY HAND that
// day and every one cherry-picked onto master without a conflict.
//
// Nothing in the codebase closes this gap. `recoverStaleRunBranch` is the only
// thing shaped like it, it has zero callers, and it creates a salvage branch
// rather than integrating -- it preserves the work and still abandons it.
//
// This module is DETECTION ONLY and PURE. It takes facts the caller has already
// gathered (a queue row, its lifecycle ownership, and what Git says about the
// run branch) and returns a decision. It performs no Git, no I/O and no writes,
// so the rule can be tested exhaustively without a repository. Acting on a
// decision is the driver's job, and the driver re-drives the canonical
// integrateRunCommitTransaction rather than reimplementing integration.

/** Queue statuses that mean the run is still going. Never touch these. */
export const ACTIVE_ROW_STATUSES = Object.freeze([
  'launching', 'running', 'awaiting_input', 'needs_input', 'cancel_requested',
  'pending', 'pending_approval', 'waiting',
  // 'retrying' looks finished -- the attempt that just ended is over -- but the
  // row is scheduled to run again. Integrating its branch now would apply work
  // the next attempt may redo, so a retry is LIVE. Measured 2026-08-18: #1166
  // sat in 'retrying' holding a real commit and the sweep offered to take it.
  'retrying',
]);

/**
 * Statuses that represent a DELIBERATE stop. A human cancelled it, the queue
 * superseded it, or the operator cleared it, so unintegrated commits are the
 * intended outcome, not a loss. Integrating these would resurrect work
 * someone chose to discard.
 *
 * 'cleared_error' belongs here even though a cleared row's work is often
 * real: "Clear All Failed" is a bulk hygiene action — "make this list go
 * away" — not a considered per-row judgement that the work should be
 * destroyed. The asymmetry decides it: not landing costs a manual click,
 * wrongly landing writes unwanted code onto the canonical branch. The work
 * stays on its run branch either way and can be landed deliberately.
 */
export const DELIBERATE_STOP_STATUSES = Object.freeze(['cancelled', 'superseded', 'cleared_error']);

export const SWEEP_DECISIONS = Object.freeze({
  INTEGRATE: 'integrate',
  SKIP_ACTIVE: 'skip-active',
  SKIP_DELIBERATE: 'skip-deliberate',
  SKIP_ALREADY_INTEGRATED: 'skip-already-integrated',
  SKIP_NO_OWNERSHIP: 'skip-no-ownership',
  SKIP_ROW_STALE: 'skip-row-stale',
  SKIP_NO_WORK: 'skip-no-work',
  REVIEW_BRANCH_MISSING: 'review-branch-missing',
  REVIEW_AMBIGUOUS: 'review-ambiguous',
  REVIEW_CONFLICT: 'review-conflict',
});

/** Decisions the driver is allowed to act on. Everything else is surfaced only. */
export function isActionable(decision) {
  return decision === SWEEP_DECISIONS.INTEGRATE;
}

/**
 * Decide what to do with one terminal row.
 *
 * Every ambiguous case resolves to a REVIEW_* decision rather than an action.
 * This is deliberate and asymmetric: failing to integrate leaves the work
 * exactly where it already is (on its branch, recoverable, which is today's
 * behaviour), while integrating the wrong thing writes to the canonical branch.
 * The costs are not symmetric, so the tie always goes to inaction.
 *
 * @param {object} a
 * @param {{status?: string, integrated_commit_hash?: string|null,
 *          run_commit_hash?: string|null}} a.row queue row
 * @param {{runBranch?: string, baselineCommit?: string, canonicalRef?: string}|null} a.ownership
 *        lifecycle ownership; survives cleanup, which is what makes this possible
 * @param {{exists?: boolean, unintegratedCommits?: string[], conflicts?: boolean|null,
 *          candidateBranches?: string[]}|null} a.branchFacts what Git reports.
 *        `unintegratedCommits` MUST be patch-identity filtered by the caller
 *        (git cherry), never a raw rev-list: a commit already applied to master
 *        under a different hash is integrated, and re-applying it duplicates it.
 * @returns {{decision: string, reason: string, commits: string[]}}
 */
export function decideAbandonedIntegration({ row = {}, ownership = null, branchFacts = null } = {}) {
  const status = String(row?.status || '').trim();
  const out = (decision, reason, commits = []) => ({ decision, reason, commits });

  if (!status || ACTIVE_ROW_STATUSES.includes(status)) {
    return out(SWEEP_DECISIONS.SKIP_ACTIVE, `row status '${status || 'unknown'}' is not terminal`);
  }
  if (DELIBERATE_STOP_STATUSES.includes(status)) {
    return out(SWEEP_DECISIONS.SKIP_DELIBERATE, `'${status}' is a deliberate stop; its commits are meant to be dropped`);
  }
  if (row?.integrated_commit_hash) {
    return out(SWEEP_DECISIONS.SKIP_ALREADY_INTEGRATED, `already integrated as ${String(row.integrated_commit_hash).slice(0, 9)}`);
  }
  // A recorded commit whose PATCH is already on the canonical branch means the
  // work shipped and only the bookkeeping is missing -- typically because it was
  // integrated out of band (a hand recovery lands under a new hash, so an
  // ancestor test would miss it and only patch identity sees it). Measured
  // 2026-08-18: #6428, #6437 and #6505 all reported their branch as missing while
  // their work sat safely on master. Reporting those as lost is crying wolf, and
  // a sweep that cries wolf gets ignored on the day it is right.
  if (branchFacts?.recordedCommitIntegrated === true) {
    return out(SWEEP_DECISIONS.SKIP_ROW_STALE,
      `work of ${String(row?.run_commit_hash || '').slice(0, 9)} is already on the canonical branch; the row simply never recorded it`);
  }
  if (!ownership?.runBranch || !ownership?.baselineCommit) {
    return out(SWEEP_DECISIONS.SKIP_NO_OWNERSHIP, 'lifecycle ownership has no runBranch/baselineCommit to integrate from');
  }

  const candidates = branchFacts?.candidateBranches;
  if (Array.isArray(candidates) && candidates.length > 1) {
    return out(SWEEP_DECISIONS.REVIEW_AMBIGUOUS,
      `${candidates.length} branches claim this row (${candidates.join(', ')}); refusing to guess`);
  }

  if (branchFacts?.exists === false) {
    // A recorded commit with no branch means the work existed and the ref is
    // gone. That is a report worth making loudly -- it is unrecoverable here --
    // but it is not something this sweep can fix.
    return row?.run_commit_hash
      ? out(SWEEP_DECISIONS.REVIEW_BRANCH_MISSING,
          `row records commit ${String(row.run_commit_hash).slice(0, 9)} but branch ${ownership.runBranch} no longer exists`)
      : out(SWEEP_DECISIONS.SKIP_NO_WORK, `branch ${ownership.runBranch} does not exist and no commit was recorded`);
  }

  const commits = Array.isArray(branchFacts?.unintegratedCommits) ? branchFacts.unintegratedCommits : [];
  if (!commits.length) {
    return out(SWEEP_DECISIONS.SKIP_NO_WORK, `branch ${ownership.runBranch} holds nothing master lacks`);
  }
  if (branchFacts?.conflicts === true) {
    return out(SWEEP_DECISIONS.REVIEW_CONFLICT,
      `${commits.length} commit(s) on ${ownership.runBranch} do not apply cleanly; needs a human`, commits);
  }
  if (branchFacts?.conflicts !== false) {
    // Unknown is not clean. The caller must actually test the merge.
    return out(SWEEP_DECISIONS.REVIEW_CONFLICT,
      `cleanliness of ${ownership.runBranch} was not established; refusing to integrate untested`, commits);
  }

  return out(SWEEP_DECISIONS.INTEGRATE,
    `${commits.length} commit(s) on ${ownership.runBranch} apply cleanly and were never integrated`, commits);
}

/**
 * Summarize a batch of decisions for reporting.
 * @param {Array<{decision: string}>} decisions
 */
export function summarizeSweep(decisions = []) {
  const counts = {};
  for (const d of decisions) counts[d?.decision || 'unknown'] = (counts[d?.decision || 'unknown'] || 0) + 1;
  return {
    counts,
    actionable: decisions.filter(d => isActionable(d?.decision)).length,
    needsReview: decisions.filter(d => String(d?.decision || '').startsWith('review-')).length,
  };
}
