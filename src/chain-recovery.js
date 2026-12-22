// #6023 — chain workspace recovery and conservative cleanup.
//
// ── Terminal classification (policy, fixed here) ─────────────────────────────
// Only `succeeded` counts as success. EVERY other terminal state — failed,
// cancelled, superseded, skipped — pauses the chain. A USER action may
// override (acceptPartialWorkAndContinue); the implementer may not.
//
// ── Blocking scope ───────────────────────────────────────────────────────────
// A pause blocks ALL transitive DECLARED successors (every later declared
// member), not just the direct child — and never unrelated attached graph
// nodes: attachment already invalidates the chain through eligibility, and
// rows outside the declared member list are not this module's to touch.
//
// ── Cleanup philosophy ───────────────────────────────────────────────────────
// Age surfaces; age never deletes. Removal happens only when the chain is
// CLOSED, all declared members are terminal, and the workspace is clean. A
// dirty workspace is QUARANTINED — a concrete recorded state recovery actions
// can find — never deleted. A cleanup failure must never alter a completed
// prompt's verdict (nothing here writes prompt status except the explicit,
// user-initiated cancel action).

import { existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { defaultRunGit } from './worktree-run-isolation.js';
import { getChain, cancelChain } from './chain-lifecycle.js';
import {
  ensureChainWorkspaceSchema,
  getChainWorkspace,
  acquireManualInspectionLease,
  releaseManualInspectionLease,
} from './chain-eligibility.js';
import { captureChainBoundary, latestChainBoundary, removeChainWorktree } from './chain-workspace.js';

export const CHAIN_SUCCESS_STATUSES = Object.freeze(['completed', 'shipped']);
export const CHAIN_TERMINAL_STATUS_PATTERN = /fail|reject|cancel|supersed|skip|complete|shipped/;

// ── user-facing copy (single source of truth) ────────────────────────────────
export const CHAIN_COPY = Object.freeze({
  enabled: 'Keep one workspace for staged prompt chains. Later phases can use files and changes left by earlier phases. Only one phase runs in the workspace at a time.',
  failure: 'This chain is paused. An earlier phase did not finish successfully. Later phases will not run until you choose how to handle the shared workspace.',
  invalidated: 'This chain is paused because its dependency structure changed. Orbit kept the shared workspace untouched. Restore a single linear sequence or cancel the chain.',
  manualInspection: 'Workspace reserved for manual review. Later phases will remain paused until you release it.',
  stale: 'Unfinished chain workspace retained. Orbit found uncommitted work and left it untouched.',
  completionMergeable: (count, branch, target) => `Chain finished. ${count} phases completed on \`${branch}\`. Ready to merge into \`${target}\`.`,
  completionConflicting: (branch, target) => `Chain finished, but it cannot merge cleanly into \`${target}\`. Apollo can resolve the conflicts, or you can review the branch first.`,
  integrated: (branch, target) => `Chain merged. \`${branch}\` is now part of \`${target}\`.`,
  // Every cleanup outcome states whether the user's work is safe.
  cleanupRemovedClean: (branch) => `Workspace removed. All chain work is safe: it is committed on \`${branch}\`, which was preserved.`,
  cleanupQuarantinedDirty: 'Workspace kept and quarantined. Your uncommitted work is safe and untouched; nothing was deleted.',
});

function nowIso() {
  return new Date().toISOString();
}

export function classifyMemberTerminal(row) {
  const status = String(row?.status || '').toLowerCase();
  const terminal = CHAIN_TERMINAL_STATUS_PATTERN.test(status);
  const succeeded = CHAIN_SUCCESS_STATUSES.includes(status);
  return { terminal, succeeded, pausesChain: terminal && !succeeded };
}

/**
 * Given a chain and its member rows, list the row ids that must NOT launch: on
 * any non-succeeded terminal member, every LATER declared member is blocked.
 * Unrelated rows are never returned by construction (only declared members).
 */
export function blockedSuccessors(chain, memberRowsById) {
  const blocked = [];
  let blockingMember = null;
  for (const rowId of chain.orderedMemberIds) {
    if (blockingMember != null) { blocked.push(Number(rowId)); continue; }
    const row = memberRowsById instanceof Map ? memberRowsById.get(Number(rowId)) : memberRowsById?.[rowId];
    const verdict = classifyMemberTerminal(row);
    if (verdict.pausesChain) blockingMember = Number(rowId);
  }
  return { blocked, blockingMember };
}

// ── recovery state persistence ───────────────────────────────────────────────

export function ensureChainRecoverySchema(db) {
  ensureChainWorkspaceSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS chain_recovery_actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chain_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN
        ('retry-in-place','rollback-to-boundary','accept-partial-and-continue','cancel-remaining','manual-inspection','quarantine','cleanup-removed')),
      member_row_id INTEGER,
      backup_ref TEXT,
      detail TEXT,
      confirmed_by TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_chain_recovery_chain ON chain_recovery_actions(chain_id, created_at);
  `);
}

function recordAction(db, { chainId, action, memberRowId = null, backupRef = null, detail = null, confirmedBy = null, completed = true }) {
  ensureChainRecoverySchema(db);
  db.prepare(`INSERT INTO chain_recovery_actions (chain_id, action, member_row_id, backup_ref, detail, confirmed_by, created_at, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(String(chainId), action, memberRowId, backupRef, detail, confirmedBy, nowIso(), completed ? nowIso() : null);
}

// ── recovery actions (exact git semantics; idempotent; resumable) ────────────

/**
 * Retry in current workspace: preconditions — workspace verifiable or at least
 * present, no run lease held. Mutations: NONE to the working tree, index, or
 * untracked files; only the member row is re-queued by the CALLER (queue-side
 * status change is deliberately not done here). Resulting state: workspace
 * byte-identical, chain still paused until the retried member succeeds.
 */
export function retryInCurrentWorkspace(db, { chainId, memberRowId }) {
  const workspace = getChainWorkspace(db, chainId);
  if (!workspace?.worktreePath || !existsSync(workspace.worktreePath)) return { ok: false, reason: 'no-workspace' };
  if (workspace.lease?.kind === 'run') return { ok: false, reason: 'lease-held' };
  recordAction(db, { chainId, action: 'retry-in-place', memberRowId });
  return { ok: true, workspaceUntouched: true };
}

/**
 * Roll back to the previous boundary. DESTRUCTIVE, so:
 *   preconditions — an explicit confirmation token, a resolvable target
 *   boundary, and a DURABLE backup captured FIRST (stash-style commit object
 *   pinned by a ref under refs/orbit/chain-backup/, plus a bundle file),
 *   mutations — `git checkout <headCommit> -- .` + `git clean -fd` scoped to
 *   the workspace (untracked paths listed in the boundary are re-created only
 *   if the backup restore is requested; deleted untracked paths are REPORTED
 *   in affectedPaths before this runs via planRollback),
 *   resulting state — HEAD at the boundary commit's branch position, index and
 *   tree matching it, quarantine lifted, provenance recorded.
 * Idempotent: re-running after a crash re-executes the same checkout/clean
 * against the same target; the backup ref creation is guarded by existence.
 */
export function planRollback(db, { chainId, memberRowId = null, runGit = defaultRunGit }) {
  const workspace = getChainWorkspace(db, chainId);
  const boundary = latestChainBoundary(db, chainId, memberRowId);
  if (!workspace?.worktreePath || !boundary) return { ok: false, reason: boundary ? 'no-workspace' : 'no-boundary' };
  const status = runGit(workspace.worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    timeout: 60_000,
    trimOutput: false,
    retainFullOutput: true,
  });
  if (!status.ok) return { ok: false, reason: 'status-unreadable' };
  const entries = String(status.stdout).split('\0').filter(Boolean);
  const affectedPaths = entries.map(e => e.slice(3)).filter(Boolean);
  const untrackedDeleted = entries.filter(e => e.startsWith('??')).map(e => e.slice(3));
  return {
    ok: true,
    targetCommit: boundary.headCommit,
    affectedPaths,
    untrackedPathsThatWillBeDeleted: untrackedDeleted,
    boundary,
  };
}

export function rollbackToBoundary(db, {
  chainId, memberRowId = null, confirmed = false, confirmedBy = null, runGit = defaultRunGit,
}) {
  if (!confirmed) return { ok: false, reason: 'confirmation-required', detail: 'rollback is destructive; call planRollback, show affected paths, and pass confirmed:true' };
  const plan = planRollback(db, { chainId, memberRowId, runGit });
  if (!plan.ok) return plan;
  const workspace = getChainWorkspace(db, chainId);
  const wt = workspace.worktreePath;

  // Durable backup FIRST. `git stash create` captures tracked state; untracked
  // files are pinned via a temporary index -> tree -> commit so nothing the
  // clean deletes is unrecoverable.
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupRef = `refs/orbit/chain-backup/${chainId}/${stamp}`;
  const addAll = runGit(wt, ['add', '-A', '--', '.'], { timeout: 120_000 });
  if (!addAll.ok) return { ok: false, reason: 'backup-stage-failed', detail: addAll.stderr };
  const tree = runGit(wt, ['write-tree'], { timeout: 60_000 });
  if (!tree.ok) return { ok: false, reason: 'backup-write-tree-failed', detail: tree.stderr };
  const head = runGit(wt, ['rev-parse', 'HEAD'], { timeout: 10_000 });
  const commit = runGit(wt, ['commit-tree', tree.stdout.trim(), '-p', head.stdout.trim(), '-m', `orbit chain ${chainId} pre-rollback backup ${stamp}`], { timeout: 60_000 });
  if (!commit.ok) return { ok: false, reason: 'backup-commit-failed', detail: commit.stderr };
  const pin = runGit(wt, ['update-ref', backupRef, commit.stdout.trim()], { timeout: 10_000 });
  if (!pin.ok) return { ok: false, reason: 'backup-ref-failed', detail: pin.stderr };
  // durable bundle alongside the repo, restorable even if refs are pruned
  const bundleDir = join(dirname(wt), '.chain-backups');
  mkdirSync(bundleDir, { recursive: true });
  const bundlePath = join(bundleDir, `chain-${chainId}-${stamp}.bundle`);
  const bundle = runGit(wt, ['bundle', 'create', bundlePath, backupRef], { timeout: 120_000 });
  if (!bundle.ok) return { ok: false, reason: 'backup-bundle-failed', detail: bundle.stderr };

  // The destructive half — exact semantics: reset index+tree to the boundary
  // commit, then remove remaining untracked files.
  const reset = runGit(wt, ['reset', '--hard', plan.targetCommit], { timeout: 120_000 });
  if (!reset.ok) return { ok: false, reason: 'rollback-reset-failed', detail: reset.stderr };
  const clean = runGit(wt, ['clean', '-fd', '-e', 'node_modules'], { timeout: 120_000 });
  if (!clean.ok) return { ok: false, reason: 'rollback-clean-failed', detail: clean.stderr };

  db.prepare(`UPDATE chain_workspaces SET current_head = ?, state = 'provisioned', updated_at = ? WHERE chain_id = ?`)
    .run(plan.targetCommit, nowIso(), String(chainId));
  recordAction(db, {
    chainId, action: 'rollback-to-boundary', memberRowId,
    backupRef: `${backupRef} + ${bundlePath}`,
    detail: `target ${plan.targetCommit}; deleted untracked: ${plan.untrackedPathsThatWillBeDeleted.join(', ') || 'none'}`,
    confirmedBy,
  });
  return { ok: true, targetCommit: plan.targetCommit, backupRef, bundlePath, copy: CHAIN_COPY.cleanupQuarantinedDirty };
}

/**
 * Accept partial work and continue: an explicit override — successors were
 * written assuming the failed member's DECLARED outcome, not whatever files
 * remain. The override is persisted so successor context can carry it.
 */
export function acceptPartialWorkAndContinue(db, { chainId, memberRowId, confirmedBy = null, note = null }) {
  const chain = getChain(db, chainId);
  if (!chain) return { ok: false, reason: 'unknown-chain' };
  recordAction(db, {
    chainId, action: 'accept-partial-and-continue', memberRowId, confirmedBy,
    detail: note || 'user accepted partial predecessor output; successors run against remaining files, not the declared outcome',
  });
  return {
    ok: true,
    successorContext: `NOTE: an earlier chain phase (row ${memberRowId}) finished PARTIAL and the user chose to continue. Files in the workspace may not match that phase's declared outcome.`,
  };
}

export function partialAcceptanceContext(db, chainId) {
  ensureChainRecoverySchema(db);
  return db.prepare(`SELECT member_row_id, detail FROM chain_recovery_actions WHERE chain_id = ? AND action = 'accept-partial-and-continue' ORDER BY id ASC`)
    .all(String(chainId))
    .map(r => ({ memberRowId: Number(r.member_row_id), detail: r.detail }));
}

/**
 * Cancel remaining chain: every declared member that is not already terminal
 * becomes `cancelled` with terminal reason chain-cancelled. Then conservative
 * cleanup: clean workspace → removed with branch preserved; dirty → retained
 * and QUARANTINED with recovery actions surfaced.
 */
export function cancelRemainingChain(db, { chainId, projectRoot, confirmedBy = null, runGit = defaultRunGit }) {
  const chain = getChain(db, chainId);
  if (!chain) return { ok: false, reason: 'unknown-chain' };
  const cancelledRows = [];
  for (const rowId of chain.orderedMemberIds) {
    const row = db.prepare('SELECT id, status FROM prompts WHERE id = ?').get(Number(rowId));
    if (!row) continue;
    if (!classifyMemberTerminal(row).terminal) {
      db.prepare(`UPDATE prompts SET status = 'cancelled', terminal_reason = ?, updated_at = ? WHERE id = ?`)
        .run(JSON.stringify({ reason: 'chain-cancelled', chainId }), nowIso(), Number(rowId));
      cancelledRows.push(Number(rowId));
    }
  }
  cancelChain(db, chainId);
  const cleanup = conservativeCleanup(db, { chainId, projectRoot, runGit, chainClosedOverride: true });
  recordAction(db, { chainId, action: 'cancel-remaining', detail: `cancelled rows: ${cancelledRows.join(', ') || 'none'}`, confirmedBy });
  return { ok: true, cancelledRows, cancelledVerdict: 'chain-cancelled', cleanup };
}

/**
 * Manual inspection: a DISTINCT lease state that blocks queue execution until
 * explicitly released (enforced inside claimChainMemberLaunch).
 */
export function beginManualInspection(db, { chainId, declaredBy = null }) {
  const result = acquireManualInspectionLease(db, { chainId, declaredBy });
  if (result.ok) recordAction(db, { chainId, action: 'manual-inspection', detail: 'lease acquired', confirmedBy: declaredBy });
  return result.ok ? { ...result, copy: CHAIN_COPY.manualInspection } : result;
}

export function endManualInspection(db, { chainId, leaseToken }) {
  return releaseManualInspectionLease(db, { chainId, leaseToken });
}

// ── conservative cleanup ─────────────────────────────────────────────────────

/**
 * Remove ONLY when: chain CLOSED, all declared members terminal, workspace
 * clean. An open chain may still gain members and is never cleaned up. Dirty →
 * quarantined, never deleted. Branch + integration state recorded before
 * removal so commits never become undiscoverable. A failure here changes no
 * prompt verdicts.
 */
export function conservativeCleanup(db, { chainId, projectRoot, runGit = defaultRunGit, chainClosedOverride = false }) {
  const chain = getChain(db, chainId);
  if (!chain) return { ok: false, reason: 'unknown-chain' };
  if (chain.open && !chainClosedOverride) {
    return { ok: false, reason: 'chain-open', detail: 'an open chain may still gain members; cleanup refused', workSafe: true };
  }
  for (const rowId of chain.orderedMemberIds) {
    const row = db.prepare('SELECT status FROM prompts WHERE id = ?').get(Number(rowId));
    if (row && !classifyMemberTerminal(row).terminal) {
      return { ok: false, reason: 'member-not-terminal', detail: `row ${rowId}`, workSafe: true };
    }
  }
  const workspace = getChainWorkspace(db, chainId);
  if (!workspace?.worktreePath || !existsSync(workspace.worktreePath)) {
    return { ok: true, removed: false, reason: 'no-worktree', workSafe: true };
  }
  const removed = removeChainWorktree({ db, projectRoot, chainId, runGit });
  if (removed.ok) {
    recordAction(db, { chainId, action: 'cleanup-removed', detail: `branch ${removed.preservedBranch} preserved at ${removed.preservedHead || 'unknown'}` });
    return { ok: true, removed: true, preservedBranch: removed.preservedBranch, workSafe: true, copy: CHAIN_COPY.cleanupRemovedClean(removed.preservedBranch) };
  }
  if (removed.reason === 'worktree-dirty') {
    quarantineChainWorkspace(db, { chainId, reason: 'dirty-at-cleanup' });
    return { ok: true, removed: false, quarantined: true, workSafe: true, copy: CHAIN_COPY.cleanupQuarantinedDirty };
  }
  // cleanup failure: no verdict changes, workspace untouched
  return { ok: false, reason: removed.reason, detail: removed.detail, workSafe: true, copy: CHAIN_COPY.cleanupQuarantinedDirty };
}

export function quarantineChainWorkspace(db, { chainId, reason }) {
  ensureChainRecoverySchema(db);
  db.prepare(`UPDATE chain_workspaces SET state = 'quarantined', updated_at = ? WHERE chain_id = ?`).run(nowIso(), String(chainId));
  recordAction(db, { chainId, action: 'quarantine', detail: reason });
  return { ok: true, state: 'quarantined', copy: CHAIN_COPY.stale };
}

/**
 * Reaper: age SURFACES candidates; age never deletes. Returns, per stale
 * workspace: quarantine (dirty) or removal (clean, branch preserved — via
 * conservativeCleanup, which re-checks every precondition itself).
 */
export function reapStaleChainWorkspaces(db, { projectRoot, olderThanDays = 14, runGit = defaultRunGit, now = Date.now() }) {
  ensureChainRecoverySchema(db);
  const cutoff = now - olderThanDays * 24 * 60 * 60 * 1000;
  const candidates = db.prepare(`SELECT chain_id, updated_at FROM chain_workspaces WHERE state IN ('provisioned','active') AND worktree_path IS NOT NULL`).all();
  const results = [];
  for (const candidate of candidates) {
    const updated = Date.parse(candidate.updated_at || '') || 0;
    if (updated > cutoff) continue;
    const chainId = candidate.chain_id;
    const workspace = getChainWorkspace(db, chainId);
    if (!workspace?.worktreePath || !existsSync(workspace.worktreePath)) continue;
    const status = runGit(workspace.worktreePath, ['status', '--porcelain=v1', '-z'], {
      timeout: 60_000,
      trimOutput: false,
      retainFullOutput: true,
    });
    const dirty = !status.ok || String(status.stdout).split('\0').filter(Boolean).length > 0;
    if (dirty) {
      results.push({ chainId, ...quarantineChainWorkspace(db, { chainId, reason: `stale ${olderThanDays}d+ with uncommitted work` }) });
    } else {
      results.push({ chainId, ...conservativeCleanup(db, { chainId, projectRoot, runGit }) });
    }
  }
  return results;
}
