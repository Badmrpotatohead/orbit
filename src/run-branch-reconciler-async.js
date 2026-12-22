// ============================================================================
// Orbit — off-thread entry points for the run/salvage branch reconciler (#7185)
// ----------------------------------------------------------------------------
// The reconciler's repository work is unchanged; only where it runs moved.
//
// Why: `GET /api/projects/:slug/reconcile-run-branches` called
// reconcileRunBranches() directly on the server thread. That function performs
// cherry + merge-base + two diffs + merge-tree for EVERY run and salvage ref.
// Against Orbit's 97 run branches one request held the event loop for 166.4
// seconds (orbit.log 2026-09-05 12:09, "Event loop blocked 166.4s during
// GET /mcp-v2. Overlapping: execFileSync:git diff --name-only ... ::
// sync-subprocess"). Health, queue polling and every other request waited.
//
// The contract for callers, and for the prompts that follow this one:
//
//   * Database authority stays on the caller's thread. Row identity is read
//     here, up front, and handed to the worker as plain structured-cloneable
//     data. No SQLite connection is transferred and no transaction is held open
//     across the await.
//   * The worker returns the same shapes the synchronous functions return.
//     Refusals that are DECISIONS (file overlap, merge conflict, stale base,
//     branch tip moved) come back as `{ ok: false, error, code }` and are
//     re-thrown here with the original code, so callers keep their 409 handling.
//   * Canonical-ref safety is untouched: the expected-old-value CAS in
//     publishCanonicalCommit, the repository mutex, the attribution checks and
//     the detached scratch worktree all still run — inside the worker.
//   * Salvage-ref caches are process-local, so the parent's cache is
//     invalidated here after a mutation the worker performed.
// ============================================================================

import { resolve } from 'node:path';

import { runGitTaskInWorker } from './git-executor.js';
import { invalidateSalvageRefCache } from './run-branch-reconciler.js';
import { notifySalvageRefChanged } from './salvage-ref-events.js';
import { readStoredRunIntegrationRows } from './run-truth.js';

const DEFAULT_RECONCILE_TIMEOUT_MS = 10 * 60_000;

function tableExists(db, name) {
  if (!db?.prepare) return false;
  try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name); }
  catch { return false; }
}

/**
 * Read the row identity the reconciler needs, on the thread that owns the
 * database. Returns plain arrays: everything here crosses a worker boundary.
 */
export function readRunBranchIdentities(db, projectSlug) {
  if (!db?.prepare || !tableExists(db, 'prompts')) return { rows: [], transactions: [] };
  let rows = [];
  let transactions = [];
  try { rows = db.prepare('SELECT * FROM prompts WHERE project = ? ORDER BY id DESC').all(projectSlug); }
  catch { rows = []; }
  try { transactions = readStoredRunIntegrationRows(db, 'project-identities', { project: projectSlug }); }
  catch { transactions = []; }
  // better-sqlite3 rows are plain objects already; the map is a defensive copy
  // so a prepared-statement row object can never be handed to structuredClone.
  return {
    rows: rows.map(row => ({ ...row })),
    transactions: transactions.map(row => ({ ...row })),
  };
}

/**
 * A worker payload crosses structuredClone. A project entry read from live
 * configuration can carry non-cloneable values, so it is flattened here rather
 * than at four call sites.
 */
function serializeProject(project) {
  let serialized = {};
  try { serialized = JSON.parse(JSON.stringify(project || {})); } catch { serialized = {}; }
  return { ...serialized, path: String(project?.path || '') };
}

function restoreDecisionError(result) {
  const error = new Error(result?.error || 'Run-branch operation was refused.');
  if (result?.code) error.code = result.code;
  return error;
}

/**
 * runGitTaskInWorker RESOLVES with `{ ok: false, reason: 'worker-exception' }`
 * when the task itself throws; it does not reject. A read task must therefore
 * check that it actually received a report, or a worker fault would be served
 * to an API caller as if it were an empty reconciliation.
 */
function assertWorkerSucceeded(result, operation) {
  if (result && result.ok === false) {
    const error = new Error(result.error || `${operation} failed in the Git executor worker.`);
    error.code = result.code || 'GIT_WORKER_TASK_FAILED';
    error.reason = result.reason || null;
    throw error;
  }
  return result;
}

/** Off-thread twin of reconcileRunBranches(). Same report shape. */
export async function reconcileRunBranchesAsync({
  projectSlug,
  project,
  db = null,
  includeReachable = false,
  timeoutMs = DEFAULT_RECONCILE_TIMEOUT_MS,
  lane = 'interactive',
} = {}) {
  const projectRoot = resolve(String(project?.path || ''));
  if (!project?.path) throw new Error(`Project '${projectSlug || '?'}' has no readable path.`);
  const report = assertWorkerSucceeded(
    await runGitTaskInWorker(projectRoot, 'reconcile-run-branches', {
      projectSlug,
      project: serializeProject(project),
      includeReachable: includeReachable === true,
      identities: readRunBranchIdentities(db, projectSlug),
    }, { timeout: timeoutMs, label: 'reconcile-run-branches', lane }),
    'run-branch reconciliation',
  );
  if (!Array.isArray(report?.branches)) {
    throw new Error('Run-branch reconciliation returned no report.');
  }
  return report;
}

/** Off-thread twin of landRunBranch(). Throws the same refusals. */
export async function landRunBranchAsync({
  projectSlug,
  project,
  db = null,
  branch,
  expectedTip = null,
  writeCompletionLog = true,
  timeoutMs = DEFAULT_RECONCILE_TIMEOUT_MS,
  lane = 'interactive',
} = {}) {
  const projectRoot = resolve(String(project?.path || ''));
  if (!project?.path) throw new Error(`Project '${projectSlug || '?'}' has no readable path.`);
  const result = await runGitTaskInWorker(projectRoot, 'land-run-branch', {
    projectSlug,
    project: serializeProject(project),
    branch,
    expectedTip,
    writeCompletionLog: writeCompletionLog !== false,
    identities: readRunBranchIdentities(db, projectSlug),
  }, { timeout: timeoutMs, label: 'land-run-branch', lane });
  if (!result?.ok) throw restoreDecisionError(result);
  invalidateSalvageRefCache(projectRoot);
  notifySalvageRefChanged(projectRoot);
  return result.landed;
}

/** Off-thread twin of listSalvageRefs(). */
export async function listSalvageRefsAsync({
  projectSlug,
  project,
  timeoutMs = DEFAULT_RECONCILE_TIMEOUT_MS,
  lane = 'interactive',
} = {}) {
  const projectRoot = resolve(String(project?.path || ''));
  if (!project?.path) throw new Error(`Project '${projectSlug || '?'}' has no readable path.`);
  const result = await runGitTaskInWorker(projectRoot, 'list-salvage-refs', {
    projectSlug,
    project: serializeProject(project),
  }, { timeout: timeoutMs, label: 'list-salvage-refs', lane });
  assertWorkerSucceeded(result, 'salvage ref listing');
  if (!Array.isArray(result?.salvageRefs)) throw new Error('Salvage ref listing returned no refs.');
  return result.salvageRefs;
}

/** Off-thread twin of discardSalvageRef(). */
export async function discardSalvageRefAsync({
  projectSlug,
  project,
  ref,
  timeoutMs = 120_000,
  lane = 'interactive',
} = {}) {
  const projectRoot = resolve(String(project?.path || ''));
  if (!project?.path) throw new Error(`Project '${projectSlug || '?'}' has no readable path.`);
  const result = await runGitTaskInWorker(projectRoot, 'discard-salvage-ref', {
    projectSlug,
    project: serializeProject(project),
    ref,
  }, { timeout: timeoutMs, label: 'discard-salvage-ref', lane });
  if (!result?.ok) throw restoreDecisionError(result);
  invalidateSalvageRefCache(projectRoot);
  notifySalvageRefChanged(projectRoot);
  return result.discarded;
}
