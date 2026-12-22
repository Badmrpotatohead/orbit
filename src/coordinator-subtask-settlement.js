// #7926d — a coordinator subtask is settled by the commit on its own
// coord-<coordinator>-sub-<subtask> branch, never by publication. The only
// integration path for subtask branches is the coordinator merge
// (/coordinators/:id/merge), so a subtask can never satisfy the standard
// "commit reachable from origin" rule; grading it by that rule failed q12573
// (#7922, commit ef24194a) and blocked coordinator #64.
//
// Success predicate: the subtask branch holds a commit that is not the
// coordinator base (nor the commit the run launched on) and that this run's
// own attribution names — a commit-time record or the verified report commit.
// Publication is not consulted.
import { isCoordinatorChildRow } from './coordinator-child-identity.js';

const HASH_RE = /^[a-f0-9]{7,64}$/i;

function normalizeHash(value) {
  const hash = String(value || '').trim().toLowerCase();
  return HASH_RE.test(hash) ? hash : null;
}

function sameHash(left, right) {
  const a = normalizeHash(left);
  const b = normalizeHash(right);
  if (!a || !b) return false;
  return a.length <= b.length ? b.startsWith(a) : a.startsWith(b);
}

export function coordinatorSubtaskBranchName(coordinatorId, subtaskId) {
  return `coord-${coordinatorId}-sub-${subtaskId}`;
}

/** Branch recorded for a coordinator subtask. Absent when this row is not one. */
export function recordedCoordinatorSubtaskBranch(row, subtask) {
  const coordinatorId = row?.coordinator_id ?? row?.coordinatorId;
  const subtaskId = subtask?.id;
  if (coordinatorId == null || subtaskId == null || subtaskId === '') return null;
  return coordinatorSubtaskBranchName(coordinatorId, subtaskId);
}

/** True when `branch` is a subtask branch of the row's own coordinator. */
export function isOwnCoordinatorSubtaskBranch(row, branch) {
  const coordinatorId = Number(row?.coordinator_id ?? row?.coordinatorId);
  if (!Number.isSafeInteger(coordinatorId) || coordinatorId <= 0) return false;
  const value = String(branch || '').trim().replace(/^refs\/heads\//, '');
  const match = value.match(/^coord-(\d+)-sub-(\d+)$/) || value.match(/^coord\/(\d+)\/sub\/(\d+)$/);
  if (!match || Number(match[1]) !== coordinatorId) return false;
  const subtaskId = row?.subtask_id ?? row?.subtaskId ?? null;
  return subtaskId == null || Number(match[2]) === Number(subtaskId);
}

/**
 * Decide whether a coordinator child's run committed on its own branch.
 * `branchFacts` is the repository observation for that branch
 * ({ branch, commitHash, baseCommit, commits: [hash, ...] }); `attributedCommits`
 * are this run's own commit receipts (commit-time records, verified report
 * commit). Returns { ok: true, branch, commit, baseCommit } or { ok: false, reason }.
 */
export function verifyCoordinatorBranchCommit({ row, branchFacts, attributedCommits = [] } = {}) {
  if (!isCoordinatorChildRow(row)) return { ok: false, reason: 'not-a-coordinator-subtask' };
  if (!branchFacts || branchFacts.ok === false) return { ok: false, reason: branchFacts?.error || 'branch-facts-unavailable' };
  const branch = String(branchFacts.branch || '').trim();
  if (!isOwnCoordinatorSubtaskBranch(row, branch)) return { ok: false, reason: 'branch-not-owned-by-subtask' };
  const baseCommit = normalizeHash(branchFacts.baseCommit);
  if (!baseCommit) return { ok: false, reason: 'base-commit-unknown' };
  const branchCommits = [...new Set([
    ...(Array.isArray(branchFacts.commits) ? branchFacts.commits : []),
    branchFacts.commitHash,
  ].map(normalizeHash).filter(Boolean))];
  if (branchCommits.length === 0 || Number(branchFacts.ahead ?? branchCommits.length) <= 0) {
    return { ok: false, reason: 'no-commit-on-subtask-branch' };
  }
  const launchCommits = [baseCommit, row?.initial_head, row?.integration_base_hash].map(normalizeHash).filter(Boolean);
  const candidates = [...new Set((attributedCommits || []).map(normalizeHash).filter(Boolean))];
  for (const candidate of candidates) {
    if (launchCommits.some(base => sameHash(base, candidate))) continue;
    const onBranch = branchCommits.find(hash => sameHash(hash, candidate));
    if (onBranch) return { ok: true, branch, commit: onBranch, baseCommit };
  }
  return { ok: false, reason: candidates.length ? 'attributed-commit-not-on-subtask-branch' : 'no-attributed-commit' };
}

/**
 * The verdict a verified branch commit settles to. The agent's own Failed or
 * Partial is preserved (Git gates Shipped; agent truth can preserve Partial);
 * otherwise the branch commit is the complete, expected outcome.
 */
export function coordinatorBranchSettlementVerdict(agentWord) {
  const word = String(agentWord || '').trim().toLowerCase();
  return word === 'failed' || word === 'partial' ? word : 'shipped';
}

/**
 * Subtask lifecycle status for an ended coordinator child. A verified branch
 * commit that settles shipped completes the subtask even when the process exit
 * looked unclean; every other case keeps the runner's terminal status.
 */
export function coordinatorSubtaskTerminalStatus({ effectiveStatus, evidence, agentWord }) {
  const status = String(effectiveStatus || '').trim().toLowerCase();
  if (!evidence?.ok || !['completed', 'failed'].includes(status)) return status;
  return coordinatorBranchSettlementVerdict(agentWord) === 'shipped' ? 'completed' : status;
}
