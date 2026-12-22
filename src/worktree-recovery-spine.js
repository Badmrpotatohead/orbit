// One recovery spine for isolated-run launch debris and settlement debris.
// Startup, every queue poll, and row-scoped pre-claim recovery call these same
// primitives; no caller is allowed to invent a weaker PID-only variant.

import {
  NULL_OWNER_DEAD_GRACE_MS,
  clearRetryableRunOwnerProcess,
  cleanupRunWorktree,
  defaultRunGitAsync,
  getRunLifecycle,
  retireUnregisteredRunOwnership,
  transitionRunLifecycle,
} from './worktree-run-isolation.js';
import {
  RUN_LIFECYCLE_STATES,
  TERMINALISH_SETTLEMENT_STATUSES,
} from './worktree-isolation-contracts.js';
import {
  cleanupIntegratedRunBranch,
  janitorIntegrationTransactions,
  recordIntegrationPush,
  recordRunBranchReconcilerLanding,
} from './worktree-run-integration.js';
import {
  ACTIVE_ROW_STATUSES,
  DELIBERATE_STOP_STATUSES,
  SWEEP_DECISIONS,
  decideAbandonedIntegration,
} from './abandoned-integration-sweep.js';
import { runGitTaskInWorker } from './git-executor.js';
import { withHeavyOpAsync } from './heavy-op-breadcrumb.js';
import { readStoredRunIntegrationRows, publicationSettledTerminalReason } from './run-truth.js';
import {
  clearImmediateAutonomyAlarm,
  recordImmediateAutonomyAlarm,
} from './autonomy-stall-detector.js';
import {
  PROCESS_IDENTITY_RESULTS,
  verifyProcessIdentity,
} from './process-identity-authority.js';
import { detectLiveProcessesRootedInWorktree } from './live-worktree-processes.js';
import { writeTerminalIntegrationConflict } from './blocked-finalization-write.js';
import { captureBlockingProcessIdentities } from './quarantined-row-recovery.js';
import {
  inspectSlotOwnershipProtection,
  reconcileSlotOwnershipInvariant,
} from './slot-ownership-reconciler.js';
import { normalizeGitPublishPolicy, upstreamPushRequired } from './git-publish-state.js';
import {
  enforceExpiredLaunchStageDeadlines,
  enforceExpiredSlotStateLeases,
  reclaimStaleCleanupPendingSlots,
  resolveSelfBlockingSlotLease,
} from './slot-state-leases.js';
import { PUBLICATION_SHADOW_EVENTS } from './publication-shadow.js';
import { observeStalledFinalizingSweep } from './publication-shadow-adapters.js';
import fs from 'node:fs';
import path from 'node:path';

function tableExists(db, name) {
  try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)); }
  catch { return false; }
}

// #6534. The janitor used to select `partial`/`evidence_incomplete` only, which
// is a crude approximation of a policy the abandoned-integration sweep already
// encodes properly. Statuses come from that module now: every terminal-ish
// settlement status MINUS the live ones MINUS the deliberate stops. Measured
// 2026-08-20: six runs stranded real commits behind `failed` and
// `finalizing_blocked` rows the old predicate could not see.
export const SWEEP_SETTLEABLE_STATUSES = Object.freeze([...TERMINALISH_SETTLEMENT_STATUSES]
  .filter(status => !ACTIVE_ROW_STATUSES.includes(status) && !DELIBERATE_STOP_STATUSES.includes(status)));

// Decisions the sweep reaches with NO Git facts at all. They are pure row and
// ownership policy, so a candidate that lands on one is dropped before a single
// Git process is spawned.
const SWEEP_POLICY_SKIPS = new Set([
  SWEEP_DECISIONS.SKIP_ACTIVE,
  SWEEP_DECISIONS.SKIP_DELIBERATE,
  SWEEP_DECISIONS.SKIP_ALREADY_INTEGRATED,
  SWEEP_DECISIONS.SKIP_NO_OWNERSHIP,
]);

// A pass reads a bounded candidate window but spends its expensive reconciler
// budget on one row, exactly as the single-row query did before. The window
// exists so a row that cannot progress stops hiding every row behind it.
export const SETTLEMENT_CANDIDATE_SCAN_LIMIT = 25;
export const SETTLEMENT_LANDING_ATTEMPTS_PER_PASS = 1;

// Failures of the executor, not verdicts about the row. They never escalate a
// row to `unreconcilable`.
const TRANSIENT_RECONCILIATION_FAILURES = new Set(['worker-budget-exceeded', 'worker-failed', 'worker-exception']);

export const SETTLEMENT_RECONCILIATION_MAX_ATTEMPTS = 3;
export const SETTLEMENT_RECONCILIATION_WORKER_BUDGET_MS = 30_000;
// The flat 30s budget is sized for a repository with a handful of worktrees.
// Measured 2026-08-26: the Orbit repo itself carries 74 linked worktrees and
// EVERY landing worker there exceeded the flat budget, so no row could ever
// auto-land -- a permanent operator burden, not a transient one. The budget
// scales with the repo's linked-worktree count (read from the filesystem, no
// Git process spawned) and callers that pass an explicit workerBudgetMs keep
// exactly that value.
export const SETTLEMENT_WORKER_BUDGET_PER_WORKTREE_MS = 3_000;
export const SETTLEMENT_WORKER_BUDGET_MAX_MS = 300_000;

export function settlementWorkerBudgetForRepo(projectRoot) {
  // A relative or missing root would resolve '.git' against the server's own
  // working directory and price the wrong repository. Callers always hold a
  // resolved absolute root; anything else gets the flat base budget.
  if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)) {
    return SETTLEMENT_RECONCILIATION_WORKER_BUDGET_MS;
  }
  let linkedWorktrees = 0;
  try {
    const dotGit = path.join(projectRoot, '.git');
    let container = null;
    if (fs.statSync(dotGit).isDirectory()) {
      container = path.join(dotGit, 'worktrees');
    } else {
      // A linked worktree's .git file points at <main>/.git/worktrees/<name>;
      // its siblings are the repo's other linked worktrees.
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      const gitDir = match ? path.resolve(String(projectRoot), match[1]) : null;
      if (gitDir && path.basename(path.dirname(gitDir)) === 'worktrees') container = path.dirname(gitDir);
    }
    if (container) {
      linkedWorktrees = fs.readdirSync(container, { withFileTypes: true })
        .filter(entry => entry.isDirectory()).length;
    }
  } catch { linkedWorktrees = 0; }
  return Math.min(
    SETTLEMENT_WORKER_BUDGET_MAX_MS,
    SETTLEMENT_RECONCILIATION_WORKER_BUDGET_MS + linkedWorktrees * SETTLEMENT_WORKER_BUDGET_PER_WORKTREE_MS,
  );
}
// Transient failures keep no attempt ceiling, but repeats on the same recorded
// hash are SPACED: a row whose worker keeps dying or running out of budget must
// not consume the single landing attempt of every sweep pass while the rows
// behind it starve (measured 2026-08-25: q10978 timed out its worker on four
// consecutive hourly passes because every canonical-tip move minted a fresh
// tuple, and id-DESC ordering handed it the whole window each time).
export const SETTLEMENT_TRANSIENT_COOLDOWN_BASE_MS = 30 * 60_000;
export const SETTLEMENT_TRANSIENT_COOLDOWN_MAX_MS = 6 * 60 * 60_000;
export const SETTLEMENT_TRANSIENT_RETRY_POLICY = 'retry on post-ready/hourly stranded-integration sweeps while the row and reconciliation inputs remain eligible; transient worker failures have no attempt ceiling, and the first one retries on the very next sweep; from the second consecutive transient failure on the same recorded hash, retries back off exponentially (30m doubling to a 6h cap); an operator-pinned row is exempt from the cooldown';
export const SETTLEMENT_DETERMINISTIC_RETRY_POLICY = `retry up to ${SETTLEMENT_RECONCILIATION_MAX_ATTEMPTS} times for unchanged inputs; after that retry only when the recorded hash or canonical tip changes`;
const SETTLEMENT_UNRECONCILABLE_CONDITION = 'settlement-reconciliation-unreconcilable';

export function ensureSettlementReconciliationSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS settlement_reconciliation_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    queue_row_id INTEGER NOT NULL,
    recorded_hash TEXT NOT NULL,
    canonical_ref TEXT NOT NULL,
    canonical_tip TEXT NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'retryable',
    reason TEXT,
    detail TEXT,
    diagnostics_json TEXT,
    retry_policy TEXT,
    first_attempt_at TEXT,
    last_attempt_at TEXT,
    unreconcilable_at TEXT,
    UNIQUE(queue_row_id, recorded_hash, canonical_ref, canonical_tip)
  );
  CREATE INDEX IF NOT EXISTS idx_settlement_reconciliation_row
    ON settlement_reconciliation_attempts(queue_row_id, state);`);
  const columns = new Set(db.prepare('PRAGMA table_info(settlement_reconciliation_attempts)').all().map(column => column.name));
  if (!columns.has('diagnostics_json')) db.exec('ALTER TABLE settlement_reconciliation_attempts ADD COLUMN diagnostics_json TEXT');
  if (!columns.has('retry_policy')) db.exec('ALTER TABLE settlement_reconciliation_attempts ADD COLUMN retry_policy TEXT');
}

function unreconcilableInstanceKey(queueRowId) {
  return `queue-row:q${Number(queueRowId)}`;
}

function clearUnreconcilableAlarm(db, queueRowId) {
  if (!tableExists(db, 'autonomy_stall_incidents')) return null;
  return clearImmediateAutonomyAlarm(db, {
    conditionId: SETTLEMENT_UNRECONCILABLE_CONDITION,
    instanceKey: unreconcilableInstanceKey(queueRowId),
  });
}

function serializeProjectForWorker(project, projectRoot) {
  let serialized = {};
  try { serialized = JSON.parse(JSON.stringify(project || {})); } catch { serialized = {}; }
  return { ...serialized, path: projectRoot };
}

function reconciliationFailureDetail(result) {
  if (result?.sweepDecision && result?.reason === result.sweepDecision) {
    return `the abandoned-integration sweep refused this row (${result.sweepDecision}): ${result.sweepReason || 'no reason recorded'}`;
  }
  if (result?.equivalentContent || result?.reason === 'recorded-commit-unreachable-equivalent-content') {
    return 'recorded commit unreachable; equivalent content may have landed under a different hash';
  }
  if (result?.reason === 'run-branch-conflict') return 'recorded commit cannot be reconciled because the preserved run branch conflicts with canonical';
  if (result?.error) return String(result.error).slice(0, 2000);
  return `recorded commit reconciliation failed (${result?.reason || 'unknown'})`;
}

async function canonicalTipForReconciliation({ projectRoot, canonicalRef, queueRowId, runGit }) {
  const result = await runGit(projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], {
    timeout: 2_000,
    label: `settlement-reconciliation:q${queueRowId}:canonical-tip`,
  });
  return result?.ok && /^[0-9a-f]{40,64}$/i.test(String(result.stdout || '').trim())
    ? String(result.stdout).trim().toLowerCase()
    : null;
}

export async function settleVerifiedDeadOwnerRows({
  db,
  projectRootsBySlug,
  projectsBySlug,
  verifyOwner,
  completeEndedRun,
  runGit = defaultRunGitAsync,
  onlyQueueRowId = null,
  now = Date.now(),
  nullOwnerGraceMs = NULL_OWNER_DEAD_GRACE_MS,
  candidateScanLimit = SETTLEMENT_CANDIDATE_SCAN_LIMIT,
  landingAttemptsPerPass = SETTLEMENT_LANDING_ATTEMPTS_PER_PASS,
  workerBudgetMs = null,
  log = () => {},
} = {}) {
  const settled = [];
  const preserved = [];
  const unreconcilable = [];
  if (typeof completeEndedRun !== 'function' || !tableExists(db, 'prompts')) return { settled, preserved, unreconcilable };
  ensureSettlementReconciliationSchema(db);
  const columns = new Set(db.prepare('PRAGMA table_info(prompts)').all().map(column => column.name));
  if (!columns.has('reported_commit_hash') || !columns.has('commit_verified_hash')) return { settled, preserved, unreconcilable };
  const targetRowId = Number.isInteger(Number(onlyQueueRowId)) && Number(onlyQueueRowId) > 0
    ? Number(onlyQueueRowId)
    : null;
  // Candidates are fetched broadly and judged by the sweep module below.
  //
  // Two buckets, not one ordered list. Rows whose reported and verified commits
  // AGREE are the ones the reconciler can actually land, so they get most of the
  // window. Rows whose commit evidence is incomplete (measured 2026-08-20: q10812
  // and q10807 both recorded a verified commit with no report at all) can never
  // be landed on that evidence -- but they are stranded work, and a single
  // ordered query buries them behind a hundred older landable rows where nothing
  // ever looks at them again. A reserved share of the window guarantees they are
  // examined and escalated to Needs You instead of silently disappearing.
  const statusPlaceholders = SWEEP_SETTLEABLE_STATUSES.map(() => '?').join(', ');
  // Rotation: least-recently-attempted rows go first (never-attempted rows
  // before all of them), so a permanent early candidate cannot starve the rows
  // behind it -- the same fairness rule the recurring autonomy/settlement scans
  // already follow. Newest-first survives only as the tiebreak. The ordering
  // key deliberately aggregates over EVERY tuple for the row: a fresh canonical
  // tip mints a fresh tuple, and keying rotation to the tuple instead of the
  // row would hand the newest failure the whole window again.
  const candidateQuery = db.prepare(`SELECT p.*,
      l.owner_pid AS lifecycle_owner_pid,
      l.owner_process_started_at AS lifecycle_owner_started_at,
      l.updated_at AS lifecycle_updated_at,
      l.created_at AS lifecycle_created_at,
      sra.last_landing_attempt_at AS last_landing_attempt_at
    FROM prompts p
    LEFT JOIN worktree_run_lifecycle l ON l.queue_row_id = p.id
    LEFT JOIN (
      SELECT queue_row_id, MAX(last_attempt_at) AS last_landing_attempt_at
      FROM settlement_reconciliation_attempts GROUP BY queue_row_id
    ) sra ON sra.queue_row_id = p.id
    WHERE LOWER(TRIM(COALESCE(p.status, ''))) IN (${statusPlaceholders})
      AND p.integrated_commit_hash IS NULL
      AND LENGTH(TRIM(COALESCE(p.commit_verified_hash, ''))) BETWEEN 40 AND 64
      AND (? IS NULL OR p.id = ?)
      AND (CASE WHEN LOWER(TRIM(COALESCE(p.reported_commit_hash, ''))) = LOWER(TRIM(COALESCE(p.commit_verified_hash, '')))
        THEN 1 ELSE 0 END) = ?
    ORDER BY CASE WHEN sra.last_landing_attempt_at IS NULL THEN 0 ELSE 1 END,
      sra.last_landing_attempt_at ASC,
      p.id DESC
    LIMIT ?`);
  const scanLimit = targetRowId ? 1 : Math.max(1, Number(candidateScanLimit) || SETTLEMENT_CANDIDATE_SCAN_LIMIT);
  const incompleteShare = targetRowId ? 1 : Math.max(1, Math.floor(scanLimit / 5));
  const landableRows = candidateQuery.all(
    ...SWEEP_SETTLEABLE_STATUSES, targetRowId, targetRowId, 1, Math.max(1, scanLimit - incompleteShare),
  );
  const incompleteEvidenceRows = candidateQuery.all(
    ...SWEEP_SETTLEABLE_STATUSES, targetRowId, targetRowId, 0, incompleteShare,
  );
  const rows = [...landableRows, ...incompleteEvidenceRows];
  // One filesystem probe per repository per pass, not per row.
  const workerBudgetByRoot = new Map();
  let landingAttempts = 0;
  for (const row of rows) {
    if (landingAttempts >= Math.max(1, Number(landingAttemptsPerPass) || SETTLEMENT_LANDING_ATTEMPTS_PER_PASS)) break;
    const sweepRow = { ...row, status: String(row.status || '').trim().toLowerCase() };
    const sweepOwnership = getRunLifecycle(db, row.id)?.ownership || null;
    // Row-selection authority. With no Git facts supplied the sweep answers only
    // the questions that need none: a live row, a deliberate stop, an already
    // integrated row, or no ownership to integrate from. Each is refused here at
    // zero cost, and nothing below can re-admit one.
    const policy = decideAbandonedIntegration({ row: sweepRow, ownership: sweepOwnership, branchFacts: null });
    if (SWEEP_POLICY_SKIPS.has(policy.decision)) {
      preserved.push({ queueRowId: Number(row.id), reason: policy.decision, detail: policy.reason });
      continue;
    }
    let pid = Number(row.owner_pid || row.lifecycle_owner_pid);
    let expectedStartedAt = row.owner_process_started_at || row.lifecycle_owner_started_at || null;
    if (tableExists(db, 'agent_cli_processes')) {
      const processRow = db.prepare(`SELECT pid, os_start_identity
        FROM agent_cli_processes WHERE queue_row_id = ?
        ORDER BY started_at_ms DESC, id DESC LIMIT 1`).get(Number(row.id));
      if (!(pid > 0) && Number(processRow?.pid) > 0) pid = Number(processRow.pid);
      if (!expectedStartedAt && Number(processRow?.pid) === pid) expectedStartedAt = processRow.os_start_identity || null;
    }
    let exactDead = false;
    if (pid > 0) {
      const identity = await verifyOwner({ pid, expectedStartedAt });
      exactDead = identity === PROCESS_IDENTITY_RESULTS.DEAD || identity === PROCESS_IDENTITY_RESULTS.PID_REUSED;
      if (!exactDead) {
        preserved.push({ queueRowId: Number(row.id), reason: `owner-${identity}` });
        continue;
      }
    } else {
      // #6534. Recovery NULLs owner_pid when it releases the slot, so the rows
      // this janitor exists to rescue arrive with no pid anywhere -- and a NULL
      // pid was being read as "death unproven", which made the janitor refuse to
      // touch its own debris. On a TERMINAL row an absent owner past the
      // null-owner grace window IS proven death: the sweep policy above already
      // rejected every live status, so nothing is left that could claim the row
      // or write that pid again. The grace window is unchanged and non-terminal
      // rows never reach this branch.
      const observedAt = Date.parse(row.lifecycle_updated_at || row.lifecycle_created_at || '');
      exactDead = Number.isFinite(observedAt) && (now - observedAt) >= nullOwnerGraceMs;
    }
    if (!exactDead) {
      preserved.push({ queueRowId: Number(row.id), reason: 'owner-process-death-unproven' });
      continue;
    }
    const projectRoot = projectRootsBySlug?.[row.project];
    const project = projectsBySlug?.[row.project] || (projectRoot ? { path: projectRoot } : null);
    if (!projectRoot || !project?.path) {
      preserved.push({ queueRowId: Number(row.id), reason: 'project-root-unavailable' });
      continue;
    }
    if (!getRunLifecycle(db, row.id)?.ownership) {
      preserved.push({ queueRowId: Number(row.id), reason: 'run-lifecycle-missing' });
      continue;
    }
    const lifecycle = getRunLifecycle(db, row.id);
    const canonicalRef = String(lifecycle?.ownership?.canonicalRef || '').trim();
    const canonicalTip = canonicalRef
      ? await canonicalTipForReconciliation({ projectRoot, canonicalRef, queueRowId: row.id, runGit })
      : null;
    if (!canonicalTip) {
      preserved.push({ queueRowId: Number(row.id), reason: 'canonical-ref-unavailable', canonicalRef: canonicalRef || null });
      continue;
    }
    const recordedHash = String(row.commit_verified_hash).trim().toLowerCase();
    observeStalledFinalizingSweep({
      sourceSite: 'worktree-recovery-spine:settlement-candidate',
      repositoryPath: projectRoot,
      project: row.project,
      queueRowId: Number(row.id),
      attemptId: row.owner_session_id || row.sandbox_session_id || `attempt-${Number(row.fallback_attempt || 0) + 1}`,
      candidateCommit: recordedHash,
      targetRemote: 'origin',
      targetRef: canonicalRef,
      baselineCommit: row.integration_base_hash || row.initial_head || lifecycle?.ownership?.baselineCommit || null,
      row,
      lifecycle,
      eventType: PUBLICATION_SHADOW_EVENTS.RECOVERY_OBSERVED,
      observationKey: `settlement-sweep:${row.id}:${recordedHash}:${canonicalTip}`,
      payload: {
        writer: 'worktree-recovery-spine',
        ownerDeathProven: exactDead,
        status: row.status,
        canonicalRef,
        canonicalTip,
        policyDecision: policy.decision,
        inspectionOnly: true,
      },
    });
    // One cheap ancestry probe keeps the automatic sweep off rows whose recorded
    // commit is already on canonical. Those need bookkeeping, not integration,
    // and letting them consume the reconciler budget would starve the rows that
    // still hold unintegrated work. An operator-pinned row is exempt: a human
    // asked about that exact row and is entitled to the full answer, which is
    // also what preserves the existing reverify-settle behaviour.
    if (!targetRowId) {
      const ancestry = await runGit(projectRoot, ['merge-base', '--is-ancestor', recordedHash, canonicalTip], {
        timeout: 2_000,
        label: `settlement-sweep:q${row.id}:ancestry`,
      });
      // status 1 means "not an ancestor". Anything else unknown must NOT prune.
      if (ancestry?.status === 0) {
        preserved.push({
          queueRowId: Number(row.id),
          reason: 'recorded-commit-already-on-canonical',
          recordedHash,
          canonicalRef,
          canonicalTip,
        });
        continue;
      }
    }
    const attempt = db.prepare(`SELECT * FROM settlement_reconciliation_attempts
      WHERE queue_row_id = ? AND recorded_hash = ? AND canonical_ref = ? AND canonical_tip = ?`).get(
      Number(row.id), recordedHash, canonicalRef, canonicalTip,
    );
    if (!attempt) {
      const priorForOtherInput = db.prepare(`SELECT 1 FROM settlement_reconciliation_attempts
        WHERE queue_row_id = ? AND state = 'unreconcilable'
          AND NOT (recorded_hash = ? AND canonical_ref = ? AND canonical_tip = ?)
        LIMIT 1`).get(Number(row.id), recordedHash, canonicalRef, canonicalTip);
      if (priorForOtherInput) clearUnreconcilableAlarm(db, row.id);
    }
    if (attempt?.state === 'unreconcilable') {
      preserved.push({
        queueRowId: Number(row.id),
        reason: 'reconciliation-unreconcilable',
        recordedHash,
        canonicalRef,
        canonicalTip,
        attempts: Number(attempt.attempt_count),
      });
      continue;
    }
    // Transient worker failures (budget exceeded, worker death) say nothing
    // about the row, so they never escalate -- but they must not be retried on
    // every pass either. The cooldown is keyed to (row, recorded hash) across
    // ALL canonical tips: a fresh tip resets the deterministic attempt tuple by
    // design, yet a worker that keeps dying is a resource problem the tip move
    // does not fix. An operator-pinned row bypasses the cooldown: a human asked
    // about that exact row and is entitled to a live answer now.
    if (!targetRowId) {
      const transientPlaceholders = [...TRANSIENT_RECONCILIATION_FAILURES].map(() => '?').join(', ');
      const transientHistory = db.prepare(`SELECT SUM(attempt_count) AS attempts, MAX(last_attempt_at) AS last_attempt_at
        FROM settlement_reconciliation_attempts
        WHERE queue_row_id = ? AND recorded_hash = ? AND state = 'retryable'
          AND reason IN (${transientPlaceholders})`).get(
        Number(row.id), recordedHash, ...TRANSIENT_RECONCILIATION_FAILURES,
      );
      const transientAttempts = Number(transientHistory?.attempts || 0);
      const lastTransientAt = Date.parse(transientHistory?.last_attempt_at || '');
      // The FIRST transient failure keeps its ruled #6567 behavior: the very
      // next sweep retries immediately and self-heals a one-off blip. Spacing
      // begins at the second consecutive transient failure, where the evidence
      // says the problem is the machine, not the moment.
      if (transientAttempts > 1 && Number.isFinite(lastTransientAt)) {
        const cooldownMs = Math.min(
          SETTLEMENT_TRANSIENT_COOLDOWN_MAX_MS,
          SETTLEMENT_TRANSIENT_COOLDOWN_BASE_MS * 2 ** Math.min(transientAttempts - 2, 6),
        );
        if (now - lastTransientAt < cooldownMs) {
          preserved.push({
            queueRowId: Number(row.id),
            reason: 'reconciliation-transient-cooldown',
            recordedHash,
            canonicalRef,
            canonicalTip,
            transientAttempts,
            nextEligibleAt: new Date(lastTransientAt + cooldownMs).toISOString(),
          });
          continue;
        }
      }
    }
    let effectiveWorkerBudgetMs = Number(workerBudgetMs) > 0
      ? Number(workerBudgetMs)
      : workerBudgetByRoot.get(projectRoot);
    if (!(effectiveWorkerBudgetMs > 0)) {
      effectiveWorkerBudgetMs = settlementWorkerBudgetForRepo(projectRoot);
      workerBudgetByRoot.set(projectRoot, effectiveWorkerBudgetMs);
    }
    let landing;
    landingAttempts += 1;
    try {
      landing = await withHeavyOpAsync(
        `settlement-reconciliation:q${row.id}:${recordedHash.slice(0, 12)}`,
        () => runGitTaskInWorker(projectRoot, 'land-verified-dead-owner-run-branch', {
          projectSlug: row.project,
          project: serializeProjectForWorker(project, projectRoot),
          row,
          // The worker re-runs the sweep decision against real branch facts and
          // may only VETO the landing the reconciler would otherwise perform.
          ownership: lifecycle?.ownership || null,
        }, {
          timeout: Math.max(1_000, effectiveWorkerBudgetMs),
          label: `settlement-reconciliation:q${row.id}`,
          lane: 'recovery',
        }),
      );
    } catch (error) {
      landing = {
        ok: false,
        reason: error?.code === 'ETIMEDOUT' ? 'worker-budget-exceeded' : 'worker-failed',
        error: error?.message || String(error),
        diagnostics: error?.diagnostics || null,
      };
    }
    if (!landing.ok) {
      const nextAttempts = Number(attempt?.attempt_count || 0) + 1;
      // A worker that ran out of budget or died says nothing about the ROW. With
      // the widened candidate window a repository holding many run branches can
      // exceed the reconciler budget on a loaded machine, and calling that row
      // "unreconcilable" in Needs You would be crying wolf about a resource
      // problem. Those attempts are counted but never escalate.
      const transientFailure = TRANSIENT_RECONCILIATION_FAILURES.has(String(landing.reason || ''));
      const bounded = !transientFailure && nextAttempts >= SETTLEMENT_RECONCILIATION_MAX_ATTEMPTS;
      const detail = reconciliationFailureDetail(landing);
      const diagnosticsJson = landing.diagnostics ? JSON.stringify(landing.diagnostics) : null;
      const retryPolicy = transientFailure ? SETTLEMENT_TRANSIENT_RETRY_POLICY : SETTLEMENT_DETERMINISTIC_RETRY_POLICY;
      const at = new Date().toISOString();
      db.prepare(`INSERT INTO settlement_reconciliation_attempts
        (queue_row_id, recorded_hash, canonical_ref, canonical_tip, attempt_count, state,
         reason, detail, diagnostics_json, retry_policy, first_attempt_at, last_attempt_at, unreconcilable_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(queue_row_id, recorded_hash, canonical_ref, canonical_tip) DO UPDATE SET
          attempt_count = excluded.attempt_count, state = excluded.state, reason = excluded.reason,
          detail = excluded.detail, diagnostics_json = excluded.diagnostics_json,
          retry_policy = excluded.retry_policy, last_attempt_at = excluded.last_attempt_at,
          unreconcilable_at = excluded.unreconcilable_at`).run(
        Number(row.id), recordedHash, canonicalRef, canonicalTip, nextAttempts,
        bounded ? 'unreconcilable' : 'retryable', landing.reason || 'unknown', detail,
        diagnosticsJson, retryPolicy, attempt?.first_attempt_at || at, at, bounded ? at : null,
      );
      const preservedItem = {
        queueRowId: Number(row.id), reason: landing.reason, branch: landing.branch || `run/q${row.id}`,
        recordedHash, canonicalRef, canonicalTip, attempts: nextAttempts, bounded, detail,
        sweepDecision: landing.sweepDecision || null, diagnostics: landing.diagnostics || null, retryPolicy,
      };
      preserved.push(preservedItem);
      if (bounded) {
        unreconcilable.push(preservedItem);
        recordImmediateAutonomyAlarm(db, {
          conditionId: SETTLEMENT_UNRECONCILABLE_CONDITION,
          instanceKey: unreconcilableInstanceKey(row.id),
          project: row.project,
          entity: `Queue row q${row.id} has an unreconcilable recorded commit`,
          diagnosis: `${detail}. Orbit stopped after ${nextAttempts} unchanged attempts. Review the preserved run branch and recorded provenance; Orbit will retry only if the recorded hash or ${canonicalRef} moves.`,
          clearDiagnosis: `Cleared: q${row.id} reconciliation inputs changed or the recorded commit settled.`,
          metadata: {
            queueRowId: Number(row.id), recordedHash, canonicalRef, canonicalTip,
            attempts: nextAttempts, reason: landing.reason || 'unknown', equivalentContent: landing.equivalentContent === true,
          },
          at,
        });
        log(`[settlement-janitor] q${row.id}: stopped after ${nextAttempts} unchanged reconciliation attempts (${landing.reason || 'unknown'}); surfaced once in Needs You`);
      } else {
        log(`[settlement-janitor] q${row.id}: reconciliation attempt ${nextAttempts}/${SETTLEMENT_RECONCILIATION_MAX_ATTEMPTS} preserved the recorded commit (${landing.reason || 'unknown'})`);
      }
      continue;
    }
    db.prepare(`INSERT INTO settlement_reconciliation_attempts
      (queue_row_id, recorded_hash, canonical_ref, canonical_tip, attempt_count, state, reason, detail, first_attempt_at, last_attempt_at)
      VALUES (?, ?, ?, ?, 1, 'reconciled', NULL, NULL, ?, ?)
      ON CONFLICT(queue_row_id, recorded_hash, canonical_ref, canonical_tip) DO UPDATE SET
        state = 'reconciled', reason = NULL, detail = NULL, last_attempt_at = excluded.last_attempt_at,
        diagnostics_json = NULL, retry_policy = NULL, unreconcilable_at = NULL`).run(
      Number(row.id), recordedHash, canonicalRef, canonicalTip, new Date().toISOString(), new Date().toISOString(),
    );
    clearUnreconcilableAlarm(db, row.id);
    let recorded;
    try {
      recorded = recordRunBranchReconcilerLanding({
        db,
        projectRoot,
        queueRowId: row.id,
        implementationCommit: landing.implementationCommit,
        integrationCommit: landing.integrationCommit,
        canonicalTipBeforeIntegration: landing.canonicalTipBeforeIntegration,
        attributionProof: landing.attributionProof || null,
        preverifiedLanding: {
          executor: 'git-worker',
          implementationCommit: landing.implementationCommit,
          integrationCommit: landing.integrationCommit,
          canonicalTipBeforeIntegration: landing.canonicalTipBeforeIntegration,
          canonicalTipAfterIntegration: landing.canonicalTipAfterIntegration,
        },
      });
    } catch (error) {
      recorded = { ok: false, reason: 'integration-receipt-write-failed', error: error?.message || String(error) };
    }
    if (!recorded?.ok) {
      preserved.push({ queueRowId: Number(row.id), reason: recorded?.reason || 'integration-receipt-write-failed', landing, recorded });
      log(`[settlement-janitor] q${row.id}: canonical landing recorded by Git but row settlement deferred (${recorded?.reason || 'integration-receipt-write-failed'})`);
      continue;
    }
    const completion = await completeEndedRun(row.id, {
      row: db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(row.id)),
      landing,
      source: 'settlement-janitor',
    });
    const current = db.prepare('SELECT status, verdict FROM prompts WHERE id = ?').get(Number(row.id));
    if (completion?.rejected || completion?.dropped || !current?.verdict) {
      preserved.push({ queueRowId: Number(row.id), reason: completion?.reason || 'canonical-completion-write-rejected', landing, recorded });
      continue;
    }
    settled.push({ queueRowId: Number(row.id), landing, recorded });
    log(`[settlement-janitor] AUTO-LANDED q${row.id} ${landing.implementationCommit.slice(0, 12)} as ${landing.integrationCommit.slice(0, 12)} via run-branch-reconciler`);
  }
  return { settled, preserved, unreconcilable };
}

function restoreMissingTerminalLifecycles(db, { liveIntegrationRows = [], now = Date.now() } = {}) {
  const live = new Set(liveIntegrationRows.map(Number));
  const restored = [];
  const candidates = db.prepare(`SELECT p.id, p.project, p.status, p.metadata, p.owner_pid
    FROM prompts p
    LEFT JOIN worktree_run_lifecycle l ON l.queue_row_id = p.id
    WHERE l.queue_row_id IS NULL
      AND p.status IN ('partial', 'evidence_incomplete', 'finalizing', 'finalizing_blocked')
    ORDER BY p.id`).all();
  for (const row of candidates) {
    if (live.has(Number(row.id)) || Number(row.owner_pid) > 0) continue;
    let metadata = null;
    try { metadata = JSON.parse(row.metadata || '{}'); } catch { continue; }
    const ownership = metadata?.worktreeRunOwnership || metadata?.worktreeRunIsolation;
    if (!ownership
        || Number(ownership.queueRowId) !== Number(row.id)
        || String(ownership.runBranch || '') !== `run/q${Number(row.id)}`
        || !String(ownership.canonicalRef || '').startsWith('refs/heads/')
        || !/^[0-9a-f]{7,64}$/i.test(String(ownership.baselineCommit || ''))
        || !String(ownership.worktreePath || '').trim()) continue;
    const at = new Date(now).toISOString();
    db.prepare(`INSERT INTO worktree_run_lifecycle
      (queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at,
       cleanup_error, created_at, updated_at)
      VALUES (?, ?, 'finalizing', ?, NULL, NULL,
        'settlement janitor restored missing lifecycle from durable row ownership', ?, ?)`)
      .run(Number(row.id), String(row.project), JSON.stringify(ownership), at, at);
    restored.push(Number(row.id));
  }
  return restored;
}

function canonicalRemoteRef(canonicalRef) {
  const match = /^refs\/heads\/(.+)$/.exec(String(canonicalRef || '').trim());
  return match ? `refs/remotes/origin/${match[1]}` : null;
}

/**
 * Verify every completed/Shipped isolated integration against origin/canonical.
 * Local canonical reachability is insufficient: that ref can be reset during
 * startup while an already-deleted run branch was the commit's final other ref.
 */
export const PUBLICATION_UNKNOWN_STATE = 'publication-unknown';

// Reasons that used to be collapsed into `not-required`. Only a genuine missing
// upstream (or a policy that forbids publishing) may use that state. The rest
// are inconclusive checks and must not read as delivered.
const INCONCLUSIVE_REACHABILITY_REASONS = new Set([
  'origin-canonical-unreadable',
  'origin-canonical-fetch-failed',
  'canonical-ref-unavailable',
  'project-root-unavailable',
  'project-policy-unavailable',
]);
// Hard ceiling on how many rows one janitor pass may audit. Each row costs a git
// subprocess, and this query previously had no bound at all — the direct cause of
// the multi-second event-loop blocks that took the server down. Even if the
// working set fails to converge again, a pass can no longer wedge the process.
const MAX_INTEGRATION_REACHABILITY_AUDITS_PER_PASS = 100;

function gitOk(result) {
  return result?.ok === true || result?.status === 0;
}

export async function inspectCompletedIntegrationReachability({
  db,
  projectRootsBySlug,
  projectsBySlug = {},
  runGit = defaultRunGitAsync,
  log = () => {},
  auditAllCompletedIntegrations = false,
} = {}) {
  const rows = readStoredRunIntegrationRows(db, 'completed-reachability', {
    auditAllCompletedIntegrations,
    limit: MAX_INTEGRATION_REACHABILITY_AUDITS_PER_PASS + 1,
  });
  const truncated = rows.length > MAX_INTEGRATION_REACHABILITY_AUDITS_PER_PASS;
  if (truncated) {
    rows.length = MAX_INTEGRATION_REACHABILITY_AUDITS_PER_PASS;
    // Never let a bounded pass look like full coverage.
    log(`[settlement-janitor] integration reachability audit capped at ${MAX_INTEGRATION_REACHABILITY_AUDITS_PER_PASS} row(s) this pass; more remain and will be audited next pass`);
  }
  const checks = [];
  const remoteTips = new Map();
  const remoteFetches = new Map();
  const remotesByRoot = new Map();
  for (const row of rows) {
    let ownership = null;
    try {
      const parsed = JSON.parse(row.metadata || '{}');
      ownership = parsed?.worktreeRunOwnership || parsed?.worktreeRunIsolation || null;
    } catch { /* transaction identity remains authoritative */ }
    const canonicalRef = row.canonical_ref || ownership?.canonicalRef || null;
    const remoteRef = canonicalRemoteRef(canonicalRef);
    const projectRoot = projectRootsBySlug?.[row.project] || null;
    const project = projectsBySlug?.[row.project];
    const policy = project ? normalizeGitPublishPolicy(project) : null;
    const integratedCommit = String(row.integrated_commit_hash || '').trim().toLowerCase();
    let reachable = false;
    let remoteTip = null;
    let reason = null;
    let settlement = null;

    // Policy is an enqueue-time AND settlement-time authority. Commit-only and
    // disabled projects have nothing to publish; do not spawn git for them.
    if (!project) {
      reason = 'project-policy-unavailable';
      settlement = PUBLICATION_UNKNOWN_STATE;
    } else if (!upstreamPushRequired(policy)) {
      reason = 'policy-forbids-publish';
      settlement = 'not-required';
    } else if (!projectRoot) {
      reason = 'project-root-unavailable';
      settlement = PUBLICATION_UNKNOWN_STATE;
    } else if (!remoteRef) {
      reason = 'canonical-ref-unavailable';
      settlement = PUBLICATION_UNKNOWN_STATE;
    } else {
      if (!remotesByRoot.has(projectRoot)) {
        const listed = await runGit(projectRoot, ['remote'], { timeout: 10_000 });
        const names = gitOk(listed)
          ? String(listed.stdout || '').split(/\r?\n/).map(name => name.trim()).filter(Boolean)
          : null;
        remotesByRoot.set(projectRoot, names);
      }
      const remotes = remotesByRoot.get(projectRoot);
      if (Array.isArray(remotes) && remotes.length === 0) {
        reason = 'no-git-remotes';
        settlement = 'not-required';
      } else {
        const remoteName = String(policy.remote || 'origin').trim() || 'origin';
        const branchName = String(canonicalRef || '').replace(/^refs\/heads\//, '') || policy.branch || 'master';
        const remoteKey = `${projectRoot}\0${remoteRef}`;
        if (!remoteFetches.has(remoteKey)) {
          remoteFetches.set(remoteKey, await runGit(
            projectRoot,
            ['fetch', '--quiet', remoteName, branchName],
            { timeout: 15_000 },
          ));
        }
        const fetched = remoteFetches.get(remoteKey);
        if (!gitOk(fetched)) {
          reason = 'origin-canonical-fetch-failed';
          settlement = PUBLICATION_UNKNOWN_STATE;
        } else {
          let tip = remoteTips.get(remoteKey);
          if (!tip) {
            tip = await runGit(projectRoot, ['rev-parse', '--verify', `${remoteRef}^{commit}`], { timeout: 10_000 });
            remoteTips.set(remoteKey, tip);
          }
          if (!gitOk(tip)) {
            reason = 'origin-canonical-unreadable';
            settlement = PUBLICATION_UNKNOWN_STATE;
          } else {
            remoteTip = String(tip.stdout || '').trim().toLowerCase();
            const contains = await runGit(projectRoot, ['merge-base', '--is-ancestor', integratedCommit, remoteTip], { timeout: 15_000 });
            reachable = gitOk(contains);
            if (!reachable) {
              reason = 'integrated-commit-not-on-origin-canonical';
              settlement = 'integrated-awaiting-push';
            }
          }
        }
      }
    }

    if (reachable) {
      if (row.transaction_state) {
        recordIntegrationPush({ db, projectRoot, queueRowId: row.id, pushed: true, pushRequired: true, runGit });
      } else {
        db.prepare(`UPDATE prompts SET integration_push_state = 'pushed',
          push_confirmed_at = COALESCE(push_confirmed_at, ?) WHERE id = ?`)
          .run(new Date().toISOString(), Number(row.id));
        // Publication just confirmed: the pre-publication reason is now stale.
        const rederived = publicationSettledTerminalReason(
          db.prepare('SELECT terminal_reason FROM prompts WHERE id = ?').get(Number(row.id))?.terminal_reason,
          { commit: integratedCommit, ref: remoteRef, publicationRequired: true },
        );
        if (rederived) {
          db.prepare('UPDATE prompts SET terminal_reason = ? WHERE id = ?')
            .run(JSON.stringify(rederived), Number(row.id));
        }
      }
    } else if (settlement === 'not-required') {
      // Policy forbids publishing, or the project genuinely has no remotes.
      // These are the only legitimate `not-required` facts. Settling them
      // keeps the working set converging without a git spawn per row.
      const pushResult = JSON.stringify({
        attempted: false,
        confirmed: true,
        category: reason === 'policy-forbids-publish' ? 'publication-policy-forbids' : 'publication-not-required',
        reason,
        policy: policy ? { mode: policy.mode } : null,
      });
      db.prepare(`UPDATE prompts SET integration_push_state = 'not-required',
        push_confirmed_at = COALESCE(push_confirmed_at, ?), push_result = ?, push_error = NULL WHERE id = ?`)
        .run(new Date().toISOString(), pushResult, Number(row.id));
      if (row.transaction_state) {
        recordIntegrationPush({ db, projectRoot, queueRowId: row.id, pushed: false, error: reason, pushRequired: false, runGit });
      }
      log(`[settlement-janitor] INTEGRATION_PUSH_NOT_REQUIRED q${row.id} ${integratedCommit.slice(0, 12)}: ${reason}${policy?.mode ? ` (mode=${policy.mode})` : ''}; marking not-required so it is not re-audited every pass`);
    } else if (settlement === PUBLICATION_UNKNOWN_STATE || INCONCLUSIVE_REACHABILITY_REASONS.has(reason)) {
      // Inconclusive is not delivery. A previous pass wrote `not-required` for
      // "could not determine", which read as shipped. This state is in the
      // settled-set filter so the janitor still converges.
      const pushResult = JSON.stringify({
        attempted: false,
        confirmed: false,
        category: 'publication-unknown',
        reason,
      });
      db.prepare(`UPDATE prompts SET integration_push_state = ?,
        push_confirmed_at = NULL, push_result = ?, push_error = ? WHERE id = ?`)
        .run(PUBLICATION_UNKNOWN_STATE, pushResult, reason, Number(row.id));
      log(`[settlement-janitor] PUBLICATION_UNKNOWN q${row.id} ${integratedCommit.slice(0, 12)}: check inconclusive (${reason}); not marking not-required`);
    } else {
      db.prepare(`UPDATE prompts SET integration_push_state = 'integrated-awaiting-push',
        push_confirmed_at = NULL WHERE id = ?`).run(Number(row.id));
      if (row.transaction_state) {
        recordIntegrationPush({ db, projectRoot, queueRowId: row.id, pushed: false, error: reason, pushRequired: true, runGit });
      }
      log(`[settlement-janitor] INTEGRATED_COMMIT_NOT_ON_ORIGIN q${row.id} ${integratedCommit.slice(0, 12)} is not reachable from ${remoteRef || 'origin/canonical'} (${reason}); run branch preservation remains authoritative`);
    }
    checks.push({
      queueRowId: Number(row.id),
      promptNumber: row.prompt_number || null,
      project: row.project,
      integratedCommit,
      canonicalRef,
      remoteRef,
      remoteTip,
      reachable,
      reason,
      settlement: reachable ? 'pushed' : settlement,
      policyMode: policy?.mode || null,
    });
  }
  return checks;
}

/** Row-scoped cleanup used immediately before every claim, regardless of source. */
export async function recoverQueueRowBeforeClaim({
  db, projectRoot, queueRowId, worktreeConfig = null,
  verifyOwner = verifyProcessIdentity, runGit = defaultRunGitAsync,
  detectWorktreeProcesses = detectLiveProcessesRootedInWorktree,
  log = () => {}, emitTelemetry = () => {},
  inspectProtection = inspectSlotOwnershipProtection,
  ownerIsLive = null,
  slug = null,
  captureBlockerIdentities = captureBlockingProcessIdentities,
} = {}) {
  const lifecycle = getRunLifecycle(db, queueRowId);
  const reclaimSlug = slug || lifecycle?.slug || null;
  if (reclaimSlug) {
    try {
      const reclaimed = await reclaimStaleCleanupPendingSlots(db, {
        slug: reclaimSlug,
        projectRoot,
        verifyOwner,
        ownerIsLive,
        runGit,
        inspectProtection,
        detectWorktreeProcesses,
      });
      if (reclaimed.outcomes.some((outcome) => outcome.action === 'released')) {
        log(`[recovery-spine] ${reclaimSlug}: recycled ${reclaimed.outcomes.filter((o) => o.action === 'released').length} stale cleanup-pending pool slot(s)`);
      }
    } catch (error) {
      log(`[recovery-spine] ${reclaimSlug}: stale cleanup-pending reclaim failed: ${error?.message || error}`);
    }
  }
  if (!lifecycle?.ownership) return { ok: true, retired: false, reason: 'no-lifecycle-row' };
  // The caller selects a pending row before entering this async recovery path.
  // Another launch contender can claim that row while the caller is awaiting
  // project/slot probes. Re-read the durable row here, after loading lifecycle
  // ownership, and never reinterpret a now-active claim as stale debris. This
  // is the q831 race: contender B observed pending, contender A claimed and
  // wrote the lifecycle, then B cleared A's same-process owner and abandoned
  // A's attempt while A was still provisioning.
  const currentRow = db.prepare('SELECT status, launch_attempt_id FROM prompts WHERE id = ?')
    .get(Number(queueRowId));
  const currentStatus = String(currentRow?.status || '').toLowerCase();
  if (!['pending', 'queued', 'retrying'].includes(currentStatus)) {
    return {
      ok: true,
      retired: false,
      reason: 'row-no-longer-retryable',
      currentStatus: currentStatus || null,
      activeLaunchAttemptId: currentRow?.launch_attempt_id || null,
    };
  }
  // CLEANED rows can still carry a legacy slot owner. They deliberately flow
  // through the same retirement primitive as every fresh post-claim exit so
  // liveness and unintegrated-work protection cannot be bypassed by recovery.
  // A retryable pre-claim row cannot have a live agent. If ownership still
  // names this Orbit server, it is write-ahead provisioning debris from an
  // earlier attempt, not a runner identity.
  if (Number(lifecycle.owner_pid) === process.pid) {
    const cleared = clearRetryableRunOwnerProcess(db, queueRowId, {
      expectedOwnerPid: lifecycle.owner_pid,
      expectedOwnerProcessStartedAt: lifecycle.owner_process_started_at,
      expectedRunToken: lifecycle.ownership?.runToken || null,
    });
    if (!cleared.ok && ['row-no-longer-retryable', 'active-launch-attempt'].includes(cleared.reason)) {
      const activeRow = db.prepare('SELECT status, launch_attempt_id FROM prompts WHERE id = ?')
        .get(Number(queueRowId));
      return {
        ok: true,
        retired: false,
        reason: 'row-no-longer-retryable',
        currentStatus: activeRow?.status || null,
        activeLaunchAttemptId: activeRow?.launch_attempt_id || cleared.launchAttemptId || null,
      };
    }
  }
  const selfBlock = await resolveSelfBlockingSlotLease(db, queueRowId, {
    projectRoot,
    verifyOwner,
    ownerIsLive,
    runGit,
    inspectProtection,
    detectWorktreeProcesses,
  });
  if (selfBlock.action === 'released' || selfBlock.action === 'quarantined') {
    log(`[recovery-spine] q${queueRowId}: self-blocking ${selfBlock.reason} resolved via slot lease (${selfBlock.action})`);
    return { ok: true, retired: selfBlock.action === 'released', reason: `self-block-${selfBlock.action}`, lease: selfBlock, retainAdmission: false };
  }
  if (selfBlock.action === 'extended') {
    log(`[recovery-spine] q${queueRowId}: live owner still holds slot lease — claim deferred without retaining admission`);
    return { ok: false, retired: false, reason: 'live-owner-lease-extended', lease: selfBlock, retainAdmission: false };
  }
  if (selfBlock.action === 'deferred' && selfBlock.ownerIdentity === PROCESS_IDENTITY_RESULTS.UNKNOWN) {
    log(`[recovery-spine] q${queueRowId}: owner identity probe is unknown — claim deferred without consuming retry budget`);
    return {
      ok: false,
      retired: false,
      reason: 'recorded owner process identity is unknown',
      unknownOwner: true,
      ownerIdentity: PROCESS_IDENTITY_RESULTS.UNKNOWN,
      lease: selfBlock,
      retainAdmission: false,
    };
  }
  const result = await retireUnregisteredRunOwnership({
    db, projectRoot, queueRowId, worktreeConfig, verifyOwner, runGit,
    detectWorktreeProcesses, emitTelemetry, nullOwnerGraceMs: 0,
  });
  if (!result.ok && result.quarantined) {
    // A quarantined tree is durable operator evidence for this one row. Keep
    // it and its metadata untouched, but park the row outside dispatch and
    // capacity accounting so it cannot starve unrelated project claims.
    const detail = String(result.error || result.reason || 'worktree cleanup quarantined');
    const blockingProcesses = Array.isArray(result.rootedProcesses) ? result.rootedProcesses : [];
    // A confirmed live process rooted in the pool slot is still blocking; the
    // row cannot be safely retried until that quarantine clears. When no
    // specific process was identified (the scan itself could not prove the
    // tree clean), there is no known live blocker recorded here, so leave
    // the row eligible for a future retry attempt to re-probe it.
    const retryable = blockingProcesses.length === 0;
    // #7835a — record each blocker's identity (start marker) now, while it is
    // live, so a later recheck can tell "that process ended" from "its pid was
    // reused" instead of trusting PID existence. A marker that cannot be read
    // leaves pid+command only, which the recheck treats conservatively.
    let blockerEvidence = blockingProcesses.map((proc) => ({ pid: proc?.pid ?? null, command: proc?.command || null }));
    if (blockingProcesses.length) {
      try { blockerEvidence = await captureBlockerIdentities(blockingProcesses); } catch { /* keep pid+command */ }
    }
    const quarantinedOwnership = lifecycle?.ownership || null;
    writeTerminalIntegrationConflict(db, queueRowId, {
      state: 'WORKTREE_QUARANTINED',
      reason: detail,
      retryable,
      evidence: {
        blockingProcesses: blockerEvidence,
        slotId: quarantinedOwnership?.slotId ?? null,
        worktreePath: quarantinedOwnership?.worktreePath || null,
        quarantinedAt: new Date().toISOString(),
      },
    }, {
      onlyStatuses: ['pending', 'queued', 'retrying'],
    });
    transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.ORPHANED, {
      cleanupError: detail,
      force: true,
    });
    log(`[recovery-spine] q${queueRowId}: quarantined worktree released from dispatch (${detail})`);
    return { ok: true, retired: false, quarantined: true, releasedFromDispatch: true, reason: 'quarantined-stale-worktree-released' };
  }
  if (result.ok) log(`[recovery-spine] q${queueRowId}: row-scoped launch debris retired`);
  if (!result.ok) {
    return { ...result, retainAdmission: false };
  }
  return result;
}

/**
 * Phase-0 settlement janitor. It first removes abandoned ordering records, then
 * resumes commit-bearing interrupted settlement, and finally retires empty
 * launch debris so dependency slots become reusable in the same poll.
 */
export async function runSettlementJanitor({
  db,
  projectRootsBySlug = {},
  projectsBySlug = {},
  canonicalRefsBySlug = {},
  worktreeConfigsBySlug = {},
  now = Date.now(),
  nullOwnerGraceMs = NULL_OWNER_DEAD_GRACE_MS,
  staleIntegrationMs,
  auditAllCompletedIntegrations = false,
  checkCompletedIntegrationReachability = true,
  cleanupTerminalLifecycles = true,
  settleVerifiedDeadOwners = true,
  verifyOwner = verifyProcessIdentity,
  detectWorktreeProcesses = detectLiveProcessesRootedInWorktree,
  inspectSlotProtection = inspectSlotOwnershipProtection,
  prepareSlotRelease = null,
  completeEndedRun = null,
  runGit = defaultRunGitAsync,
  log = () => {},
  emitTelemetry = () => {},
} = {}) {
  const transactions = await janitorIntegrationTransactions({
    db, now, ...(staleIntegrationMs == null ? {} : { staleAfterMs: staleIntegrationMs }), verifyOwner, log,
  });
  const resumed = [];
  const retired = [];
  const releasedOrphanSlots = [];
  const cleanedTerminalLifecycles = [];
  const salvaged = [];
  const deleted = [];
  const deferred = [];
  // Queue ownership recovery is latency-sensitive and does not depend on the
  // historical remote-reachability audit. Callers on the startup/poll path may
  // skip that Git-heavy work and schedule it through the dashboard-ready gate.
  const completedIntegrationReachability = checkCompletedIntegrationReachability
    ? await inspectCompletedIntegrationReachability({
        db, projectRootsBySlug, projectsBySlug, runGit, log, auditAllCompletedIntegrations,
      })
    : [];
  const completedReachabilityByRow = new Map(
    completedIntegrationReachability.map(check => [check.queueRowId, check]),
  );
  const slotOwnershipReconciliation = await reconcileSlotOwnershipInvariant({
    db,
    projectRootsBySlug,
    canonicalRefsBySlug: {
      ...Object.fromEntries(Object.entries(projectsBySlug).map(([slug, project]) => {
        const branch = String(project?.gitPublish?.branch || '').trim();
        return [slug, branch ? `refs/heads/${branch.replace(/^refs\/heads\//, '')}` : null];
      })),
      ...canonicalRefsBySlug,
    },
    now,
    graceMs: nullOwnerGraceMs,
    verifyOwner,
    inspectProtection: inspectSlotProtection,
    ...(prepareSlotRelease ? { prepareRelease: prepareSlotRelease } : {}),
    detectWorktreeProcesses,
    runGit,
    log,
    emitTelemetry,
    retirePostClaimOwnership: async ({ candidate }) => retireUnregisteredRunOwnership({
      db,
      projectRoot: projectRootsBySlug[candidate.slug],
      queueRowId: candidate.queueRowId,
      worktreeConfig: worktreeConfigsBySlug[candidate.slug] || null,
      verifyOwner,
      ownerIsLive: false,
      runGit,
      detectWorktreeProcesses,
      log,
      emitTelemetry,
      nullOwnerGraceMs: 0,
    }),
  });
  releasedOrphanSlots.push(...slotOwnershipReconciliation.repaired
    .filter(repair => repair.slotId != null)
    .map(repair => ({ slug: repair.slug, slotId: repair.slotId })));
  // Restore only after orphan-slot recovery. A missing lifecycle must not hide
  // its slot from this same sweep; finalizing_blocked remains liveness-sensitive
  // because a live conflict owner is still entitled to its isolated resources.
  const restoredLifecycles = restoreMissingTerminalLifecycles(db, {
    liveIntegrationRows: transactions.live,
    now,
  });
  // Git outranks stale process ownership only when every decisive fact agrees:
  // exact owner death, row/run attribution, and canonical ancestry. Rewritten
  // identities additionally require both prompt tags and stable patch lineage;
  // patch equality alone is never authority. The janitor records the landing,
  // then asks the ended-run completion authority to derive the outcome.
  const verifiedDeadOwnerRows = settleVerifiedDeadOwners
    ? await settleVerifiedDeadOwnerRows({
        db,
        projectRootsBySlug,
        projectsBySlug,
        verifyOwner,
        completeEndedRun,
        runGit,
        now,
        nullOwnerGraceMs,
        log,
      })
    : { settled: [], preserved: [], unreconcilable: [] };
  // Already-CLEANED rows never appear in the lifecycle sweep below (it excludes
  // 'cleaned'), so their reachable integrations are retired here. This runs after
  // the restore above so a lifecycle recovered by this same sweep is visible.
  for (const check of completedIntegrationReachability) {
    if (!check.reachable) continue;
    const lifecycle = getRunLifecycle(db, check.queueRowId);
    if (lifecycle?.state !== RUN_LIFECYCLE_STATES.CLEANED) continue;
    const cleanup = await cleanupIntegratedRunBranch({
      db,
      projectRoot: projectRootsBySlug[check.project],
      queueRowId: check.queueRowId,
      worktreeConfig: worktreeConfigsBySlug[check.project] || null,
      verifyOwner,
    });
    if (!cleanup.ok) deferred.push(check.queueRowId);
  }
  const rows = db.prepare(`SELECT l.queue_row_id, l.slug, l.state, l.ownership_json,
      l.owner_pid, l.owner_process_started_at, l.created_at, l.updated_at,
      p.status AS queue_status
    FROM worktree_run_lifecycle l
    LEFT JOIN prompts p ON p.id = l.queue_row_id
    WHERE l.state NOT IN ('cleaned')
    ORDER BY l.updated_at, l.queue_row_id`).all();

  for (const raw of rows) {
    const status = String(raw.queue_status || '').toLowerCase();
    if (!TERMINALISH_SETTLEMENT_STATUSES.has(status)) {
      if (['pending', 'waiting', 'queued', 'retrying'].includes(status) &&
          [RUN_LIFECYCLE_STATES.PROVISIONING, RUN_LIFECYCLE_STATES.READY, RUN_LIFECYCLE_STATES.CLEANUP_PENDING].includes(raw.state)) {
        const projectRoot = projectRootsBySlug[raw.slug] || null;
        if (projectRoot) {
          try {
            const retirement = await retireUnregisteredRunOwnership({
              db, projectRoot, queueRowId: raw.queue_row_id,
              worktreeConfig: worktreeConfigsBySlug[raw.slug] || null,
              verifyOwner, runGit, detectWorktreeProcesses, log, emitTelemetry, nullOwnerGraceMs: 0,
              // The current server PID on a retryable row is the write-ahead
              // claim owner, not a registered agent. Foreign owners still go
              // through the real identity verifier inside the primitive.
              ...(Number(raw.owner_pid) === process.pid ? { ownerIsLive: false } : {}),
            });
            if (retirement.ok) {
              cleanedTerminalLifecycles.push(Number(raw.queue_row_id));
              log(`[recovery-spine] q${raw.queue_row_id}: retired non-advancing ${raw.state} lifecycle lease for status=${status}`);
            }
          } catch { /* ignore transient error */ }
        }
      }
      continue;
    }
    // Terminal queue ownership is authoritative: do not retain capacity while
    // awaiting a liveness check or filesystem recovery. A conflict is the sole
    // exception because its preserved work is an operator-facing signal.
    if (raw.state !== RUN_LIFECYCLE_STATES.CONFLICT) {
      if (!cleanupTerminalLifecycles) {
        transitionRunLifecycle(db, raw.queue_row_id, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, {
          cleanupError: 'terminal worktree cleanup deferred to the post-ready isolation sweep',
          force: true,
        });
        deferred.push(Number(raw.queue_row_id));
        continue;
      }
      const reachability = completedReachabilityByRow.get(Number(raw.queue_row_id));
      if (reachability?.reachable) {
        const cleanup = await cleanupIntegratedRunBranch({
          db,
          projectRoot: projectRootsBySlug[raw.slug],
          queueRowId: raw.queue_row_id,
          worktreeConfig: worktreeConfigsBySlug[raw.slug] || null,
          verifyOwner,
        });
        if (cleanup.ok) {
          cleanedTerminalLifecycles.push(Number(raw.queue_row_id));
          continue;
        }
        deferred.push(Number(raw.queue_row_id));
      }
      // Never project CLEANED from a terminal queue row alone. The single
      // cleanup authority removes what it safely can, then the lifecycle write
      // is fenced by the path, registry, and run-branch observation.
      const cleanup = await cleanupRunWorktree({
        db,
        projectRoot: projectRootsBySlug[raw.slug],
        queueRowId: raw.queue_row_id,
        worktreeConfig: worktreeConfigsBySlug[raw.slug] || null,
        verifyOwner,
        ownerIsLive: () => false,
        runGit,
        detectPersistentServices: detectWorktreeProcesses,
        emitTelemetry,
        log,
      });
      if (cleanup.ok) cleanedTerminalLifecycles.push(Number(raw.queue_row_id));
      else deferred.push(Number(raw.queue_row_id));
      continue;
    }
    // Conflicts intentionally remain visible. Their queue rows are terminal, so
    // derived occupancy already frees the slot: a human-held conflict cannot
    // consume a parallel run slot no matter how long it waits for review.
  }

  const afterSettlement = await janitorIntegrationTransactions({
    db, now, ...(staleIntegrationMs == null ? {} : { staleAfterMs: staleIntegrationMs }), verifyOwner, log,
  });
  transactions.closed = [...new Set([...transactions.closed, ...afterSettlement.closed])];
  transactions.live = [...new Set([...transactions.live, ...afterSettlement.live])];
  transactions.retained = [...new Set([...transactions.retained, ...afterSettlement.retained])];
  const slotStateLeases = await enforceExpiredSlotStateLeases(db, {
    now, log,
    projectRootsBySlug,
    verifyOwner,
    runGit,
    inspectProtection: inspectSlotProtection,
    detectWorktreeProcesses,
  });
  const launchStageDeadlines = await enforceExpiredLaunchStageDeadlines(db, {
    now,
    projectRootsBySlug,
    verifyOwner,
    runGit,
    inspectProtection: inspectSlotProtection,
    detectWorktreeProcesses,
  });
  if (slotStateLeases.outcomes.length || launchStageDeadlines.outcomes.length) {
    log(`[recovery-spine] slot-state leases enforced expired=${slotStateLeases.expired} launchDeadlines=${launchStageDeadlines.expired}`);
  }
  return {
    transactions,
    restoredLifecycles,
    verifiedDeadOwnerSettlements: verifiedDeadOwnerRows.settled,
    preservedVerifiedDeadOwnerRuns: verifiedDeadOwnerRows.preserved,
    unreconcilableVerifiedDeadOwnerRuns: verifiedDeadOwnerRows.unreconcilable,
    resumed,
    retired,
    releasedOrphanSlots,
    slotOwnershipReconciliation,
    cleanedTerminalLifecycles,
    completedIntegrationReachability,
    salvaged,
    deleted,
    deferred: [...new Set(deferred)],
    slotStateLeases,
    launchStageDeadlines,
  };
}
