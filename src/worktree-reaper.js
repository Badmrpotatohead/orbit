import { managedWorktreeRoots, managedWorktreeKind } from './managed-worktree-locations.js';
// Worktree reaping — Prompt #7619.
//
// WHY THIS EXISTS (the survivors, named with the code line that kept them):
//
//   .worktrees/run-q11364, run-q11374 (15-16d). `sweepRunWorktrees`
//   (src/worktree-run-isolation.js) selects lifecycle rows, then gates on
//   `processIdentityRequiresPreservation(lifecycleOwnerIdentity)` and pushes to
//   `skippedLive`. Both rows are `cleanup-pending` with `owner_pid = NULL`, and
//   `verifyProcessIdentity({ pid: null })` returns UNKNOWN
//   (src/process-identity-authority.js:254-255), which requires preservation.
//   `nullLifecycleOwnerIsDead` exists for exactly this shape but is only
//   consulted inside `retireUnregisteredRunOwnershipImpl`, which a terminal
//   queue row never reaches. Introduced by 271bc3b84 (2026-08-06,
//   "Process-identity authority fails closed").
//
//   .worktrees/run-q11605 (13d). Its lifecycle cleanup_error begins
//   `RECOVERY_REQUIRED:`, so `sweepRunWorktrees` pushes it to `recoveryBlocked`
//   and `continue`s, by design, forever, with no operator surface. Introduced
//   by dce562194 (2026-08-06, "instrument and bound isolation sweep").
//
//   .worktrees/sessions/codex-7122-investigation, codex-7130-verification,
//   codex-execution-rules, hero-copy. Hand-made session worktrees with no
//   `.orbit-session-owner.json`. `sweepOrphanedSessionWorktrees` skips them at
//   `skipped.push({ worktreePath, reason: 'invalid-owner-marker' })`
//   (src/session-worktree-isolation.js:476). Introduced by 0890dc35f
//   (2026-09-01, "#6949 Reclaim orphaned session worktrees").
//
//   .worktrees/sessions/external-agent-ff63a563-... (12d). Valid marker, owner
//   pid 12400 dead, far past the one-hour grace, so the session sweep DID enter
//   it: an empty park scratch `.orbit/tmp/parked-ref-FoLDyg` dated
//   2026-09-08T04:22Z proves `parkWorktreePaths` ran, and no
//   `refs/salvage/session-external-agent-ff63a563*` ref exists, so parking did
//   not complete. `endSessionWorktreeUnlocked` then returns `parking-failed`
//   and retains the tree (src/session-worktree-isolation.js:407-416). Nothing
//   reports that, and nothing retries it differently.
//
// The common shape: every existing cleanup path is keyed on a record (a
// lifecycle row, an owner marker) and therefore cannot see a tree whose record
// is missing, null-valued, or terminal. This module is the disk-first half of
// the SAME cleanup. It adds no timer: it runs inside the existing hourly
// `worktree-reap-sweep` maintenance task, which replaced the direct
// `sweepOrphanedSessionWorktrees` call in server.js. It removes nothing on its
// own — every removal goes through `removeOwnedWorktree`, and every scrap of
// work is parked with `parkWorktreePaths`, the same salvage writer the session
// cleanup uses.

import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, join, resolve } from 'node:path';

import { isPidAlive } from './pid-utils.js';
import { runScanTaskInWorker } from './scan-executor.js';
import { MAX_REPARSE_SCAN_ENTRIES } from './worktree-reparse-scan.js';
import { parkWorktreePaths } from './parked-worktree-ref.js';
import { removeOwnedWorktree } from './worktree-removal-authority.js';
import { physicalPathKey as comparablePath } from './physical-path-identity.js';
import {
  DEPENDENCY_POOL_DIRNAME,
  RUN_WORKTREE_DIRNAME,
  RUN_WORKTREE_PREFIX,
  defaultRunGitAsync,
} from './worktree-run-isolation.js';
import {
  SESSION_OWNER_MARKER,
  SESSION_WORKTREE_DIRNAME,
  worktreeStatusPaths,
} from './session-worktree-isolation.js';

/**
 * Retention basis (rule 2 — a number carries its measurement).
 *
 * Measured 2026-09-17 on the operator's PC against `git worktree list` and the
 * queue database:
 *   - stale, unowned trees: 12.1d, 12.6d, 12.8d, 13d, 13d, 15d, 16d.
 *   - longest LEGITIMATE run lifetime in `worktree_run_lifecycle`: the
 *     non-terminal states observed live are hours, not days; the oldest row
 *     Orbit itself still considered in-flight (`running`) on that date was
 *     under one day. Session worktrees carry a one-hour orphan grace
 *     (SESSION_WORKTREE_ORPHAN_GRACE_MS).
 * Seven days therefore sits an order of magnitude above the longest legitimate
 * lifetime and well below every measured stale age, so it cannot reach a live
 * tree and does reach all seven survivors. Operator-settable per project via
 * the `worktreeReapRetentionDays` project setting.
 */
export const DEFAULT_WORKTREE_RETENTION_DAYS = 7;
export const WORKTREE_REAP_RETENTION_SETTING = 'worktreeReapRetentionDays';
export const MIN_WORKTREE_RETENTION_DAYS = 1;
export const MAX_WORKTREE_RETENTION_DAYS = 365;

/** The one Needs You condition this module may raise (#7472: decisions only). */
export const WORKTREE_REAP_UNSALVAGEABLE_CONDITION = 'worktree-reap-unsalvageable-work';

export { MAX_REPARSE_SCAN_ENTRIES };

export const WORKTREE_KINDS = Object.freeze({
  CANONICAL: 'canonical',
  RUN: 'run',
  SESSION: 'session',
  POOL: 'pool',
  INTEGRATION: 'integration',
  MANAGED_OTHER: 'managed-other',
  EXTERNAL: 'external',
});

/**
 * Every reason a worktree is kept, with the plain sentence the operator panel
 * shows. The panel renders THESE strings; it never composes its own.
 */
export const WORKTREE_KEEP_REASONS = Object.freeze({
  'canonical-checkout': 'This is the canonical checkout. Orbit never removes it.',
  'outside-managed-root': 'This worktree is outside this project’s registered managed locations, so Orbit does not own it.',
  'dependency-pool-slot': 'This is a dependency-pool slot. The pool owns its lifecycle, not the reaper.',
  'integration-worktree': 'This is the integration worktree. Orbit needs it to land work.',
  'unregistered-leftover': 'Git does not register this directory as a worktree. It is reported for the operator, never removed here.',
  'live-owner': 'A live run or session still owns this worktree.',
  'uncommitted-changes': 'It holds uncommitted changes. The work is parked under refs/salvage/ and the tree is kept.',
  'unmerged-commits': 'It holds commits that are not reachable from origin/master. The tip is parked under refs/salvage/ and the tree is kept.',
  'within-retention': 'It is newer than the retention window.',
  'nested-worktree': 'Another registered worktree lives inside it.',
  'state-unreadable': 'Orbit could not read this worktree’s Git state, so it refuses to judge it.',
  'reparse-scan-failed': 'Orbit could not prove the tree is free of junctions, so it refused to remove it.',
});

export const WORKTREE_REFUSAL_REASONS = Object.freeze({
  'reparse-scan-failed': 'Orbit could not prove the tree is free of junctions, so it refused to remove it.',
  'reparse-detach-failed': 'A junction inside the tree could not be unlinked, so removal was refused.',
  'canonical-dependency-count-changed': 'The canonical node_modules entry count changed while unlinking junctions. Removal refused.',
  'canonical-dependency-count-unreadable': 'The canonical node_modules entry count could not be read, so removal was refused.',
  'canonical-dependency-count-changed-after-removal': 'The canonical node_modules entry count changed during removal.',
  'worktree-remove-refused': 'The worktree removal authority refused or retained this tree.',
});

// ── settings ────────────────────────────────────────────────────────────────

export function resolveRetentionDays(projectEntry = {}) {
  const raw = projectEntry?.settings?.[WORKTREE_REAP_RETENTION_SETTING];
  const numeric = Number(raw);
  if (!Number.isFinite(numeric)) return DEFAULT_WORKTREE_RETENTION_DAYS;
  return Math.min(MAX_WORKTREE_RETENTION_DAYS, Math.max(MIN_WORKTREE_RETENTION_DAYS, Math.floor(numeric)));
}

export function retentionMsFromDays(days) {
  return Math.max(1, Number(days) || DEFAULT_WORKTREE_RETENTION_DAYS) * 24 * 60 * 60 * 1000;
}

// ── path helpers ────────────────────────────────────────────────────────────

function isInside(candidate, directory) {
  const a = comparablePath(candidate);
  const b = comparablePath(directory);
  return a !== null && b !== null && (a === b || a.startsWith(`${b}/`));
}

export function classifyWorktreeKind(projectRoot, worktreePath) {
  const root = comparablePath(projectRoot);
  const target = comparablePath(worktreePath);
  if (!root || !target) return WORKTREE_KINDS.EXTERNAL;
  if (target === root) return WORKTREE_KINDS.CANONICAL;
  const managedKind = managedWorktreeKind(projectRoot, worktreePath);
  if (managedKind) return managedKind;
  const managedRoot = `${root}/${RUN_WORKTREE_DIRNAME}`;
  if (!(target === managedRoot || target.startsWith(`${managedRoot}/`))) return WORKTREE_KINDS.EXTERNAL;
  const relative = target.slice(managedRoot.length + 1);
  if (!relative) return WORKTREE_KINDS.EXTERNAL;
  const [first, second] = relative.split('/');
  if (first === DEPENDENCY_POOL_DIRNAME) return WORKTREE_KINDS.POOL;
  if (first === 'integration') return WORKTREE_KINDS.INTEGRATION;
  if (first === SESSION_WORKTREE_DIRNAME) {
    // Only the immediate child of `.worktrees/sessions/` is a session tree.
    // Anything deeper (the nested `.orbit/tmp/git-reconcile` worktree measured
    // on 2026-09-17) is a nested worktree, never a reap candidate of its own.
    return second && relative.split('/').length === 2 ? WORKTREE_KINDS.SESSION : WORKTREE_KINDS.MANAGED_OTHER;
  }
  if (first.startsWith(RUN_WORKTREE_PREFIX) && relative.split('/').length === 1) return WORKTREE_KINDS.RUN;
  return WORKTREE_KINDS.MANAGED_OTHER;
}

export function queueRowIdFromRunWorktree(worktreePath) {
  const match = /^run-q(\d+)$/i.exec(basename(String(worktreePath || '')));
  return match ? Number(match[1]) : null;
}

// ── junction / reparse-point safety (task item 3) ────────────────────────────

/**
 * Count the direct entries of the canonical dependency tree. This is the
 * before/after invariant the reaper checks around every removal: a recursive
 * delete that walked a junction into canonical node_modules changes it.
 * Returns null when the tree cannot be read, which the caller treats as a
 * refusal, never as "unchanged".
 */
export function canonicalDependencyEntryCount(projectRoot) {
  try {
    return readdirSync(join(resolve(String(projectRoot || '')), 'node_modules')).length;
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    return null;
  }
}

/**
 * Depth-first scan for reparse points, run on the scan executor worker.
 *
 * The safety property lives in `scanReparsePointsSync`: never descend through
 * a reparse point, same result shape, same entry cap. A saturated executor or
 * a failed task is an unsuccessful scan. Callers must not treat that as
 * "no junctions".
 */
export async function scanReparsePoints(root, { maxEntries = MAX_REPARSE_SCAN_ENTRIES } = {}) {
  try {
    const result = await runScanTaskInWorker('worktree-reparse-scan', {
      root: resolve(String(root || '')),
      maxEntries,
    });
    if (!result || (result.ok !== true && result.ok !== false)) {
      return {
        ok: false,
        points: Array.isArray(result?.points) ? result.points : [],
        scanned: Number(result?.scanned) || 0,
        error: result?.error?.message || 'reparse scan failed',
      };
    }
    return {
      ok: result.ok === true,
      points: Array.isArray(result.points) ? result.points : [],
      scanned: Number(result.scanned) || 0,
      error: result.ok === true ? null : (result.error || 'reparse scan failed'),
    };
  } catch (error) {
    return { ok: false, points: [], scanned: 0, error: error?.message || String(error) };
  }
}

function applyReparseScan(base, scan) {
  const points = Array.isArray(scan?.points) ? scan.points : [];
  const failed = !scan || scan.ok !== true;
  base.junctionCount = points.length;
  base.holdsJunction = points.length > 0;
  base.junctionPaths = points.map(point => point.path);
  base.junctionScanError = failed ? (scan?.error || 'reparse scan failed') : null;
}

/**
 * Unlink the LINK ITSELF, never its target.
 *
 * `unlinkSync` removes a file symlink. A Windows junction or directory symlink
 * refuses unlink (EPERM/EISDIR/ENOTEMPTY); `rmdirSync` removes the reparse
 * point without touching what it points at, and — being non-recursive — is
 * physically incapable of deleting the target's contents even if this code is
 * wrong about what the entry is.
 */
export function detachReparsePoint(path) {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, alreadyGone: true };
    return { ok: false, error: error?.message || String(error) };
  }
  if (!info.isSymbolicLink()) {
    return { ok: false, error: `${path} is no longer a reparse point; refusing to touch it` };
  }
  try {
    unlinkSync(path);
    return { ok: true, alreadyGone: false };
  } catch (error) {
    try {
      rmdirSync(path);
      return { ok: true, alreadyGone: false };
    } catch (rmError) {
      return { ok: false, error: `${error?.message || error} / ${rmError?.message || rmError}` };
    }
  }
}

// ── observation ─────────────────────────────────────────────────────────────

export function parseWorktreeListPorcelain(stdout) {
  const trees = [];
  let current = null;
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (line.startsWith('worktree ')) {
      current = { path: resolve(line.slice('worktree '.length)), head: null, branch: null, detached: false, locked: false, prunable: false };
      trees.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length).trim();
    else if (line.startsWith('branch ')) current.branch = line.slice('branch '.length).trim();
    else if (line === 'detached') current.detached = true;
    else if (line === 'locked' || line.startsWith('locked ')) current.locked = true;
    else if (line === 'prunable' || line.startsWith('prunable ')) current.prunable = true;
  }
  return trees;
}

function readSessionOwner(worktreePath) {
  try {
    return JSON.parse(readFileSync(join(worktreePath, SESSION_OWNER_MARKER), 'utf8'));
  } catch {
    return null;
  }
}

function directoryAgeMs(worktreePath, nowMs) {
  try {
    const info = statSync(worktreePath);
    const birth = Number(info.birthtimeMs) || Number(info.ctimeMs) || Number(info.mtimeMs) || nowMs;
    return Math.max(0, nowMs - birth);
  } catch {
    return 0;
  }
}

function lifecycleRowFor(db, queueRowId) {
  if (!db?.prepare || !Number.isInteger(queueRowId)) return null;
  try {
    return db.prepare(`
      SELECT l.queue_row_id, l.slug, l.state, l.owner_pid, l.ownership_json,
             l.created_at, l.updated_at, p.status AS queue_status
        FROM worktree_run_lifecycle l
        LEFT JOIN prompts p ON p.id = l.queue_row_id
       WHERE l.queue_row_id = ?`).get(queueRowId)
      || db.prepare('SELECT id AS queue_row_id, status AS queue_status FROM prompts WHERE id = ?').get(queueRowId)
      || null;
  } catch (error) {
    return { unreadable: true, error: error.message };
  }
}

const TERMINAL_QUEUE_STATES = new Set(['completed', 'superseded', 'failed', 'cancelled']);
const activeRunState = value => /^(?:provisioning|ready|running|launching|finalizing.*)$/.test(String(value || '').toLowerCase());

/**
 * Liveness, decided the same way the rest of Orbit decides it: a process that
 * answers, or a lifecycle row Orbit still considers in flight. A NULL owner pid
 * is NOT treated as "unknown, therefore live" — that exact conflation is why
 * run-q11364 and run-q11374 survived sixteen days.
 */
export function observeOwnership({ kind, worktreePath, db, isOwnerAlive = isPidAlive, activeSessionPaths = new Set(), isSessionClaimed = () => false }) {
  if (kind === WORKTREE_KINDS.RUN) {
    const queueRowId = queueRowIdFromRunWorktree(worktreePath);
    const row = lifecycleRowFor(db, queueRowId);
    if (row?.unreadable) return { live: true, owner: `run q${queueRowId} (ownership unreadable: ${row.error})`, ownerPid: null, queueRowId };
    if (!row) return { live: false, owner: queueRowId ? `run q${queueRowId} (no lifecycle row)` : 'unknown run', ownerPid: null, queueRowId };
    const pid = Number(row.owner_pid);
    const pidLive = Number.isInteger(pid) && pid > 0 ? isOwnerAlive(pid) === true : false;
    const live = pidLive || activeRunState(row.state) || activeRunState(row.queue_status);
    return {
      live,
      owner: `run q${queueRowId} (${row.state}${row.queue_status ? `, queue ${row.queue_status}` : ''})`,
      ownerPid: Number.isInteger(pid) && pid > 0 ? pid : null,
      queueRowId,
      lifecycleState: String(row.state || ''),
      terminalRow: TERMINAL_QUEUE_STATES.has(String(row.queue_status || '').toLowerCase()),
    };
  }
  if (kind === WORKTREE_KINDS.SESSION) {
    const owner = readSessionOwner(worktreePath);
    const pid = Number(owner?.ownerPid);
    const pidLive = Number.isInteger(pid) && pid > 0 ? isOwnerAlive(pid) === true : false;
    const claimed = activeSessionPaths.has(comparablePath(worktreePath))
      || (owner && isSessionClaimed(owner.kind, owner.sessionId) === true);
    return {
      live: Boolean(pidLive || claimed),
      owner: owner ? `${owner.kind || 'session'} ${owner.sessionId || 'unknown'}` : 'session (no owner marker)',
      ownerPid: Number.isInteger(pid) && pid > 0 ? pid : null,
      queueRowId: null,
    };
  }
  return { live: false, owner: null, ownerPid: null, queueRowId: null };
}

// Untrimmed, unclamped -z status. The old line parser trimmed every record, so
// an unstaged ` M path` read as "M path" and parking refused that pathspec.
const WORKTREE_STATUS_ARGS = ['status', '--porcelain=v1', '-z', '--untracked-files=all'];
const WORKTREE_STATUS_OPTIONS = { timeout: 120_000, trimOutput: false, retainFullOutput: true };

/**
 * The one definition of "dirty" this module uses, shared with the session
 * cleanup (`worktreeStatusPaths`). Every status record counts toward keeping a
 * tree; `parkable` is what salvage can park.
 */
async function readWorktreeStatus(worktreePath, runGit) {
  const status = await runGit(worktreePath, WORKTREE_STATUS_ARGS, WORKTREE_STATUS_OPTIONS);
  if (!status.ok) return { ok: false, error: status.stderr || status.stdout || `git status exit ${status.status}` };
  try {
    return { ok: true, ...worktreeStatusPaths(status.stdout || '') };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function measureGitState(worktreePath, canonicalRef, runGit) {
  const status = await readWorktreeStatus(worktreePath, runGit);
  if (!status.ok) return { ok: false, error: status.error };
  const head = await runGit(worktreePath, ['rev-parse', '--verify', 'HEAD'], { timeout: 30_000 });
  if (!head.ok) return { ok: false, error: head.stderr || `git rev-parse exit ${head.status}` };
  const headCommit = String(head.stdout || '').trim().toLowerCase();
  const unmerged = await runGit(worktreePath, ['rev-list', '--count', `${canonicalRef}..${headCommit}`], { timeout: 60_000 });
  if (!unmerged.ok) return { ok: false, error: unmerged.stderr || `git rev-list exit ${unmerged.status}` };
  return {
    ok: true,
    uncommittedPaths: status.parkable,
    uncommittedFiles: status.dirty.length,
    headCommit,
    unmergedCommits: Number(String(unmerged.stdout || '0').trim()) || 0,
  };
}

// ── the predicate (one source of truth) ─────────────────────────────────────

/**
 * The single reapability predicate. The maintenance sweep and the operator
 * panel BOTH call this; the panel never re-implements it, and the "kept
 * because" sentence the operator reads is `WORKTREE_KEEP_REASONS[keptReason]`.
 *
 * Terminal queue evidence bypasses age only. Dirty work, active ownership,
 * nesting and unreadable state still block removal. Unpublished terminal tips
 * must already be reachable through a refs/salvage/ ref.
 */
export function classifyWorktree(observation, { retentionMs, now = Date.now() } = {}) {
  const keep = (keptReason, keptDetail = null) => ({
    ...observation,
    reapable: false,
    keptReason,
    keptBecause: WORKTREE_KEEP_REASONS[keptReason] || keptReason,
    keptDetail,
  });
  if (observation.kind === WORKTREE_KINDS.CANONICAL) return keep('canonical-checkout');
  if (observation.kind === WORKTREE_KINDS.EXTERNAL) return keep('outside-managed-root');
  if (observation.kind === WORKTREE_KINDS.POOL) return keep('dependency-pool-slot');
  if (observation.kind === WORKTREE_KINDS.INTEGRATION) return keep('integration-worktree');
  if (observation.registered === false) return keep('unregistered-leftover');
  if (observation.stateError) return keep('state-unreadable', observation.stateError);
  if (observation.live === true) return keep('live-owner', observation.owner || null);
  if (Number(observation.uncommittedFiles) > 0) return keep('uncommitted-changes', `${observation.uncommittedFiles} path(s)`);
  if ((Number(observation.unmergedCommits) > 0 || observation.publicationUnverified)
      && !(observation.terminalRow && observation.commitsParked)) {
    return keep('unmerged-commits', observation.publicationUnverified ? 'no resolvable origin comparison ref' : `${observation.unmergedCommits} commit(s)`);
  }
  if (!observation.terminalRow && Number(observation.ageMs) < Number(retentionMs)) return keep('within-retention', `${Math.floor(Number(observation.ageMs) / 86_400_000)}d old`);
  if (Number(observation.nestedWorktrees) > 0) return keep('nested-worktree', `${observation.nestedWorktrees} nested`);
  if (observation.junctionScanError) return keep('reparse-scan-failed', observation.junctionScanError);
  return { ...observation, reapable: true, keptReason: null, keptBecause: null, keptDetail: null };
}

// ── inventory ───────────────────────────────────────────────────────────────

function unregisteredLeftovers(projectRoot, registeredKeys) {
  const found = [];
  const managedRoots = managedWorktreeRoots(projectRoot);
  const candidates = [];
  const pushChildren = (directory, mapper) => {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const path = join(directory, entry.name);
      if (mapper(entry.name)) candidates.push(path);
    }
  };
  for (const managedRoot of managedRoots) {
    pushChildren(managedRoot, name => name.startsWith(RUN_WORKTREE_PREFIX));
    pushChildren(join(managedRoot, SESSION_WORKTREE_DIRNAME), () => true);
  }
  for (const path of candidates) {
    if (registeredKeys.has(comparablePath(path))) continue;
    let entryCount = null;
    try { entryCount = readdirSync(path).length; } catch { entryCount = null; }
    found.push({ path, entryCount });
  }
  return found;
}

function managedDiskTrees(projectRoot) {
  const trees = [];
  const pushChildren = (directory, accept) => {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !accept(entry.name)) continue;
      const path = join(directory, entry.name);
      trees.push({ path, head: null, branch: null, detached: false, locked: false, prunable: false,
        registered: existsSync(join(path, '.git')) });
    }
  };
  for (const root of managedWorktreeRoots(projectRoot)) {
    pushChildren(root, name => /^run-q[1-9]\d*$/.test(name));
    pushChildren(join(root, SESSION_WORKTREE_DIRNAME), () => true);
  }
  return trees;
}

/**
 * Enumerate every worktree Git registers for this project, classify each with
 * the predicate above, and separately report directories under `.worktrees/`
 * that Git does not register at all.
 *
 * Unregistered leftovers are a FINDING, not a reap target: nothing here deletes
 * them. On 2026-09-17 three existed for Orbit
 * (`sessions/external-agent-28a7cd77-...` with 30 entries including a
 * node_modules hardlink mirror, and two empty ones), which is the measured
 * cause of the operator's "~40 folders on disk against 24 registered" count.
 */
export async function inventoryWorktrees({
  projectRoot,
  projectEntry = {},
  db = null,
  canonicalRef = 'origin/master',
  runGit = defaultRunGitAsync,
  isOwnerAlive = isPidAlive,
  activeSessionWorktreePaths = [],
  isSessionClaimed = () => false,
  now = () => Date.now(),
  retentionDays = null,
  scanJunctions = true,
  reparseScan = scanReparsePoints,
  diskFirst = false,
} = {}) {
  const root = resolve(String(projectRoot || ''));
  if (!root) throw new Error('inventoryWorktrees requires a projectRoot');
  // `Number(null)` is 0, which is finite. Without the explicit null check an
  // omitted override silently collapses the window to its one-day floor.
  const days = retentionDays != null && Number.isFinite(Number(retentionDays))
    ? Number(retentionDays)
    : resolveRetentionDays(projectEntry);
  const retentionMs = retentionMsFromDays(days);
  const nowMs = Number(now()) || Date.now();
  let trees;
  if (diskFirst) {
    trees = managedDiskTrees(root);
  } else {
    const listed = await runGit(root, ['worktree', 'list', '--porcelain'], { timeout: 60_000, retainFullOutput: true });
    if (!listed.ok) {
      return { ok: false, projectRoot: root, retentionDays: days, error: listed.stderr || listed.stdout || `git worktree list exit ${listed.status}`, entries: [], unregistered: [] };
    }
    trees = parseWorktreeListPorcelain(listed.stdout);
  }
  // Fail closed: with no resolvable comparison ref, "unreachable from
  // origin/master" is unanswerable, so nothing is reapable this pass.
  const comparisonRef = await resolveComparisonRef({
    projectRoot: root,
    preferred: canonicalRef,
    configuredBranch: projectEntry?.git?.branch || null,
    runGit,
  });
  const registeredKeys = new Set(trees.map(tree => comparablePath(tree.path)));
  const activeSessionPaths = new Set((activeSessionWorktreePaths || []).map(comparablePath));
  const inspectTree = async tree => {
    const kind = classifyWorktreeKind(root, tree.path);
    const base = {
      path: tree.path,
      kind,
      branch: tree.branch ? tree.branch.replace(/^refs\/heads\//, '') : null,
      head: tree.head || null,
      detached: tree.detached === true,
      locked: tree.locked === true,
      registered: tree.registered !== false,
      ageMs: directoryAgeMs(tree.path, nowMs),
      ageDays: Math.floor(directoryAgeMs(tree.path, nowMs) / 86_400_000),
      uncommittedFiles: 0,
      uncommittedPaths: [],
      unmergedCommits: 0,
      nestedWorktrees: trees.filter(other => other !== tree && isInside(other.path, tree.path)).length,
      holdsJunction: false,
      junctionCount: 0,
      junctionPaths: [],
      live: false,
      owner: null,
      ownerPid: null,
      queueRowId: null,
      stateError: null,
    };
    // Only trees Orbit owns are measured. Probing the canonical checkout or a
    // sibling repository costs Git work for a decision already made.
    const measurable = kind === WORKTREE_KINDS.RUN || kind === WORKTREE_KINDS.SESSION || kind === WORKTREE_KINDS.MANAGED_OTHER;
    if (measurable && base.registered) {
      Object.assign(base, observeOwnership({ kind, worktreePath: tree.path, db, isOwnerAlive, activeSessionPaths, isSessionClaimed }));
      if (diskFirst) {
        // Git state can only add blockers (dirty or unpublished work). Avoid
        // starting expensive status processes for entries already kept by age,
        // live ownership, nesting, or lifecycle evidence. Mark their detailed
        // Git state as deferred instead of presenting the preliminary blocker
        // as a complete observation.
        const potential = classifyWorktree(base, { retentionMs, now: nowMs });
        if (!potential.reapable) return classifyWorktree({ ...base,
          stateError: `Git state deferred by fast inventory; ${potential.keptBecause}`,
        }, { retentionMs, now: nowMs });
      }
      if (!comparisonRef) {
        base.stateError = `no resolvable comparison ref (tried ${canonicalRef})`;
      } else if (!existsSync(tree.path)) {
        base.stateError = 'the registered path does not exist on disk';
      } else {
        const state = await measureGitState(tree.path, comparisonRef, runGit);
        if (!state.ok) base.stateError = state.error;
        else Object.assign(base, {
          uncommittedFiles: state.uncommittedFiles,
          uncommittedPaths: state.uncommittedPaths,
          unmergedCommits: state.unmergedCommits,
          headCommit: state.headCommit,
        });
        base.publicationUnverified = base.terminalRow && !comparisonRef.startsWith('origin/');
        if (state.ok && base.terminalRow && (state.unmergedCommits > 0 || base.publicationUnverified)) {
          const parked = await runGit(root, ['for-each-ref', `--contains=${state.headCommit}`, '--format=%(refname)', 'refs/salvage/']);
          base.commitsParked = parked.ok && String(parked.stdout || '').trim().length > 0;
        }
        if (scanJunctions) {
          let scan;
          try {
            scan = await reparseScan(tree.path);
          } catch (error) {
            scan = { ok: false, points: [], scanned: 0, error: error?.message || String(error) };
          }
          applyReparseScan(base, scan);
        }
      }
    }
    return classifyWorktree(base, { retentionMs, now: nowMs });
  };
  // The operator route uses disk-first discovery specifically to avoid one
  // global `git worktree list` stall. Its independent candidate reads can run
  // together; the destructive sweep keeps its original serial observation.
  const entries = diskFirst
    ? await Promise.all(trees.map(inspectTree))
    : await (async () => { const rows = []; for (const tree of trees) rows.push(await inspectTree(tree)); return rows; })();
  return {
    ok: true,
    projectRoot: root,
    retentionDays: days,
    retentionMs,
    canonicalRef: comparisonRef || canonicalRef,
    comparisonRefResolved: Boolean(comparisonRef),
    entries,
    unregistered: unregisteredLeftovers(root, registeredKeys),
    generatedAt: new Date(nowMs).toISOString(),
  };
}

// ── salvage (task item 2 — reuse the session cleanup's parking) ─────────────

function salvageFingerprint(entry) {
  return createHash('sha256')
    .update(String(entry.headCommit || entry.head || ''))
    .update('\0')
    .update([...(entry.uncommittedPaths || [])].sort().join('\n'))
    .digest('hex')
    .slice(0, 12);
}

function salvageNamespace(entry) {
  return `reaper-${basename(entry.path).replace(/[^A-Za-z0-9._-]/g, '-')}`.slice(0, 96);
}

async function refExists(projectRoot, refName, runGit) {
  const probe = await runGit(projectRoot, ['show-ref', '--verify', '--quiet', refName], { timeout: 15_000 });
  return probe.ok === true;
}

/**
 * "Unreachable from origin/master" needs a ref that actually resolves. A
 * project whose remote has never been fetched, or that calls its default branch
 * something else, must not have every worktree judged unmerged by accident.
 */
export async function resolveComparisonRef({ projectRoot, preferred = 'origin/master', configuredBranch = null, runGit = defaultRunGitAsync }) {
  const candidates = [
    preferred,
    configuredBranch ? `origin/${String(configuredBranch).replace(/^refs\/heads\//, '')}` : null,
    'origin/master',
    'origin/main',
    'origin/HEAD',
    configuredBranch ? String(configuredBranch).replace(/^refs\/heads\//, '') : null,
    'master',
    'main',
  ].filter(Boolean);
  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    const probe = await runGit(projectRoot, ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], { timeout: 15_000 });
    if (probe.ok && String(probe.stdout || '').trim()) return candidate;
  }
  return null;
}

/**
 * Park a kept worktree's work so it survives even if the tree is later removed
 * by hand. Deterministic ref names make the whole pass idempotent: a second
 * sweep over an unchanged tree writes nothing.
 */
export async function salvageWorktreeWork({ projectRoot, entry, runGit = defaultRunGitAsync }) {
  const fingerprint = salvageFingerprint(entry);
  const namespace = salvageNamespace(entry);
  const refs = [];
  if ((Number(entry.unmergedCommits) > 0 || entry.publicationUnverified) && entry.headCommit) {
    const refName = `refs/salvage/${namespace}-commits-${String(entry.headCommit).slice(0, 12)}`;
    if (await refExists(projectRoot, refName, runGit)) {
      refs.push({ refName, created: false, kind: 'commits' });
    } else {
      const created = await runGit(projectRoot, ['update-ref', refName, entry.headCommit], { timeout: 15_000 });
      if (!created.ok) {
        return { ok: false, reason: 'commit-ref-failed', error: created.stderr || created.stdout || `exit ${created.status}`, refs };
      }
      refs.push({ refName, created: true, kind: 'commits' });
    }
  }
  if (Number(entry.uncommittedFiles) > 0) {
    const refName = `refs/salvage/${namespace}-${fingerprint}`;
    if (await refExists(projectRoot, refName, runGit)) {
      refs.push({ refName, created: false, kind: 'working-tree' });
    } else {
      const parked = await parkWorktreePaths({
        projectRoot: entry.path,
        paths: entry.uncommittedPaths,
        namespace,
        message: `Orbit reaper parked ${basename(entry.path)}`,
        now: () => fingerprint,
        runGit: (args, options = {}) => runGit(options.cwd || entry.path, args, options),
      });
      if (!parked.ok) return { ok: false, reason: parked.reason || 'parking-failed', error: parked.error || null, refs };
      refs.push({ refName: parked.refName, created: true, kind: 'working-tree', commit: parked.commit });
    }
  }
  return { ok: true, refs };
}

// ── removal ─────────────────────────────────────────────────────────────────

/**
 * Remove one reapable worktree, junction-safe.
 *
 * Order is the point: count canonical dependency entries, prove the tree is
 * junction-free by scanning it whole, unlink each junction deepest-first
 * without ever recursing through one, re-count, and only then hand the tree to
 * the removal authority. Any count change is a refusal, not a warning.
 */
export async function reapOneWorktree({
  projectRoot,
  entry,
  runGit = defaultRunGitAsync,
  log = () => {},
  dependencyModeEffective = 'none',
  db = null,
  isOwnerAlive = isPidAlive,
  // Injected so a test can prove the refusal path: the production value is the
  // real directory count, and nothing else may substitute it at runtime.
  countCanonicalEntries = canonicalDependencyEntryCount,
} = {}) {
  const root = resolve(String(projectRoot || ''));
  const before = countCanonicalEntries(root);
  if (before == null) {
    return { ok: false, removed: false, path: entry.path, refusal: 'canonical-dependency-count-unreadable', detachedJunctions: [] };
  }
  const scan = await scanReparsePoints(entry.path);
  if (!scan.ok) {
    return { ok: false, removed: false, path: entry.path, refusal: 'reparse-scan-failed', error: scan.error, detachedJunctions: [] };
  }
  const ordered = [...scan.points].sort((left, right) => right.depth - left.depth);
  const detached = [];
  for (const point of ordered) {
    const result = detachReparsePoint(point.path);
    if (!result.ok) {
      return { ok: false, removed: false, path: entry.path, refusal: 'reparse-detach-failed', error: `${point.path}: ${result.error}`, detachedJunctions: detached };
    }
    if (!result.alreadyGone) {
      detached.push({ path: point.path, target: point.target, depth: point.depth });
      log(`[worktree-reaper] unlinked reparse point ${point.path} -> ${point.target || 'unknown'} (depth ${point.depth})`);
    }
  }
  const afterDetach = countCanonicalEntries(root);
  if (afterDetach !== before) {
    log(`[worktree-reaper] REFUSED ${entry.path}: canonical node_modules entries ${before} -> ${afterDetach} while unlinking junctions`);
    return { ok: false, removed: false, path: entry.path, refusal: 'canonical-dependency-count-changed', before, after: afterDetach, detachedJunctions: detached };
  }
  // Re-verify cleanliness at the last possible moment, with Orbit's own
  // exclusions, and treat THAT as the authority. `git worktree remove` without
  // --force would refuse on the session owner marker alone — a file Orbit
  // itself wrote — so forcing past Git's check is only safe because this check
  // just ran against the tree in its post-detach state.
  const recheck = await readWorktreeStatus(entry.path, runGit);
  if (!recheck.ok) {
    return {
      ok: false, removed: false, path: entry.path, refusal: 'worktree-remove-refused',
      error: `pre-removal status failed: ${recheck.error}`, detachedJunctions: detached,
    };
  }
  const stillDirty = recheck.dirty;
  if (stillDirty.length > 0) {
    log(`[worktree-reaper] REFUSED ${entry.path}: it became dirty between measurement and removal (${stillDirty.slice(0, 5).join(', ')})`);
    return {
      ok: false, removed: false, path: entry.path, refusal: 'worktree-remove-refused',
      error: `became dirty before removal: ${stillDirty.slice(0, 5).join(', ')}`, detachedJunctions: detached,
    };
  }
  if (entry.headCommit) {
    const head = await runGit(entry.path, ['rev-parse', '--verify', 'HEAD']);
    if (!head.ok || String(head.stdout || '').trim().toLowerCase() !== entry.headCommit) {
      return { ok: false, removed: false, path: entry.path, refusal: 'worktree-remove-refused', error: 'HEAD changed since inventory', detachedJunctions: detached };
    }
    if (entry.commitsParked) {
      const parked = await runGit(root, ['for-each-ref', `--contains=${entry.headCommit}`, '--format=%(refname)', 'refs/salvage/']);
      if (!parked.ok || !String(parked.stdout || '').trim()) {
        return { ok: false, removed: false, path: entry.path, refusal: 'worktree-remove-refused', error: 'salvage ref no longer protects HEAD', detachedJunctions: detached };
      }
    }
  }
  if (entry.kind === WORKTREE_KINDS.RUN && observeOwnership({ kind: entry.kind, worktreePath: entry.path, db, isOwnerAlive }).live) {
    return { ok: false, removed: false, path: entry.path, refusal: 'worktree-remove-refused', error: 'run became active before removal', detachedJunctions: detached };
  }
  const removal = await removeOwnedWorktree({
    projectRoot: root,
    worktreePath: entry.path,
    force: true, // authorized only by the clean re-verification directly above
    prune: true,
    ownership: { rowActive: false, rowState: 'reapable', ownerPid: null, ownerProcessStartedAt: null, worktreePath: entry.path },
    runGit,
    attempts: 3,
    initialBackoffMs: 100,
    timeout: 120_000,
    log: message => log(String(message)),
    dependencyModeEffective,
  });
  const afterRemoval = countCanonicalEntries(root);
  if (afterRemoval !== before) {
    log(`[worktree-reaper] REFUSED ${entry.path}: canonical node_modules entries ${before} -> ${afterRemoval} during removal`);
    return { ok: false, removed: false, path: entry.path, refusal: 'canonical-dependency-count-changed-after-removal', before, after: afterRemoval, detachedJunctions: detached, removal };
  }
  if (!removal.ok || !removal.removed) {
    return { ok: false, removed: false, path: entry.path, refusal: 'worktree-remove-refused', error: removal.reason || null, detachedJunctions: detached, removal };
  }
  return { ok: true, removed: true, path: entry.path, detachedJunctions: detached, canonicalDependencyEntries: before, removal };
}

// ── the pass ────────────────────────────────────────────────────────────────

/**
 * One reap pass for one project. Called by the existing hourly maintenance
 * task and by the operator panel's button; the panel passes `onlyPaths` so it
 * reaps exactly the trees the operator confirmed and nothing that appeared
 * since. Both go through the same predicate and the same removal path.
 */
export async function reapProjectWorktrees({
  projectRoot,
  slug = null,
  projectEntry = {},
  db = null,
  canonicalRef = 'origin/master',
  runGit = defaultRunGitAsync,
  isOwnerAlive = isPidAlive,
  activeSessionWorktreePaths = [],
  isSessionClaimed = () => false,
  now = () => Date.now(),
  retentionDays = null,
  onlyPaths = null,
  dryRun = false,
  log = () => {},
  onUnsalvageable = () => {},
  onSalvaged = () => {},
  label = 'sweep',
  countCanonicalEntries = canonicalDependencyEntryCount,
} = {}) {
  const inventory = await inventoryWorktrees({
    projectRoot, projectEntry, db, canonicalRef, runGit, isOwnerAlive,
    activeSessionWorktreePaths, isSessionClaimed, now, retentionDays,
  });
  if (!inventory.ok) {
    log(`[worktree-reaper] ${slug || projectRoot}: ${label} inventory failed — ${inventory.error}`);
    return { ok: false, error: inventory.error, reaped: [], kept: [], parked: [], refusals: [], inventory };
  }
  const allowed = onlyPaths ? new Set(onlyPaths.map(comparablePath)) : null;
  const reaped = [];
  const refusals = [];
  const parked = [];
  const kept = [];

  for (const entry of inventory.entries) {
    if (entry.reapable) continue;
    // Reuse the same salvage writer for terminal runs immediately and for
    // unowned trees past retention. Never park a live owner's work.
    const holdsWork = Number(entry.uncommittedFiles) > 0 || Number(entry.unmergedCommits) > 0 || entry.publicationUnverified;
    const parkable = entry.registered === true
      && (entry.kind === WORKTREE_KINDS.RUN || entry.kind === WORKTREE_KINDS.SESSION)
      && entry.live !== true
      && (entry.terminalRow || Number(entry.ageMs) >= inventory.retentionMs)
      && holdsWork;
    if (!parkable) { kept.push(entry); continue; }
    const salvage = await salvageWorktreeWork({ projectRoot: inventory.projectRoot, entry, runGit });
    if (salvage.ok) {
      entry.salvageRefs = salvage.refs.map(ref => ref.refName);
      entry.salvaged = true;
      if (salvage.refs.some(ref => ref.created)) {
        parked.push({ path: entry.path, refs: entry.salvageRefs });
        log(`[worktree-reaper] parked ${entry.path} -> ${entry.salvageRefs.join(', ')}`);
      }
      onSalvaged(entry);
    } else {
      entry.salvaged = false;
      entry.salvageError = salvage.error || salvage.reason;
      log(`[worktree-reaper] could not salvage ${entry.path}: ${salvage.reason}${salvage.error ? ` (${salvage.error})` : ''}`);
      onUnsalvageable(entry);
    }
    kept.push(entry);
  }

  for (const entry of inventory.entries) {
    if (!entry.reapable) continue;
    if (allowed && !allowed.has(comparablePath(entry.path))) { kept.push(entry); continue; }
    if (dryRun) { reaped.push({ path: entry.path, dryRun: true }); continue; }
    const result = await reapOneWorktree({ projectRoot: inventory.projectRoot, entry, runGit, log, countCanonicalEntries, db, isOwnerAlive });
    if (result.ok) {
      reaped.push({ path: entry.path, detachedJunctions: result.detachedJunctions });
      if (db?.prepare && entry.queueRowId != null) {
        try {
          db.prepare(`UPDATE worktree_run_lifecycle
            SET state = 'cleaned', cleanup_error = NULL, owner_pid = NULL,
                owner_process_started_at = NULL, updated_at = ?
            WHERE queue_row_id = ? AND state = 'cleanup-pending'`)
            .run(new Date().toISOString(), entry.queueRowId);
        } catch (error) {
          log(`[worktree-reaper] removed ${entry.path}, but lifecycle reconciliation failed: ${error.message}`);
        }
      }
      log(`[worktree-reaper] reaped ${entry.path} (age ${entry.ageDays}d, junctions unlinked ${result.detachedJunctions.length})`);
    } else {
      refusals.push({
        path: entry.path,
        refusal: result.refusal,
        because: WORKTREE_REFUSAL_REASONS[result.refusal] || result.refusal,
        error: result.error || null,
      });
      log(`[worktree-reaper] refused ${entry.path}: ${result.refusal}${result.error ? ` (${result.error})` : ''}`);
    }
  }

  const summary = `[worktree-reaper] ${slug || basename(inventory.projectRoot)}: ${label} registered=${inventory.entries.length} `
    + `reapable=${inventory.entries.filter(entry => entry.reapable).length} reaped=${reaped.length} `
    + `kept=${kept.length} parked=${parked.length} refused=${refusals.length} `
    + `unregistered=${inventory.unregistered.length} retention=${inventory.retentionDays}d`;
  log(summary);
  return { ok: true, reaped, kept, parked, refusals, inventory, summary };
}

export const _test = Object.freeze({ comparablePath, isInside, unregisteredLeftovers, measureGitState, salvageFingerprint });
