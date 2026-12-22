import { managedWorktreeRoot, assertExternalWorktreeCreation } from './managed-worktree-locations.js';
// Worktree isolation — Phase 2 serialized integration (design v2).
//
// APPROVED GIT-WRITER MODULE. The ONLY code allowed to advance a project's
// canonical ref for isolated runs. Candidate construction remains confined to
// a detached integration worktree; publication goes through the canonical
// publisher so a checked-out canonical branch advances its ref, index, and
// files together instead of manufacturing a stale reverse overlay.
//
// Active policy: integrate the row-attributed run's net change. Fast-forward
// when possible; otherwise apply from the canonical/run merge base. Conflicts
// abort cleanly and retain the run branch for review.

import { RUN_ID_GIT_FORMAT, parseRunIds, runTrailerArgs } from './orbit-run-trailer.js';
import { projectRepositoryBoundary, projectPathInWorktree, repositoryPathAllowed } from './project-repository-boundary.js';
import { createHash, randomUUID } from 'node:crypto';
import { runDirectCommand } from './direct-command-engine.js';
import { createReleaseExecSpec, releaseCommandAuthority, resolveNpmInvocation } from './modules/release-command.js';
import { agentReportedSettlementVerdict } from './push-reconciliation.js';
import { existsSync, mkdirSync, writeFileSync, openSync, closeSync, realpathSync, rmSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  RUN_LIFECYCLE_STATES,
  TERMINALISH_SETTLEMENT_STATUSES,
  buildIntegrationResult,
  canonicalRefForBranch,
  isConfiguredWorkspaceBranch,
} from './worktree-isolation-contracts.js';
import { publishCanonicalCommit } from './canonical-ref-publisher.js';
import { formatBoundedPathPreview } from './bounded-status-path-list.js';
import {
  worktreeConfigForProject,
  defaultRunGit,
  defaultRunGitAsync,
  resolveCanonicalRefAsync,
  getRunLifecycle,
  observeRunWorktreeCleanup,
  recordRunWorktreeCleanupObservation,
  transitionRunLifecycle,
  processStartIdentity,
  recordIsolationTelemetry,
  returnDependencyPoolSlot,
  RUN_WORKTREE_DIRNAME,
  RUN_OWNER_MARKER,
  POOL_OWNER_MARKER,
} from './worktree-run-isolation.js';
import {
  PROCESS_IDENTITY_RESULTS,
  verifyProcessIdentity,
} from './process-identity-authority.js';
import { managedProjectRuleFiles } from './project-rule-file-contract.js';
import { formatGitStatusEntry, parseGitStatusPorcelainZ } from './runner-commit.js';
import { promptColumnNames, writeTerminalIntegrationConflict } from './blocked-finalization-write.js';
import { recordCompletionEvidenceSafely } from './completion-evidence.js';
import {
  AUTHORITATIVE_NO_CHANGE_HEADLINE,
  EXPLICIT_NONE_MISCLASSIFICATION_ERROR,
  EXPLICIT_NONE_MISCLASSIFICATION_FAILURE,
  EXPLICIT_NONE_NO_CHANGE_MODE,
  classifyExplicitNoneTerminalReport,
  decideExplicitNoneNoChange,
  isExplicitDurableExpectedOutcomeNone,
  matchesExplicitNoneMisclassification,
  parseRowMetadata,
  resolveAuthoritativeNoChange,
} from './authoritative-no-change.js';
import { deriveCompletionLogWriteVerdict } from './completion-log-truth.js';
import { canonicalCheckoutInstanceKey, canonicalDirtyBehindAlarm, reconcileCanonicalWorkspace } from './canonical-worktree-sync.js';
import { observeJobLifecycleEvent } from './job-lifecycle-ledger.js';
import { removeOwnedWorktree } from './worktree-removal-authority.js';
import { removeRunOrPoolTreeAsync } from './worktree-delete-containment.js';
import { linkedDependencyManifestIntegrationRefusal } from './worktree-linked-dependencies.js';
import { reconcileBundleRebuilds } from './bundle-rebuild-reconciler.js';
import { bundleIdentityInWorkingTree } from './bundle-freshness-evidence.js';
import { bundlePairsTouchedBySource, bundleRecoveryAction, resolveBuiltBundlePairs } from './bundle-freshness.js';
import {
  RUN_INTEGRATION_MUTEX_STATES,
  appendStoredOutcomeLog,
  readStoredRunIntegrationRows,
  publicationSettledTerminalReason,
} from './run-truth.js';
import { normalizeCompletionPromptNumber } from './completion-log-accounting.js';
import { publishCanonicalTrackedChange } from './canonical-tracked-publication.js';
import {
  prepareCompletionLogBatchOffThread,
} from './completion-log-projection-worker-client.js';
import { runMigrationReleaseGate } from './migration-release-gate.js';
import { normalizeGitPublishPolicy } from './git-publish-state.js';
import { resolvePublicationContract, projectConfigForPublicationContract } from './publication-contract.js';
import { reconcileDurablePublicationRecord } from './repository-publication-queue.js';
import {
  AUTHORITATIVE_PUBLICATION_VERDICTS,
  publicationConfirmationFromEvidence,
} from './authoritative-publication-resolver.js';
import { PUBLICATION_SHADOW_EVENTS } from './publication-shadow.js';
import {
  observeBoundedPublisher,
  observeNormalPublication,
  observeOperatorRecovery,
} from './publication-shadow-adapters.js';
import {
  authorizePublicationMutation,
  completePublicationMutation,
  writerGatePermitsMutation,
  publicationWriterGateRuntime,
  awaitDeferredPublicationWriterIdentity,
  IDENTITY_HYDRATION_PENDING_REASON,
  LANE_MODES,
  WRITER_GATE_RESULTS,
} from './publication-writer-gate.js';
import { deriveAuthorityWorkspaceEligibility } from './finalization-publish.js';
import { withoutServerThreadSubprocesses } from './server-thread-subprocess-tripwire.js';
import {
  clearImmediateAutonomyAlarm,
  recordImmediateAutonomyAlarm,
} from './autonomy-stall-detector.js';

/**
 * Phase 3 cutover increment 3 (single-publication-authority-stabilization-
 * spec-v2, q11067): the LOCAL-canonical integration writer previously always
 * requested the legacy writer-gate permit, which an AUTHORITY-mode lane
 * always refuses ("legacy writer disabled for authority lane" ->
 * PROPOSAL_ONLY), leaving an integrated run's canonical ref advance
 * permanently refused (WORK_NOT_INTEGRATED) even though its final publish
 * step (src/finalization-publish.js) already has an authority route.
 *
 * This tries the legacy permit first (byte-identical to the pre-existing
 * behavior, and the cheap path for the common legacy-lane case). Only when
 * that specific refusal is PROPOSAL_ONLY for a lane that the durable
 * writer-gate lane-mode store (the SAME #6613 reader finalization-publish.js
 * uses) reports as AUTHORITY does it retry the SAME git-mutation logic
 * (src/canonical-ref-publisher.js publishCanonicalCommitAfterGateSteps, unchanged)
 * under an authority-issued permit. Any other refusal (paused lane,
 * unavailable authority, workspace-ineligible, identity contradiction, or a
 * legacy-lane refusal for any other reason) is returned as-is and fails
 * closed exactly like before -- there is no fallback to the legacy writer.
 */
async function publishCanonicalCommitWithAuthorityRouting({
  projectRoot, canonicalRef, newCommit, expectedOldCommit, caller, runGit, worktreePath, log = () => {},
}) {
  let legacyResult = await publishCanonicalCommit({
    projectRoot, canonicalRef, newCommit, expectedOldCommit, caller, runGit,
  });
  // #8335 - the gate answers a repository path it has not read yet with the
  // #7577 DEFERRAL and starts that read itself. Run worktrees publish from
  // the lifecycle's repositoryRoot (the physical checkout), which is not the configured
  // path hydrated at startup (C:\Sivants Projects\Orbit, a junction), so the
  // first integration after every restart got this answer and the run was
  // settled failed (q12993, 2026-10-21). Reuse the #7577 wait-and-re-ask the
  // finalization publisher already does: await the hydration the refusal
  // started (bounded by the identity resolver's own 30s worker budget) and ask
  // the SAME gate once more. The gate refuses before any Git mutation, so the
  // re-ask cannot double-publish, and every lane guard still decides it.
  if (!legacyResult.ok && legacyResult.code === 'PUBLICATION_WRITER_GATE_REFUSED'
      && isIdentityHydrationDeferral(legacyResult.writerGate)) {
    const waitStarted = Date.now();
    const awaited = await awaitDeferredPublicationWriterIdentity({ repositoryPath: resolve(projectRoot) });
    // Re-ask even when hydration failed: a definitive failure is then reported
    // as the gate's own permanent refusal, and a transient one is answered
    // with the deferral again (held for the retry sweep below, not failed).
    legacyResult = await publishCanonicalCommit({
      projectRoot, canonicalRef, newCommit, expectedOldCommit, caller, runGit,
    });
    log(`[worktree-integration] ${caller}: writer gate deferred (repository identity hydration pending for ${resolve(projectRoot)}); waited ${Date.now() - waitStarted}ms, hydration ${awaited?.ok ? 'complete' : `unavailable (${awaited?.reason || awaited?.result || 'unknown'})`}, re-asked result=${legacyResult.ok ? 'published' : (legacyResult.writerGate?.result || legacyResult.code || 'refused')}`);
  }
  if (legacyResult.ok || legacyResult.code !== 'PUBLICATION_WRITER_GATE_REFUSED') return legacyResult;
  const writerGate = legacyResult.writerGate;
  if (writerGate?.result !== WRITER_GATE_RESULTS.PROPOSAL_ONLY || !writerGate?.repositoryIdentity) return legacyResult;
  const runtime = publicationWriterGateRuntime();
  const lane = runtime?.store?.latestLane?.(writerGate.repositoryIdentity);
  if (lane?.mode !== LANE_MODES.AUTHORITY) return legacyResult;
  const workspaceEligibility = deriveAuthorityWorkspaceEligibility({
    db: runtime.store.db,
    repositoryIdentity: writerGate.repositoryIdentity,
    ...(worktreePath ? { worktreePath } : {}),
    workspaceGeneration: lane.workspaceGeneration,
  });
  return await publishCanonicalCommit({
    projectRoot, canonicalRef, newCommit, expectedOldCommit, caller, runGit,
    requestedWriter: 'authority',
    authorityGeneration: lane.authorityGeneration,
    workspaceGeneration: lane.workspaceGeneration,
    workspaceEligible: workspaceEligibility.eligible === true,
  });
}

/**
 * #8335 - the writer gate's one explicitly transient refusal (#7577): the
 * repository identity is still being read. Every other refusal (identity
 * contradiction, paused or proposal-only lane, workspace-ineligible,
 * durable-lane-mode-missing) is a verdict and still fails the integration.
 */
export function isIdentityHydrationDeferral(writerGate) {
  return writerGate?.enforced === true
    && writerGate?.result === WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE
    && writerGate?.reason === IDENTITY_HYDRATION_PENDING_REASON
    && writerGate?.deferred !== false;
}

export const PUBLICATION_IDENTITY_PENDING_REASON = 'publication_identity_pending';
export const PUBLICATION_IDENTITY_PENDING_HEADLINE = 'Finished work is waiting for Orbit to finish reading this repository (it was restarted recently). The run branch is kept, and publication will be retried automatically.';

/** True for the held terminal reason written by holdIntegrationForPublicationIdentity. */
export function isPublicationIdentityPendingReason(reason) {
  return String(reason?.state || '').toUpperCase() === 'WORKTREE_INTEGRATION_ERROR'
    && reason?.retryable === true
    && reason?.reason === PUBLICATION_IDENTITY_PENDING_REASON;
}

/**
 * #8335 - park (not fail) a run whose publication the gate deferred even after
 * waiting once. This is the same parked shape a conflict or release gate uses
 * (`finalizing_blocked` + lifecycle CONFLICT, both re-enterable), carrying the
 * retryable WORKTREE_INTEGRATION_ERROR reason that retryRetryableIntegrations
 * already owns. No new timer: that existing sweep re-attempts it.
 */
function holdIntegrationForPublicationIdentity({ db, queueRowId, ownership, runCommit, writerGate, log = () => {} }) {
  const gate = {
    result: writerGate?.result || null,
    reason: writerGate?.reason || null,
    repositoryPath: writerGate?.repositoryPath || null,
    deferred: writerGate?.deferred === true,
  };
  writeTerminalIntegrationConflict(db, queueRowId, {
    state: 'WORKTREE_INTEGRATION_ERROR',
    reason: PUBLICATION_IDENTITY_PENDING_REASON,
    headline: PUBLICATION_IDENTITY_PENDING_HEADLINE,
    retryable: true,
    evidence: {
      source: 'worktree-run-integration',
      outcome: 'publication-deferred',
      writerGate: gate,
      runBranch: ownership?.runBranch || null,
      runCommit: runCommit || null,
    },
  });
  transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CONFLICT, {
    cleanupError: PUBLICATION_IDENTITY_PENDING_REASON,
    force: true,
  });
  log(`[worktree-integration] q${queueRowId}: publication deferred, not failed — repository identity hydration still pending for ${gate.repositoryPath || '(unknown path)'}; run branch ${ownership?.runBranch || '(unknown)'} preserved for the retry sweep`);
  return {
    state: 'publication-deferred',
    retryable: true,
    error: PUBLICATION_IDENTITY_PENDING_HEADLINE,
    message: PUBLICATION_IDENTITY_PENDING_HEADLINE,
    writerGate: writerGate || null,
    preserveRunBranch: true,
    runBranch: ownership?.runBranch || null,
  };
}

export const INTEGRATION_WORKTREE_NAME = 'integration';
export const INTEGRATION_LOCK_NAME = '.integration.lock';
export const CONFLICT_ARTIFACT_DIRNAME = '.conflicts';
export const DEFAULT_CAS_RETRIES = 3;
export const DEFAULT_RETRYABLE_INTEGRATION_ATTEMPTS = 5;
export const RETRYABLE_INTEGRATION_BACKOFF_MS = Object.freeze([60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 4 * 60 * 60_000]);
export const DEFAULT_STALE_INTEGRATION_MS = 10 * 60_000;
export const INTEGRATION_TRACE_POINTS = Object.freeze([
  'mutex-acquired',
  'canonical-tip-read-under-mutex',
  'candidate-applied-before-identity',
  'candidate-built',
  'candidate-persisted',
  'candidate-verified',
  'canonical-tip-rechecked',
  'canonical-published',
  'transaction-publication-recorded',
  'row-evidence-written',
  'cleanup-started',
]);
export const INTEGRATION_TRANSACTION_STATES = Object.freeze([
  'planned', 'applying', 'master_updated', 'row_recorded', 'branch_cleaned',
  'pushed', 'complete', 'failed',
]);
const INTEGRATION_MUTEX_STATE_SET = new Set(RUN_INTEGRATION_MUTEX_STATES);
export const RUN_BRANCH_CONFLICT_COPY = "Couldn't add this work to the main project — its changes conflict with newer work. The run branch was kept safely for review.";

async function syncCanonicalCheckoutAfterCas({
  projectRoot,
  project,
  canonicalRef,
  previousTip,
  newTip,
  worktreeConfig,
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
      workspaceBranch: worktreeConfig?.workspaceBranch,
      projectConfig: {
        gitPublish: { branch: String(canonicalRef || '').replace(/^refs\/heads\//, '') },
        settings: { worktree: worktreeConfig || {} },
      },
      log,
    });
  } catch (error) {
    log(`[integration] canonical-worktree-sync error=${error?.message || error}`);
    return { syncedPaths: [], skippedPaths: [], error: error?.message || String(error) };
  }
}

function surfaceCanonicalCheckoutSync({
  db,
  projectRoot,
  project,
  canonicalRef,
  upstreamRef = null,
  previousTip,
  newTip,
  syncResult,
  emitTelemetry = () => {},
  log = () => {},
}) {
  if (!syncResult) return null;
  const instanceKey = canonicalCheckoutInstanceKey(project, projectRoot);
  if (syncResult.error || syncResult.preservationReason) {
    const detail = syncResult.error || syncResult.preservationReason;
    const branch = String(canonicalRef || '').replace(/^refs\/heads\//, '');
    const dirtyBehind = syncResult.preservationReason === 'dirty-behind'
      ? canonicalDirtyBehindAlarm({
        project,
        projectRoot,
        branch,
        upstream: upstreamRef || canonicalRef,
        previousTip,
        publishedTip: newTip,
        blockingPaths: syncResult.blockingPaths || [],
        published: true,
      })
      : null;
    const event = recordImmediateAutonomyAlarm(db, dirtyBehind || {
      conditionId: 'canonical-checkout-behind',
      instanceKey,
      project,
      entity: `${project} canonical checkout (${branch || 'default branch'})`,
      diagnosis: `${project} was published, but its registered checkout did not advance: ${detail}`,
      clearDiagnosis: `Cleared: ${project} registered checkout reached its published tip.`,
      metadata: {
        branch,
        upstream: upstreamRef || canonicalRef,
        previousTip,
        publishedTip: newTip,
        preservationReason: syncResult.preservationReason || null,
        dirtyPaths: syncResult.dirtyPaths || syncResult.skippedPaths || [],
      },
    });
    emitTelemetrySafely(emitTelemetry, event);
    log(`[worktree-integration] canonical checkout sync blocked — ${detail}`);
    return event;
  }
  const event = clearImmediateAutonomyAlarm(db, {
    conditionId: 'canonical-checkout-behind',
    instanceKey,
  });
  if (event) emitTelemetrySafely(emitTelemetry, event);
  return event;
}
// Phase 3: completion logs are PROJECTED post-integration; a run-tree copy is
// ignored at integration (spec acceptance test 8).
export const DEFAULT_IGNORED_LOG_PATHS = Object.freeze(['COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md']);

function emitTelemetrySafely(emitTelemetry, telemetry) {
  try { emitTelemetry(telemetry); } catch { /* telemetry never changes integration behavior */ }
}

function _normalizeRepoPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function _isIgnoredCompletionLogPath(path) {
  const normalized = _normalizeRepoPath(path);
  return DEFAULT_IGNORED_LOG_PATHS.includes(normalized)
    || /(?:^|\/)COMPLETION_LOG(?:\.[^/]+)?\.md$/i.test(normalized);
}

function comparablePhysicalPath(value) {
  if (!value) return '';
  const absolute = resolve(value);
  try { return realpathSync.native(absolute); } catch {
    // A registered worktree may be temporarily missing while its parent still
    // exists. Resolve that parent so macOS /var and /private/var spellings do
    // not make Git's registration look absent during recovery.
    try { return join(realpathSync.native(dirname(absolute)), basename(absolute)); } catch { return absolute; }
  }
}

function gitError(label, result) {
  return new Error(`${label}: ${result.stderr || result.stdout || result.error?.message || `exit ${result.status}`}`);
}

function nowIso() {
  return new Date().toISOString();
}

function promptColumns(db) {
  return new Set(db.prepare('PRAGMA table_info(prompts)').all().map(row => row.name));
}

export function ensureIntegrationTransactionSchema(db) {
  const columns = promptColumns(db);
  for (const [name, ddl] of [
    ['run_commit_hash', 'ALTER TABLE prompts ADD COLUMN run_commit_hash TEXT'],
    ['integrated_commit_hash', 'ALTER TABLE prompts ADD COLUMN integrated_commit_hash TEXT'],
    ['integration_method', 'ALTER TABLE prompts ADD COLUMN integration_method TEXT'],
    ['integration_base_hash', 'ALTER TABLE prompts ADD COLUMN integration_base_hash TEXT'],
    ['integrated_at', 'ALTER TABLE prompts ADD COLUMN integrated_at TEXT'],
    ['integration_push_state', 'ALTER TABLE prompts ADD COLUMN integration_push_state TEXT'],
    ['push_confirmed_at', 'ALTER TABLE prompts ADD COLUMN push_confirmed_at TEXT'],
    ['push_result', 'ALTER TABLE prompts ADD COLUMN push_result TEXT'],
    ['push_error', 'ALTER TABLE prompts ADD COLUMN push_error TEXT'],
  ]) {
    if (!columns.has(name)) db.exec(ddl);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS run_integration_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER NOT NULL UNIQUE,
      project TEXT NOT NULL,
      canonical_ref TEXT NOT NULL,
      run_branch TEXT NOT NULL,
      run_commit_hash TEXT NOT NULL,
      observed_canonical_tip TEXT NOT NULL,
      integrated_commit_hash TEXT,
      integration_method TEXT,
      state TEXT NOT NULL CHECK (state IN ('planned','applying','master_updated','row_recorded','branch_cleaned','pushed','complete','failed')),
      mutex_state TEXT CHECK (mutex_state IS NULL OR mutex_state IN ('planned','applying')),
      state_authority TEXT NOT NULL DEFAULT 'legacy_log' CHECK (state_authority IN ('mutex','log','legacy_log')),
      outcome_log TEXT NOT NULL DEFAULT '[]',
      conflict_files TEXT,
      ignored_paths TEXT,
      verification_evidence TEXT,
      publication_evidence TEXT,
      stderr TEXT,
      push_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      recovery_settled_at TEXT,
      CHECK (state <> 'complete' OR integrated_commit_hash IS NOT NULL)
    );
    CREATE INDEX IF NOT EXISTS idx_run_integration_order
      ON run_integration_transactions(project, state, created_at, queue_row_id);
    CREATE TRIGGER IF NOT EXISTS trg_run_integration_complete_requires_integrated_commit_insert
      BEFORE INSERT ON run_integration_transactions
      WHEN NEW.state = 'complete' AND NEW.integrated_commit_hash IS NULL
      BEGIN
        SELECT RAISE(ABORT, 'complete integration transaction requires integrated_commit_hash');
      END;
    CREATE TRIGGER IF NOT EXISTS trg_run_integration_complete_requires_integrated_commit_update
      BEFORE UPDATE OF state, integrated_commit_hash ON run_integration_transactions
      WHEN NEW.state = 'complete' AND NEW.integrated_commit_hash IS NULL
      BEGIN
        SELECT RAISE(ABORT, 'complete integration transaction requires integrated_commit_hash');
      END;
  `);
  const transactionColumns = new Set(db.prepare('PRAGMA table_info(run_integration_transactions)').all().map(row => row.name));
  let logLockMigrationRequired = false;
  if (!transactionColumns.has('mutex_state')) {
    db.exec("ALTER TABLE run_integration_transactions ADD COLUMN mutex_state TEXT CHECK (mutex_state IS NULL OR mutex_state IN ('planned','applying'))");
    logLockMigrationRequired = true;
  }
  if (!transactionColumns.has('state_authority')) {
    db.exec("ALTER TABLE run_integration_transactions ADD COLUMN state_authority TEXT NOT NULL DEFAULT 'legacy_log' CHECK (state_authority IN ('mutex','log','legacy_log'))");
    logLockMigrationRequired = true;
  }
  if (!transactionColumns.has('outcome_log')) {
    db.exec("ALTER TABLE run_integration_transactions ADD COLUMN outcome_log TEXT NOT NULL DEFAULT '[]'");
    logLockMigrationRequired = true;
  }
  if (!transactionColumns.has('recovery_settled_at')) {
    db.exec('ALTER TABLE run_integration_transactions ADD COLUMN recovery_settled_at TEXT');
  }
  if (!transactionColumns.has('worker_pid')) {
    db.exec('ALTER TABLE run_integration_transactions ADD COLUMN worker_pid INTEGER');
  }
  if (!transactionColumns.has('worker_process_started_at')) {
    db.exec('ALTER TABLE run_integration_transactions ADD COLUMN worker_process_started_at TEXT');
  }
  if (!transactionColumns.has('attempt_number')) {
    db.exec('ALTER TABLE run_integration_transactions ADD COLUMN attempt_number INTEGER NOT NULL DEFAULT 1');
  }
  if (!transactionColumns.has('ignored_paths')) {
    db.exec('ALTER TABLE run_integration_transactions ADD COLUMN ignored_paths TEXT');
  }
  if (!transactionColumns.has('verification_evidence')) {
    db.exec('ALTER TABLE run_integration_transactions ADD COLUMN verification_evidence TEXT');
  }
  if (!transactionColumns.has('publication_evidence')) {
    db.exec('ALTER TABLE run_integration_transactions ADD COLUMN publication_evidence TEXT');
  }
  if (logLockMigrationRequired) {
    db.exec(`UPDATE run_integration_transactions
      SET mutex_state = CASE
            WHEN completed_at IS NULL AND lower(state) IN ('planned','applying') THEN lower(state)
            ELSE NULL
          END,
          state_authority = CASE
            WHEN completed_at IS NULL AND lower(state) IN ('planned','applying') THEN 'mutex'
            ELSE 'log'
          END,
          outcome_log = CASE
            WHEN lower(state) NOT IN ('planned','applying') AND COALESCE(NULLIF(outcome_log, ''), '[]') = '[]'
              THEN json_array(json_object(
                'event', 'logged_' || lower(state),
                'authoritative', json('false'),
                'observedAt', COALESCE(updated_at, CURRENT_TIMESTAMP),
                'source', 'legacy_state_migration'
              ))
            ELSE COALESCE(NULLIF(outcome_log, ''), '[]')
          END`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_run_integration_mutex_order
    ON run_integration_transactions(project, mutex_state, created_at, queue_row_id)`);
  // Rows that reached these states have already completed the recovery work.
  // Keep planned rows eligible so their first recovery attempt can still run.
  db.prepare(`UPDATE run_integration_transactions SET recovery_settled_at = ?
    WHERE recovery_settled_at IS NULL AND state IN ('branch_cleaned', 'row_recorded')`).run(nowIso());
}

function transactionForRow(db, queueRowId) {
  ensureIntegrationTransactionSchema(db);
  return readStoredRunIntegrationRows(db, 'by-queue-row', { queueRowId })[0] || null;
}

// q7228 — an ancestry/status probe answers one of three things: "yes", a
// clean "no" (the process ran to completion and exit code 1 is git's actual
// answer), or "I don't know" (the executor never got a clean answer at all —
// a timeout, a queue-governor rejection, a killed worker). Only the middle
// one is evidence of absence. Collapsing the third into the second is how a
// git-executor timeout under queue contention turned into a false "commit is
// not on the expected branch" — the commit was on the branch the whole time.
// `merge-base --is-ancestor` in particular uses status 1 for its real "no"
// answer, so status !== 1, or an `error` alongside the probe, both mean the
// question was never actually answered.
function isCleanNegativeProbe(probe) {
  return probe?.ok === false && Number(probe?.status) === 1 && !probe?.error;
}

function isUnknownProbe(probe) {
  return probe?.ok !== true && !isCleanNegativeProbe(probe);
}

function probeUnknownDiagnostics(probe) {
  const diagnostics = probe?.error?.diagnostics || null;
  return {
    code: probe?.error?.code || null,
    queueDepthAtTimeout: Number.isFinite(Number(diagnostics?.queueDepthAtTimeout))
      ? Number(diagnostics.queueDepthAtTimeout)
      : null,
    gitProcessRunMs: Number.isFinite(Number(diagnostics?.gitProcessRunMs))
      ? Number(diagnostics.gitProcessRunMs)
      : null,
    gitProcessesCompleted: Number.isFinite(Number(diagnostics?.gitProcessesCompleted))
      ? Number(diagnostics.gitProcessesCompleted)
      : null,
    status: probe?.status ?? null,
    message: probe?.error?.message || probe?.stderr || probe?.stdout || null,
  };
}

function describeProbeUnknown(probe) {
  const info = probeUnknownDiagnostics(probe);
  const parts = [];
  if (info.code) parts.push(`code=${info.code}`);
  if (info.queueDepthAtTimeout != null) parts.push(`queueDepthAtTimeout=${info.queueDepthAtTimeout}`);
  if (info.status != null) parts.push(`status=${info.status}`);
  return parts.length ? parts.join(' ') : (info.message || 'observation unavailable');
}

/**
 * Run an ancestry-shaped probe once, and — only when the first attempt comes
 * back unknown (never a clean negative) — once more. This is the ONE bounded
 * re-observation q7228 asks for: it gives a probe that lost a race against
 * git-executor queue contention a second, independent chance before this
 * module ever has to report anything, while never retrying a probe that
 * already gave a real answer.
 */
async function probeAncestryWithBoundedRetry(runGit, projectRoot, args, options) {
  let probe = await runGit(projectRoot, args, options);
  if (isUnknownProbe(probe)) {
    probe = await runGit(projectRoot, args, options);
  }
  return probe;
}

export function setTransactionState(db, queueRowId, state, patch = {}, {
  projectRoot,
  runGit = defaultRunGit,
  publicationVerdict = null,
} = {}) {
  if (!INTEGRATION_TRANSACTION_STATES.includes(state)) throw new Error(`invalid integration transaction state ${state}`);
  // #7240 — the 'complete' transition used to re-prove integration by running
  // its own canonical-ancestry check here, and could refuse the transition with
  // `commit-not-reachable` (or defer it as pending/unknown). That was a second
  // opinion about a question the exit-settlement path already answers exactly
  // once per row, from the remote canonical ref, and it produced the deferral
  // machinery the publication drain then had to retry. Integration truth is now
  // the single ancestry check in settlement; this function records state.
  const transaction = readStoredRunIntegrationRows(db, 'by-queue-row', { queueRowId })[0] || null;
  const isMutexState = INTEGRATION_MUTEX_STATE_SET.has(state);
  const allowed = [
    'observed_canonical_tip', 'integrated_commit_hash', 'integration_method',
    'conflict_files', 'ignored_paths', 'verification_evidence',
    'publication_evidence', 'stderr', 'push_error',
  ];
  const entries = Object.entries(patch).filter(([key]) => allowed.includes(key));
  const observedAt = nowIso();
  const sets = isMutexState
    ? ['state = ?', 'mutex_state = ?', "state_authority = 'mutex'", 'updated_at = ?']
    : ['state = ?', 'mutex_state = NULL', "state_authority = 'log'", 'outcome_log = ?', 'updated_at = ?'];
  const values = isMutexState
    ? [state, state, observedAt]
    : [
        state,
        appendStoredOutcomeLog(transaction?.outcome_log, state, {
          observedAt,
          source: 'setTransactionState',
          integratedCommitHash: patch.integrated_commit_hash ?? transaction?.integrated_commit_hash ?? null,
          integrationMethod: patch.integration_method ?? transaction?.integration_method ?? null,
          error: patch.push_error ?? patch.stderr ?? null,
        }),
        observedAt,
      ];
  for (const [key, value] of entries) { sets.push(`${key} = ?`); values.push(value); }
  if (state === 'complete' || state === 'failed') {
    sets.push('completed_at = updated_at', 'worker_pid = NULL', 'worker_process_started_at = NULL');
  } else {
    // A failed/legacy-complete transaction may be reopened after Git truth
    // proves its integrated commit was never published. A stale completed_at
    // would make the janitor skip that retryable transaction forever.
    sets.push('completed_at = NULL');
    if (!['planned', 'applying'].includes(state)) {
      sets.push('worker_pid = NULL', 'worker_process_started_at = NULL');
    }
  }
  values.push(Number(queueRowId));
  db.prepare(`UPDATE run_integration_transactions SET ${sets.join(', ')} WHERE queue_row_id = ?`).run(...values);
  const updatedTransaction = transactionForRow(db, queueRowId);
  if (state === 'failed') {
    const failureReason = patch.push_error || patch.stderr || updatedTransaction?.push_error || updatedTransaction?.stderr;
    recordIntegrationFailureEvidence(db, queueRowId, failureReason, {
      transactionState: 'failed',
      publication: parsedEvidence(patch.publication_evidence || updatedTransaction?.publication_evidence),
    });
  }
  observeJobLifecycleEvent({
    queueRowId, projectSlug: updatedTransaction?.slug || updatedTransaction?.project,
    runToken: updatedTransaction?.run_token, eventType: isMutexState ? 'integration_attempt' : 'integration_result',
    idempotencyKey: `integration:${queueRowId}:${updatedTransaction?.id || 'none'}:${state}:${updatedTransaction?.integrated_commit_hash || 'none'}`,
    sourceSubsystem: 'worktree-run-integration', taskCommitSha: updatedTransaction?.attributed_commit_hash,
    integrationTransactionId: updatedTransaction?.id, integrationRef: updatedTransaction?.canonical_ref,
    integrationResult: state, reason: patch?.push_error ? 'push-error' : patch?.stderr ? 'integration-error' : null,
  });
  return updatedTransaction;
}

function resolveAttributedRunCommit(db, row, queueRowId) {
  // The verified commit is the row-owned implementation identity. A run head
  // recorded later may be an empty merge/housekeeping commit created after the
  // agent already published that implementation; preferring the run head makes
  // "already landed" indistinguishable from "produced nothing".
  const candidates = [row?.commit_verified_hash, row?.run_commit_hash];
  if (row?.commit_verified_at) candidates.push(row?.reported_commit_hash);
  try {
    const owned = db.prepare(`SELECT commit_hash FROM prompt_commit_ownership
      WHERE queue_row_id = ? AND project = ? AND is_task_commit = 1
      ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(Number(queueRowId), row?.project);
    candidates.push(owned?.commit_hash);
  } catch { /* older/test schemas may not have ownership records */ }
  return candidates.map(value => String(value || '').trim().toLowerCase())
    .find(value => /^[0-9a-f]{7,64}$/.test(value)) || null;
}

// One `rev-parse` resolves every operation-state path: it prints one line per
// `--git-path` argument, in argument order. Asking per name spawned five git
// processes per inspection, and an integration attempt inspects three times
// (#7961). A failed or malformed answer resolves no path, exactly as a failed
// per-name probe did.
async function gitStatePaths(worktree, names, runGit) {
  const paths = new Map();
  const probe = await runGit(worktree, ['rev-parse', ...names.flatMap(name => ['--git-path', name])], { timeout: 10_000 });
  if (!probe.ok || !probe.stdout) return paths;
  const lines = String(probe.stdout).split(/\r?\n/).map(line => line.trim());
  while (lines.length > names.length && lines.at(-1) === '') lines.pop();
  if (lines.length !== names.length) return paths;
  names.forEach((name, index) => { if (lines[index]) paths.set(name, resolve(worktree, lines[index])); });
  return paths;
}

/**
 * #7191 - asynchronous: it is reached from integrateRunCommitTransaction three
 * times per attempt (pre-flight hygiene, post-preparation hygiene, and the
 * post-abort clean check). An injected synchronous runGit keeps its exact
 * semantics because `await` on a synchronous result is a no-op.
 */
export async function inspectIntegrationWorktree({ integrationWorktree, runGit = defaultRunGitAsync } = {}) {
  if (!integrationWorktree || !existsSync(integrationWorktree)) return { ok: true, absent: true, dirty: [], ignored: [], inProgress: [] };
  const status = await readWorktreeStatusEntries(runGit, integrationWorktree, []);
  if (!status.ok) {
    const error = status.error?.message || gitError('integration worktree status failed', status.result).message;
    return { ok: false, error, dirty: [], ignored: [], inProgress: [] };
  }
  const dirty = [];
  const ignored = [];
  for (const entry of status.entries) {
    if (isCompletionLogOnlyEntry(entry)) ignored.push(_normalizeRepoPath(entry.path));
    else dirty.push(formatGitStatusEntry(entry));
  }
  const stateNames = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'];
  const inProgress = [];
  const statePaths = await gitStatePaths(integrationWorktree, stateNames, runGit);
  for (const name of stateNames) {
    const path = statePaths.get(name);
    if (path && existsSync(path)) inProgress.push(name);
  }
  return { ok: dirty.length === 0 && inProgress.length === 0, absent: false, dirty, ignored, inProgress };
}

// `git status -z`, read untrimmed and unclamped. The runners trim by default,
// and a trim strips the leading space of a first ` M path` record: its X
// column. That read an unstaged edit as staged. Altered output is refused.
async function readWorktreeStatusEntries(runGit, cwd, untrackedArgs) {
  const result = await awaitGit(runGit, cwd, ['status', '--porcelain=v1', '-z', ...untrackedArgs], {
    timeout: 30_000,
    trimOutput: false,
    retainFullOutput: true,
  });
  if (!result?.ok) return { ok: false, result };
  try {
    return { ok: true, entries: parseGitStatusPorcelainZ(String(result.stdout || '')) };
  } catch (error) {
    return { ok: false, result, error };
  }
}

// A rename is a log-only change only when both of its paths are logs: renaming
// a completion log onto a real file introduces that file.
function isCompletionLogOnlyEntry(entry) {
  return _isIgnoredCompletionLogPath(entry.path)
    && (entry.origPath == null || _isIgnoredCompletionLogPath(entry.origPath));
}

function declaredOutcomePaths(row) {
  const raw = row?.outcome_paths ?? row?.outcomePaths ?? null;
  if (Array.isArray(raw)) return raw.map(item => _normalizeRepoPath(item)).filter(Boolean);
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return (Array.isArray(parsed) ? parsed : []).map(item => _normalizeRepoPath(item)).filter(Boolean);
  } catch {
    return String(raw).split(/[\n,]/).map(item => _normalizeRepoPath(item)).filter(Boolean);
  }
}

async function awaitGit(runGit, cwd, args, options = {}) {
  return await runGit(cwd, args, options);
}

function fullCommitHash(value) {
  const commit = String(value || '').trim().toLowerCase();
  return /^[0-9a-f]{40}$/.test(commit) ? commit : '';
}

/**
 * The durable publication queue owns the Git-derived answer to whether a run
 * is already on the canonical upstream. Integration reuses it before turning
 * a local merge failure into a conflict: a local checkout may be divergent
 * while the canonical remote already contains the exact commit or its patch.
 *
 * The queue also has policy and terminal-row rules. Those answer different
 * questions, so only its two landed-work rules are admissible here.
 */
async function resolveAlreadyPublishedRun({
  projectRoot, runCommit, upstreamRef, runGit = defaultRunGit,
} = {}) {
  const reconciliation = await reconcileDurablePublicationRecord({
    item: { commit: runCommit },
    upstreamRef,
    runGit: (args, options = {}) => runGit(projectRoot, args, options),
  });
  if (!reconciliation.discard
      || !['entry-commit-on-upstream', 'patch-identity-on-upstream'].includes(reconciliation.rule)) {
    return null;
  }
  const tip = await awaitGit(runGit, projectRoot, ['rev-parse', '--verify', `${upstreamRef}^{commit}`], { timeout: 10_000 });
  if (!tip.ok) return null;
  if (reconciliation.rule === 'patch-identity-on-upstream'
      && !await entireRunPatchAlreadyReachable({ projectRoot, canonicalTip: tip.stdout, runCommit, runGit })) {
    return null;
  }
  return {
    ...reconciliation,
    canonicalRef: upstreamRef,
    canonicalTip: String(tip.stdout || '').trim().toLowerCase(),
    mode: reconciliation.rule === 'entry-commit-on-upstream'
      ? 'commits-already-reachable'
      : 'patch-already-reachable',
  };
}

async function entireRunPatchAlreadyReachable({ projectRoot, canonicalTip, runCommit, runGit }) {
  const patchReachability = await runGit(projectRoot, ['cherry', canonicalTip, runCommit], {
    timeout: 30_000, retainFullOutput: true,
  });
  const patchLines = String(patchReachability.stdout || '').split(/\r?\n/).map(line => line.trim().toLowerCase()).filter(Boolean);
  // `git cherry` omits merges, whose conflict resolutions can carry run work.
  // A tip-equivalent patch is insufficient if any earlier commit is missing.
  const unintegratedCount = await runGit(projectRoot, ['rev-list', '--count', `${canonicalTip}..${runCommit}`], { timeout: 15_000 });
  return patchReachability.ok && !patchReachability.stdoutTruncated
    && patchLines.includes(`- ${runCommit}`)
    && patchLines.every(line => line.startsWith('- '))
    && unintegratedCount.ok && Number(unintegratedCount.stdout) === patchLines.length;
}

export async function proveOwnedRunHasNoRepositoryDelta({
  projectRoot,
  ownership,
  row = {},
  runGit = defaultRunGit,
  allowAbsentWorktree = false,
} = {}) {
  const baselineHint = String(ownership?.baselineCommit || '').trim().toLowerCase();
  const canonicalRef = canonicalRefForBranch(ownership?.canonicalRef);
  const runRef = ownership?.runBranch ? `refs/heads/${ownership.runBranch}` : '';
  const worktreePath = ownership?.worktreePath || null;
  const baselineProbe = await awaitGit(runGit, projectRoot, ['rev-parse', '--verify', `${baselineHint || canonicalRef}^{commit}`], { timeout: 10_000 });
  const baselineCommit = baselineProbe.ok ? String(baselineProbe.stdout || '').trim().toLowerCase() : '';
  if (!fullCommitHash(baselineCommit)) {
    return { ok: false, reason: 'unreadable-baseline', baselineCommit: null, citedCommit: null };
  }
  const tipProbe = await awaitGit(runGit, projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], { timeout: 10_000 });
  const canonicalTip = tipProbe.ok ? String(tipProbe.stdout || '').trim().toLowerCase() : '';
  if (!fullCommitHash(canonicalTip)) {
    return { ok: false, reason: 'unreadable-canonical-tip', baselineCommit, citedCommit: null };
  }
  let runHead = '';
  if (runRef) {
    const runProbe = await awaitGit(runGit, projectRoot, ['rev-parse', '--verify', `${runRef}^{commit}`], { timeout: 10_000 });
    runHead = runProbe.ok ? String(runProbe.stdout || '').trim().toLowerCase() : '';
  }
  if (fullCommitHash(runHead) && runHead !== baselineCommit) {
    return {
      ok: false,
      reason: 'new-run-commit-present',
      baselineCommit,
      citedCommit: canonicalTip,
      runHead,
    };
  }
  const worktreeExists = !!(worktreePath && existsSync(worktreePath));
  if (!worktreeExists) {
    if (!allowAbsentWorktree) return { ok: false, reason: 'run-worktree-absent', baselineCommit, citedCommit: canonicalTip };
    return {
      ok: true,
      reason: 'refs-equal-worktree-absent',
      baselineCommit,
      citedCommit: canonicalTip,
      runHead: runHead || baselineCommit,
      dirty: [],
      staged: [],
      unstaged: [],
      untrackedRequired: [],
    };
  }
  const status = await readWorktreeStatusEntries(runGit, worktreePath, ['-uall']);
  if (!status.ok) {
    return { ok: false, reason: 'unreadable-worktree-status', baselineCommit, citedCommit: canonicalTip };
  }
  const dirty = [];
  const staged = [];
  const unstaged = [];
  const untracked = [];
  for (const entry of status.entries) {
    if (isCompletionLogOnlyEntry(entry)) continue;
    const path = _normalizeRepoPath(entry.path);
    dirty.push(formatGitStatusEntry(entry));
    if (entry.x === '?') untracked.push(path);
    else if (entry.x !== ' ') staged.push(path);
    else unstaged.push(path);
  }
  const required = new Set(declaredOutcomePaths(row));
  const untrackedRequired = untracked.filter(path => required.has(path) || required.has(path.replace(/\\/g, '/')));
  if (untrackedRequired.length) {
    return {
      ok: false,
      reason: 'untracked-required-output',
      baselineCommit,
      citedCommit: canonicalTip,
      dirty,
      untrackedRequired,
    };
  }
  if (staged.length) {
    return { ok: false, reason: 'staged-changes', baselineCommit, citedCommit: canonicalTip, dirty, staged };
  }
  if (unstaged.length) {
    return {
      ok: false,
      reason: 'dirty-worktree',
      baselineCommit,
      citedCommit: canonicalTip,
      dirty,
      unstaged,
      untracked,
    };
  }
  return {
    ok: true,
    reason: 'owned-run-equals-baseline',
    baselineCommit,
    citedCommit: canonicalTip,
    runHead: runHead || baselineCommit,
    dirty: [],
    staged: [],
    unstaged: [],
    untrackedRequired: [],
    ignoredUntracked: untracked,
  };
}

function explicitNoneShadowContext({
  projectRoot, row, queueRowId, lifecycle, ownership, baselineCommit, citedCommit, projectConfig,
}) {
  const publishPolicy = normalizeGitPublishPolicy(projectConfig || {});
  return {
    repositoryPath: projectRoot,
    project: row?.project,
    queueRowId: Number(queueRowId),
    attemptId: row?.owner_session_id || row?.sandbox_session_id || `attempt-${Number(row?.fallback_attempt || 0) + 1}`,
    candidateCommit: baselineCommit,
    targetRemote: publishPolicy.remote || 'origin',
    targetRef: `refs/heads/${publishPolicy.branch || String(ownership?.canonicalRef || 'master').replace(/^refs\/heads\//, '')}`,
    baselineCommit,
    row,
    lifecycle,
    citedCommit,
  };
}

function observeExplicitNoneNoChangeShadow(context, decision) {
  const queueRowId = context.queueRowId;
  const baselineCommit = context.baselineCommit;
  const attemptId = context.attemptId;
  const identity = `${queueRowId}:${attemptId}:${baselineCommit}:${EXPLICIT_NONE_NO_CHANGE_MODE}`;
  observeNormalPublication({
    ...context,
    sourceSite: 'worktree-run-integration:explicit-none-no-change',
    eventType: PUBLICATION_SHADOW_EVENTS.TERMINAL_VERDICT_OBSERVED,
    observationKey: `explicit-none-terminal:${identity}`,
    payload: {
      writer: 'worktree-run-integration',
      proposedIntent: 'no-change',
      proposedTerminalState: decision.authoritativeShippedNoChange ? 'ALREADY_DONE' : String(decision.report?.verdict || '').toUpperCase(),
      mode: EXPLICIT_NONE_NO_CHANGE_MODE,
      citedCommit: context.citedCommit || null,
      expectedOutcome: 'none',
      reportVerdict: decision.report?.verdict || null,
    },
  });
  observeNormalPublication({
    ...context,
    sourceSite: 'worktree-run-integration:explicit-none-no-change',
    eventType: PUBLICATION_SHADOW_EVENTS.CANDIDATE_CONTAINED_UPSTREAM,
    observationKey: `explicit-none-contained:${identity}`,
    payload: {
      writer: 'worktree-run-integration',
      identityKind: 'baseline-already-canonical',
      exactCommitContained: true,
      publicationRequired: false,
      citedCommit: context.citedCommit || null,
    },
  });
}

function persistExplicitNoneAlreadyDone({
  db, queueRowId, row, ownership, canonicalRef, decision, processExit, cleanup = null,
}) {
  const citedCommit = decision.citedCommit;
  const baselineCommit = decision.baselineCommit || citedCommit;
  const at = nowIso();
  ensureIntegrationTransactionSchema(db);
  const existing = transactionForRow(db, queueRowId);
  if (!existing) {
    db.prepare(`INSERT INTO run_integration_transactions
      (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
       integrated_commit_hash, integration_method, state, mutex_state, state_authority,
       created_at, updated_at, worker_pid, worker_process_started_at, attempt_number)
      VALUES (?, ?, ?, ?, ?, ?, NULL, 'explicit_none', 'row_recorded', NULL, 'log', ?, ?, NULL, NULL, 1)`)
      .run(
        Number(queueRowId), row.project, canonicalRef, ownership.runBranch, baselineCommit, citedCommit,
        at, at,
      );
  } else if (existing.completed_at == null && existing.state !== 'complete') {
    setTransactionState(db, queueRowId, 'row_recorded', {
      integration_method: 'explicit_none',
      observed_canonical_tip: citedCommit,
    });
  }
  const columns = promptColumns(db);
  const sets = [
    'run_commit_hash = NULL',
    'integrated_commit_hash = NULL',
    "integration_method = 'explicit_none'",
    'integration_base_hash = ?',
    'integrated_at = ?',
    "integration_push_state = 'not-required'",
  ];
  const values = [citedCommit, at];
  if (columns.has('push_confirmed_at')) sets.push('push_confirmed_at = NULL');
  if (columns.has('push_error')) sets.push('push_error = NULL');
  if (columns.has('terminal_reason')) {
    sets.push('terminal_reason = ?');
    values.push(JSON.stringify({
      state: decision.authoritativeShippedNoChange ? 'ALREADY_DONE' : String(decision.report?.verdict || 'PARTIAL').toUpperCase(),
      headline: decision.authoritativeShippedNoChange
        ? AUTHORITATIVE_NO_CHANGE_HEADLINE
        : `Explicit no-change run preserved the agent's ${decision.report?.verdict} report`,
      retryable: false,
      evidence: {
        commit: null,
        alreadyDone: decision.authoritativeShippedNoChange === true,
        noCommitRequired: true,
        expectedOutcome: 'none',
        citedCommit,
        mode: EXPLICIT_NONE_NO_CHANGE_MODE,
        reportVerdict: decision.report?.verdict || null,
        process: decision.process || null,
      },
    }));
  }
  values.push(Number(queueRowId));
  db.prepare(`UPDATE prompts SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  mergeRowMetadata(db, queueRowId, {
    worktreeIntegration: {
      state: 'already-done',
      mode: EXPLICIT_NONE_NO_CHANGE_MODE,
      citedCommit,
      diagnosticRunCommit: null,
      canonicalRef,
      canonicalTipBeforeIntegration: citedCommit,
      changedPaths: [],
      ignoredRunLogPaths: [],
      authoritativeShippedNoChange: decision.authoritativeShippedNoChange === true,
      processExit: processExit && typeof processExit === 'object'
        ? { exitCode: processExit.exitCode ?? null, signal: processExit.signal ?? null, killedByMonitor: processExit.killedByMonitor === true }
        : decision.process || null,
    },
  });
  if ([RUN_LIFECYCLE_STATES.RUNNING, RUN_LIFECYCLE_STATES.READY, RUN_LIFECYCLE_STATES.CONFLICT, RUN_LIFECYCLE_STATES.FINALIZING].includes(getRunLifecycle(db, queueRowId)?.state)) {
    transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.INTEGRATED, { force: true });
  } else {
    try { transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.INTEGRATED, { force: true }); } catch { /* already terminal */ }
  }
  return {
    state: 'already-done',
    mode: EXPLICIT_NONE_NO_CHANGE_MODE,
    citedCommit,
    diagnosticRunCommit: null,
    changedPaths: [],
    ignoredRunLogPaths: [],
    cleanup,
    authoritativeShippedNoChange: decision.authoritativeShippedNoChange === true,
    reportVerdict: decision.report?.verdict || null,
  };
}

export async function trySettleExplicitNoneBeforeAttribution({
  db, projectRoot, queueRowId, row, lifecycle, ownership, processExit = null,
  projectConfig = null, runGit = defaultRunGit, log = () => {},
  cleanupBranch = true, worktreeConfig = null, verifyOwner = verifyProcessIdentity,
  attributedCommit = null, allowAbsentWorktree = false,
} = {}) {
  const metadata = parseRowMetadata(row);
  if (!isExplicitDurableExpectedOutcomeNone(row, metadata)) {
    return { apply: false, failClosed: false, reason: 'not-explicit-none' };
  }
  const existing = metadata?.worktreeIntegration;
  if (String(existing?.state || '').toLowerCase() === 'already-done'
      && String(existing?.mode || '') === EXPLICIT_NONE_NO_CHANGE_MODE
      && /^[0-9a-f]{40}$/.test(String(existing.citedCommit || ''))) {
    const replayDecision = {
      apply: true,
      authoritativeShippedNoChange: existing.authoritativeShippedNoChange !== false,
      report: { verdict: row?.verdict || 'shipped' },
      citedCommit: existing.citedCommit,
      baselineCommit: String(ownership.baselineCommit || existing.citedCommit).toLowerCase(),
      process: existing.processExit || null,
    };
    observeExplicitNoneNoChangeShadow(explicitNoneShadowContext({
      projectRoot, row, queueRowId, lifecycle, ownership,
      baselineCommit: fullCommitHash(ownership.baselineCommit) || existing.citedCommit,
      citedCommit: existing.citedCommit, projectConfig,
    }), replayDecision);
    return {
      apply: true,
      outcome: {
        state: 'already-done',
        mode: EXPLICIT_NONE_NO_CHANGE_MODE,
        citedCommit: existing.citedCommit,
        diagnosticRunCommit: null,
        changedPaths: [],
        replay: true,
        authoritativeShippedNoChange: existing.authoritativeShippedNoChange !== false,
      },
    };
  }
  const resolvedAttributed = String(attributedCommit || resolveAttributedRunCommit(db, row, queueRowId) || '').trim().toLowerCase();
  const repositoryProof = await proveOwnedRunHasNoRepositoryDelta({
    projectRoot, ownership, row, runGit, allowAbsentWorktree,
  });
  const decision = decideExplicitNoneNoChange({
    row,
    metadata,
    processExit,
    repositoryProof,
    attributedCommit: resolvedAttributed,
  });
  if (!decision.apply) return decision;
  const canonicalRef = canonicalRefForBranch(ownership.canonicalRef);
  const outcome = persistExplicitNoneAlreadyDone({
    db, queueRowId, row, ownership, canonicalRef, decision, processExit,
  });
  observeExplicitNoneNoChangeShadow(explicitNoneShadowContext({
    projectRoot, row, queueRowId, lifecycle, ownership,
    baselineCommit: repositoryProof.baselineCommit, citedCommit: repositoryProof.citedCommit, projectConfig,
  }), decision);
  log(`[worktree-integration] q${queueRowId}: explicit-none no-change — citing ${String(outcome.citedCommit).slice(0, 12)} with no run commit`);
  if (cleanupBranch) {
    try {
      outcome.cleanup = await cleanupIntegratedRunBranch({
        db, projectRoot, queueRowId, worktreeConfig, runGit, verifyOwner, ownerIsLive: async () => false,
      });
    } catch (error) {
      outcome.cleanup = { ok: false, error: error?.message || String(error) };
    }
  }
  return { apply: true, outcome };
}

function transactionIdentityMismatch(existing, row, lifecycle, runCommit) {
  return existing.project !== row.project
    || existing.run_branch !== lifecycle.ownership.runBranch
    || String(existing.run_commit_hash || '').toLowerCase() !== String(runCommit || '').toLowerCase();
}

async function recoverPersistedReachableIdentity({
  db, projectRoot, row, lifecycle, queueRowId, canonicalRef, canonicalTip, runCommit,
  runGit = defaultRunGit, log = () => {}, verifyReachable,
} = {}) {
  const existing = transactionForRow(db, queueRowId);
  if (!existing || existing.completed_at != null || !transactionIdentityMismatch(existing, row, lifecycle, runCommit)) return null;

  const candidates = [...new Set([
    fullCommitHash(existing.run_commit_hash),
    fullCommitHash(existing.integrated_commit_hash),
  ].filter(Boolean))];
  let unavailable = false;
  for (const candidate of candidates) {
    const readable = await awaitGit(runGit, projectRoot, ['rev-parse', '--verify', `${candidate}^{commit}`], { timeout: 10_000 });
    if (!readable.ok) continue;
    const resolvedCommit = fullCommitHash(readable.stdout);
    if (!resolvedCommit) continue;
    const ancestry = await awaitGit(runGit, projectRoot, ['merge-base', '--is-ancestor', resolvedCommit, canonicalTip], { timeout: 15_000 });
    if (!ancestry.ok) {
      const status = Number.isInteger(ancestry.status) ? ancestry.status : ancestry.code;
      if (status !== 1) unavailable = true;
      continue;
    }

    const persistedRunCommit = fullCommitHash(existing.run_commit_hash) || resolvedCommit;
    const integratedCommit = fullCommitHash(canonicalTip) || resolvedCommit;
    const method = String(existing.integration_method || 'commits_already_reachable').trim().toLowerCase();
    const verificationFailure = await verifyReachable(integratedCommit);
    if (verificationFailure) return verificationFailure;
    const proof = {
      outcome: 'ancestor',
      candidateCommit: resolvedCommit,
      canonicalRef,
      canonicalTip,
      source: 'persisted-integration-identity-recovery',
    };
    setTransactionState(db, queueRowId, 'row_recorded', {
      integrated_commit_hash: integratedCommit,
      integration_method: method,
      verification_evidence: JSON.stringify({ persistedIdentityAncestry: proof }),
    });
    db.prepare(`UPDATE prompts SET run_commit_hash = ?, integrated_commit_hash = ?,
      integration_method = ?, integration_base_hash = COALESCE(integration_base_hash, ?),
      integrated_at = COALESCE(integrated_at, ?),
      integration_push_state = COALESCE(integration_push_state, 'integrated-awaiting-push')
      WHERE id = ?`)
      .run(persistedRunCommit, integratedCommit, method, existing.observed_canonical_tip || canonicalTip,
        nowIso(), Number(queueRowId));
    mergeRowMetadata(db, queueRowId, { worktreeIntegration: {
      state: 'already-done',
      mode: method.replaceAll('_', '-'),
      citedCommit: persistedRunCommit,
      diagnosticRunCommit: persistedRunCommit,
      canonicalRef,
      canonicalTipBeforeIntegration: canonicalTip,
      identitySource: 'persisted-integration-transaction',
      ancestryProof: proof,
    } });
    transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.INTEGRATED, { force: true });
    log(`[worktree-integration] q${queueRowId}: recycled live identity ignored after persisted commit ${resolvedCommit.slice(0, 12)} was ancestry-confirmed on ${canonicalRef}`);
    return {
      state: 'already-done',
      mode: method.replaceAll('_', '-'),
      citedCommit: persistedRunCommit,
      diagnosticRunCommit: persistedRunCommit,
      identitySource: 'persisted-integration-transaction',
      ancestryProof: proof,
    };
  }

  if (unavailable) {
    return {
      state: 'identity-proof-unavailable',
      error: `persisted integration identity ancestry unavailable for q${queueRowId}`,
      preserveRunBranch: true,
    };
  }
  throw new Error(`persisted integration identity mismatch for q${queueRowId}`);
}

function planTransaction({ db, row, lifecycle, queueRowId, canonicalRef, runCommit, canonicalTip, allowReviewRetarget = false }) {
  ensureIntegrationTransactionSchema(db);
  const existing = transactionForRow(db, queueRowId);
  if (existing) {
    if (existing.completed_at != null || (allowReviewRetarget && existing.canonical_ref !== canonicalRef
        && !transactionIdentityMismatch(existing, row, lifecycle, runCommit))) {
      const at = nowIso();
      db.prepare(`UPDATE run_integration_transactions
        SET canonical_ref = ?, run_branch = ?, run_commit_hash = ?, observed_canonical_tip = ?,
            integrated_commit_hash = NULL, integration_method = NULL, state = 'planned',
            mutex_state = 'planned', state_authority = 'mutex',
            conflict_files = NULL, ignored_paths = NULL, verification_evidence = NULL,
            publication_evidence = NULL, stderr = NULL, push_error = NULL,
            updated_at = ?, completed_at = NULL, recovery_settled_at = NULL,
            worker_pid = ?, worker_process_started_at = ?,
            attempt_number = COALESCE(attempt_number, 1) + 1
        WHERE queue_row_id = ?`)
        .run(canonicalRef, lifecycle.ownership.runBranch, runCommit, canonicalTip,
          at, process.pid, processStartIdentity(), Number(queueRowId));
      return transactionForRow(db, queueRowId);
    }
    if (transactionIdentityMismatch(existing, row, lifecycle, runCommit)) {
      throw new Error(`persisted integration identity mismatch for q${queueRowId}`);
    }
    db.prepare(`UPDATE run_integration_transactions
      SET worker_pid = ?, worker_process_started_at = ?, updated_at = ?
      WHERE queue_row_id = ? AND completed_at IS NULL`)
      .run(process.pid, processStartIdentity(), nowIso(), Number(queueRowId));
    return transactionForRow(db, queueRowId);
  }
  const at = nowIso();
  db.prepare(`INSERT INTO run_integration_transactions
    (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip, state, mutex_state, state_authority,
     created_at, updated_at, worker_pid, worker_process_started_at, attempt_number)
    VALUES (?, ?, ?, ?, ?, ?, 'planned', 'planned', 'mutex', ?, ?, ?, ?, 1)`)
    .run(Number(queueRowId), row.project, canonicalRef, lifecycle.ownership.runBranch, runCommit, canonicalTip,
      at, at, process.pid, processStartIdentity());
  db.prepare('UPDATE prompts SET run_commit_hash = COALESCE(run_commit_hash, ?) WHERE id = ?')
    .run(runCommit, Number(queueRowId));
  return transactionForRow(db, queueRowId);
}

function integrationLocationRoot(projectRoot) {
  const legacy = join(resolve(projectRoot), RUN_WORKTREE_DIRNAME);
  return existsSync(join(legacy, INTEGRATION_WORKTREE_NAME)) || existsSync(join(legacy, INTEGRATION_LOCK_NAME))
    ? legacy : managedWorktreeRoot(projectRoot);
}

export function integrationWorktreePathFor(projectRoot) {
  return join(integrationLocationRoot(projectRoot), INTEGRATION_WORKTREE_NAME);
}

export function integrationLockPathFor(projectRoot) {
  return join(integrationLocationRoot(projectRoot), INTEGRATION_LOCK_NAME);
}

const TERMINAL_INTEGRATION_QUEUE_STATUSES = new Set([
  'completed', 'complete', 'failed', 'partial', 'evidence_incomplete',
  'evidence_conflict', 'cancelled', 'launch_failed', 'superseded',
  'complete_unknown', 'cleared_error', 'stalled',
]);

/**
 * Close abandoned integration attempts before deterministic ordering runs.
 * A worker is live only when its PID and recorded start identity both verify;
 * PID existence alone is never authority. The UPDATE is fenced by the observed
 * updated_at so a worker that advanced between inspection and settlement wins.
 */
export async function janitorIntegrationTransactions({
  db,
  now = Date.now(),
  staleAfterMs = DEFAULT_STALE_INTEGRATION_MS,
  verifyOwner = verifyProcessIdentity,
  log = () => {},
} = {}) {
  ensureIntegrationTransactionSchema(db);
  const rows = readStoredRunIntegrationRows(db, 'janitor-candidates');
  const closed = [];
  const live = [];
  const retained = [];
  for (const row of rows) {
    let identity = PROCESS_IDENTITY_RESULTS.UNKNOWN;
    if (Number.isSafeInteger(Number(row.worker_pid)) && Number(row.worker_pid) > 0
        && row.worker_process_started_at) {
      identity = await verifyOwner({
        pid: Number(row.worker_pid),
        expectedStartedAt: row.worker_process_started_at,
      });
    }
    if (identity === PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS) {
      live.push(Number(row.queue_row_id));
      continue;
    }
    // A persisted integration candidate is diagnostic evidence that must be
    // reconciled against Git before retirement. Its logged outcome is never the
    // authority for closing it, so retain conservatively here.
    if (row.integrated_commit_hash) {
      retained.push(Number(row.queue_row_id));
      continue;
    }
    const terminalQueueRow = !row.queue_status
      || TERMINAL_INTEGRATION_QUEUE_STATUSES.has(String(row.queue_status).toLowerCase());
    const updatedMs = Date.parse(row.updated_at || row.created_at || 0);
    const stale = !Number.isFinite(updatedMs) || now - updatedMs > staleAfterMs;
    if (!terminalQueueRow && !stale) {
      retained.push(Number(row.queue_row_id));
      continue;
    }
    const reason = terminalQueueRow
      ? `Settlement janitor closed abandoned integration transaction: queue row is terminal (${row.queue_status || 'missing'}), and no exact live integration worker identity exists.`
      : `Settlement janitor closed abandoned integration transaction: mutex '${row.mutex_state || row.state || 'none'}' did not advance within ${Math.round(staleAfterMs / 60_000)} minutes, and no exact live integration worker identity exists.`;
    const completedAt = new Date(now).toISOString();
    const outcomeLog = appendStoredOutcomeLog(row.outcome_log, 'failed', {
      observedAt: completedAt,
      source: 'settlement_janitor',
      error: reason,
    });
    const changed = db.prepare(`UPDATE run_integration_transactions
      SET state = 'failed', mutex_state = NULL, state_authority = 'log', outcome_log = ?,
          completed_at = ?, updated_at = ?, stderr = ?,
          worker_pid = NULL, worker_process_started_at = NULL
      WHERE id = ? AND completed_at IS NULL AND mutex_state = ? AND updated_at = ?`)
      .run(outcomeLog, completedAt, completedAt, reason, row.id, row.mutex_state, row.updated_at);
    if (Number(changed.changes || 0) === 1) {
      closed.push(Number(row.queue_row_id));
      log(`[settlement-janitor] closed abandoned integration transaction for q${row.queue_row_id}: ${reason}`);
    } else {
      retained.push(Number(row.queue_row_id));
    }
  }
  return { closed, live, retained };
}

// ── project integration mutex (one merge at a time, cross-process safe) ──────

export async function acquireIntegrationMutex(projectRoot, { timeoutMs = 120_000, pollMs = 50, queueRowId = null } = {}) {
  const lockPath = integrationLockPathFor(projectRoot);
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const fd = openSync(lockPath, 'wx');
      writeFileSync(fd, `${JSON.stringify({ pid: process.pid, processStartedAt: processStartIdentity(), queueRowId, createdAt: new Date().toISOString() })}\n`);
      return () => {
        try { closeSync(fd); } catch { /* ignore */ }
        try { rmSync(lockPath, { force: true }); } catch { /* ignore */ }
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const owner = JSON.parse(readFileSync(lockPath, 'utf8'));
        const ownerIdentity = await verifyProcessIdentity({
          pid: owner.pid,
          expectedStartedAt: owner.processStartedAt,
        });
        if (ownerIdentity === PROCESS_IDENTITY_RESULTS.DEAD || ownerIdentity === PROCESS_IDENTITY_RESULTS.PID_REUSED) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        // Malformed/concurrently-created lock is not proof of staleness — retry
        // until the bounded deadline.
      }
      await new Promise(r => setTimeout(r, pollMs));
    }
  }
  throw new Error('Timed out waiting for the serialized worktree-integration mutex');
}

function isNonAdvancingIntegrationQueueStatus(status) {
  const normalized = String(status || '').trim().toLowerCase();
  if (!normalized) return true;
  return TERMINALISH_SETTLEMENT_STATUSES.has(normalized);
}

export function listGenuinelyInFlightIntegrationTransactions(db, project, { log = () => {} } = {}) {
  const candidates = readStoredRunIntegrationRows(db, 'ordered-in-flight', { project });
  return candidates.filter(row => {
    if (!isNonAdvancingIntegrationQueueStatus(row.queue_status)) return true;
    log(`[integration-order] skipping q${row.queue_row_id}: row is ${row.queue_status || 'missing'}`);
    return false;
  });
}

function deterministicIntegrationTimeout(db, project, queueRowId, log) {
  const head = listGenuinelyInFlightIntegrationTransactions(db, project, { log })[0];
  if (head) {
    return new Error(`Timed out waiting for deterministic integration order: blocked behind q${head.queue_row_id} (${head.queue_status || 'unknown'})`);
  }
  return new Error(`Timed out waiting for deterministic integration order for q${queueRowId}`);
}

async function acquireOrderedIntegrationMutex({ db, projectRoot, queueRowId, project, timeoutMs = 120_000, pollMs = 50, log = () => {} }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(100, deadline - Date.now());
    let release;
    try {
      release = await acquireIntegrationMutex(projectRoot, { timeoutMs: remaining, pollMs, queueRowId });
    } catch (error) {
      if (/Timed out waiting for the serialized worktree-integration mutex/.test(String(error?.message || error))) {
        throw deterministicIntegrationTimeout(db, project, queueRowId, log);
      }
      throw error;
    }
    const first = listGenuinelyInFlightIntegrationTransactions(db, project, { log })[0];
    if (!first || Number(first.queue_row_id) === Number(queueRowId)) return release;
    release();
    await new Promise(resolveWait => setTimeout(resolveWait, pollMs));
  }
  throw deterministicIntegrationTimeout(db, project, queueRowId, log);
}

// ── integration worktree (detached-HEAD, machine-owned) ──────────────────────

/**
 * Create or refresh the detached-HEAD integration worktree at the given tip.
 * The tree is machine-owned: a refresh is a full hygiene pass (detach to tip,
 * hard reset, clean) — nothing human lives here.
 */
/**
 * #7185 - production callers get the worker-backed Git executor; an injected
 * runGit (tests, callers carrying their own env or accounting) keeps its exact
 * semantics. `await` on a synchronous result is a no-op, so both work.
 */
export function asyncGitFor(runGit) {
  return runGit === defaultRunGit || runGit == null ? defaultRunGitAsync : runGit;
}

/**
 * #7185 - this is now async. Its `reset --hard` and `checkout --detach` are the
 * two blocks the 2026-09-05 reconciliation measured at ~33s and ~16s on the
 * server thread: it is reached from integrateRunCommitTransaction, which every
 * queued run's exit path awaits. The Git work is unchanged; it runs in the Git
 * executor worker instead of blocking the event loop.
 */
export async function ensureIntegrationWorktree({ projectRoot, tipCommit, runGit = defaultRunGitAsync }) {
  const worktreePath = integrationWorktreePathFor(projectRoot);
  const listed = await runGit(projectRoot, ['worktree', 'list', '--porcelain'], {
    timeout: 30_000,
    retainFullOutput: true,
  });
  const normalized = comparablePhysicalPath(worktreePath).replace(/\\/g, '/').toLowerCase();
  let registered = listed.ok && listed.stdout.split(/\r?\n/).some(line =>
    line.startsWith('worktree ')
      && comparablePhysicalPath(line.slice('worktree '.length)).replace(/\\/g, '/').toLowerCase() === normalized);
  if (registered && !existsSync(worktreePath)) {
    const prune = await runGit(projectRoot, ['worktree', 'prune', '--expire=now'], { timeout: 10_000 });
    if (!prune.ok) throw gitError('missing integration worktree registration prune failed', prune);
    registered = false;
  }
  if (!registered) {
    if (existsSync(worktreePath)) {
      // Directory exists but git does not know it (stale from a crash) — a
      // registered-authority mismatch. Remove the stale dir via git tooling.
      await runGit(projectRoot, ['worktree', 'prune'], { timeout: 10_000 });
      // A crash-stale integration worktree is a full checkout; delete it off
      // the server thread through the same guarded helper as pool rebuilds.
      await removeRunOrPoolTreeAsync(
        worktreePath,
        projectRoot,
        { recursive: true, force: true },
        'integration-stale-worktree-cleanup',
      );
    }
    mkdirSync(dirname(worktreePath), { recursive: true });
    assertExternalWorktreeCreation(projectRoot, worktreePath);
    const add = await runGit(projectRoot, ['worktree', 'add', '--detach', worktreePath, tipCommit], { timeout: 120_000 });
    if (!add.ok) throw gitError('integration worktree add failed', add);
  } else {
    const abortMerge = await runGit(worktreePath, ['merge', '--abort'], { timeout: 30_000 });
    void abortMerge; // best-effort: clears a wedged half-merge from a crash
    // The integration worktree is machine-owned. A server/process interruption
    // can leave the completion projection staged after the strict hygiene probe
    // has deliberately classified those generated files as ignored. Clean the
    // machine projection before checkout so reconstructible completion-log
    // debris cannot block every later integration. Non-generated dirty paths
    // are rejected by inspectIntegrationWorktree before this function is called.
    const restoreProjection = await runGit(worktreePath, ['reset', '--hard', 'HEAD'], { timeout: 60_000 });
    if (!restoreProjection.ok) throw gitError('integration worktree projection cleanup failed', restoreProjection);
    const cleanProjection = await runGit(worktreePath, ['clean', '-fdx'], { timeout: 60_000 });
    if (!cleanProjection.ok) throw gitError('integration worktree projection clean failed', cleanProjection);
    const detach = await runGit(worktreePath, ['checkout', '--detach', tipCommit], { timeout: 60_000 });
    if (!detach.ok) throw gitError('integration worktree detach failed', detach);
    const reset = await runGit(worktreePath, ['reset', '--hard', tipCommit], { timeout: 60_000 });
    if (!reset.ok) throw gitError('integration worktree reset failed', reset);
    await runGit(worktreePath, ['clean', '-fdx'], { timeout: 60_000 });
  }
  const head = await runGit(worktreePath, ['rev-parse', '--verify', 'HEAD'], { timeout: 10_000 });
  if (!head.ok || head.stdout.toLowerCase() !== String(tipCommit).toLowerCase()) {
    throw new Error(`integration worktree did not land on tip ${tipCommit}`);
  }
  return worktreePath;
}

// ── verification ─────────────────────────────────────────────────────────────

// Semantic equivalence check for ADAPTED cherry-picks (q10804). When canonical
// moves between the run fork and integration, the pick applies cleanly but its
// diff text differs from the original — surrounding context lines moved with
// the canonical advance — so stable patch-ids no longer match even though the
// candidate carries exactly the run's change.
//
// The ground truth used here: reverse-applying the residual run patch onto the
// merge commit's tree must reproduce the locked canonical tip exactly, outside
// ignored paths and exact run after-states already satisfied by canonical.
// Mechanical adaptation passes (the reverse apply is 3-way, so shifted context
// re-anchors); any change in what the residual patch DOES fails, because the
// resulting trees differ. Runs entirely against a temporary index file: neither
// the project's real index nor its working tree is touched.
// #7191 - asynchronous. The temporary-index reverse apply is the single most
// expensive read on the verification path, so it runs through the worker
// boundary too; GIT_INDEX_FILE travels with the request, so the scratch index
// is still the only index this touches.
async function candidateCarriesRunPatchSemantically({
  runGit, projectRoot, runPatchStdout, mergeCommit, canonicalTip, exclusions = [],
}) {
  const indexFile = join(tmpdir(), `orbit-candidate-verify-${randomUUID()}.index`);
  const indexEnv = { GIT_INDEX_FILE: indexFile };
  try {
    if (!runPatchStdout) return false;
    if (!(await runGit(projectRoot, ['read-tree', mergeCommit], { timeout: 60_000, env: indexEnv })).ok) return false;
    const unapply = await runGit(projectRoot, ['apply', '--cached', '--reverse', '--3way'], {
      timeout: 120_000, input: runPatchStdout, env: indexEnv,
    });
    if (!unapply.ok) return false;
    const residual = await runGit(projectRoot, ['diff', '--cached', '--name-only', canonicalTip, '--', '.', ...exclusions], {
      timeout: 30_000, env: indexEnv,
    });
    if (!residual.ok) return false;
    return residual.stdout.trim() === '';
  } finally {
    try { rmSync(indexFile, { force: true }); } catch { /* best effort */ }
  }
}

async function changedPathSet({ runGit, projectRoot, fromCommit, toCommit }) {
  const changed = await runGit(projectRoot, [
    'diff', '--no-renames', '--name-only', '-z', fromCommit, toCommit, '--', '.',
  ], {
    timeout: 30_000,
    trimOutput: false,
    retainFullOutput: true,
  });
  if (!changed.ok || changed.stdoutTruncated) return null;
  return new Set(changed.stdout.split('\0').filter(Boolean).map(_normalizeRepoPath));
}

// A run path needs no candidate delta when canonical already has the run's
// exact after-state. The second comparison is load-bearing: the candidate must
// also leave that canonical state untouched, otherwise excluding the path would
// hide a regression. All three reads are bulk tree comparisons, avoiding one
// Git subprocess per changed path.
async function canonicalSatisfiedRunPaths({
  runGit, projectRoot, runParent, runHead, canonicalTip, mergeCommit,
}) {
  const runChanged = await changedPathSet({
    runGit, projectRoot, fromCommit: runParent, toCommit: runHead,
  });
  const differsFromRunAfterState = await changedPathSet({
    runGit, projectRoot, fromCommit: runHead, toCommit: canonicalTip,
  });
  const candidateChanged = await changedPathSet({
    runGit, projectRoot, fromCommit: canonicalTip, toCommit: mergeCommit,
  });
  if (!runChanged || !differsFromRunAfterState || !candidateChanged) return [];
  return [...runChanged]
    .filter(path => !differsFromRunAfterState.has(path) && !candidateChanged.has(path))
    .sort();
}

async function runVerificationCommand(command, args, { cwd, timeout }) {
  const authority = releaseCommandAuthority(cwd);
  const invocation = command === 'npm' ? resolveNpmInvocation(authority) : null;
  const spec = createReleaseExecSpec({
    authority, executable: invocation?.executable || command, args: [...(invocation?.prefixArgs || []), ...args],
    timeoutMilliseconds: timeout, label: 'Integration flow test',
  });
  const result = await runDirectCommand({ spec, authority, requestKey: randomUUID(), site: 'worktree-integration' });
  return { status: result.exitCode, error: result.error || (
    ['completed', 'nonzero_exit'].includes(result.outcome) ? null : new Error(result.outcome)
  ) };
}

/**
 * #7191 - asynchronous. Every read below is a repository query issued while the
 * integration mutex is held; the checks, their order and their verdicts are
 * unchanged, they simply no longer block the event loop.
 */
export async function verifyIntegrationCandidate({
  projectRoot, integrationWorktree, baselineCommit, runHead, mergeCommit, canonicalTip,
  promptNumber = null, requirePromptTag = false, verifyCommand = null, spawnVerify = runVerificationCommand,
  integrationMethod = null, ignoredPaths = [], attributedRunParent = null, repositoryAuthority = null,
  runGit = defaultRunGitAsync,
}) {
  const problems = [];
  let canonicalSatisfiedPaths = [];
  const descendsFromCanonical = await runGit(projectRoot, ['merge-base', '--is-ancestor', canonicalTip, mergeCommit], { timeout: 15_000 });
  if (!descendsFromCanonical.ok) problems.push('integration candidate does not descend from the locked canonical tip');
  if (integrationMethod === 'fast_forward') {
    if (String(runHead).toLowerCase() !== String(mergeCommit).toLowerCase()) {
      problems.push('fast-forward candidate does not preserve the attributed run commit identity');
    }
  } else if (integrationMethod === 'cherry_pick' || integrationMethod === 'cherry_pick_mainline') {
    const runParent = attributedRunParent
      ? { ok: true, stdout: String(attributedRunParent).trim().toLowerCase() }
      : await runGit(projectRoot, ['rev-parse', '--verify', `${runHead}^1`], { timeout: 15_000 });
    if (!runParent.ok || !runParent.stdout) {
      problems.push('attributed run commit has no readable first parent');
    } else {
      canonicalSatisfiedPaths = await canonicalSatisfiedRunPaths({
        runGit, projectRoot, runParent: runParent.stdout, runHead, canonicalTip, mergeCommit,
      });
      const exclusions = [
        ...ignoredPaths.map(path => `:(exclude)${_normalizeRepoPath(path)}`),
        ...canonicalSatisfiedPaths.map(path => `:(top,literal,exclude)${path}`),
      ];
      // retainFullOutput: these patches are DATA to be hashed, not log text.
      // Without it the shared 64KB clamp truncates both and appends a marker
      // carrying each patch's original length, so two identical changes hash
      // differently and a correct candidate is rejected (#6565, measured:
      // 68657 vs 68664 characters, both clamped to 65536).
      const patchReadOptions = { timeout: 120_000, trimOutput: false, retainFullOutput: true };
      const runPatch = await runGit(projectRoot, [
        'diff', '--binary', '--full-index', runParent.stdout, runHead, '--', '.', ...exclusions,
      ], patchReadOptions);
      const candidatePatch = await runGit(projectRoot, [
        'diff', '--binary', '--full-index', canonicalTip, mergeCommit, '--', '.', ...exclusions,
      ], patchReadOptions);
      const runPatchId = runPatch.ok
        ? (await runGit(projectRoot, ['patch-id', '--stable'], { timeout: 30_000, input: runPatch.stdout })).stdout.split(/\s+/)[0]
        : '';
      const candidatePatchId = candidatePatch.ok
        ? (await runGit(projectRoot, ['patch-id', '--stable'], { timeout: 30_000, input: candidatePatch.stdout })).stdout.split(/\s+/)[0]
        : '';
      const residualRunPatchEmpty = runPatch.ok && runPatch.stdout.trim() === '';
      const residualCandidatePatchEmpty = candidatePatch.ok && candidatePatch.stdout.trim() === '';
      // A truncated patch cannot be compared at all. Saying "does not preserve
      // the run patch" on evidence that was never read in full is the lie this
      // whole failure was made of, so it is reported as an inability to verify.
      if (runPatch.stdoutTruncated || candidatePatch.stdoutTruncated) {
        problems.push('integration candidate could not be verified: the patch read was truncated before comparison');
      } else if (residualRunPatchEmpty !== residualCandidatePatchEmpty) {
        // An empty candidate cannot carry a non-empty residual run patch. Do
        // not hand this shape to the 3-way reverse-apply fallback: git apply can
        // treat a patch already at its parent state as a no-op, which would
        // otherwise bless a candidate reset to canonical (#6454 hostile gate).
        problems.push('integration candidate does not preserve the attributed run patch');
      } else if (!residualRunPatchEmpty && (!runPatchId || runPatchId !== candidatePatchId)) {
        // Patch identity is the cheap proof; this is the expensive one. An
        // adapted pick (canonical moved during the run) is textually different
        // from the run patch while carrying exactly the same change — refusing
        // it strands a correct candidate (measured: q10804). Semantic
        // equivalence is the arbiter: reverse the residual run patch off the
        // candidate tree and require the locked canonical tip back.
        const semanticallyEquivalent = await candidateCarriesRunPatchSemantically({
          runGit, projectRoot,
          runPatchStdout: runPatch.ok ? runPatch.stdout : '',
          mergeCommit, canonicalTip, exclusions,
        });
        if (!semanticallyEquivalent) {
          problems.push('integration candidate does not preserve the attributed run patch');
        }
      }
    }
  } else {
    const contains = await runGit(projectRoot, ['merge-base', '--is-ancestor', runHead, mergeCommit], { timeout: 15_000 });
    if (!contains.ok) problems.push('merge commit does not contain the implementation commit');
  }
  const changed = await runGit(projectRoot, ['diff', '--name-only', `${canonicalTip}..${mergeCommit}`], {
    timeout: 30_000,
    retainFullOutput: true,
  });
  const changedPaths = changed.ok ? changed.stdout.split(/\r?\n/).filter(Boolean) : [];
  let promptTagPresent = null;
  if (promptNumber != null) {
    const subjects = await runGit(projectRoot, ['log', '--format=%s%n%b', `${baselineCommit}..${runHead}`], {
      timeout: 30_000,
      retainFullOutput: true,
    });
    promptTagPresent = subjects.ok && new RegExp(`#${Number(promptNumber)}(?!\\d)`).test(subjects.stdout);
    if (requirePromptTag && !promptTagPresent) problems.push(`prompt tag #${promptNumber} missing from run commits`);
  }
  let verifyRun = null;
  if (verifyCommand?.command) {
    const { command, args = [], timeoutMs } = verifyCommand;
    let result;
    try {
      result = await spawnVerify(command, args, {
        cwd: projectPathInWorktree(integrationWorktree, repositoryAuthority), encoding: 'utf8', timeout: timeoutMs || 300_000,
        windowsHide: process.platform === 'win32', shell: false, maxBuffer: 64 * 1024 * 1024,
      });
    } catch (error) {
      result = { error };
    }
    verifyRun = { command, args, status: result.status ?? -1 };
    if (result.error || result.status !== 0) {
      if (result.error) verifyRun.error = result.error.message;
      problems.push(`configured verification failed (${command}): ${verifyRun.error || `exit ${verifyRun.status}`}`);
    }
  }
  return {
    ok: problems.length === 0,
    problems,
    changedPaths,
    canonicalSatisfiedPaths,
    attributedRunParent: attributedRunParent || null,
    promptTagPresent,
    verifyRun,
  };
}

function recordCandidateVerification(db, queueRowId, verification, candidate) {
  if (verification.verifyRun) {
    mergeRowMetadata(db, queueRowId, { worktreeIntegrationVerification: { ...verification.verifyRun, candidate } });
  }
  if (verification.ok) return null;
  setTransactionState(db, queueRowId, 'failed', {
    verification_evidence: JSON.stringify(verification),
    stderr: verification.problems.join('; '),
  });
  return { state: 'verification-failed', verification };
}

async function observeIntegrationPoint(observer, point, evidence) {
  if (typeof observer !== 'function') return;
  if (!INTEGRATION_TRACE_POINTS.includes(point)) throw new Error(`unknown integration trace point ${point}`);
  await observer(point, Object.freeze({ point, ...evidence }));
}

// ── metadata persistence ─────────────────────────────────────────────────────

// Row metadata is evidence, not a data store. A dirty worktree can carry
// thousands of paths, and every one of them used to be persisted here verbatim —
// a 4k-file project produced ~1 MB rows, and the server then re-parsed those rows
// on every queue/projection read, minting a fresh copy per read that the
// non-evicting caches held forever. Six such rows were enough to OOM a 4 GB heap.
// Bound the value on the way in: a truncated sample plus a true count carries the
// same diagnostic signal at a fraction of the size. Normal rows (~4 KB) are
// untouched by these limits.
const ROW_METADATA_MAX_ARRAY_ENTRIES = 100;
const ROW_METADATA_MAX_STRING_CHARS = 4096;
const ROW_METADATA_MAX_BYTES = 256 * 1024;

function boundRowMetadataValue(value, dropped) {
  if (typeof value === 'string') {
    if (value.length <= ROW_METADATA_MAX_STRING_CHARS) return value;
    dropped.strings += 1;
    return `${value.slice(0, ROW_METADATA_MAX_STRING_CHARS)}…[truncated ${value.length} chars]`;
  }
  if (Array.isArray(value)) {
    const bounded = value.slice(0, ROW_METADATA_MAX_ARRAY_ENTRIES).map(entry => boundRowMetadataValue(entry, dropped));
    if (value.length > ROW_METADATA_MAX_ARRAY_ENTRIES) {
      dropped.arrays += 1;
      bounded.push(`…[truncated ${value.length - ROW_METADATA_MAX_ARRAY_ENTRIES} more of ${value.length}]`);
    }
    return bounded;
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value)) out[key] = boundRowMetadataValue(entry, dropped);
    return out;
  }
  return value;
}

function serializeRowMetadata(metadata, queueRowId) {
  const direct = JSON.stringify(metadata);
  if (direct && direct.length <= ROW_METADATA_MAX_BYTES) return direct;
  const dropped = { strings: 0, arrays: 0 };
  const bounded = boundRowMetadataValue(metadata, dropped);
  if (dropped.strings || dropped.arrays) {
    bounded.__metadataBounded = {
      boundedAt: new Date().toISOString(),
      originalBytes: direct ? direct.length : null,
      truncatedStrings: dropped.strings,
      truncatedArrays: dropped.arrays,
    };
  }
  return JSON.stringify(bounded);
}

function mergeRowMetadata(db, queueRowId, patch) {
  const row = db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(Number(queueRowId));
  let metadata = {};
  try { metadata = row?.metadata ? JSON.parse(row.metadata) || {} : {}; } catch { metadata = {}; }
  Object.assign(metadata, patch);
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(serializeRowMetadata(metadata, queueRowId), Number(queueRowId));
  return metadata;
}

function persistPublicationConcern(db, queueRowId, publication) {
  const message = publication?.operatorMessage;
  if (!message || message.suppressed) return false;
  const row = db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(Number(queueRowId));
  let metadata = {};
  try { metadata = row?.metadata ? JSON.parse(row.metadata) || {} : {}; } catch { metadata = {}; }
  metadata.operatorMessages = {
    ...(metadata.operatorMessages && typeof metadata.operatorMessages === 'object' ? metadata.operatorMessages : {}),
    [message.kind]: {
      kind: message.kind,
      whatHappened: message.whatHappened,
      evidenceSummary: message.evidenceSummary,
      actionRequired: message.actionRequired,
      action: message.action || null,
      severity: message.severity,
      evidence: message.evidence || {},
      observedAt: new Date().toISOString(),
    },
  };
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(serializeRowMetadata(metadata, queueRowId), Number(queueRowId));
  return true;
}


// ── the integration transaction ──────────────────────────────────────────────

async function changedPathsForCommit(projectRoot, base, commit, runGit) {
  const changed = await runGit(projectRoot, ['diff', '--no-renames', '--name-only', base, commit], {
    timeout: 30_000,
    retainFullOutput: true,
  });
  return changed.ok ? [...new Set(changed.stdout.split(/\r?\n/).filter(Boolean))] : [];
}

async function inspectCommitParents(projectRoot, commit, runGit) {
  const result = await runGit(projectRoot, ['rev-list', '--parents', '-n', '1', commit], {
    timeout: 15_000,
    retainFullOutput: true,
  });
  if (!result.ok) return { ok: false, error: `cannot read parents for attributed run commit ${commit}` };
  const tokens = result.stdout.trim().split(/\s+/).filter(Boolean).map(value => value.toLowerCase());
  if (tokens.length < 2) return { ok: false, error: `attributed run commit ${commit} has no readable parent` };
  return { ok: true, parents: tokens.slice(1) };
}

// A run branch normally merges newer canonical work INTO itself, making the
// run lineage parent 1 and the canonical update parent 2. Applying the merge
// without a mainline is invalid; using parent 1 can reapply or regress upstream
// work that canonical already owns. Prefer the unique non-first parent already
// contained by the locked canonical tip. If no merged parent is canonical, the
// first parent is safe only when canonical contains it. Octopus ambiguity fails
// closed instead of guessing which history belongs to the prompt.
async function resolveRunMergeMainline({ projectRoot, runCommit, canonicalTip, parents, runGit }) {
  if (!Array.isArray(parents) || parents.length <= 1) {
    return { ok: true, parent: parents?.[0] || null, parentIndex: 1, merge: false };
  }
  // Sequential on purpose: the containment probes are asked in parent order and
  // the first-parent fallback below depends on that order being preserved.
  const canonicalParents = [];
  for (const [index, parent] of parents.entries()) {
    const contained = await runGit(projectRoot, ['merge-base', '--is-ancestor', parent, canonicalTip], { timeout: 15_000 });
    canonicalParents.push({ parent, parentIndex: index + 1, contained: contained.ok });
  }
  const mergedCanonicalParents = canonicalParents.slice(1).filter(candidate => candidate.contained);
  if (mergedCanonicalParents.length === 1) {
    return { ok: true, ...mergedCanonicalParents[0], merge: true };
  }
  if (mergedCanonicalParents.length === 0 && canonicalParents[0].contained) {
    return { ok: true, ...canonicalParents[0], merge: true };
  }
  const readable = canonicalParents.filter(candidate => candidate.contained).map(candidate => candidate.parentIndex);
  return {
    ok: false,
    error: mergedCanonicalParents.length > 1
      ? `attributed merge commit ${runCommit} has ambiguous canonical mainline parents (${readable.join(', ')})`
      : `attributed merge commit ${runCommit} has no parent contained by locked canonical tip ${canonicalTip}`,
  };
}

// Compare two paths by physical identity. `git worktree list` reports the
// resolved path; anything Orbit stored at provision time is the logical one.
// realpathSync throws on a path that no longer exists, which is a legitimate
// state during cleanup, so fall back to the logical form rather than crashing.
function samePhysicalPath(left, right) {
  const a = comparablePhysicalPath(left);
  const b = comparablePhysicalPath(right);
  return a !== '' && a === b;
}

async function branchWorktrees(projectRoot, branch, runGit) {
  const listed = await runGit(projectRoot, ['worktree', 'list', '--porcelain'], {
    timeout: 30_000,
    retainFullOutput: true,
  });
  if (!listed.ok || listed.stdoutTruncated) return null;
  const records = [];
  let current = null;
  for (const line of listed.stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current) records.push(current);
      current = { path: line.slice(9), branch: null };
    } else if (current && line.startsWith('branch ')) current.branch = line.slice(7).replace(/^refs\/heads\//, '');
  }
  if (current) records.push(current);
  return records.filter(record => record.branch === branch);
}

const ORBIT_MANAGED_RULE_FILES = new Set(managedProjectRuleFiles());

export function isReservedWorkspaceBranch(worktreeConfig, branch) {
  return isConfiguredWorkspaceBranch(worktreeConfig, branch);
}

export async function cleanupIntegratedRunBranch({
  db, projectRoot, queueRowId, worktreeConfig = null,
  runGit = defaultRunGitAsync, verifyOwner = verifyProcessIdentity, ownerIsLive = null,
} = {}) {
  const tx = transactionForRow(db, queueRowId);
  const lifecycle = getRunLifecycle(db, queueRowId);
  if (!tx || !lifecycle?.ownership) return { ok: false, reason: 'missing-transaction-or-ownership' };
  if (isReservedWorkspaceBranch(worktreeConfig, tx.run_branch)) {
    return { ok: false, reason: 'reserved-workspace-branch', deferred: true, branchPreserved: true };
  }
  const row = db.prepare(`SELECT integrated_commit_hash, integration_push_state, push_confirmed_at
    FROM prompts WHERE id = ?`).get(Number(queueRowId));
  if (!row?.integrated_commit_hash || row.integrated_commit_hash.toLowerCase() !== String(tx.integrated_commit_hash || '').toLowerCase()) {
    return { ok: false, reason: 'integrated-hash-not-recorded' };
  }
  const publicationSatisfied = row.integration_push_state === 'not-required'
    || (row.integration_push_state === 'pushed' && Boolean(row.push_confirmed_at));
  if (!publicationSatisfied) {
    return { ok: false, reason: 'push-not-confirmed', deferred: true, branchPreserved: true };
  }
  const lifecycleAlreadyCleaned = lifecycle.state === RUN_LIFECYCLE_STATES.CLEANED;
  if (lifecycleAlreadyCleaned) {
    const preservedRef = await runGit(projectRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${tx.run_branch}`], { timeout: 10_000 });
    if (!preservedRef.ok) {
      // A cleaned dependency slot may already belong to a newer run. Its path
      // and registry entry are therefore expected to exist; observing those
      // physical signals against the old row would misclassify healthy reuse
      // as incomplete cleanup and could make a later caller disturb the new
      // owner. The old row's deleted run ref plus CLEANED lifecycle is its
      // idempotent terminal proof.
      if (lifecycle.ownership.slotId) {
        return { ok: true, branchDeleted: true, state: tx.completed_at == null ? 'branch_cleaned' : 'complete', alreadyCleaned: true, reusedPoolSlotPreserved: true };
      }
      const observation = await observeRunWorktreeCleanup({
        projectRoot,
        worktreePath: lifecycle.ownership.worktreePath,
        runBranch: tx.run_branch,
        runGit,
      });
      recordRunWorktreeCleanupObservation(db, queueRowId, observation);
      if (observation.result !== 'clean') {
        transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, {
          cleanupError: `legacy cleaned lifecycle observed ${observation.result}: ${observation.disagreements.join(', ') || 'cleanup is not fully verified'}`,
          force: true,
        });
        return { ok: false, reason: `cleanup-observed-${observation.result}`, deferred: true, observation };
      }
      return { ok: true, branchDeleted: true, state: tx.completed_at == null ? 'branch_cleaned' : 'complete', alreadyCleaned: true, observation };
    }
  }
  const tip = await runGit(projectRoot, ['rev-parse', '--verify', `${tx.canonical_ref}^{commit}`], { timeout: 10_000 });
  if (!tip.ok) return { ok: false, reason: 'canonical-unreadable' };
  const contains = await runGit(projectRoot, ['merge-base', '--is-ancestor', row.integrated_commit_hash, tip.stdout], { timeout: 15_000 });
  if (!contains.ok) return { ok: false, reason: 'canonical-does-not-contain-integrated-hash' };
  const ownerIdentity = ownerIsLive
    ? (await ownerIsLive(lifecycle.owner_pid, lifecycle.owner_process_started_at)
      ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS
      : PROCESS_IDENTITY_RESULTS.DEAD)
    : await verifyOwner({
      pid: lifecycle.owner_pid,
      expectedStartedAt: lifecycle.owner_process_started_at,
      expectedRegistrationToken: lifecycle.ownership.runToken,
    });
  if (ownerIdentity !== PROCESS_IDENTITY_RESULTS.DEAD && ownerIdentity !== PROCESS_IDENTITY_RESULTS.PID_REUSED) {
    return { ok: false, reason: 'live-or-unknown-run-owner', deferred: true, processIdentity: ownerIdentity };
  }

  const checkedOut = await branchWorktrees(projectRoot, tx.run_branch, runGit);
  if (!checkedOut) return { ok: false, reason: 'worktree-authority-unreadable', deferred: true };
  for (const record of checkedOut) {
    // record.path comes from `git worktree list`, which always reports the
    // PHYSICAL path; ownership.worktreePath is the logical path we stored at
    // provision time. resolve() does not resolve symlinks, so on macOS these
    // never match (/var/... vs /private/var/...). The owner marker then survives,
    // `git status --porcelain` sees it as dirty, cleanup bails with
    // run-worktree-not-clean, and the run branch is never deleted.
    if (samePhysicalPath(record.path, lifecycle.ownership.worktreePath)) {
      try { await rm(join(record.path, RUN_OWNER_MARKER), { force: true }); } catch { /* deferred by status/remove checks below */ }
    }
    const status = await runGit(record.path, ['status', '--porcelain'], {
      timeout: 30_000,
      retainFullOutput: true,
    });
    const statusEntries = status.stdout.split(/\r?\n/).filter(Boolean);
    const dirtyEntries = statusEntries.filter(line => {
      const normalized = line.replace(/\\/g, '/');
      const entry = normalized.trimStart();
      const separator = entry.indexOf(' ');
      const path = (separator >= 0 ? entry.slice(separator + 1) : '').replace(/^"|"$/g, '');
      if (ORBIT_MANAGED_RULE_FILES.has(path)) return false;
      if (!lifecycle.ownership.slotId) return true;
      if (normalized.endsWith(` ${POOL_OWNER_MARKER}`)) return false;
      if (/^\?\? node_modules(?:\/|$)/.test(normalized)) return false;
      return true;
    });
    if (!status.ok || dirtyEntries.length) {
      return {
        ok: false,
        reason: 'run-worktree-not-clean',
        deferred: true,
        worktree: record.path,
        dirtyEntries,
      };
    }
    if (lifecycle.ownership.slotId) {
      // Generated rule files are launch-time artifacts. Once every unexpected
      // dirty entry has been rejected and the run commit is durably integrated,
      // force-detach so those managed files cannot hold a warm slot for the
      // ten-minute cleanup backstop.
      const detach = await runGit(record.path, ['checkout', '--detach', '--force', tip.stdout], { timeout: 60_000 });
      if (!detach.ok) return { ok: false, reason: 'pool-worktree-detach-failed', deferred: true, error: detach.stderr || detach.stdout };
    } else {
      const remove = await removeOwnedWorktree({
        projectRoot,
        worktreePath: record.path,
        // Launch-time rule files are regenerated state, not operator work.
        // Once the filter above proves they are the only dirty paths, force is
        // required so Git can remove an otherwise-dirty ordinary worktree.
        force: statusEntries.length > 0,
        ownership: {
          rowActive: false,
          rowState: lifecycle.state,
          ownerPid: lifecycle.owner_pid,
          ownerProcessStartedAt: lifecycle.owner_process_started_at,
          ownerRegistrationToken: lifecycle.ownership.runToken,
          projectRelativePath: lifecycle.ownership.projectRelativePath,
          // See worktree-removal-authority.js: names the exact path the disowned-
          // orphan reclaim is authorized to remove. record.path comes from
          // `git worktree list`, so a physical/logical mismatch simply fails the
          // provenance check and keeps today's refusal.
          worktreePath: lifecycle.ownership.worktreePath,
        },
        verifyOwner: () => ownerIdentity,
        runGit,
        timeout: 60_000,
      });
      if (!remove.ok) return { ok: false, reason: remove.reason || 'run-worktree-remove-failed', deferred: true, error: remove.error || remove.reason };
    }
  }
  const runTip = await runGit(projectRoot, ['rev-parse', '--verify', `refs/heads/${tx.run_branch}^{commit}`], { timeout: 10_000 });
  if (runTip.ok && runTip.stdout.toLowerCase() !== row.integrated_commit_hash.toLowerCase()) {
    // A cherry-pick creates a patch-equivalent commit, so git's normal `-d`
    // ancestry check cannot delete the original run ref. Once both identities
    // are durable and canonical contains the integrated hash, move the now-
    // unowned run ref to that contained commit with an expected-old CAS. This
    // makes the subsequent deletion a normal, non-forced branch deletion.
    const retire = await runGit(projectRoot, ['update-ref', `refs/heads/${tx.run_branch}`, row.integrated_commit_hash, runTip.stdout], { timeout: 30_000 });
    if (!retire.ok) return { ok: false, reason: 'run-branch-retire-cas-failed', deferred: true, error: retire.stderr || retire.stdout };
  }
  // `git branch -d` decides mergedness relative to HEAD. In the configured
  // workspace model HEAD is deliberately the operator's workspace branch,
  // which may be dirty-behind even though the canonical ref above already
  // proved containment. Delete only the now-unowned, normalized run ref with
  // an expected-old CAS so cleanup never consults or refreshes that workspace.
  const configuredWorkspaceModel = Boolean(String(worktreeConfig?.workspaceBranch || '').trim());
  const deletion = await (configuredWorkspaceModel
    ? (runTip.ok
      ? runGit(projectRoot, ['update-ref', '-d', `refs/heads/${tx.run_branch}`, row.integrated_commit_hash], { timeout: 30_000 })
      : { ok: true, status: 0, stdout: '', stderr: '' })
    : runGit(projectRoot, ['branch', '-d', tx.run_branch], { timeout: 30_000 }));
  if (!deletion.ok && !/not found/i.test(`${deletion.stderr} ${deletion.stdout}`)) {
    return { ok: false, reason: 'normal-branch-delete-failed', deferred: true, error: deletion.stderr || deletion.stdout };
  }
  if (lifecycle.ownership.slotId && !lifecycleAlreadyCleaned) {
    const returned = await returnDependencyPoolSlot({
      db,
      projectRoot,
      queueRowId,
      baselineCommit: lifecycle.ownership.baselineCommit,
      worktreeConfig,
      verifyOwner,
      ownerIsLive,
      runGit,
    });
    if (!returned.ok) {
      return {
        ok: false,
        reason: returned.reason || 'dependency-pool-return-failed',
        deferred: returned.cleanupPending === true,
        poolReturn: returned,
      };
    }
  } else {
    const observation = await observeRunWorktreeCleanup({
      projectRoot,
      worktreePath: lifecycle.ownership.worktreePath,
      runBranch: tx.run_branch,
      runGit,
    });
    recordRunWorktreeCleanupObservation(db, queueRowId, observation);
    if (observation.result === 'clean' && !lifecycleAlreadyCleaned) {
      transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANED, { force: true });
    } else {
      transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, {
        cleanupError: `integration cleanup observed ${observation.result}: ${observation.disagreements.join(', ') || 'cleanup is not fully verified'}`,
        force: true,
      });
      return { ok: false, reason: `cleanup-observed-${observation.result}`, deferred: true, observation };
    }
  }
  if (tx.completed_at == null) setTransactionState(db, queueRowId, 'branch_cleaned');
  db.prepare("UPDATE prompts SET integration_push_state = COALESCE(integration_push_state, 'integrated-awaiting-push') WHERE id = ?")
    .run(Number(queueRowId));
  return {
    ok: true,
    branchDeleted: true,
    state: tx.completed_at == null ? 'branch_cleaned' : 'complete',
  };
}

function integrationPushOutcome({
  pushed, error = null, pushRequired = true, result = null, publicationVerdict = null, candidateCommit = null,
} = {}) {
  const confirmation = publicationConfirmationFromEvidence({
    result, publicationVerdict, publicationRequired: pushRequired, candidateCommit,
  });
  if (result && typeof result === 'object') {
    return {
      ...result,
      confirmed: confirmation.confirmed,
      confirmationSource: confirmation.source,
      publicationVerdict: publicationVerdict || result.publicationVerdict || null,
    };
  }
  if (!pushRequired) {
    return {
      attempted: false,
      confirmed: true,
      category: 'publication-not-required',
      reason: 'Upstream publication is not required by project policy',
    };
  }
  if (pushed) {
    return {
      attempted: true,
      confirmed: confirmation.confirmed,
      confirmationSource: confirmation.source,
      category: confirmation.confirmed ? 'integration-publication-confirmed' : 'integration-publication-pending',
      reason: confirmation.confirmed
        ? 'The integrated commit was confirmed on the configured upstream'
        : 'The push command completed but authoritative upstream containment was not proven',
      publicationVerdict,
    };
  }
  return {
    attempted: null,
    confirmed: false,
    category: 'integration-publication-pending',
    reason: String(error || 'Publication did not produce a confirmed upstream outcome'),
  };
}

/**
 * Rewrite a terminal reason that records publication DOUBT once publication is
 * settled. A row whose reason still reads "Publication not confirmed" after the
 * commit is provably published is the stored copy outliving the fact.
 */
function rederivePublicationTerminalReason(db, queueRowId, { commit, ref, publicationRequired }) {
  try {
    const row = db.prepare('SELECT terminal_reason FROM prompts WHERE id = ?').get(Number(queueRowId));
    const rederived = publicationSettledTerminalReason(row?.terminal_reason, { commit, ref, publicationRequired });
    if (!rederived) return false;
    db.prepare('UPDATE prompts SET terminal_reason = ? WHERE id = ?')
      .run(JSON.stringify(rederived), Number(queueRowId));
    return true;
  } catch {
    // Publication truth is already recorded; a reason rewrite is never allowed
    // to fail the settlement it describes.
    return false;
  }
}

export function recordIntegrationPush({
  db, projectRoot, queueRowId, pushed, error = null, pushRequired = true, result = null,
  publicationVerdict = null,
  runGit = defaultRunGit,
} = {}) {
  const tx = transactionForRow(db, queueRowId);
  if (!tx) return { ok: false, reason: 'missing-transaction' };
  const method = String(tx.integration_method || '').trim().toLowerCase();
  if (method === 'explicit_none' || method === 'explicit-none') {
    return { ok: true, state: 'not-required', skipped: true, reason: 'explicit-none-no-change' };
  }
  let writerGate = authorizePublicationMutation({
    repositoryPath: projectRoot,
    writerSite: 'worktree-run-integration:recordIntegrationPush',
  });
  if (!writerGatePermitsMutation(writerGate)
      && writerGate?.result === WRITER_GATE_RESULTS.PROPOSAL_ONLY && writerGate?.repositoryIdentity) {
    // Authority-mode lanes refuse the legacy writer by design; the push-state
    // bookkeeping must still land or retry sweeps read a shipped row as
    // integrated-awaiting-push forever. Re-request as the authority writer.
    const runtime = publicationWriterGateRuntime();
    const lane = runtime?.store?.latestLane?.(writerGate.repositoryIdentity);
    if (lane?.mode === LANE_MODES.AUTHORITY) {
      const workspaceEligibility = deriveAuthorityWorkspaceEligibility({
        db: runtime.store.db,
        repositoryIdentity: writerGate.repositoryIdentity,
        workspaceGeneration: lane.workspaceGeneration,
      });
      writerGate = authorizePublicationMutation({
        repositoryPath: projectRoot,
        writerSite: 'worktree-run-integration:recordIntegrationPush',
        requestedWriter: 'authority',
        authorityGeneration: lane.authorityGeneration,
        workspaceGeneration: lane.workspaceGeneration,
        workspaceEligible: workspaceEligibility.eligible === true,
      });
    }
  }
  if (!writerGatePermitsMutation(writerGate)) {
    return { ok: false, state: 'gate-refused', reason: writerGate.result, retryable: false, writerGate };
  }
  let gateOutcome = 'integration-push-state-failed';
  try {
  const pushResult = integrationPushOutcome({
    pushed, error, pushRequired, result, publicationVerdict, candidateCommit: tx.integrated_commit_hash,
  });
  // Settlement owns the remote fact. Reuse the resolver's ancestry observation
  // when it checked this exact commit; otherwise ask Git once against the
  // configured upstream. Transport receipts and cached prose are not proof.
  let remoteConfirmed = false;
  if (pushRequired && tx.integrated_commit_hash) {
    const verdictCommit = String(publicationVerdict?.candidateCommit || '').trim().toLowerCase();
    const checkedCommit = String(tx.integrated_commit_hash).trim().toLowerCase();
    const ancestry = publicationVerdict?.evidence?.ancestryResult?.authoritative?.outcome;
    if (verdictCommit === checkedCommit && ancestry === 'ancestor') {
      remoteConfirmed = true;
    } else if (verdictCommit !== checkedCommit || !ancestry || ancestry === 'unavailable') {
      const receiptRef = String(publicationVerdict?.evidence?.remoteTrackingRef
        || result?.publishState?.upstream?.ref || result?.upstream?.ref || '').trim();
      const upstream = receiptRef ? null : runGit(projectRoot, [
        'for-each-ref', '--format=%(upstream)', tx.canonical_ref,
      ], { timeout: 10_000 });
      const ref = receiptRef || String(upstream?.stdout || '').trim();
      if (ref.startsWith('refs/remotes/') || /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+$/.test(ref)) {
        remoteConfirmed = runGit(projectRoot, [
          'merge-base', '--is-ancestor', checkedCommit, ref,
        ], { timeout: 15_000 })?.ok === true;
      }
    }
  }
  pushResult.confirmed = pushRequired ? remoteConfirmed : true;
  pushResult.confirmationSource = pushRequired
    ? (remoteConfirmed ? 'remote-ancestry' : 'remote-unconfirmed')
    : 'publication-not-required';
  const serializedPushResult = JSON.stringify(pushResult);
  if (pushResult.confirmed === true) {
    setTransactionState(db, queueRowId, 'pushed', { push_error: null }, { projectRoot, runGit });
    setTransactionState(db, queueRowId, 'complete', {
      publication_evidence: publicationVerdict ? JSON.stringify(publicationVerdict) : null,
    }, { projectRoot, runGit, publicationVerdict });
    db.prepare(`UPDATE prompts
      SET integration_push_state = ?,
          push_confirmed_at = COALESCE(push_confirmed_at, ?),
          push_result = ?,
          push_error = NULL
      WHERE id = ?`)
      .run(pushRequired ? 'pushed' : 'not-required', nowIso(), serializedPushResult, Number(queueRowId));
    // The pre-publication reason was written while publication was still an open
    // question. That question is now answered, so re-derive it rather than
    // leaving the doubt frozen on a row that shipped. Only a reason recording
    // publication doubt is rewritten; the verdict is not touched here.
    rederivePublicationTerminalReason(db, queueRowId, {
      commit: tx.integrated_commit_hash || tx.run_commit_hash || null,
      ref: tx.canonical_ref || null,
      publicationRequired: pushRequired,
    });
    gateOutcome = 'integration-push-state-complete';
    return { ok: true, state: 'complete', pushResult };
  }
  const pushError = String(error || pushResult.reason || 'push unavailable');
  db.prepare(`UPDATE prompts
    SET integration_push_state = 'integrated-awaiting-push',
        push_confirmed_at = NULL,
        push_result = ?,
        push_error = ?
    WHERE id = ?`)
    .run(serializedPushResult, pushError, Number(queueRowId));
  setTransactionState(db, queueRowId, 'row_recorded', { push_error: pushError });
  gateOutcome = 'integration-push-state-retryable';
  return { ok: false, state: 'integrated-awaiting-push', retryable: true, pushResult };
  } finally {
    completePublicationMutation(writerGate, gateOutcome);
  }
}

// Publication confirmation and terminal settlement describe one outcome.  Keep
// them in a single SQLite transaction so a verdict validation failure cannot
// leave a row claiming it was pushed without a terminal verdict.
export function recordIntegrationPushAndSettle({
  db, projectRoot, queueRowId, pushed, error = null, pushRequired = true, result = null, settle,
  publicationVerdict = null,
  runGit = defaultRunGit,
} = {}) {
  if (typeof settle !== 'function') throw new TypeError('settle callback is required');
  const apply = () => {
    const push = recordIntegrationPush({
      db, projectRoot, queueRowId, pushed, error, pushRequired, result,
      publicationVerdict, runGit,
    });
    // q7228 — a deferred push (transport succeeded, but this row's own
    // integration transaction has not yet finished completing) is not a
    // settlement refusal. It must retry on its own schedule, quietly, not
    // throw the caller into a failure log on every drain pass.
    if (push?.deferred === true) return { push, verdict: { changed: false, deferred: true, reason: push.reason } };
    const verdict = settle(push);
    if (verdict?.changed !== true && verdict?.applied !== true) {
      const settlementError = new Error(`integration queue-row settlement refused: ${verdict?.reason || 'writer-did-not-change-row'}`);
      settlementError.code = 'INTEGRATION_QUEUE_SETTLEMENT_REFUSED';
      settlementError.settlement = verdict || null;
      throw settlementError;
    }
    return { push, verdict };
  };
  if (typeof db.transaction === 'function') return db.transaction(apply)();
  // node:sqlite (used by tests) has no transaction helper, unlike
  // better-sqlite3 in the Electron runtime.
  db.exec('BEGIN IMMEDIATE');
  try {
    const applied = apply();
    db.exec('COMMIT');
    return applied;
  } catch (transactionError) {
    db.exec('ROLLBACK');
    throw transactionError;
  }
}

/**
 * Persist a deferred publisher's terminal observation for an integrated row.
 * The raw push receipt is transport evidence only; confirmation is derived from
 * the publisher's post-fetch containment result before the verdict can move.
 * A conflict-blocked row may record publication truth, but it never auto-settles.
 */
export function settleDeferredIntegrationPublication({
  db,
  projectRoot,
  queueRowId,
  row = null,
  pushRequired = true,
  result = null,
  publicationVerdict = null,
  error = null,
  settleShipped = null,
  runGit = defaultRunGit,
} = {}) {
  const current = row || db.prepare(`SELECT status, verdict, report_status, implementation_completeness, integrated_commit_hash, integration_push_state
    FROM prompts WHERE id = ?`).get(Number(queueRowId));
  const candidateCommit = String(current?.integrated_commit_hash || '').trim();
  if (!candidateCommit) return { ok: false, reason: 'missing-integrated-identity' };

  const confirmation = publicationConfirmationFromEvidence({
    result,
    publicationVerdict,
    publicationRequired: pushRequired,
    candidateCommit,
  });
  const input = {
    db,
    projectRoot,
    queueRowId,
    pushed: confirmation.confirmed === true,
    error,
    pushRequired,
    result,
    publicationVerdict,
    runGit,
  };

  if (String(current?.status || '').trim().toLowerCase() === 'finalizing_blocked') {
    return {
      // A confirmed transport receipt cannot resolve a run-branch conflict.
      // Leaving the integration transaction open prevents the generic blocked-
      // integration reconciler from treating publication as operator consent.
      push: confirmation.confirmed === true ? null : recordIntegrationPush(input),
      verdict: null,
      confirmation,
      settlementBlocked: true,
    };
  }
  if (confirmation.confirmed !== true && pushRequired) {
    return {
      push: recordIntegrationPush(input),
      verdict: null,
      confirmation,
      settlementBlocked: false,
    };
  }
  if (typeof settleShipped !== 'function') throw new TypeError('settleShipped callback is required');
  return {
    ...recordIntegrationPushAndSettle({
      ...input,
      settle: push => push?.ok === true && push?.state === 'complete'
        ? (['partial', 'failed'].includes(agentReportedSettlementVerdict(current))
          ? { applied: true, preservedAgentVerdict: true }
          : settleShipped(push, confirmation))
        : { changed: false, rejected: true, reason: push?.reason || push?.state || 'push-state-not-complete' },
    }),
    confirmation,
    settlementBlocked: false,
  };
}

export async function retryIntegrationPush({ db, projectRoot, queueRowId, publish, pushRequired = true, runGit = defaultRunGit } = {}) {
  const tx = transactionForRow(db, queueRowId);
  const row = db.prepare(`SELECT integrated_commit_hash, integration_push_state, push_confirmed_at
    FROM prompts WHERE id = ?`).get(Number(queueRowId));
  if (!tx || !row?.integrated_commit_hash) return { ok: false, reason: 'missing-integrated-identity' };
  const publicationSatisfied = row.integration_push_state === 'not-required'
    || (row.integration_push_state === 'pushed' && Boolean(row.push_confirmed_at));
  if (publicationSatisfied) return { ok: true, state: 'complete', alreadyDone: true };
  if (typeof publish !== 'function') return { ok: false, state: 'integrated-awaiting-push', retryable: true, reason: 'publish-callback-required' };
  try {
    const result = await publish(row.integrated_commit_hash);
    const pushed = result === true
      || result?.confirmed === true
      || (result?.ok === true && result?.skipped !== true)
      || result?.decision === 'already-published';
    return {
      ...recordIntegrationPush({
        db,
        projectRoot,
        queueRowId,
        pushed,
        error: result?.error || result?.reason || result?.statusMessage || null,
        pushRequired,
        result: result && typeof result === 'object' ? result : null,
        runGit,
      }),
      publishResult: result,
    };
  } catch (error) {
    const message = error?.message || String(error);
    const result = {
      attempted: null,
      confirmed: false,
      category: 'integration-publication-exception',
      reason: message,
    };
    return {
      ...recordIntegrationPush({ db, projectRoot, queueRowId, pushed: false, error: message, pushRequired, result, runGit }),
      error: message,
    };
  }
}

export async function recordVerifiedIntegrationTwin({
  db, projectRoot, queueRowId, integratedCommit, patchIdForCommit,
  worktreeConfig = null, runGit = defaultRunGit, cleanupBranch = true,
} = {}) {
  ensureIntegrationTransactionSchema(db);
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(queueRowId));
  const lifecycle = getRunLifecycle(db, queueRowId);
  const ownership = lifecycle?.ownership;
  if (!row || !ownership || row.project !== lifecycle.slug) return { state: 'error', error: 'row ownership mismatch' };
  const runCommit = resolveAttributedRunCommit(db, row, queueRowId);
  if (!runCommit) return { state: 'error', error: 'no exact row-attributed run commit' };
  const canonicalRef = canonicalRefForBranch(ownership.canonicalRef);
  const candidate = runGit(projectRoot, ['rev-parse', '--verify', `${integratedCommit}^{commit}`], { timeout: 10_000 });
  const tip = runGit(projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], { timeout: 10_000 });
  if (!candidate.ok || !tip.ok || !runGit(projectRoot, ['merge-base', '--is-ancestor', candidate.stdout, tip.stdout], { timeout: 15_000 }).ok) {
    return { state: 'error', error: 'candidate integrated commit is not contained by canonical' };
  }
  if (!runGit(projectRoot, ['merge-base', '--is-ancestor', runCommit, `refs/heads/${ownership.runBranch}`], { timeout: 15_000 }).ok) {
    return { state: 'error', error: 'run commit is not on the expected run branch' };
  }
  if (typeof patchIdForCommit !== 'function') return { state: 'error', error: 'stable patch-id verifier required' };
  const runPatchId = patchIdForCommit(projectRoot, runCommit);
  const candidatePatchId = patchIdForCommit(projectRoot, candidate.stdout);
  if (!runPatchId || runPatchId !== candidatePatchId) return { state: 'error', error: 'stable patch-id mismatch' };

  planTransaction({ db, row, lifecycle, queueRowId, canonicalRef, runCommit, canonicalTip: tip.stdout.toLowerCase() });
  setTransactionState(db, queueRowId, 'master_updated', {
    integrated_commit_hash: candidate.stdout.toLowerCase(), integration_method: 'cherry_pick',
  });
  db.prepare(`UPDATE prompts SET reported_commit_hash = ?, commit_verified_hash = ?,
    commit_verified_at = COALESCE(commit_verified_at, ?), run_commit_hash = ?,
    integrated_commit_hash = ?, integration_method = 'cherry_pick',
    integration_base_hash = ?, integrated_at = ?, integration_push_state = 'integrated-awaiting-push' WHERE id = ?`)
    .run(runCommit, runCommit, nowIso(), runCommit, candidate.stdout.toLowerCase(),
      tip.stdout.toLowerCase(), nowIso(), Number(queueRowId));
  setTransactionState(db, queueRowId, 'row_recorded');
  mergeRowMetadata(db, queueRowId, { worktreeIntegration: {
    state: 'integrated', implementationCommit: runCommit, integrationCommit: candidate.stdout.toLowerCase(),
    integrationMethod: 'cherry_pick', canonicalRef, canonicalTipBeforeIntegration: tip.stdout.toLowerCase(),
    reconciledByStablePatchId: true,
  } });
  if (lifecycle.state !== RUN_LIFECYCLE_STATES.CLEANED) {
    transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.INTEGRATED, { force: true });
  }
  const cleanup = cleanupBranch
    ? await cleanupIntegratedRunBranch({ db, projectRoot, queueRowId, worktreeConfig, runGit })
    : null;
  return { state: 'integrated', runCommit, integratedCommit: candidate.stdout.toLowerCase(), method: 'cherry_pick', cleanup };
}

/**
 * Persist the transaction identity after run-branch-reconciler has performed
 * its detached --no-ff merge and expected-old-value CAS. This records an
 * already-completed landing; it never creates or publishes a Git candidate.
 */
export function recordRunBranchReconcilerLanding({
  db,
  projectRoot,
  queueRowId,
  implementationCommit,
  integrationCommit,
  canonicalTipBeforeIntegration,
  runGit = defaultRunGit,
  preverifiedLanding = null,
  attributionProof = null,
} = {}) {
  ensureIntegrationTransactionSchema(db);
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(queueRowId));
  const lifecycle = getRunLifecycle(db, queueRowId);
  const ownership = lifecycle?.ownership;
  const runCommit = String(implementationCommit || '').trim().toLowerCase();
  const mergedCommit = String(integrationCommit || '').trim().toLowerCase();
  const previousTip = String(canonicalTipBeforeIntegration || '').trim().toLowerCase();
  const reportedCommit = String(row?.reported_commit_hash || '').trim().toLowerCase();
  const verifiedCommit = String(row?.commit_verified_hash || '').trim().toLowerCase();
  if (!row || !ownership?.runBranch || !ownership?.canonicalRef || row.project !== lifecycle.slug) {
    return { ok: false, reason: 'row-ownership-mismatch' };
  }
  if (!/^[0-9a-f]{40,64}$/.test(runCommit)
      || !/^[0-9a-f]{40,64}$/.test(mergedCommit)
      || !/^[0-9a-f]{40,64}$/.test(previousTip)) {
    return { ok: false, reason: 'landing-identity-incomplete' };
  }
  const matchesRunCommit = candidate => /^[0-9a-f]{7,64}$/.test(candidate)
    && (candidate === runCommit || runCommit.startsWith(candidate));
  const rewriteProofMatches = attributionProof?.kind === 'verified-rewrite'
    && Number(attributionProof.queueRowId) === Number(queueRowId)
    && String(attributionProof.reportedCommit || '').trim().toLowerCase() === reportedCommit
    && String(attributionProof.verifiedCommit || '').trim().toLowerCase() === verifiedCommit
    && attributionProof.promptIdentity === true
    && attributionProof.stablePatchLineage === true
    && attributionProof.canonicalAncestry === true
    && matchesRunCommit(reportedCommit)
    && verifiedCommit === mergedCommit;
  const canonicalIdentityProofMatches = attributionProof?.kind === 'verified-canonical-identity'
    && Number(attributionProof.queueRowId) === Number(queueRowId)
    && reportedCommit === verifiedCommit
    && verifiedCommit === mergedCommit
    && attributionProof.promptIdentity === true
    && attributionProof.canonicalAncestry === true;
  if ((!matchesRunCommit(reportedCommit) || !matchesRunCommit(verifiedCommit))
      && !rewriteProofMatches && !canonicalIdentityProofMatches) {
    return { ok: false, reason: 'reported-verified-hash-mismatch' };
  }
  const canonicalRef = canonicalRefForBranch(ownership.canonicalRef);
  const workerProofMatches = preverifiedLanding?.executor === 'git-worker'
    && String(preverifiedLanding.implementationCommit || '').toLowerCase() === runCommit
    && String(preverifiedLanding.integrationCommit || '').toLowerCase() === mergedCommit
    && String(preverifiedLanding.canonicalTipBeforeIntegration || '').toLowerCase() === previousTip
    && String(preverifiedLanding.canonicalTipAfterIntegration || '').toLowerCase() === mergedCommit;
  const canonicalTip = workerProofMatches
    ? { ok: true, stdout: mergedCommit }
    : runGit(projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], { timeout: 10_000 });
  const containsMerge = workerProofMatches || (canonicalTip.ok
    && runGit(projectRoot, ['merge-base', '--is-ancestor', mergedCommit, canonicalTip.stdout], { timeout: 15_000 }).ok);
  const containsRun = workerProofMatches || rewriteProofMatches || canonicalIdentityProofMatches
    || runGit(projectRoot, ['merge-base', '--is-ancestor', runCommit, mergedCommit], { timeout: 15_000 }).ok;
  if (!containsMerge || !containsRun) return { ok: false, reason: 'canonical-landing-unproven' };

  planTransaction({ db, row, lifecycle, queueRowId, canonicalRef, runCommit, canonicalTip: previousTip });
  setTransactionState(db, queueRowId, 'master_updated', {
    integrated_commit_hash: mergedCommit,
    integration_method: 'merge',
  });
  db.prepare(`UPDATE prompts SET run_commit_hash = ?, integrated_commit_hash = ?,
      integration_method = 'merge', integration_base_hash = ?, integrated_at = ?,
      integration_push_state = 'integrated-awaiting-push'
    WHERE id = ?`)
    .run(runCommit, mergedCommit, previousTip, nowIso(), Number(queueRowId));
  setTransactionState(db, queueRowId, 'row_recorded');
  mergeRowMetadata(db, queueRowId, { worktreeIntegration: {
    state: 'integrated',
    implementationCommit: runCommit,
    integrationCommit: mergedCommit,
    integrationMethod: 'merge',
    canonicalRef,
    canonicalTipBeforeIntegration: previousTip,
    executor: 'run-branch-reconciler',
    recoveredAfterOwnerDeath: true,
    attributionProof: attributionProof || null,
  } });
  if (lifecycle.state !== RUN_LIFECYCLE_STATES.CLEANED) {
    transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.INTEGRATED, { force: true });
  }
  return { ok: true, state: 'integrated', runCommit, integratedCommit: mergedCommit, method: 'merge', canonicalRef };
}

/**
 * #7191 - the fence ships armed. Every Git call this transaction reaches now
 * executes in the Git executor worker, so a synchronous subprocess anywhere
 * under it is a regression, not a legacy caller.
 */
export const INTEGRATION_TRANSACTION_TRIPWIRE_MODE = 'enforce';

/**
 * #7191 - serialized integration of one run commit, with every Git call off the
 * server thread.
 *
 * The runtime fence asserts the SERVER-THREAD contract, so it is armed exactly
 * when this transaction is using its own worker-backed executor. A caller that
 * deliberately injects a synchronous `runGit` (worker-side callers, and tests
 * that drive Git inline) has opted out of that contract and is not fenced;
 * every production entry point -- the run-exit settlement and the two operator
 * recovery routes in server.js -- injects nothing, so the production path is
 * always fenced.
 */
export async function integrateRunCommitTransaction(options = {}) {
  const runGit = options?.runGit ?? defaultRunGitAsync;
  const work = () => integrateRunCommitTransactionWork({ ...options, runGit });
  if (runGit !== defaultRunGitAsync) return await work();
  return await withoutServerThreadSubprocesses(
    'integrateRunCommitTransaction',
    work,
    { mode: INTEGRATION_TRANSACTION_TRIPWIRE_MODE },
  );
}

async function integrateRunCommitTransactionWork({
  db, projectRoot, queueRowId, promptNumber = null, description = '',
  attributedCommit = null, worktreeConfig = null, projectConfig = null, spawnVerify = runVerificationCommand,
  runGit = defaultRunGitAsync, log = () => {}, mutexTimeoutMs = 120_000,
  emitTelemetry = () => {}, cleanupBranch = true, processExit = null,
  verifyOwner = verifyProcessIdentity, reconcileOnly = false,
  syncCanonicalWorktree = reconcileCanonicalWorkspace,
  requirePromptTag = false, maxCasRetries = DEFAULT_CAS_RETRIES,
  onIntegrationPoint = null, releaseApproval = false, releaseApprovedBy = null,
  runMigrationCommand = null, migrationSourceEnv = process.env,
} = {}) {
  if (!worktreeConfig && projectConfig?.settings?.worktree?.verify) worktreeConfig = worktreeConfigForProject(projectConfig);
  ensureIntegrationTransactionSchema(db);
  const lifecycle = getRunLifecycle(db, queueRowId);
  const ownership = lifecycle?.ownership;
  projectRoot = ownership?.repositoryRoot || projectRoot;
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(queueRowId));
  if (!row || !ownership?.runBranch || !ownership?.canonicalRef || !ownership?.baselineCommit) {
    return { state: 'error', error: `no row-attributed run ownership for q${queueRowId}` };
  }
  if (String(row.project) !== String(lifecycle.slug)) return { state: 'error', error: `project ownership mismatch for q${queueRowId}` };
  const publicationContract = resolvePublicationContract({ row, projectConfig: projectConfig || {} });
  if (publicationContract.reviewOnly && publicationContract.actionable) {
    return { state: 'error', error: publicationContract.actionable, preserveRunBranch: true };
  }
  projectConfig = projectConfigForPublicationContract(projectConfig || {}, publicationContract);
  let rowMetadata = {};
  try { rowMetadata = row.metadata ? JSON.parse(row.metadata) || {} : {}; } catch { rowMetadata = {}; }
  const dependencyRefusal = linkedDependencyManifestIntegrationRefusal(rowMetadata);
  if (dependencyRefusal) {
    // Phase 01's launch/exit identity pair is the sole detector. Do not inspect
    // the worktree again here: integration consumes the already-recorded drift
    // signal and parks the branch before its first Git read or canonical write.
    const terminalReason = {
      state: 'LINKED_DEPENDENCY_MANIFEST_INCOMPATIBLE',
      reason: dependencyRefusal.reason,
      headline: dependencyRefusal.headline,
      failureClass: dependencyRefusal.failureClass,
      retryable: false,
      evidence: {
        dependencyModeRequested: rowMetadata.dependencyModeRequested,
        dependencyModeEffective: rowMetadata.dependencyModeEffective,
        dependencyLinkStatus: rowMetadata.dependencyLinkStatus || 'linked',
        dependencyDriftAtExit: rowMetadata.dependencyDriftAtExit,
        failureAttribution: 'environment',
        runBranch: ownership.runBranch,
      },
    };
    writeTerminalIntegrationConflict(db, queueRowId, terminalReason);
    mergeRowMetadata(db, queueRowId, {
      linkedDependencyMutation: {
        status: 'manifest-incompatible',
        reason: dependencyRefusal.reason,
        integrationPrevented: true,
        failureClass: dependencyRefusal.failureClass,
      },
    });
    transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CONFLICT, {
      cleanupError: dependencyRefusal.reason,
      force: true,
    });
    log(`[worktree-integration] q${queueRowId}: retained — ${dependencyRefusal.headline}`);
    return {
      ...dependencyRefusal,
      message: dependencyRefusal.headline,
      preserveRunBranch: true,
      runBranch: ownership.runBranch,
    };
  }
  const canonicalRef = canonicalRefForBranch(publicationContract.reviewOnly ? publicationContract.branch : ownership.canonicalRef);
  const runRef = `refs/heads/${ownership.runBranch}`;
  const baselineCommit = String(ownership.baselineCommit || '').trim().toLowerCase();
  // Prompt #6599 — an explicit expected_outcome:none run that produced no
  // repository work must settle before exact-candidate attribution. A missing
  // commit is not itself proof of no-change; the decision below is fail-closed.
  const explicitNoneSettlement = await trySettleExplicitNoneBeforeAttribution({
    db, projectRoot, queueRowId, row, lifecycle, ownership, processExit,
    projectConfig, runGit, log, cleanupBranch, worktreeConfig, verifyOwner, attributedCommit,
  });
  if (explicitNoneSettlement.apply) return explicitNoneSettlement.outcome;
  if (explicitNoneSettlement.failClosed) {
    return {
      state: 'error',
      error: `explicit-none no-change refused: ${explicitNoneSettlement.reason}`,
      reason: explicitNoneSettlement.reason,
      mutate: false,
    };
  }
  const verifiedRowCommit = String(row?.commit_verified_hash || '').trim().toLowerCase();
  let exactCandidate = String(
    (/^[0-9a-f]{7,64}$/.test(verifiedRowCommit) ? verifiedRowCommit : null)
      || attributedCommit
      || resolveAttributedRunCommit(db, row, queueRowId)
      || '',
  ).trim().toLowerCase();
  let attributionSource = exactCandidate ? 'row-attributed' : null;
  if (!exactCandidate) {
    // expected_outcome describes what a prompt is REQUIRED to produce; it must
    // NOT decide whether an isolated run's branch is integrated. A run with a
    // non-'commit' outcome (db_change, file_write, none, deploy) leaves the row's
    // reported/verified/run hashes empty even after it commits, so the row-level
    // attribution above finds nothing — yet the work is real and is named by the
    // ownership record. Reconcile off the run branch tip: a commit that exists
    // has committed, whatever the prompt asked for. Without this an isolated
    // db_change run that committed ends with zero integration transactions and
    // its branch stranded (Prompt #5960).
    const tipProbe = await runGit(projectRoot, ['rev-parse', '--verify', `${runRef}^{commit}`], { timeout: 10_000 });
    const runBranchTip = tipProbe.ok ? tipProbe.stdout.trim().toLowerCase() : '';
    if (/^[0-9a-f]{7,64}$/.test(runBranchTip) && runBranchTip !== baselineCommit) {
      exactCandidate = runBranchTip;
      attributionSource = 'run-branch-tip';
    }
  }
  if (!exactCandidate) return { state: 'error', error: `no exact verified run commit attributed to q${queueRowId}` };
  const commitProbe = await runGit(projectRoot, ['rev-parse', '--verify', `${exactCandidate}^{commit}`], { timeout: 10_000 });
  if (!commitProbe.ok) return { state: 'error', error: `attributed run commit ${exactCandidate} is unreadable` };
  const runCommit = commitProbe.stdout.toLowerCase();
  if (ownership.projectRelativePath) {
    const scoped = await runGit(projectRoot, ['diff', '--no-renames', '--name-only', '-z', baselineCommit, runCommit], { timeout: 30_000, retainFullOutput: true });
    if (!scoped.ok || scoped.stdoutTruncated) return { state: 'error', error: 'nested project scope could not be verified', preserveRunBranch: true };
    const outside = scoped.stdout.split('\0').filter(Boolean).filter(path => !repositoryPathAllowed(path, ownership));
    if (outside.length) return { state: 'error', reason: 'outside-project-scope', error: `Run changes paths outside its approved project scope: ${outside.join(', ')}`, preserveRunBranch: true };
  }

  const shadowPublishPolicy = normalizeGitPublishPolicy(projectConfig || {});
  const publicationUpstreamRef = `${shadowPublishPolicy.remote || 'origin'}/${shadowPublishPolicy.branch || canonicalRef.replace(/^refs\/heads\//, '')}`;
  const shadowPublicationContext = {
    repositoryPath: projectRoot,
    project: row.project,
    queueRowId: Number(queueRowId),
    attemptId: row.owner_session_id || row.sandbox_session_id || `attempt-${Number(row.fallback_attempt || 0) + 1}`,
    candidateCommit: runCommit,
    targetRemote: shadowPublishPolicy.remote || 'origin',
    targetRef: `refs/heads/${shadowPublishPolicy.branch || canonicalRef.replace(/^refs\/heads\//, '')}`,
    baselineCommit,
    row,
    lifecycle,
  };
  observeNormalPublication({
    ...shadowPublicationContext,
    sourceSite: 'worktree-run-integration:publication-requested',
    eventType: PUBLICATION_SHADOW_EVENTS.PUBLICATION_REQUESTED,
    observationKey: `integration-requested:${queueRowId}:${runCommit}:${baselineCommit}`,
    payload: { writer: 'worktree-run-integration', runBranch: ownership.runBranch, canonicalRef },
  });
  if (attributionSource === 'run-branch-tip') {
    mergeRowMetadata(db, queueRowId, {
      worktreeRunBranchTipAttribution: {
        runBranch: ownership.runBranch, runCommit, baselineCommit,
        reason: 'no row-recorded commit for a non-commit expected_outcome; reconciled off the run branch tip',
        at: nowIso(),
      },
    });
  }
  // q10754 defect 3 (Stage C2, Scenario M). The run-branch REF is a convenience,
  // not the evidence. An agent that commits on the slot worktree's HEAD and then
  // detaches leaves refs/heads/run/q<rowId> absent while its commit stays
  // perfectly reachable in the repository — and every ref lookup on that name
  // then returns code=1 ("REJECTION git rev-parse --verify --quiet
  // refs/heads/run/q10754^{commit} ... caller=repository-snapshot"). Refusing to
  // integrate there called a shipped run a failure on a technicality: the
  // publication queue looped state=WORK_NOT_COMMITTED reason=no-upstream while
  // the verified commit sat in the object database.
  //
  // So: resolve the run ref if it exists and keep the ancestry proof exactly as
  // before; if it does not, integrate the VERIFIED COMMIT HASH directly. The
  // commit was already proved readable by `commitProbe` above, and every check
  // below (empty-tree, reachability, patch identity, indexed patch apply)
  // operates on `runCommit`, never on the branch name.
  const runRefProbe = await runGit(projectRoot, ['rev-parse', '--verify', `${runRef}^{commit}`], { timeout: 10_000 });
  const runRefExists = runRefProbe.ok && /^[0-9a-f]{7,64}$/.test(String(runRefProbe.stdout || '').trim());
  if (runRefExists) {
    // q7228 — a git-executor timeout here is NOT proof the commit is off the
    // branch; it is proof the executor never finished asking. Give it one
    // bounded re-observation before drawing any conclusion, and if it is
    // still unknown after that, say so honestly instead of asserting the
    // negative. A clean exit-1 (git actually answered "no") still demotes
    // exactly as before.
    const branchProbe = await probeAncestryWithBoundedRetry(
      runGit, projectRoot, ['merge-base', '--is-ancestor', runCommit, runRef], { timeout: 15_000 },
    );
    if (isUnknownProbe(branchProbe)) {
      const diagnostics = probeUnknownDiagnostics(branchProbe);
      log(`[worktree-integration] q${queueRowId}: ancestry observation against ${ownership.runBranch} unknown after one retry — ${describeProbeUnknown(branchProbe)}; likely git-executor queue contention, not a negative`);
      return {
        state: 'observation-unknown',
        integrated: 'unknown',
        error: `ancestry observation for q${queueRowId} against ${ownership.runBranch} was unavailable after one retry (${describeProbeUnknown(branchProbe)}); the run branch is preserved pending a bounded re-check`,
        retryable: true,
        preserveRunBranch: true,
        evidence: { queueDepthAtTimeout: diagnostics.queueDepthAtTimeout, diagnostics },
      };
    }
    if (!branchProbe.ok) return { state: 'error', error: `attributed commit ${runCommit} is not on expected branch ${ownership.runBranch}` };
  } else {
    log(`[worktree-integration] q${queueRowId}: ${ownership.runBranch} does not exist; integrating the verified commit ${runCommit.slice(0, 12)} by hash (the ref is bookkeeping, the commit is the evidence)`);
    mergeRowMetadata(db, queueRowId, {
      worktreeRunBranchRefMissing: {
        runBranch: ownership.runBranch, runCommit, baselineCommit,
        reason: 'run-branch ref absent at integration; the verified commit hash was integrated directly',
        at: nowIso(),
      },
    });
  }

  // #6059 — a conflicted run is a PARKED integration, not a dead one. Master
  // moves, the operator resolves out-of-band, or the same change lands under a
  // rewritten hash; each of those makes the row integrable again. Force is
  // required here because the deferred spawn-path work leaves runs in ready.
  const enteredFromConflict = lifecycle.state === RUN_LIFECYCLE_STATES.CONFLICT;
  // #7011: resource cleanup can park a blocked run after its immutable commit
  // was preserved. That resource state cannot revoke integration recovery or
  // hide later upstream publication. Active/cancelled rows gain no authority.
  const enteredFromCleanup = lifecycle.state === RUN_LIFECYCLE_STATES.CLEANUP_PENDING
    && row.status === 'finalizing_blocked';
  if (enteredFromCleanup || [RUN_LIFECYCLE_STATES.RUNNING, RUN_LIFECYCLE_STATES.READY, RUN_LIFECYCLE_STATES.CONFLICT].includes(lifecycle.state)) {
    transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.FINALIZING, { force: true });
  } else if (![RUN_LIFECYCLE_STATES.FINALIZING, RUN_LIFECYCLE_STATES.INTEGRATED, RUN_LIFECYCLE_STATES.CLEANED].includes(lifecycle.state)) {
    return { state: 'error', error: `lifecycle state '${lifecycle.state}' is not integrable` };
  }
  // Restore the parked state whenever a re-entry decides not to (or cannot)
  // land, so a blocked row never lingers as "finalizing" with nothing running.
  const restoreConflictState = () => {
    if (!enteredFromConflict && !enteredFromCleanup) return;
    try { transitionRunLifecycle(db, queueRowId, lifecycle.state, { force: true }); }
    catch { /* best-effort: the caller's outcome is still reported truthfully */ }
  };

  const initialTip = await runGit(projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], { timeout: 10_000 });
  if (!initialTip.ok) return { state: 'error', error: `cannot resolve ${canonicalRef}` };
  const verifyReachable = async (tip, mutexHeld = false) => {
    const verify = worktreeConfig?.verify;
    if (!verify?.command) return null;
    if (reconcileOnly) {
      const prior = rowMetadata.worktreeIntegrationVerification;
      if (prior?.candidate === tip && prior.status === 0 && !prior.error && prior.command === verify.command
        && JSON.stringify(prior.args) === JSON.stringify(verify.args || [])) return null;
      restoreConflictState();
      return { state: 'still-blocked', reason: 'configured verification requires an integration retry' };
    }
    let unlock;
    try {
      if (!mutexHeld) unlock = await acquireIntegrationMutex(projectRoot, { timeoutMs: mutexTimeoutMs, queueRowId });
      const hygiene = await inspectIntegrationWorktree({ integrationWorktree: integrationWorktreePathFor(projectRoot), runGit });
      if (!hygiene.ok) return { state: 'error', error: 'integration worktree is not clean or has an in-progress git operation', hygiene };
      const integrationWorktree = await ensureIntegrationWorktree({ projectRoot, tipCommit: tip, runGit });
      const verification = await verifyIntegrationCandidate({
        projectRoot, integrationWorktree, baselineCommit, runHead: tip, mergeCommit: tip, canonicalTip: tip,
        integrationMethod: 'fast_forward', verifyCommand: verify, spawnVerify, repositoryAuthority: ownership, runGit,
      });
      const failure = recordCandidateVerification(db, queueRowId, verification, tip);
      if (!failure) setTransactionState(db, queueRowId, 'applying', { verification_evidence: JSON.stringify(verification) });
      return failure;
    } catch (error) {
      return { state: 'error', error: `Cannot verify reachable integration: ${error.message}` };
    } finally {
      unlock?.();
    }
  };
  let persistedIdentityRecovery;
  try {
    persistedIdentityRecovery = await recoverPersistedReachableIdentity({
      db, projectRoot, row, lifecycle, queueRowId, canonicalRef,
      canonicalTip: initialTip.stdout.toLowerCase(), runCommit, runGit, log, verifyReachable,
    });
  } catch (error) {
    restoreConflictState();
    throw error;
  }
  if (persistedIdentityRecovery) {
    if (persistedIdentityRecovery.state !== 'already-done') restoreConflictState();
    return persistedIdentityRecovery;
  }
  let tx = planTransaction({ db, row, lifecycle, queueRowId, canonicalRef, runCommit, canonicalTip: initialTip.stdout.toLowerCase(),
    allowReviewRetarget: publicationContract.reviewOnly === true });
  const recordAlreadyDone = async ({
    mode, citedCommit, changedPaths = [], ignoredRunLogPaths = [], canonicalTip: canonicalTipOverride = null,
    derivedPublicationTruth = null, canonicalWorktreeSync = null, mutexHeld = false,
  }) => {
    const canonicalTip = String(canonicalTipOverride || initialTip.stdout).toLowerCase();
    if (mode === 'commits-already-reachable' || mode === 'patch-already-reachable') {
      const failure = await verifyReachable(canonicalTip, mutexHeld);
      if (failure) return failure;
    }
    setTransactionState(db, queueRowId, 'master_updated', {
      integrated_commit_hash: canonicalTip,
      integration_method: mode.replaceAll('-', '_'),
    });
    if (mode === 'commits-already-reachable') {
      // This mode is NOT diagnostic residue: the exact attributed commit is
      // provably an ancestor of canonical, so the work was delivered. NULLing
      // the row identity here (as the other modes must) left blocked rows
      // permanently unsettleable — settlePublishedBlockedIntegration requires
      // row.integrated_commit_hash to corroborate the transaction and refused
      // forever with missing-integrated-commit (q10941, 2026-08-26). Record
      // the same identity the transaction records; publication accounting
      // stays with the caller, exactly as for a fresh integration.
      db.prepare(`UPDATE prompts SET run_commit_hash = ?, integrated_commit_hash = ?,
        integration_method = ?, integration_base_hash = ?, integrated_at = ?,
        integration_push_state = 'integrated-awaiting-push' WHERE id = ?`)
        .run(runCommit, canonicalTip, mode.replaceAll('-', '_'), canonicalTip, nowIso(), Number(queueRowId));
    } else {
      // The run commit is diagnostic evidence only. In particular, an empty run
      // commit must not enter any field that public projections interpret as newly
      // delivered implementation work.
      db.prepare(`UPDATE prompts SET run_commit_hash = NULL, integrated_commit_hash = NULL,
        commit_verified_hash = NULL, commit_verified_at = NULL, reported_commit_hash = NULL,
        integration_method = ?, integration_base_hash = ?, integrated_at = ?,
        integration_push_state = 'not-required' WHERE id = ?`)
        .run(mode.replaceAll('-', '_'), canonicalTip, nowIso(), Number(queueRowId));
    }
    setTransactionState(db, queueRowId, 'row_recorded');
    mergeRowMetadata(db, queueRowId, { worktreeIntegration: {
      state: 'already-done',
      mode,
      citedCommit,
      diagnosticRunCommit: runCommit,
      canonicalRef,
      canonicalTipBeforeIntegration: canonicalTip,
      derivedPublicationTruth,
      changedPaths,
      ignoredRunLogPaths,
      canonicalWorktreeSync,
      processExit: processExit && typeof processExit === 'object'
        ? { exitCode: processExit.exitCode ?? null, signal: processExit.signal ?? null, killedByMonitor: processExit.killedByMonitor === true }
        : null,
    } });
    transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.INTEGRATED, { force: true });
    const cleanup = cleanupBranch
      ? await cleanupIntegratedRunBranch({ db, projectRoot, queueRowId, worktreeConfig, runGit, verifyOwner, ownerIsLive: async () => false })
      : null;
    return { state: 'already-done', mode, citedCommit, diagnosticRunCommit: runCommit, changedPaths, ignoredRunLogPaths, cleanup, canonicalWorktreeSync };
  };

  const settleIfAlreadyPublished = async (mutexHeld) => {
    const published = await resolveAlreadyPublishedRun({
      projectRoot, runCommit, upstreamRef: publicationUpstreamRef, runGit,
    });
    if (!published) return null;
    log(`[worktree-integration] q${queueRowId}: publication resolver reports ${published.rule} — ${published.reason}`);
    const localTip = String(initialTip.stdout || '').trim().toLowerCase();
    const publishedTip = String(published.canonicalTip || '').trim().toLowerCase();
    let canonicalWorktreeSync = null;
    if (fullCommitHash(publishedTip) && publishedTip !== localTip) {
      canonicalWorktreeSync = await syncCanonicalCheckoutAfterCas({
        projectRoot,
        project: lifecycle.slug,
        canonicalRef,
        previousTip: localTip,
        newTip: publishedTip,
        worktreeConfig,
        log,
        syncCanonicalWorktree,
      });
    }
    surfaceCanonicalCheckoutSync({
      db, projectRoot, project: lifecycle.slug, canonicalRef,
      upstreamRef: publicationUpstreamRef, previousTip: localTip,
      newTip: publishedTip, syncResult: canonicalWorktreeSync,
      emitTelemetry, log,
    });
    return await recordAlreadyDone({
      mutexHeld, mode: published.mode,
      citedCommit: published.mode === 'commits-already-reachable' ? runCommit : published.canonicalTip,
      canonicalTip: published.canonicalTip,
      derivedPublicationTruth: {
        rule: published.rule,
        reason: published.reason,
        upstreamRef: published.canonicalRef,
        canonicalTip: published.canonicalTip,
      },
      canonicalWorktreeSync,
    });
  };

  const runTree = await runGit(projectRoot, ['rev-parse', '--verify', `${runCommit}^{tree}`], { timeout: 10_000 });
  const initialMergeBase = await runGit(projectRoot, ['merge-base', initialTip.stdout, runCommit], { timeout: 15_000 });
  if (!initialMergeBase.ok || !initialMergeBase.stdout) {
    return { state: 'error', error: 'canonical/run merge base unreadable' };
  }
  const parentTree = await runGit(projectRoot, ['rev-parse', '--verify', `${initialMergeBase.stdout}^{tree}`], { timeout: 10_000 });
  // An already-reachable run must still pass release/publication settlement
  // below; its merge base is itself, not evidence of an empty implementation.
  const emptyRunChange = initialMergeBase.stdout.toLowerCase() !== runCommit
    && runTree.ok && parentTree.ok && runTree.stdout.toLowerCase() === parentTree.stdout.toLowerCase();
  if (runCommit === ownership.baselineCommit || emptyRunChange) {
    return await recordAlreadyDone({ mode: 'no-new-commits', citedCommit: initialTip.stdout.toLowerCase() });
  }
  // Production migrations are released before Orbit can accept this candidate
  // as integrated, including the recovery case where its commit became
  // reachable while finalization was interrupted. Read-only reconciliation
  // sweeps never execute release commands; an operator retry owns that work.
  let migrationReleaseMutexRelease = null;
  if (!reconcileOnly && !publicationContract.reviewOnly) {
    let migrationRelease;
    try {
      migrationRelease = await runMigrationReleaseGate({
        db,
        projectRoot,
        queueRowId,
        project: row.project,
        integrationBase: baselineCommit,
        candidateCommit: runCommit,
        projectConfig,
        approval: releaseApproval,
        approvedBy: releaseApprovedBy,
        runGit,
        ...(typeof runMigrationCommand === 'function' ? { runCommand: runMigrationCommand } : {}),
        sourceEnv: migrationSourceEnv,
        beforeExecution: async () => {
          migrationReleaseMutexRelease = await acquireOrderedIntegrationMutex({
            db, projectRoot, queueRowId, project: row.project, timeoutMs: mutexTimeoutMs, log,
          });
        },
        log,
      });
    } catch (error) {
      if (migrationReleaseMutexRelease) migrationReleaseMutexRelease();
      throw error;
    }
    if (migrationRelease.blocked) {
      if (migrationReleaseMutexRelease) migrationReleaseMutexRelease();
      migrationReleaseMutexRelease = null;
      db.prepare('UPDATE prompts SET run_commit_hash = COALESCE(run_commit_hash, ?) WHERE id = ?')
        .run(runCommit, Number(queueRowId));
      const terminalReason = {
        state: 'FINALIZING_BLOCKED',
        reason: 'migration_release_gate',
        headline: migrationRelease.message,
        retryable: false,
        evidence: {
          releaseState: migrationRelease.releaseState,
          failedStep: migrationRelease.failedStep || null,
          failureCode: migrationRelease.failureCode || null,
          actionRequired: migrationRelease.gate?.actionRequired === true,
          safeNextAction: migrationRelease.gate?.safeNextAction || null,
          migrations: migrationRelease.gate?.migrations || [],
          safety: migrationRelease.gate?.safety || {},
          targetId: migrationRelease.gate?.targetId || null,
          runBranch: ownership.runBranch,
          runCommit,
        },
      };
      writeTerminalIntegrationConflict(db, queueRowId, terminalReason);
      transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CONFLICT, {
        cleanupError: `migration_release_gate:${migrationRelease.releaseState}`,
        force: true,
      });
      log(`[migration-release] q${queueRowId}: integration held at ${migrationRelease.releaseState} — ${migrationRelease.message}`);
      return { ...migrationRelease, preserveRunBranch: true, runBranch: ownership.runBranch };
    }
  }

  // Consult the durable publication queue's canonical-remote truth before the
  // read-only blocked-row reconciliation exits. Without this, a row such as
  // q11240 stays "awaiting integration" merely because this checkout's local
  // canonical ref is divergent even though origin/master already contains it.
  const alreadyPublishedBeforeApply = await settleIfAlreadyPublished(Boolean(migrationReleaseMutexRelease));
  if (alreadyPublishedBeforeApply) {
    if (migrationReleaseMutexRelease) migrationReleaseMutexRelease();
    migrationReleaseMutexRelease = null;
    return alreadyPublishedBeforeApply;
  }

  const alreadyReachable = await runGit(projectRoot, ['merge-base', '--is-ancestor', runCommit, initialTip.stdout], { timeout: 15_000 });
  if (alreadyReachable.ok) {
    if (migrationReleaseMutexRelease) migrationReleaseMutexRelease();
    migrationReleaseMutexRelease = null;
    return await recordAlreadyDone({ mode: 'commits-already-reachable', citedCommit: runCommit });
  }
  // A human or an earlier interrupted settlement may have cherry-picked the
  // exact patch under a different commit hash. An ancestry-only check misses
  // that case and a second cherry-pick can report an empty/conflicting apply.
  // `git cherry` compares stable patch identity without changing any ref.
  const patchAlreadyReachable = await entireRunPatchAlreadyReachable({
    projectRoot, canonicalTip: initialTip.stdout, runCommit, runGit,
  });
  if (patchAlreadyReachable) {
    if (migrationReleaseMutexRelease) migrationReleaseMutexRelease();
    migrationReleaseMutexRelease = null;
    return await recordAlreadyDone({
      mode: 'patch-already-reachable',
      citedCommit: initialTip.stdout.toLowerCase(),
    });
  }
  // #6059 — reconcile-only callers (the periodic sweep over blocked rows) ask a
  // read-only question: "did this work land some other way?". Every answer that
  // can say yes is above this line and mutates nothing but bookkeeping. Below it
  // the function starts an actual merge, which a background sweep must never do
  // on a row an operator has not asked it to retry.
  if (reconcileOnly) {
    restoreConflictState();
    return { state: 'still-blocked', reason: 'reconcile-only', runCommit, canonicalRef };
  }

  const release = migrationReleaseMutexRelease || await acquireOrderedIntegrationMutex({
    db, projectRoot, queueRowId, project: row.project, timeoutMs: mutexTimeoutMs, log,
  });
  migrationReleaseMutexRelease = null;
  try {
    await observeIntegrationPoint(onIntegrationPoint, 'mutex-acquired', {
      project: row.project, projectRoot: resolve(projectRoot), queueRowId: Number(queueRowId),
      canonicalRef, mutexOwner: Number(queueRowId),
    });
    const boundedCasAttempts = Math.max(1, Math.min(DEFAULT_CAS_RETRIES, Number(maxCasRetries) || DEFAULT_CAS_RETRIES));
    for (let casAttempt = 1; casAttempt <= boundedCasAttempts; casAttempt += 1) {
    const lockedTipProbe = await runGit(projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], { timeout: 10_000 });
    if (!lockedTipProbe.ok) return { state: 'error', error: `cannot resolve locked ${canonicalRef}` };
    const canonicalTip = lockedTipProbe.stdout.toLowerCase();
    tx = setTransactionState(db, queueRowId, 'planned', {
      observed_canonical_tip: canonicalTip,
      integrated_commit_hash: null,
      integration_method: null,
      verification_evidence: null,
      publication_evidence: null,
      stderr: null,
    });
    await observeIntegrationPoint(onIntegrationPoint, 'canonical-tip-read-under-mutex', {
      project: row.project, projectRoot: resolve(projectRoot), queueRowId: Number(queueRowId),
      canonicalRef, canonicalTip, mutexOwner: Number(queueRowId), casAttempt,
    });

    const worktreePath = integrationWorktreePathFor(projectRoot);
    const hygiene = await inspectIntegrationWorktree({ integrationWorktree: worktreePath, runGit });
    tx = setTransactionState(db, queueRowId, 'planned', {
      observed_canonical_tip: canonicalTip,
      ignored_paths: JSON.stringify(hygiene.ignored || []),
    });
    if (!hygiene.ok) {
      setTransactionState(db, queueRowId, 'failed', {
        ignored_paths: JSON.stringify(hygiene.ignored || []),
        stderr: `integration worktree not clean: ${[...hygiene.dirty, ...hygiene.inProgress].join(', ')}`,
      });
      return { state: 'error', error: 'integration worktree is not clean or has an in-progress git operation', hygiene };
    }
    let integrationWorktree;
    try {
      integrationWorktree = await ensureIntegrationWorktree({ projectRoot, tipCommit: canonicalTip, runGit: asyncGitFor(runGit) });
    } catch (error) {
      setTransactionState(db, queueRowId, 'failed', {
        ignored_paths: JSON.stringify(hygiene.ignored || []),
        stderr: `integration worktree preparation failed: ${error?.message || error}`,
      });
      return {
        state: 'error',
        error: `integration worktree preparation failed: ${error?.message || error}`,
        hygiene,
      };
    }
    const afterPrepare = await inspectIntegrationWorktree({ integrationWorktree, runGit });
    if (!afterPrepare.ok) {
      setTransactionState(db, queueRowId, 'failed', {
        ignored_paths: JSON.stringify(afterPrepare.ignored || []),
        stderr: `integration worktree failed strict hygiene after preparation: ${[...afterPrepare.dirty, ...afterPrepare.inProgress].join(', ')}`,
      });
      return { state: 'error', error: 'integration worktree failed strict hygiene after preparation', hygiene: afterPrepare };
    }
    if (afterPrepare.ignored?.length) {
      setTransactionState(db, queueRowId, 'planned', {
        ignored_paths: JSON.stringify([...new Set(afterPrepare.ignored.map(_normalizeRepoPath))]),
      });
    }
    const unchanged = await runGit(projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], { timeout: 10_000 });
    if (!unchanged.ok || unchanged.stdout.toLowerCase() !== canonicalTip) {
      setTransactionState(db, queueRowId, 'failed', { stderr: 'canonical tip changed after lock acquisition' });
      return { state: 'error', error: 'canonical tip changed after lock acquisition' };
    }

    const mergeBase = await runGit(projectRoot, ['merge-base', canonicalTip, runCommit], { timeout: 15_000 });
    if (!mergeBase.ok || !mergeBase.stdout) {
      return { state: 'error', error: 'locked canonical/run merge base unreadable' };
    }
    const attributedRunParent = mergeBase.stdout.toLowerCase();
    const runChangedPaths = await changedPathsForCommit(projectRoot, attributedRunParent, runCommit, runGit);
    const ignoredRunLogPaths = runChangedPaths.filter(_isIgnoredCompletionLogPath);
    const commitShape = await inspectCommitParents(projectRoot, runCommit, runGit);
    if (!commitShape.ok) {
      setTransactionState(db, queueRowId, 'failed', { stderr: commitShape.error });
      return { state: 'error', reason: 'run_commit_parent_unreadable', error: commitShape.error };
    }
    const selectiveApplyExpected = ignoredRunLogPaths.length > 0 || commitShape.parents.length > 1;

    // Prove the branch can merge before making the integration worktree enter
    // an apply state. `merge-tree --write-tree` performs Git's recursive merge
    // calculation without changing refs, index, or worktree files.
    const mergeCheck = await runGit(projectRoot, ['merge-tree', '--write-tree', '--name-only', canonicalTip, runCommit], { timeout: 120_000 });
    if (!mergeCheck.ok && mergeCheck.status === 1) {
      const reportedConflictFiles = mergeCheck.stdout.split(/\r?\n/).map(line => line.trim())
        .filter(line => line && !/^[0-9a-f]{40,64}$/i.test(line) && !/^Auto-merging /i.test(line) && !/^CONFLICT /i.test(line));
      const conflictFiles = reportedConflictFiles.filter(path => !_isIgnoredCompletionLogPath(path));
      if (reportedConflictFiles.length > 0 && conflictFiles.length === 0 && selectiveApplyExpected) {
        log(`[worktree-integration] q${queueRowId}: merge preflight conflicts only in ignored legacy completion logs; continuing selective apply`);
      } else {
        const stderr = [mergeCheck.stderr, mergeCheck.stdout].filter(Boolean).join('\n');
        const alreadyPublished = await settleIfAlreadyPublished(true);
        if (alreadyPublished) return alreadyPublished;
        observeBoundedPublisher({
          ...shadowPublicationContext,
          sourceSite: 'worktree-run-integration:merge-preflight-conflict',
          eventType: PUBLICATION_SHADOW_EVENTS.CONFLICT_DETECTED,
          observationKey: `integration-conflict:${queueRowId}:${runCommit}:${canonicalTip}:preflight`,
          payload: { writer: 'worktree-run-integration', conflictingPaths: conflictFiles, candidatePreserved: true, canonicalTip },
        });
        setTransactionState(db, queueRowId, 'failed', { conflict_files: JSON.stringify(conflictFiles), stderr });
        const reason = { state: 'FINALIZING_BLOCKED', reason: 'run_branch_conflict', headline: RUN_BRANCH_CONFLICT_COPY, evidence: { runBranch: ownership.runBranch, conflictingPaths: conflictFiles, stderr } };
        writeTerminalIntegrationConflict(db, queueRowId, reason);
        transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CONFLICT, { cleanupError: `run_branch_conflict: ${conflictFiles.join(', ')}`, force: true });
        return { state: 'conflict', reason: 'run_branch_conflict', conflictFiles, stderr, cleanAbort: true, message: RUN_BRANCH_CONFLICT_COPY };
      }
    } else if (!mergeCheck.ok) {
      return { state: 'error', error: `merge preflight failed: ${mergeCheck.stderr || mergeCheck.stdout}` };
    }

    setTransactionState(db, queueRowId, 'applying');
    const canFastForward = (await runGit(projectRoot, ['merge-base', '--is-ancestor', canonicalTip, runCommit], { timeout: 15_000 })).ok;
    let mainline = null;
    if (commitShape.parents.length > 1 && (!canFastForward || ignoredRunLogPaths.length > 0)) {
      mainline = await resolveRunMergeMainline({
        projectRoot, runCommit, canonicalTip, parents: commitShape.parents, runGit,
      });
      if (!mainline.ok) {
        setTransactionState(db, queueRowId, 'failed', { stderr: mainline.error });
        return { state: 'error', reason: 'run_merge_mainline_unresolved', error: mainline.error };
      }
      // The selected parent is contained by canonical, but the common ancestor
      // is the patch boundary for the entire run, including earlier commits.
    }
    const needsSelectiveApply = !canFastForward || ignoredRunLogPaths.length > 0 || mainline?.merge === true;
    const lineage = await runGit(projectRoot, ['log', '--reverse', `--format=%H%x00%s%x00${RUN_ID_GIT_FORMAT}`, `${canonicalTip}..${runCommit}`], {
      timeout: 30_000, retainFullOutput: true,
    });
    if (!lineage.ok || lineage.stdoutTruncated) {
      return { state: 'error', error: 'run commit lineage unreadable' };
    }
    const runCommits = lineage.stdout.split(/\r?\n/).filter(Boolean).map(line => {
      const [hash, subject, runIdField] = line.split('\0');
      return { hash, subject, runIds: parseRunIds(runIdField) };
    });
    let method;
    let apply;
    if (canFastForward && !needsSelectiveApply) {
      method = 'fast_forward';
      apply = await runGit(integrationWorktree, ['merge', '--ff-only', runCommit], { timeout: 120_000 });
    } else {
      // Keep the persisted method compatible with patch-equivalence verification;
      // the Git operation now applies the entire run rather than picking its tip.
      method = 'cherry_pick';
      const exclusions = ignoredRunLogPaths.map(path => `:(exclude)${_normalizeRepoPath(path)}`);
      const patch = await runGit(projectRoot, [
        'diff', '--binary', '--full-index', attributedRunParent, runCommit, '--', '.', ...exclusions,
      ], { timeout: 120_000, trimOutput: false, retainFullOutput: true });
      if (!patch.ok || patch.stdoutTruncated) {
        return { state: 'error', error: gitError('selective integration patch generation failed', patch).message };
      }
      apply = patch.stdout
        ? await runGit(integrationWorktree, ['apply', '--3way', '--index', '-'], {
            timeout: 300_000,
            input: patch.stdout,
          })
        : { ok: true, status: 0, stdout: '', stderr: '', error: null };
    }
    if (!apply.ok) {
      const conflicts = await runGit(integrationWorktree, ['diff', '--name-only', '--diff-filter=U'], {
        timeout: 30_000,
        retainFullOutput: true,
      });
      const conflictingPaths = conflicts.ok ? conflicts.stdout.split(/\r?\n/).filter(Boolean) : [];
      if (needsSelectiveApply) await runGit(integrationWorktree, ['reset', '--hard', canonicalTip], { timeout: 60_000 });
      const cleanAfterAbort = await inspectIntegrationWorktree({ integrationWorktree, runGit });
      const stderr = [apply.stderr, apply.stdout, cleanAfterAbort.ok ? '' : 'abort did not restore clean worktree'].filter(Boolean).join('\n');
      if (conflictingPaths.length === 0) {
        setTransactionState(db, queueRowId, 'failed', { conflict_files: '[]', stderr });
        return {
          state: 'error',
          reason: 'integration_apply_failed',
          error: `integration apply failed without a file conflict: ${stderr || 'Git returned a non-zero status'}`,
          cleanAbort: cleanAfterAbort.ok,
        };
      }
      const alreadyPublished = await settleIfAlreadyPublished(true);
      if (alreadyPublished) return alreadyPublished;
      observeBoundedPublisher({
        ...shadowPublicationContext,
        sourceSite: 'worktree-run-integration:apply-conflict',
        eventType: PUBLICATION_SHADOW_EVENTS.CONFLICT_DETECTED,
        observationKey: `integration-conflict:${queueRowId}:${runCommit}:${canonicalTip}:apply`,
        payload: { writer: 'worktree-run-integration', conflictingPaths, candidatePreserved: true, cleanAbort: cleanAfterAbort.ok, canonicalTip },
      });
      setTransactionState(db, queueRowId, 'failed', { conflict_files: JSON.stringify(conflictingPaths), stderr });
      const reason = { state: 'FINALIZING_BLOCKED', reason: 'run_branch_conflict', headline: RUN_BRANCH_CONFLICT_COPY, evidence: { runBranch: ownership.runBranch, conflictingPaths, stderr } };
      writeTerminalIntegrationConflict(db, queueRowId, reason);
      transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CONFLICT, { cleanupError: `run_branch_conflict: ${formatBoundedPathPreview(conflictingPaths)}`, force: true });
      emitTelemetrySafely(emitTelemetry, recordIsolationTelemetry(db, {
        slug: lifecycle.slug, queueRowId, eventType: 'integration-conflict', severity: 'error',
        detail: RUN_BRANCH_CONFLICT_COPY, metadata: { runCommit, canonicalTip, conflictingPaths, cleanAbort: cleanAfterAbort.ok },
      }));
      return { state: 'conflict', reason: 'run_branch_conflict', conflictFiles: conflictingPaths, stderr, cleanAbort: cleanAfterAbort.ok, message: RUN_BRANCH_CONFLICT_COPY };
    }

    if (needsSelectiveApply) {
      const ignored = ignoredRunLogPaths.map(_normalizeRepoPath);
      const meaningful = await runGit(integrationWorktree, ['diff', '--cached', '--quiet'], { timeout: 30_000 });
      if (meaningful.ok) {
        await runGit(integrationWorktree, ['reset', '--hard', canonicalTip], { timeout: 60_000 });
        return await recordAlreadyDone({
          mutexHeld: true, mode: ignoredRunLogPaths.length ? 'ignored-log-only' : 'patch-already-reachable',
          citedCommit: canonicalTip,
          ignoredRunLogPaths: ignored,
          canonicalTip,
        });
      }
      const original = await runGit(projectRoot, ['show', '-s', '--format=%an%n%ae%n%aI%n%B', runCommit], {
        timeout: 30_000, trimOutput: false, retainFullOutput: true,
      });
      if (!original.ok || original.stdoutTruncated) {
        await runGit(integrationWorktree, ['reset', '--hard', canonicalTip], { timeout: 60_000 });
        return { state: 'error', error: 'run commit authorship/message unreadable' };
      }
      const [authorName, authorEmail, authorDate, subject, ...bodyLines] = original.stdout.split(/\r?\n/);
      const lineageSummary = runCommits.map(commit => `${commit.hash} ${commit.subject}`).join('\n');
      const body = bodyLines.join('\n').trim();
      const message = `${subject}\n\nIntegrated run commits:\n${lineageSummary}${body ? `\n\n${body}` : ''}\n`;
      const selectiveCommit = await runGit(integrationWorktree, [
        'commit', `--author=${authorName} <${authorEmail}>`, `--date=${authorDate}`, '-F', '-',
        ...runTrailerArgs(runCommits.flatMap(commit => commit.runIds), ownership.launchAttemptId || row.launch_attempt_id),
      ], { timeout: 120_000, input: message });
      if (!selectiveCommit.ok) {
        await runGit(integrationWorktree, ['reset', '--hard', canonicalTip], { timeout: 60_000 });
        return { state: 'error', error: gitError('selective integration commit failed', selectiveCommit).message };
      }
    }

    await observeIntegrationPoint(onIntegrationPoint, 'candidate-applied-before-identity', {
      project: row.project, projectRoot: resolve(projectRoot), queueRowId: Number(queueRowId),
      canonicalRef, canonicalTip, runCommit, integrationWorktree, method, mutexOwner: Number(queueRowId), casAttempt,
    });
    const appliedHead = await runGit(integrationWorktree, ['rev-parse', '--verify', 'HEAD'], { timeout: 10_000 });
    if (!appliedHead.ok) return { state: 'error', error: 'integration HEAD unreadable after apply' };
    const integratedCommit = appliedHead.stdout.toLowerCase();
    if (method === 'fast_forward' && integratedCommit !== runCommit) return { state: 'error', error: 'fast-forward did not preserve run commit identity' };
    observeBoundedPublisher({
      ...shadowPublicationContext,
      sourceSite: 'worktree-run-integration:candidate-built',
      eventType: PUBLICATION_SHADOW_EVENTS.PREPARED_CANDIDATE,
      observationKey: `integration-prepared:${queueRowId}:${runCommit}:${canonicalTip}:${casAttempt}`,
      payload: { writer: 'worktree-run-integration', preparedCommit: integratedCommit, preparationBase: canonicalTip, method, casAttempt },
    });
    await observeIntegrationPoint(onIntegrationPoint, 'candidate-built', {
      project: row.project, projectRoot: resolve(projectRoot), queueRowId: Number(queueRowId),
      canonicalRef, canonicalTip, runCommit, integratedCommit, integrationWorktree,
      method, mutexOwner: Number(queueRowId), casAttempt,
    });
    // Persist the candidate identity BEFORE canonical publication. If the process
    // dies immediately after publication, startup recovery can still compare
    // this exact hash with git truth and finish the row write idempotently.
    setTransactionState(db, queueRowId, 'applying', { integrated_commit_hash: integratedCommit, integration_method: method });
    await observeIntegrationPoint(onIntegrationPoint, 'candidate-persisted', {
      project: row.project, projectRoot: resolve(projectRoot), queueRowId: Number(queueRowId),
      canonicalRef, canonicalTip, runCommit, integratedCommit, method,
      transactionState: 'applying', mutexOwner: Number(queueRowId), casAttempt,
    });
    const verification = await verifyIntegrationCandidate({
      projectRoot, integrationWorktree, baselineCommit, runHead: runCommit,
      mergeCommit: integratedCommit, canonicalTip, promptNumber, requirePromptTag,
      verifyCommand: worktreeConfig?.verify || null, spawnVerify, repositoryAuthority: ownership,
      integrationMethod: method, ignoredPaths: ignoredRunLogPaths, runGit,
      attributedRunParent,
    });
    const failure = recordCandidateVerification(db, queueRowId, verification, integratedCommit);
    if (failure) return failure;
    setTransactionState(db, queueRowId, 'applying', {
      verification_evidence: JSON.stringify({
        ...verification,
        canonicalTip, integratedCommit, runCommit, runCommits, integrationMethod: method, casAttempt,
      }),
    });
    await observeIntegrationPoint(onIntegrationPoint, 'candidate-verified', {
      project: row.project, projectRoot: resolve(projectRoot), queueRowId: Number(queueRowId),
      canonicalRef, canonicalTip, runCommit, integratedCommit, method,
      verification, transactionState: 'applying', mutexOwner: Number(queueRowId), casAttempt,
    });
    const stillLocked = await runGit(projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], { timeout: 10_000 });
    if (!stillLocked.ok || stillLocked.stdout.toLowerCase() !== canonicalTip) {
      const foundTip = stillLocked.ok ? stillLocked.stdout.toLowerCase() : 'unreadable';
      if (casAttempt < boundedCasAttempts && stillLocked.ok) {
        observeBoundedPublisher({
          ...shadowPublicationContext,
          sourceSite: 'worktree-run-integration:upstream-moved',
          eventType: PUBLICATION_SHADOW_EVENTS.UPSTREAM_MOVED,
          observationKey: `integration-upstream-moved:${queueRowId}:${runCommit}:${canonicalTip}:${foundTip}`,
          payload: { writer: 'worktree-run-integration', from: canonicalTip, to: foundTip, casAttempt },
        });
        log(`[worktree-integration] q${queueRowId}: canonical tip moved ${canonicalTip.slice(0, 12)} -> ${foundTip.slice(0, 12)} before publication; rebuilding candidate (${casAttempt}/${boundedCasAttempts})`);
        continue;
      }
      setTransactionState(db, queueRowId, 'failed', { stderr: `canonical tip changed before compare-and-swap (expected ${canonicalTip}, found ${foundTip})` });
      return { state: 'error', error: 'canonical tip changed before compare-and-swap' };
    }
    await observeIntegrationPoint(onIntegrationPoint, 'canonical-tip-rechecked', {
      project: row.project, projectRoot: resolve(projectRoot), queueRowId: Number(queueRowId),
      canonicalRef, canonicalTip, runCommit, integratedCommit, method,
      mutexOwner: Number(queueRowId), casAttempt,
    });
    observeBoundedPublisher({
      ...shadowPublicationContext,
      sourceSite: 'worktree-run-integration:canonical-writer-attempted',
      eventType: PUBLICATION_SHADOW_EVENTS.WRITER_ATTEMPTED,
      observationKey: `integration-writer:${queueRowId}:${runCommit}:${canonicalTip}:${casAttempt}`,
      payload: { writer: 'worktree-run-integration', preparedCommit: integratedCommit, expectedCanonicalTip: canonicalTip, casAttempt },
    });
    const cas = await publishCanonicalCommitWithAuthorityRouting({
      projectRoot, canonicalRef, newCommit: integratedCommit, expectedOldCommit: canonicalTip,
      caller: `worktree-run-integration:q${Number(queueRowId)}:exact`, runGit,
      worktreePath: ownership?.worktreePath, log,
    });
    if (!cas.ok) {
      const contention = cas.code === 'CANONICAL_PUBLISH_CONTENTION'
        || /cannot lock ref|expected .* but found|moved before publication/i.test(`${cas.stderr || ''} ${cas.stdout || ''}`);
      if (contention && casAttempt < boundedCasAttempts) {
        log(`[worktree-integration] q${queueRowId}: canonical CAS lost; rebuilding candidate (${casAttempt}/${boundedCasAttempts})`);
        continue;
      }
      const failureReason = canonicalPublicationFailure(cas);
      setTransactionState(db, queueRowId, 'failed', {
        stderr: failureReason,
        publication_evidence: JSON.stringify(publicationFailureEvidence(cas)),
      });
      if (cas.code === 'PUBLICATION_WRITER_GATE_REFUSED' && isIdentityHydrationDeferral(cas.writerGate)) {
        return holdIntegrationForPublicationIdentity({ db, queueRowId, ownership, runCommit, writerGate: cas.writerGate, log });
      }
      return { state: 'error', error: failureReason, writerGate: cas.writerGate || null };
    }
    await observeIntegrationPoint(onIntegrationPoint, 'canonical-published', {
      project: row.project, projectRoot: resolve(projectRoot), queueRowId: Number(queueRowId),
      canonicalRef, canonicalTipBefore: canonicalTip, canonicalTipAfter: integratedCommit,
      runCommit, integratedCommit, method, publicationMode: cas.publicationMode,
      mutexOwner: Number(queueRowId), casAttempt,
    });
    persistPublicationConcern(db, queueRowId, cas);
    setTransactionState(db, queueRowId, 'master_updated', {
      integrated_commit_hash: integratedCommit,
      integration_method: method,
      publication_evidence: JSON.stringify({
        canonicalRef, expectedOldCommit: canonicalTip, publishedCommit: integratedCommit,
        publicationMode: cas.publicationMode, casAttempt, runCommit, attributedRunParent, runCommits,
      }),
    });
    await observeIntegrationPoint(onIntegrationPoint, 'transaction-publication-recorded', {
      project: row.project, projectRoot: resolve(projectRoot), queueRowId: Number(queueRowId),
      canonicalRef, canonicalTipBefore: canonicalTip, canonicalTipAfter: integratedCommit,
      runCommit, integratedCommit, method, transactionState: 'master_updated',
      mutexOwner: Number(queueRowId), casAttempt,
    });
    const canonicalWorktreeSync = await syncCanonicalCheckoutAfterCas({
      projectRoot,
      project: lifecycle.slug,
      canonicalRef,
      previousTip: canonicalTip,
      newTip: integratedCommit,
      worktreeConfig,
      log,
      syncCanonicalWorktree,
    });
    surfaceCanonicalCheckoutSync({
      db, projectRoot, project: lifecycle.slug, canonicalRef,
      upstreamRef: publicationUpstreamRef, previousTip: canonicalTip,
      newTip: integratedCommit, syncResult: canonicalWorktreeSync,
      emitTelemetry, log,
    });

    const persist = () => {
      db.prepare(`UPDATE prompts SET run_commit_hash = ?, integrated_commit_hash = ?, integration_method = ?,
        integration_base_hash = ?, integrated_at = ?, integration_push_state = 'integrated-awaiting-push'
        WHERE id = ?`).run(runCommit, integratedCommit, method, canonicalTip, nowIso(), Number(queueRowId));
      setTransactionState(db, queueRowId, 'row_recorded');
      mergeRowMetadata(db, queueRowId, {
        worktreeIntegration: {
          state: 'integrated', implementationCommit: runCommit, integrationCommit: integratedCommit,
          integrationMethod: method, canonicalRef, canonicalTipBeforeIntegration: canonicalTip,
          changedPaths: verification.changedPaths, promptTagPresent: verification.promptTagPresent,
          ignoredRunLogPaths,
          attributedRunParent, runCommits,
          canonicalWorktreeSync,
        },
      });
      transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.INTEGRATED, { force: true });
    };
    if (typeof db.transaction === 'function') db.transaction(persist).immediate(); else persist();
    await observeIntegrationPoint(onIntegrationPoint, 'row-evidence-written', {
      project: row.project, projectRoot: resolve(projectRoot), queueRowId: Number(queueRowId),
      canonicalRef, canonicalTipBefore: canonicalTip, canonicalTipAfter: integratedCommit,
      runCommit, integratedCommit, method, transactionState: 'row_recorded',
      mutexOwner: Number(queueRowId), casAttempt,
    });
    if (cleanupBranch) {
      await observeIntegrationPoint(onIntegrationPoint, 'cleanup-started', {
        project: row.project, projectRoot: resolve(projectRoot), queueRowId: Number(queueRowId),
        canonicalRef, canonicalTipAfter: integratedCommit, runCommit, integratedCommit,
        method, mutexOwner: Number(queueRowId), casAttempt,
      });
    }
    const cleanup = cleanupBranch
      ? await cleanupIntegratedRunBranch({ db, projectRoot, queueRowId, worktreeConfig, runGit, verifyOwner, ownerIsLive: async () => false })
      : null;
    const result = buildIntegrationResult({ implementationCommit: runCommit, integrationCommit: integratedCommit, canonicalRef });
    log(`[worktree-integration] q${queueRowId}: exact ${runCommit.slice(0, 12)} integrated as ${integratedCommit.slice(0, 12)} (${method})`);
    return { state: 'integrated', result, verification, integrationMethod: method, cleanup, canonicalWorktreeSync };
    }
  } finally {
    release();
  }
}

// #7173 — the integration-side half of the source→bundle contract. Finalization
// judges the run's own commit; this judges the CHECKOUT the integration produced,
// which is what the tunnel and the phone actually read. The two are not the same
// question: a run can settle as commits-already-reachable with no diff of its own
// and still be the moment stale source became canonical. Detection only — it
// records what it found and leaves exactly one rebuild request behind; it never
// builds, commits, or blocks the integration it observed.
function stampIntegrationBundleFreshness({ db, projectRoot, queueRowId, projectMeta = null, changedPaths = [], log = () => {} }) {
  if (!db || !projectRoot || queueRowId == null) return null;
  try {
    const pairs = resolveBuiltBundlePairs(projectMeta);
    const stale = [];
    for (const pair of pairs) {
      const identity = bundleIdentityInWorkingTree({ repoRoot: projectRoot, pair });
      if (identity?.status !== 'stale') continue;
      const recovery = bundleRecoveryAction(pair);
      stale.push({
        label: pair.label,
        srcDir: pair.srcDir,
        distDir: pair.distDir,
        reason: identity.reason,
        instruction: recovery.instruction,
        integratedSource: identity.sourceFingerprint,
        bundleSource: identity.manifestFingerprint,
      });
    }
    // Whether this run's own diff touched the source only changes the wording of
    // the record, never whether the drift is reported.
    const touchedByThisRun = bundlePairsTouchedBySource({ changedFiles: changedPaths, projectMeta }).map((pair) => pair.srcDir);
    const reconciled = reconcileBundleRebuilds({ repoRoot: projectRoot, projectMeta });
    const record = {
      checkedAt: nowIso(),
      stale: stale.length > 0,
      bundles: stale,
      touchedByThisRun,
      rebuildRequestIds: reconciled.pending.map((request) => request.id),
    };
    mergeRowMetadata(db, queueRowId, { bundleFreshness: record });
    if (stale.length) {
      log(`[worktree-integration] q${queueRowId}: served bundle behind integrated source — ${stale[0].instruction}`);
    }
    return record;
  } catch {
    // Freshness reporting is observation, not authority: it must never turn a
    // completed integration into a failure.
    return null;
  }
}

export async function integrateIsolatedRun(options = {}) {
  try {
    const result = await integrateRunCommitTransaction(options);
    if (result?.state === 'error' || result?.state === 'verification-failed') {
      const reason = result.error
        || result.verification?.problems?.join('; ')
        || `Integration ended in ${result.state}.`;
      recordIntegrationFailureEvidence(options.db, options.queueRowId, reason, {
        resultState: result.state,
        publication: result.writerGate ? { writerGate: result.writerGate } : null,
      });
    } else if (result?.state === 'integrated' || result?.state === 'already-done') {
      const freshness = stampIntegrationBundleFreshness({
        db: options.db,
        projectRoot: options.projectRoot,
        queueRowId: options.queueRowId,
        projectMeta: options.projectMeta ?? null,
        changedPaths: Array.isArray(result.changedPaths) ? result.changedPaths : [],
        log: options.log || (() => {}),
      });
      if (freshness) result.bundleFreshness = freshness;
    }
    return result;
  } catch (error) {
    recordIntegrationFailureEvidence(options.db, options.queueRowId, error?.message || String(error), {
      resultState: 'threw',
    });
    throw error;
  }
}

const EXPLICIT_NONE_REPAIR_SCAN_LIMIT = 25;

function explicitNoneMisclassificationSql({ project, queueRowId }) {
  const clauses = [];
  const params = [];
  if (queueRowId != null) {
    clauses.push('id = ?');
    params.push(Number(queueRowId));
  } else {
    const attribution = `%${EXPLICIT_NONE_MISCLASSIFICATION_ERROR}%`;
    const catchAll = `%${EXPLICIT_NONE_MISCLASSIFICATION_FAILURE}%`;
    clauses.push(`(error LIKE ? OR terminal_reason LIKE ? OR error LIKE ? OR terminal_reason LIKE ? OR terminal_reason LIKE '%WORKTREE_INTEGRATION_ERROR%')`);
    params.push(attribution, attribution, catchAll, catchAll);
    clauses.push(`LOWER(COALESCE(expected_outcome, '')) = 'none'`);
  }
  if (project) {
    clauses.push('project = ?');
    params.push(project);
  }
  return { clauses, params };
}

export async function repairMisclassifiedExplicitNoneNoChange({
  db,
  projectRoot = null,
  queueRowId = null,
  project = null,
  limit = EXPLICIT_NONE_REPAIR_SCAN_LIMIT,
  runGit = defaultRunGit,
  processExit = null,
  settle = null,
  dryRun = false,
  log = () => {},
} = {}) {
  const boundedLimit = Math.min(EXPLICIT_NONE_REPAIR_SCAN_LIMIT, Math.max(1, Number(limit) || EXPLICIT_NONE_REPAIR_SCAN_LIMIT));
  const columns = promptColumns(db);
  if (!columns.has('expected_outcome') || !columns.has('terminal_reason')) {
    return { scanned: 0, repaired: [], refused: [{ reason: 'schema-missing-expected-outcome-or-terminal-reason' }], limit: boundedLimit };
  }
  const { clauses, params } = explicitNoneMisclassificationSql({ project, queueRowId });
  const rows = db.prepare(`
    SELECT *
      FROM prompts
     WHERE ${clauses.join(' AND ')}
     ORDER BY id DESC
     LIMIT ?
  `).all(...params, queueRowId != null ? 1 : boundedLimit);
  const repaired = [];
  const refused = [];
  for (const candidate of rows) {
    const metadata = parseRowMetadata(candidate);
    const match = matchesExplicitNoneMisclassification({ row: candidate, metadata });
    if (match.alreadyRepaired) {
      refused.push({ queueRowId: Number(candidate.id), reason: 'already-repaired' });
      continue;
    }
    if (!match.matched) {
      refused.push({ queueRowId: Number(candidate.id), reason: match.reason, review: true });
      continue;
    }
    const classified = classifyExplicitNoneTerminalReport({ row: candidate });
    if (!classified.present || !classified.successful) {
      refused.push({ queueRowId: Number(candidate.id), reason: classified.present ? 'report-not-successful-no-change' : 'structured-report-missing', review: true });
      continue;
    }
    const lifecycle = getRunLifecycle(db, candidate.id);
    const ownership = lifecycle?.ownership;
    if (!ownership?.baselineCommit || !ownership?.canonicalRef) {
      refused.push({ queueRowId: Number(candidate.id), reason: 'ownership-incomplete', review: true });
      continue;
    }
    const root = projectRoot || ownership.canonicalRoot || ownership.projectRoot || null;
    if (!root) {
      refused.push({ queueRowId: Number(candidate.id), reason: 'project-root-unresolved', review: true });
      continue;
    }
    const storedProcess = processExit || metadata?.worktreeIntegration?.processExit || {
      exitCode: candidate.exit_code == null ? 0 : Number(candidate.exit_code),
      signal: candidate.exit_signal || null,
      killedByMonitor: false,
    };
    if (dryRun) {
      const repositoryProof = await proveOwnedRunHasNoRepositoryDelta({
        projectRoot: root,
        ownership,
        row: candidate,
        runGit,
        allowAbsentWorktree: true,
      });
      const decision = decideExplicitNoneNoChange({
        row: candidate,
        metadata,
        processExit: storedProcess,
        repositoryProof,
        attributedCommit: resolveAttributedRunCommit(db, candidate, candidate.id),
      });
      if (!decision.apply || !decision.authoritativeShippedNoChange) {
        refused.push({
          queueRowId: Number(candidate.id),
          reason: decision.reason || 'repair-refused',
          review: true,
        });
        continue;
      }
      repaired.push(Number(candidate.id));
      continue;
    }
    const settlement = await trySettleExplicitNoneBeforeAttribution({
      db,
      projectRoot: root,
      queueRowId: candidate.id,
      row: candidate,
      lifecycle,
      ownership,
      processExit: storedProcess,
      runGit,
      log,
      cleanupBranch: false,
      attributedCommit: null,
      allowAbsentWorktree: true,
    });
    if (!settlement.apply) {
      refused.push({
        queueRowId: Number(candidate.id),
        reason: settlement.reason || 'repair-refused',
        review: true,
      });
      continue;
    }
    if (columns.has('error')) {
      const errorText = String(candidate.error || '');
      if (errorText.includes('no exact verified run commit attributed')
          || errorText.includes('isolated-run-integration-failed')) {
        db.prepare('UPDATE prompts SET error = NULL WHERE id = ?').run(Number(candidate.id));
      }
    }
    if (typeof settle === 'function' && settlement.outcome?.authoritativeShippedNoChange) {
      const verdict = settle({
        queueRowId: Number(candidate.id),
        outcome: settlement.outcome,
        row: candidate,
      });
      if (verdict && verdict.changed === false && verdict.rejected) {
        refused.push({
          queueRowId: Number(candidate.id),
          reason: verdict.reason || 'settlement-refused',
          review: true,
        });
        continue;
      }
    }
    repaired.push(Number(candidate.id));
  }
  return { scanned: rows.length, repaired, refused, limit: boundedLimit };
}

function terminalReasonForRow(row) {
  try { return row?.terminal_reason ? JSON.parse(row.terminal_reason) : null; } catch { return null; }
}

function retryMetadataForRow(row) {
  try {
    const metadata = row?.metadata ? JSON.parse(row.metadata) || {} : {};
    return metadata.worktreeIntegrationRetry || {};
  } catch { return {}; }
}

function retryBackoffMs(attempts) {
  return RETRYABLE_INTEGRATION_BACKOFF_MS[Math.min(Math.max(0, attempts - 1), RETRYABLE_INTEGRATION_BACKOFF_MS.length - 1)];
}

/**
 * #6059 — a row parked by an integration conflict. Recognised from EITHER the
 * durable status or the terminal reason, because an operator action can settle
 * one before the other and neither alone is a safe sole signal.
 */
export function isBlockedIntegrationRow(row, reason = terminalReasonForRow(row)) {
  const status = String(row?.status || '').trim().toLowerCase();
  const state = String(reason?.state || '').trim().toUpperCase();
  return status === 'finalizing_blocked'
    || (state === 'FINALIZING_BLOCKED' && String(reason?.reason || '') === 'run_branch_conflict');
}

/**
 * Ask — without merging anything — whether a blocked row's work has since
 * landed on canonical by another route, and settle it when it has. Returns
 * { resolved, outcome, skipped } and mutates nothing when the answer is no.
 */
export async function reconcileBlockedIntegrationRow({
  db, projectRoot, row, runGit = defaultRunGitAsync, log = () => {},
  emitTelemetry = () => {}, settle = null,
} = {}) {
  const lifecycle = getRunLifecycle(db, row.id);
  if (!lifecycle?.ownership?.runBranch) return { resolved: false, skipped: 'missing-run-identity' };
  // Cleanup deferral changes resource bookkeeping without resolving the work.
  // Keep that blocked row eligible for publication-only reconciliation. Actual
  // integration/abandonment still fences replay at integrated/cleaned/orphaned.
  if (lifecycle.state !== RUN_LIFECYCLE_STATES.CONFLICT
      && !(lifecycle.state === RUN_LIFECYCLE_STATES.CLEANUP_PENDING
        && row.status === 'finalizing_blocked')) {
    return { resolved: false, skipped: `lifecycle-${lifecycle.state}` };
  }
  const outcome = await integrateRunCommitTransaction({
    db, projectRoot, queueRowId: row.id, runGit, log, emitTelemetry,
    cleanupBranch: false, reconcileOnly: true,
  });
  if (!['integrated', 'already-done'].includes(outcome.state)) {
    return { resolved: false, outcome, skipped: outcome.state === 'still-blocked' ? null : outcome.state };
  }
  log(`[worktree-integration] q${row.id}: blocked row reconciled as ${outcome.state} (${outcome.mode || 'integrated'}) — its work is already on canonical`);
  const settled = typeof settle !== 'function'
    || (await settle({ row: db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.id), outcome })) !== false;
  return { resolved: settled, outcome };
}

/**
 * Bounded recovery for integrations that were prevented by transient
 * integration-worktree contamination. This deliberately checks hygiene before
 * calling the writer: the writer records its own failed transaction, but a
 * still-dirty machine-owned worktree is not an integration attempt.
 */
export async function retryRetryableIntegrations({
  db, projectRoot, project = null, isPaused = () => false, settle = null,
  maxAttempts = DEFAULT_RETRYABLE_INTEGRATION_ATTEMPTS, now = () => Date.now(),
  // #7191 - this sweep runs on the server thread from a timer, and it drives
  // integrateRunCommitTransaction. Its executor must be the worker-backed one.
  runGit = defaultRunGitAsync, readGit = runGit, log = () => {}, emitTelemetry = () => {},
} = {}) {
  ensureIntegrationTransactionSchema(db);
  if (!db || !projectRoot || isPaused()) return { attempted: [], skipped: [], settled: [], paused: true };
  const rows = db.prepare(`SELECT * FROM prompts
    WHERE integrated_commit_hash IS NULL AND terminal_reason IS NOT NULL
      AND LOWER(COALESCE(status, '')) NOT IN ('cancelled', 'canceled')
      ${project ? 'AND project = ?' : ''}
    ORDER BY id ASC`).all(...(project ? [project] : []));
  const result = { attempted: [], skipped: [], settled: [], reconciledBlocked: [], paused: false };
  for (const row of rows) {
    if (isPaused()) { result.paused = true; break; }
    const reason = terminalReasonForRow(row);
    // #8335 — a run parked only because the writer gate was still reading the
    // repository's identity is retried like any transient integration error,
    // not reconciled read-only like a conflict: its work never reached canonical.
    const publicationIdentityPending = isPublicationIdentityPendingReason(reason);
    // #6059 — a run_branch_conflict row is parked, not finished. When the same
    // change later lands on canonical out-of-band (operator cherry-pick, so a
    // REWRITTEN hash), the row must resolve as shipped instead of sitting in
    // finalizing_blocked forever. Reconcile-only: this asks whether the work is
    // already reachable by ancestry or by stable patch id and never starts a
    // merge — an unattended background merge is the operator's call, not ours.
    if (!publicationIdentityPending && isBlockedIntegrationRow(row, reason)) {
      const reconciled = await reconcileBlockedIntegrationRow({
        db, projectRoot, row, runGit: readGit, log, emitTelemetry, settle,
      });
      if (reconciled.resolved) result.reconciledBlocked.push(row.id);
      else if (reconciled.skipped) result.skipped.push({ queueRowId: row.id, reason: reconciled.skipped });
      continue;
    }
    if (reason?.state !== 'WORKTREE_INTEGRATION_ERROR' || reason?.retryable !== true) continue;
    const retry = retryMetadataForRow(row);
    const attempts = Number(retry.attempts || 0);
    if (attempts >= maxAttempts) { result.skipped.push({ queueRowId: row.id, reason: 'attempt-limit' }); continue; }
    const lastAttemptMs = Date.parse(retry.lastAttemptAt || '');
    if (Number.isFinite(lastAttemptMs) && now() < lastAttemptMs + retryBackoffMs(attempts)) {
      result.skipped.push({ queueRowId: row.id, reason: 'backoff' });
      continue;
    }
    const lifecycle = getRunLifecycle(db, row.id);
    const runBranch = lifecycle?.ownership?.runBranch;
    const runCommit = String(row.run_commit_hash || row.commit_verified_hash || '').trim();
    if (!runBranch || !/^[0-9a-f]{7,64}$/i.test(runCommit)) {
      result.skipped.push({ queueRowId: row.id, reason: 'missing-run-identity' });
      continue;
    }
    const branchExists = await readGit(projectRoot, ['rev-parse', '--verify', `refs/heads/${runBranch}^{commit}`], { timeout: 10_000 });
    const reachable = branchExists.ok
      ? await readGit(projectRoot, ['merge-base', '--is-ancestor', runCommit, `refs/heads/${runBranch}`], { timeout: 15_000 })
      : null;
    if (!branchExists.ok || !reachable?.ok) {
      result.skipped.push({ queueRowId: row.id, reason: 'run-branch-unreachable' });
      continue;
    }
    const hygiene = await inspectIntegrationWorktree({ integrationWorktree: integrationWorktreePathFor(projectRoot), runGit });
    if (!hygiene.ok) {
      // Do not mutate metadata, terminal reason, or transaction state: a human
      // or another integration owns this worktree until it is clean again.
      result.skipped.push({ queueRowId: row.id, reason: 'integration-worktree-not-clean' });
      continue;
    }
    const attemptedAt = new Date(now()).toISOString();
    mergeRowMetadata(db, row.id, { worktreeIntegrationRetry: {
      attempts: attempts + 1,
      lastAttemptAt: attemptedAt,
      nextRetryAt: new Date(now() + retryBackoffMs(attempts + 1)).toISOString(),
    } });
    result.attempted.push(row.id);
    const outcome = await integrateRunCommitTransaction({
      db, projectRoot, queueRowId: row.id, attributedCommit: runCommit,
      runGit, log, emitTelemetry, cleanupBranch: false,
    });
    if (outcome.state === 'integrated' || outcome.state === 'already-done') {
      const settled = typeof settle !== 'function'
        || (await settle({ row: db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.id), outcome })) !== false;
      if (settled) result.settled.push(row.id);
    } else {
      // #8335 — q12993's two retries (05:16Z, 05:32Z) ended without a trace.
      log(`[worktree-integration] retry q${row.id}: attempt ${attempts + 1}/${maxAttempts} did not land — state=${outcome.state} ${outcome.error || outcome.reason || ''}`.trim());
    }
  }
  return result;
}

// ── crash recovery (the durable transaction makes every seam decidable) ─────

/**
 * A process died during integration. Because the ref only ever advances via
 * CAS, recovery is decidable: if the run's head (current or superseded) is
 * reachable from the canonical tip, the integration LANDED — heal the record.
 * Otherwise nothing advanced — the run stays finalizing for a clean re-run.
 */
function recoverInterruptedIntegrationLegacy({ db, projectRoot, queueRowId, runGit = defaultRunGit, log = () => {} }) {
  const lifecycle = getRunLifecycle(db, queueRowId);
  const ownership = lifecycle?.ownership;
  if (!ownership || lifecycle.state !== RUN_LIFECYCLE_STATES.FINALIZING) {
    return { state: 'not-applicable', lifecycleState: lifecycle?.state || null };
  }
  const canonicalRef = canonicalRefForBranch(ownership.canonicalRef);
  const tipProbe = runGit(projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], { timeout: 10_000 });
  if (!tipProbe.ok) return { state: 'error', error: `cannot resolve ${canonicalRef}` };
  const canonicalTip = tipProbe.stdout.toLowerCase();
  const headProbe = runGit(projectRoot, ['rev-parse', '--verify', `refs/heads/${ownership.runBranch}^{commit}`], { timeout: 10_000 });
  if (!headProbe.ok) return { state: 'error', error: `run branch ${ownership.runBranch} is missing` };
  const runHead = headProbe.stdout.toLowerCase();
  const reachable = runGit(projectRoot, ['merge-base', '--is-ancestor', runHead, canonicalTip], { timeout: 15_000 });
  if (!reachable.ok) {
    log(`[worktree-integration] q${queueRowId}: interrupted integration did NOT advance the ref — safe to re-integrate`);
    return { state: 'not-advanced', canonicalTip, runHead };
  }
  // The ref advanced and contains the work: find the queue-owned merge commit.
  const mergeProbe = runGit(projectRoot, [
    'rev-list', '--max-count=1', '--merges', '--ancestry-path', `${runHead}..${canonicalTip}`, '--reverse',
  ], { timeout: 30_000 });
  const integrationCommit = mergeProbe.ok ? (mergeProbe.stdout.split(/\r?\n/).filter(Boolean)[0] || canonicalTip) : canonicalTip;
  const result = buildIntegrationResult({ implementationCommit: runHead, integrationCommit, canonicalRef });
  mergeRowMetadata(db, queueRowId, {
    worktreeIntegration: { state: 'integrated', ...result, healedByStartupRepair: true },
  });
  transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.INTEGRATED);
  log(`[worktree-integration] q${queueRowId}: startup repair healed integration → ${integrationCommit.slice(0, 12)}`);
  return { state: 'healed', result };
}

export async function recoverInterruptedIntegration({ db, projectRoot, queueRowId, runGit = defaultRunGit, log = () => {} }) {
  ensureIntegrationTransactionSchema(db);
  const tx = transactionForRow(db, queueRowId);
  if (!tx) return { state: 'not-applicable', reason: 'no-transaction' };
  // An interrupted publication can be healed from reachability. A rejected
  // candidate already has a verification decision; replay it until an explicit retry.
  const verification = parsedEvidence(tx.verification_evidence);
  if (verification?.verifyRun && verification.ok === false) return { state: 'verification-failed', verification };
  const recoveryRow = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(queueRowId));
  observeOperatorRecovery({
    sourceSite: 'worktree-run-integration:interrupted-recovery-inspection',
    repositoryPath: projectRoot,
    project: recoveryRow?.project || tx.project,
    queueRowId: Number(queueRowId),
    attemptId: recoveryRow?.owner_session_id || recoveryRow?.sandbox_session_id || `attempt-${Number(tx.attempt_number || 1)}`,
    candidateCommit: tx.run_commit_hash || recoveryRow?.commit_verified_hash || null,
    targetRemote: 'origin',
    targetRef: tx.canonical_ref,
    baselineCommit: tx.observed_canonical_tip || recoveryRow?.initial_head || null,
    row: recoveryRow,
    transaction: tx,
    eventType: PUBLICATION_SHADOW_EVENTS.RECOVERY_OBSERVED,
    observationKey: `interrupted-recovery:${queueRowId}:${tx.id}:${tx.logged_state || tx.state || 'unknown'}`,
    payload: { writer: 'recoverInterruptedIntegration', transactionState: tx.logged_state || tx.state || null, inspectionOnly: true },
  });
  const tip = runGit(projectRoot, ['rev-parse', '--verify', `${tx.canonical_ref}^{commit}`], { timeout: 10_000 });
  if (!tip.ok) return { state: 'error', error: `cannot resolve ${tx.canonical_ref}` };
  const canonicalTip = tip.stdout.toLowerCase();

    if (tx.integrated_commit_hash) {
    const containsIntegrated = runGit(projectRoot, ['merge-base', '--is-ancestor', tx.integrated_commit_hash, canonicalTip], { timeout: 15_000 });
    if (containsIntegrated.ok) {
      const row = db.prepare(`SELECT integrated_commit_hash, integration_push_state, push_confirmed_at
        FROM prompts WHERE id = ?`).get(Number(queueRowId));
      if (!row?.integrated_commit_hash) {
        db.prepare(`UPDATE prompts SET run_commit_hash = ?, integrated_commit_hash = ?, integration_method = ?,
          integration_base_hash = ?, integrated_at = COALESCE(integrated_at, ?),
          integration_push_state = COALESCE(integration_push_state, 'integrated-awaiting-push') WHERE id = ?`)
          .run(tx.run_commit_hash, tx.integrated_commit_hash, tx.integration_method, tx.observed_canonical_tip, nowIso(), Number(queueRowId));
      }
      setTransactionState(db, queueRowId, 'master_updated', {
        integrated_commit_hash: tx.integrated_commit_hash,
        integration_method: tx.integration_method,
        publication_evidence: tx.publication_evidence || JSON.stringify({
          canonicalRef: tx.canonical_ref,
          expectedOldCommit: tx.observed_canonical_tip,
          publishedCommit: tx.integrated_commit_hash,
          canonicalTipObservedDuringRecovery: canonicalTip,
          recoveredFromGitTruth: true,
        }),
      });
      setTransactionState(db, queueRowId, 'row_recorded');
      const lifecycle = getRunLifecycle(db, queueRowId);
      if (lifecycle && lifecycle.state !== RUN_LIFECYCLE_STATES.CLEANED) transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.INTEGRATED, { force: true });
      const cleanup = await cleanupIntegratedRunBranch({ db, projectRoot, queueRowId, runGit });
      const publicationSatisfied = row?.integration_push_state === 'not-required'
        || (row?.integration_push_state === 'pushed' && Boolean(row?.push_confirmed_at));
      if (publicationSatisfied) setTransactionState(db, queueRowId, 'complete', {}, { projectRoot, runGit });
      const result = buildIntegrationResult({ implementationCommit: tx.run_commit_hash, integrationCommit: tx.integrated_commit_hash, canonicalRef: tx.canonical_ref });
      log(`[worktree-integration] q${queueRowId}: transaction recovery reconciled ${tx.logged_state || tx.state || 'log-only'} from git truth`);
      return { state: 'healed', result, cleanup };
    }
  }

  const blocked = db.prepare('SELECT status FROM prompts WHERE id = ?').get(Number(queueRowId));
  if (String(blocked?.status || '').toLowerCase() === 'finalizing_blocked') {
    return { state: 'blocked', reason: 'run_branch_conflict', retryable: false };
  }
  setTransactionState(db, queueRowId, 'planned', { observed_canonical_tip: canonicalTip, stderr: null });
  return { state: 'not-advanced', canonicalTip, runCommit: tx.run_commit_hash, retryable: true };
}

/**
 * Exact-hash reachability shared by interrupted-integration recovery and the
 * terminal settlement gate. Keeping this one implementation is important:
 * both callers must agree about whether Git says an integration landed.
 */
export function verifyExactCommitReachability({
  projectRoot,
  canonicalRef,
  commits = [],
  runGit = defaultRunGit,
} = {}) {
  const ref = String(canonicalRef || '').trim();
  const candidates = [...new Set((Array.isArray(commits) ? commits : [commits])
    .map(value => String(value || '').trim().toLowerCase())
    .filter(value => /^[0-9a-f]{7,64}$/.test(value)))];
  if (!projectRoot || !ref) {
    return { ok: false, canonicalRef: ref || null, canonicalTip: null, reachableCommit: null, commits: candidates, error: 'canonical-ref-unavailable' };
  }
  const tip = runGit(projectRoot, ['rev-parse', '--verify', `${ref}^{commit}`], { timeout: 10_000 });
  if (!tip.ok) {
    return { ok: false, canonicalRef: ref, canonicalTip: null, reachableCommit: null, commits: candidates, error: tip.stderr || tip.stdout || 'canonical-tip-unreadable' };
  }
  // q7228 — a timeout on any one candidate's ancestry check is not proof that
  // candidate is unreachable; it is proof the question was never answered.
  // Keep checking the remaining candidates (one of them may answer cleanly),
  // but remember that an unknown was seen so the final verdict says "unknown"
  // rather than the false "commit-not-reachable".
  let sawUnknown = false;
  let lastUnknownProbe = null;
  for (const candidate of candidates) {
    const reachable = runGit(projectRoot, ['merge-base', '--is-ancestor', candidate, tip.stdout], { timeout: 15_000 });
    if (reachable.ok) {
      return {
        ok: true,
        canonicalRef: ref,
        canonicalTip: String(tip.stdout || '').trim().toLowerCase(),
        reachableCommit: candidate,
        commits: candidates,
        error: null,
      };
    }
    if (isUnknownProbe(reachable)) {
      sawUnknown = true;
      lastUnknownProbe = reachable;
    }
  }
  if (sawUnknown) {
    const diagnostics = probeUnknownDiagnostics(lastUnknownProbe);
    return {
      ok: false,
      unknown: true,
      canonicalRef: ref,
      canonicalTip: String(tip.stdout || '').trim().toLowerCase(),
      reachableCommit: null,
      commits: candidates,
      error: `ancestry-observation-unknown: ${describeProbeUnknown(lastUnknownProbe)}`,
      diagnostics,
    };
  }
  return {
    ok: false,
    canonicalRef: ref,
    canonicalTip: String(tip.stdout || '').trim().toLowerCase(),
    reachableCommit: null,
    commits: candidates,
    error: candidates.length ? 'commit-not-reachable' : 'commit-unavailable',
  };
}

/**
 * Launch-safe counterpart used by post-publish settlement evidence. The result
 * contract is identical to verifyExactCommitReachability, but every Git probe
 * is dispatched through the async executor rather than the synchronous seam.
 */
export async function verifyExactCommitReachabilityAsync({
  projectRoot,
  canonicalRef,
  commits = [],
  runGit = defaultRunGitAsync,
} = {}) {
  const ref = String(canonicalRef || '').trim();
  const candidates = [...new Set((Array.isArray(commits) ? commits : [commits])
    .map(value => String(value || '').trim().toLowerCase())
    .filter(value => /^[0-9a-f]{7,64}$/.test(value)))];
  if (!projectRoot || !ref) {
    return { ok: false, canonicalRef: ref || null, canonicalTip: null, reachableCommit: null, commits: candidates, error: 'canonical-ref-unavailable' };
  }
  const tip = await runGit(projectRoot, ['rev-parse', '--verify', `${ref}^{commit}`], { timeout: 10_000 });
  if (!tip.ok) {
    return { ok: false, canonicalRef: ref, canonicalTip: null, reachableCommit: null, commits: candidates, error: tip.stderr || tip.stdout || 'canonical-tip-unreadable' };
  }
  let sawUnknown = false;
  let lastUnknownProbe = null;
  for (const candidate of candidates) {
    const reachable = await runGit(projectRoot, ['merge-base', '--is-ancestor', candidate, tip.stdout], { timeout: 15_000 });
    if (reachable.ok) {
      return {
        ok: true,
        canonicalRef: ref,
        canonicalTip: String(tip.stdout || '').trim().toLowerCase(),
        reachableCommit: candidate,
        commits: candidates,
        error: null,
      };
    }
    if (isUnknownProbe(reachable)) {
      sawUnknown = true;
      lastUnknownProbe = reachable;
    }
  }
  if (sawUnknown) {
    const diagnostics = probeUnknownDiagnostics(lastUnknownProbe);
    return {
      ok: false,
      unknown: true,
      canonicalRef: ref,
      canonicalTip: String(tip.stdout || '').trim().toLowerCase(),
      reachableCommit: null,
      commits: candidates,
      error: `ancestry-observation-unknown: ${describeProbeUnknown(lastUnknownProbe)}`,
      diagnostics,
    };
  }
  return {
    ok: false,
    canonicalRef: ref,
    canonicalTip: String(tip.stdout || '').trim().toLowerCase(),
    reachableCommit: null,
    commits: candidates,
    error: candidates.length ? 'commit-not-reachable' : 'commit-unavailable',
  };
}

/**
 * An exception after the canonical CAS must not reverse Git truth into a
 * partial/failed settlement. This is deliberately exact-hash ancestry only:
 * either the transaction's applied commit or (for a fast-forward interrupted
 * at the narrow pre-record seam) its run commit must be contained by the
 * canonical ref before the caller may keep the successful verdict path.
 */
export async function recoverAppliedIntegrationAfterError({
  db, projectRoot, queueRowId, error = null, runGit = defaultRunGit, log = () => {},
} = {}) {
  ensureIntegrationTransactionSchema(db);
  let tx = transactionForRow(db, queueRowId);
  if (!tx) return null;
  const candidates = [tx.integrated_commit_hash, tx.run_commit_hash]
    .map(value => String(value || '').trim().toLowerCase())
    .filter((value, index, all) => /^[0-9a-f]{7,64}$/.test(value) && all.indexOf(value) === index);
  const reachability = verifyExactCommitReachability({
    projectRoot,
    canonicalRef: tx.canonical_ref,
    commits: candidates,
    runGit,
  });
  const reachableCommit = reachability.reachableCommit;
  if (!reachableCommit) return null;

  // The writer persists integrated_commit_hash before its CAS, so this fallback
  // is only for the fast-forward seam or legacy transactions missing that
  // field. It is safe because exact ancestry was just proven above.
  if (!tx.integrated_commit_hash) {
    tx = setTransactionState(db, queueRowId, 'applying', {
      integrated_commit_hash: reachableCommit,
      integration_method: tx.integration_method || 'fast_forward',
    });
  }
  const recovery = await recoverInterruptedIntegration({ db, projectRoot, queueRowId, runGit, log });
  if (recovery.state !== 'healed') return null;
  const message = error?.message || String(error || 'unknown integration error');
  log(`[worktree-integration] q${queueRowId}: post-error reachability proved ${reachableCommit.slice(0, 12)} on canonical; preserving shipped settlement (${message})`);
  return {
    state: 'integrated',
    result: recovery.result,
    cleanup: recovery.cleanup,
    recovery: true,
    recoveredFromError: message,
    settlementVerdict: 'shipped',
  };
}

// ── Phase 3: completion projection (A — M — P) ───────────────────────────────

export async function projectionUpstreamTarget(projectRoot, canonicalRef, runGit, runGitAsync, publicationContract = null) {
  let trackingRef, remote, remoteRef;
  if (publicationContract?.reviewOnly) {
    remote = publicationContract.remote;
    remoteRef = `refs/heads/${publicationContract.branch}`;
    trackingRef = `refs/remotes/${remote}/${publicationContract.branch}`;
  } else {
    const probe = await runGitAsync(projectRoot, [
      'for-each-ref', '--format=%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)', canonicalRef,
    ], { timeout: 10_000 });
    if (!probe?.ok) return null;
    [trackingRef, remote, remoteRef] = String(probe.stdout || '').trim().split('\0');
  }
  if (!trackingRef?.startsWith('refs/remotes/') || !remote || !remoteRef?.startsWith('refs/heads/')) return null;
  const fetch = await runGitAsync(projectRoot, ['fetch', '--no-tags', remote, remoteRef], { timeout: 120_000 });
  if (!fetch?.ok) {
    return {
      trackingRef, remote, remoteRef, tipCommit: null,
      error: fetch?.stderr || fetch?.stdout || 'upstream fetch failed',
    };
  }
  const tip = await runGitAsync(projectRoot, ['rev-parse', '--verify', `${trackingRef}^{commit}`], { timeout: 10_000 });
  const tipCommit = String(tip?.stdout || '').trim().toLowerCase();
  if (!tip?.ok || !/^[0-9a-f]{40}$/.test(tipCommit)) {
    return { trackingRef, remote, remoteRef, tipCommit: null, error: `cannot resolve refreshed ${trackingRef}` };
  }
  return { trackingRef, remote, remoteRef, tipCommit };
}

async function completionProjectionTargetSnapshot(projectRoot, paths, runGit) {
  const normalizedPaths = [...new Set((paths || []).map(_normalizeRepoPath).filter(Boolean))];
  const status = await runGit(projectRoot, [
    'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...normalizedPaths,
  ], { timeout: 30_000, trimOutput: false });
  if (!status.ok) return { ok: false, error: gitError('completion projection target inspection failed', status).message };
  const dirty = Boolean(String(status.stdout || '').replace(/\0/g, '').trim());
  const hashes = {};
  const contents = new Map();
  for (const relativePath of normalizedPaths) {
    const filePath = join(projectRoot, ...relativePath.split('/'));
    let content;
    try { content = await readFile(filePath); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    contents.set(relativePath, content);
    hashes[relativePath] = content ? createHash('sha256').update(content).digest('hex') : null;
  }
  let diff = '';
  if (dirty) {
    const diffResult = await runGit(projectRoot, [
      'diff', 'HEAD', '--no-ext-diff', '--unified=3', '--', ...normalizedPaths,
    ], { timeout: 30_000, trimOutput: false });
    diff = diffResult.ok ? String(diffResult.stdout || '').slice(0, 24_000) : '';
    for (const path of normalizedPaths.filter(path => status.stdout.includes(`?? ${path}`))) {
      if (contents.has(path) && contents.get(path)) diff += `\n${path} (untracked):\n${contents.get(path).toString('utf8').slice(0, 24_000)}`;
    }
  }
  const staged = await runGit(projectRoot, ['diff', '--cached', '--no-ext-diff', '--', ...normalizedPaths], { trimOutput: false, retainFullOutput: true });
  if (!staged.ok) return { ok: false, error: 'completion-log index inspection failed' };
  hashes.index = createHash('sha256').update(staged.stdout || '').digest('hex');
  return { ok: true, clean: !dirty, status: String(status.stdout || ''), hashes, paths: normalizedPaths, diff };
}

export function buildCompletionLogEntry({
  promptNumber, description = '', status = 'completed', implementationCommit = null,
  integrationCommit = null, filesChanged = [], queueRowId, runner = 'unknown',
  model = 'unknown', tokens = 'unknown', notes = '', sourceNode = null, now = new Date(),
  canonicalRow = null, canonicalEvidence = null,
}) {
  const writeVerdict = deriveCompletionLogWriteVerdict({
    queueRowId,
    row: canonicalRow,
    canonicalEvidence,
    agentStatus: status,
  });
  const statusLine = writeVerdict.statusLine;
  const projectedCommit = writeVerdict.commitHash || implementationCommit || null;
  const projectionNote = notes || `Projected post-integration; integration merge ${integrationCommit ? integrationCommit.slice(0, 12) : 'n/a'}.`;
  const narrative = [
    projectionNote,
    writeVerdict.reportedStatus ? `Agent reported: ${writeVerdict.reportedStatus}.` : '',
    writeVerdict.reason === 'outside-orbit-unverified' ? 'Outside Orbit; canonical status unverified.' : '',
  ].filter(Boolean).join(' ');
  return [
    `## PROMPT #${promptNumber ?? `q${queueRowId}`} — ${String(description || 'Isolated worktree run').slice(0, 100)}`,
    `**Status:** ${statusLine}`,
    `**Date:** ${now.toISOString()}`,
    `**Commit:** ${projectedCommit || 'none'}`,
    `**Files changed:** ${filesChanged.length ? filesChanged.join(', ') : 'none'}`,
    ...(sourceNode ? [`**Source Node:** ${sourceNode}`] : []),
    `**Queue Row ID:** q${queueRowId}`,
    `**Runner:** ${runner}`,
    `**Model:** ${model}`,
    `**Tokens:** ${tokens}`,
    `**Notes:** ${narrative}`,
    '',
    '---',
    '',
  ].join('\n');
}

/**
 * Bind completion projection to the integration outcome rather than to one
 * particular finalizer path. A terminal settlement can win the race with the
 * process-exit finalizer; callers still have to project an integrated result
 * before honoring an "already terminal" early return.
 */
export async function projectCompletionAfterIntegration({
  integrationOutcome,
  ...projectionOptions
} = {}) {
  if (!integrationOutcome
      || !['integrated', 'already-done'].includes(integrationOutcome.state)) {
    return { state: 'not-applicable', reason: 'integration did not land' };
  }
  return projectCompletionEntry(projectionOptions);
}

/**
 * Project AFTER integration through the existing tracked-file publication
 * funnel. Its extracted log family and isolated index build P without opening
 * the canonical checkout's working tree or index for write.
 *
 * HARD RULE (spec failure condition): this function NEVER writes prompts
 * status/verdict fields and NEVER mutates metadata.worktreeIntegration — a
 * projection failure leaves the task INTEGRATED and is retryable. The task
 * verdict references M; only display may reference P.
 *
 * Returns { state: 'projected'|'already-projected'|'retryable-failure'|'not-applicable', ... }
 */
export async function projectCompletionEntry({
  db, projectRoot, queueRowId, promptNumber = null, description = '',
  worktreeConfig = null,
  filesChanged = [], runner = 'unknown', model = 'unknown',
  tokens = 'unknown', notes = '', sourceNode = null,
  logRelativePath = 'COMPLETION_LOG.md', runGit = defaultRunGit, runGitAsync = asyncGitFor(runGit), log = () => {},
  maxCasRetries = DEFAULT_CAS_RETRIES,
  prepareTimeoutMs = 30_000, explicitRetry = false, prepareOnly = false,
  emitTelemetry = () => {},
} = {}) {
  let lifecycle = getRunLifecycle(db, queueRowId);
  let ownership = lifecycle?.ownership;
  projectRoot = ownership?.repositoryRoot || projectRoot;
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(queueRowId));
  let metadata = {};
  try { metadata = row?.metadata ? JSON.parse(row.metadata) || {} : {}; } catch { metadata = {}; }
  // Every return path below must leave metadata.worktreeProjection recording
  // its outcome — 'projected'/'already-projected' via recordEvidence() further
  // down (which stamps `state` itself), everything else via this fallback so
  // a finished run can never end with no projection record at all (#7644).
  // Deferred identity hydration is intentionally not a failed projection.
  const recordUnresolvedProjectionState = (result) => {
    if (!result || ['projected', 'already-projected', 'deferred'].includes(result.state)) return result;
    try {
      mergeRowMetadata(db, queueRowId, {
        worktreeProjection: {
          state: result.state || 'retryable-failure',
          reason: result.reason || null,
          error: result.error || null,
          code: result.code || null,
          at: new Date().toISOString(),
        },
      });
    } catch (metaErr) {
      log(`[worktree-projection] q${queueRowId}: failed to record ${result.state || 'unknown'} outcome — ${metaErr?.message || metaErr}`);
    }
    return result;
  };
  const integration = metadata.worktreeIntegration || (prepareOnly && row?.integrated_commit_hash
    ? { integrationCommit: row.integrated_commit_hash } : null);
  const integrationCommit = row?.integrated_commit_hash || integration?.integrationCommit
    || (integration?.mode === 'commits-already-reachable' ? integration.citedCommit : '');
  const driftEvidenceReady = prepareOnly && /^[a-f0-9]{7,64}$/i.test(String(integrationCommit || '').trim())
    && ['completed', 'partial', 'failed'].includes(row?.status);
  if (!ownership && driftEvidenceReady) {
    const boundary = projectRepositoryBoundary(projectRoot);
    if (!boundary) return { state: 'not-applicable', reason: 'repository boundary unavailable' };
    projectRoot = boundary.repositoryRoot;
    ownership = { ...boundary,
      canonicalRef: await resolveCanonicalRefAsync({ projectRoot,
        configuredBranch: worktreeConfig?.canonicalBranch, runGit: runGitAsync }) };
    lifecycle = { slug: row.project, ownership };
  }
  const writeVerdict = deriveCompletionLogWriteVerdict({ queueRowId, row });
  const runCommit = String(row?.run_commit_hash || row?.commit_verified_hash
    || integration?.implementationCommit
    || (integration?.mode === 'commits-already-reachable' ? integration.citedCommit : '')
    || '').trim().toLowerCase();
  const implementationCommit = /^[a-f0-9]{7,64}$/.test(runCommit) ? runCommit : null;
  let projectionFiles = Array.isArray(filesChanged) ? filesChanged : [];
  if (integration?.mode === 'commits-already-reachable' && implementationCommit) {
    // There is no integration diff when the run pushed its own commit first.
    // Read the run commit itself, rather than writing "Files changed: none".
    const changed = await runGitAsync(projectRoot, [
      'diff-tree', '--root', '--no-commit-id', '--name-only', '-r', implementationCommit,
    ], { timeout: 30_000 });
    if (!changed.ok) {
      return recordUnresolvedProjectionState({
        state: 'retryable-failure',
        error: gitError('run commit files unavailable for completion projection', changed).message,
      });
    }
    projectionFiles = changed.stdout.split(/\r?\n/).map(path => path.trim()).filter(Boolean);
  }
  // Projection is downstream of INTEGRATION and orthogonal to worktree teardown:
  // it writes the shared log through the existing publication funnel and never
  // touches the run worktree or the run branch. CLEANUP_PENDING therefore has to
  // be projectable. Integration calls cleanupIntegratedRunBranch before the
  // finalizer ever reaches projection, and every deferred teardown outcome (a
  // non-clean cleanup observation, an expired slot lease, an inconclusive
  // inspection) parks the run there — under parallel load that is the normal
  // shape, not an anomaly. Treating it as ineligible returned 'not-applicable',
  // which schedules no retry, and the entry was lost. The gate that actually
  // protects canonical history is the `integration` presence check below: a run
  // that never integrated has no worktreeIntegration record in any lifecycle
  // state, so widening this set cannot invent history.
  const projectionLifecycleReady = driftEvidenceReady || [
    RUN_LIFECYCLE_STATES.INTEGRATED,
    RUN_LIFECYCLE_STATES.CLEANUP_PENDING,
    RUN_LIFECYCLE_STATES.CLEANED,
  ].includes(lifecycle?.state);
  if (!ownership || !integration || !projectionLifecycleReady) {
    const reason = !integration
      ? 'no integration result'
      : (!ownership ? 'no ownership record' : `lifecycle ${lifecycle?.state || 'missing'}`);
    log(`[worktree-projection] q${queueRowId}: NOT APPLICABLE — ${reason} `
      + `(lifecycle=${lifecycle?.state || 'missing'}, ownership=${ownership ? 'present' : 'absent'}, `
      + `integration=${integration ? 'present' : 'absent'})`);
    return recordUnresolvedProjectionState({ state: 'not-applicable', reason });
  }
  if (metadata.worktreeProjection?.projectionCommit && !explicitRetry) {
    const reason = 'metadata already records a projection commit';
    log(`[worktree-projection] q${queueRowId}: ALREADY PROJECTED — ${reason}`);
    return {
      state: 'already-projected',
      reason,
      projectionCommit: metadata.worktreeProjection.projectionCommit,
    };
  }
  const resolvedSourceNode = String(
    sourceNode
    || metadata.canonicalRunIdentity?.sourceNode
    || metadata.sourceNode
    || ownership.sourceNode
    || 'local',
  ).trim() || 'local';
  const projectionContract = resolvePublicationContract({ row });
  if (projectionContract.reviewOnly && projectionContract.actionable) {
    return recordUnresolvedProjectionState({ state: 'retryable-failure', error: projectionContract.actionable });
  }
  const canonicalRef = canonicalRefForBranch(projectionContract.reviewOnly ? projectionContract.branch : ownership.canonicalRef);
  const relativeLegacyLog = _normalizeRepoPath(ownership?.projectRelativePath
    ? `${ownership.projectRelativePath}/${logRelativePath}` : logRelativePath);
  if (!relativeLegacyLog || relativeLegacyLog.split('/').includes('..')) {
    log(`[worktree-projection] q${queueRowId}: RETRYABLE FAILURE — invalid log path ${logRelativePath}`);
    return recordUnresolvedProjectionState({ state: 'retryable-failure', reason: 'invalid log path', error: `invalid log path ${logRelativePath}` });
  }
  const recordEvidence = (projectionCommit, relativeLog, {
    healed = false,
    projectionSource = 'shared-log+db',
    receipt = null,
    state = 'projected',
  } = {}) => {
    const noChange = resolveAuthoritativeNoChange({
      row: { ...(row || {}), metadata },
      integration,
      report: {
        status: row?.report_status || writeVerdict.status,
        summary: row?.report_summary || notes,
        files: projectionFiles,
      },
    });
    const effectiveStatus = noChange.authoritative ? 'completed' : writeVerdict.status;
    const evidence = recordCompletionEvidenceSafely(db, {
      queueRowId,
      project: lifecycle.slug,
      promptNumber,
      launchAttemptId: row?.launch_attempt_id ?? row?.launchAttemptId ?? null,
      status: effectiveStatus,
      commitHash: noChange.authoritative
        ? 'none'
        : (implementationCommit || writeVerdict.commitHash || 'none'),
      summary: noChange.authoritative ? noChange.headline : notes,
      finalState: noChange.authoritative ? noChange.finalState : writeVerdict.status,
      source: projectionSource === 'runtime-db' ? 'runtime-db' : 'isolated-worktree-integration',
      expectedOutcome: row?.expected_outcome ?? row?.expectedOutcome ?? null,
      evidence: {
        integrationCommit: integration.integrationCommit || null,
        filesChanged: projectionFiles,
        runner,
        model,
        tokens,
        expectedOutcome: row?.expected_outcome ?? row?.expectedOutcome ?? null,
        ...(noChange.authoritative ? {
          terminalReason: noChange.terminalReason,
          authoritativeNoChange: noChange.decision,
        } : {}),
      },
    }, {
      onConflict: diagnostic => log(`[worktree-projection] q${queueRowId}: rejected contradictory terminal evidence ${JSON.stringify(diagnostic)}`),
    });
    mergeRowMetadata(db, queueRowId, {
      worktreeProjection: {
        state,
        source: projectionSource,
        projectionCommit,
        logRelativePath: relativeLog,
        projectedAfterIntegration: integration.integrationCommit || null,
        evidenceId: evidence.row?.id || null,
        sourceNode: resolvedSourceNode,
        healed,
        receipt,
        at: new Date().toISOString(),
      },
    });
    return evidence;
  };

  const prepared = {
    publicationContract: projectionContract,
    projectRoot, projectSlug: lifecycle.slug, canonicalRef, relativeLegacyLog, worktreePath: ownership.worktreePath,
    entry: buildCompletionLogEntry({
      promptNumber, description, status: writeVerdict.status, implementationCommit,
      integrationCommit: integration.integrationCommit || null, filesChanged: projectionFiles,
      queueRowId, runner, model, tokens, notes, sourceNode: resolvedSourceNode, canonicalRow: row,
    }),
    promptLabel: normalizeCompletionPromptNumber(promptNumber ?? `q${queueRowId}`),
    authority: { queueRowId, row, canonicalEvidence: writeVerdict.canonicalEvidence },
    recordEvidence, recordUnresolvedProjectionState,
  };
  if (prepareOnly) return { state: 'prepared', prepared };
  const outcome = await publishPreparedCompletionEntries({
    db, projectRoot, entries: [prepared], runGit, runGitAsync, log, emitTelemetry,
    worktreeConfig, prepareTimeoutMs, maxCasRetries,
    message: `chore: completion log for prompt #${promptNumber ?? `q${queueRowId}`} [orbit-auto]`,
  });
  return recordUnresolvedProjectionState(outcome);
}

// Drift builds all row entries before taking ONE existing publication turn.
// Preparation and the evidence callbacks are shared with per-run finalization.
export async function projectCompletionEntries({ entries = [], projectSlug, ...options } = {}) {
  const prepared = [];
  const skipped = [];
  for (const entry of entries) {
    if (options.isCurrent?.() === false) return { state: 'superseded', stale: true, added: 0 };
    const row = options.db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(entry.queueRowId));
    if (resolvePublicationContract({ row }).reviewOnly) {
      // A review log belongs to its review ref; never mix it into the ordinary
      // canonical batch. Reuse the existing per-row publication turn.
      const result = await projectCompletionEntry({ ...options, ...entry, explicitRetry: true });
      skipped.push({ queueRowId: entry.queueRowId, promptNumber: entry.promptNumber, ...result });
      continue;
    }
    const integration = parseRowMetadata(row).worktreeIntegration || {};
    const commit = row?.integrated_commit_hash || integration.integrationCommit
      || (integration.mode === 'commits-already-reachable' ? integration.citedCommit : '');
    if (!/^[a-f0-9]{7,64}$/i.test(String(commit || '').trim())) {
      skipped.push({ queueRowId: entry.queueRowId, promptNumber: entry.promptNumber, reason: 'no integration evidence' });
      continue;
    }
    const result = await projectCompletionEntry({ ...options, ...entry, explicitRetry: true, prepareOnly: true });
    if (result.state === 'prepared') prepared.push(result.prepared);
    else skipped.push({ queueRowId: entry.queueRowId, promptNumber: entry.promptNumber, ...result });
  }
  if (!prepared.length) return { state: 'already-projected', added: 0, skipped };
  const result = await publishPreparedCompletionEntries({
    ...options, projectRoot: prepared[0].projectRoot, entries: prepared,
    message: `[orbit skip] completion-log drift: ${prepared.length} entries for ${projectSlug}`,
  });
  for (const entry of prepared) entry.recordUnresolvedProjectionState(result);
  return { ...result, skipped };
}


export const COMPLETION_RESIDUE_CONDITION = 'completion-log-residue';

export function chooseCompletionLogResidue({ db, incidentId, action, actor = 'dashboard-operator' }) {
  if (!['keep', 'discard'].includes(action)) throw new Error('Choose keep as operator text or discard.');
  const incident = db.prepare(`SELECT * FROM autonomy_stall_incidents
    WHERE id = ? AND condition_id = ? AND cleared_at IS NULL`).get(Number(incidentId), COMPLETION_RESIDUE_CONDITION);
  if (!incident) throw new Error('Active completion-log residue decision not found.');
  const metadata = JSON.parse(incident.metadata_json || '{}');
  metadata.decision = { action, actor, hashes: metadata.hashes };
  db.prepare('UPDATE autonomy_stall_incidents SET metadata_json = ? WHERE id = ? AND cleared_at IS NULL')
    .run(JSON.stringify(metadata), incident.id);
  return { ok: true, project: incident.project, action };
}

async function publishPreparedCompletionEntries({
  db, projectRoot, entries, message, worktreeConfig,
  runGit = defaultRunGit, runGitAsync = asyncGitFor(runGit), log = () => {},
  emitTelemetry = () => {}, prepareTimeoutMs = 30_000, maxCasRetries = DEFAULT_CAS_RETRIES,
  isCurrent = () => true,
}) {
  const first = entries[0];
  const { canonicalRef, relativeLegacyLog, projectSlug } = first;
  if (entries.some(entry => entry.projectRoot !== projectRoot
      || entry.canonicalRef !== canonicalRef || entry.relativeLegacyLog !== relativeLegacyLog)) {
    return { state: 'retryable-failure', error: 'completion batch spans different repository log families' };
  }
  const paths = [relativeLegacyLog, relativeLegacyLog.replace(/\.md$/i, '') + '.archive.md'];
  const instanceKey = `${projectSlug}:${resolve(projectRoot)}:${relativeLegacyLog}`;
  let targetFence;
  let residueDecision;
  let added = 0;
  let writerGate;
  let gateOutcome = 'completion-projection-push-refused';
  const refuse = result => { const error = new Error(result.error); error.projectionResult = result; throw error; };
  try {
    writerGate = authorizePublicationMutation({ repositoryPath: projectRoot,
      writerSite: 'worktree-run-integration:completion-projection-push' });
    if (!writerGatePermitsMutation(writerGate) && writerGate?.result === WRITER_GATE_RESULTS.PROPOSAL_ONLY) {
      const runtime = publicationWriterGateRuntime();
      const lane = runtime?.store?.latestLane?.(writerGate.repositoryIdentity);
      if (lane?.mode === LANE_MODES.AUTHORITY) {
        const eligibility = deriveAuthorityWorkspaceEligibility({ db: runtime.store.db || db,
          repositoryIdentity: writerGate.repositoryIdentity, worktreePath: first.worktreePath,
          workspaceGeneration: lane.workspaceGeneration });
        writerGate = authorizePublicationMutation({ repositoryPath: projectRoot,
          writerSite: 'worktree-run-integration:completion-projection-push', requestedWriter: 'authority',
          authorityGeneration: lane.authorityGeneration, workspaceGeneration: lane.workspaceGeneration,
          workspaceEligible: eligibility.eligible === true });
      }
    }
    if (!writerGatePermitsMutation(writerGate)) return {
      state: writerGate?.reason === 'repository identity hydration pending' ? 'deferred' : 'retryable-failure',
      code: 'PUBLICATION_WRITER_GATE_REFUSED', reason: writerGate?.reason || writerGate?.result,
      error: `completion projection publication refused (${writerGate?.reason || writerGate?.result})`, added: 0,
    };
    const upstream = await projectionUpstreamTarget(projectRoot, canonicalRef, runGit, runGitAsync, first.publicationContract);
    if (upstream?.error) return { state: 'retryable-failure', error: upstream.error };
    const branch = canonicalRef.replace(/^refs\/heads\//, '');
    const project = {
      ...(first.publicationContract?.reviewOnly ? { publicationContract: first.publicationContract } : {}),
      gitPublish: { mode: upstream ? 'push-upstream' : 'commit-only', remote: upstream?.remote, branch },
      settings: { worktree: worktreeConfig || {} },
    };
    const outcome = await publishCanonicalTrackedChange({
      projectRoot, projectSlug, project, canonicalRef, paths, message, runGit: runGitAsync,
      maxAttempts: maxCasRetries, log, isCurrent,
      mutate: async (scratch, info) => {
        if (!isCurrent()) refuse({ state: 'superseded', stale: true, error: 'completion source revision changed' });
        // The guard runs inside the existing publication turn and on each replay.
        const local = await runGitAsync(projectRoot, ['rev-parse', '--verify', canonicalRef]);
        const ancestor = local.ok && await runGitAsync(projectRoot, ['merge-base', '--is-ancestor', local.stdout.trim(), info.base]);
        if (!ancestor?.ok) refuse({
          state: 'retryable-failure', code: 'COMPLETION_PROJECTION_CANONICAL_NOT_UPSTREAM_BASED',
          error: `completion projection refused before commit: ${canonicalRef} is ahead of or diverged from ${info.trackingRef}`,
        });
        targetFence = await completionProjectionTargetSnapshot(projectRoot, paths, runGitAsync);
        if (!targetFence.ok) refuse({ state: 'retryable-failure', error: targetFence.error });
        residueDecision = null;
        if (!targetFence.clean) {
          // One existing AU1 incident owns this decision for the entire family,
          // regardless of backlog size or repeated drift passes.
          const alarm = recordImmediateAutonomyAlarm(db, {
            conditionId: COMPLETION_RESIDUE_CONDITION, instanceKey, project: projectSlug,
            entity: `${projectSlug} completion-log residue`,
            diagnosis: `${projectSlug}: choose keep as operator text or discard for ${paths.filter(path => targetFence.status.includes(path)).join(', ')}. Residue lines:\n${targetFence.diff}`,
            metadata: residueMetadata(db, instanceKey, targetFence,
              entries.map(entry => Number(entry.authority.queueRowId))),
          });
          emitTelemetrySafely(emitTelemetry, alarm);
          const incident = db.prepare(`SELECT metadata_json FROM autonomy_stall_incidents
            WHERE condition_id = ? AND instance_key = ? AND cleared_at IS NULL`).get(COMPLETION_RESIDUE_CONDITION, instanceKey);
          const decision = JSON.parse(incident.metadata_json).decision;
          if (!decision || JSON.stringify(decision.hashes) !== JSON.stringify(targetFence.hashes)) refuse({
            state: 'needs-operator-decision', code: 'COMPLETION_PROJECTION_UNATTRIBUTED_RESIDUE',
            error: 'completion-log unattributed residue requires the Needs You operator decision', targetState: targetFence,
          });
          residueDecision = decision;
          if (decision.action === 'keep') {
            for (const path of paths.filter(path => targetFence.status.includes(path))) {
              const target = join(scratch, path);
              await mkdir(dirname(target), { recursive: true });
              const operator = join(scratch, `operator-${basename(path)}`);
              const baseline = join(scratch, `base-${basename(path)}`);
              const base = await runGitAsync(projectRoot, ['show', `${local.stdout.trim()}:${path}`], { trimOutput: false, retainFullOutput: true });
              await writeFile(baseline, base.ok ? base.stdout : '');
              const operatorContent = await readFile(join(projectRoot, path)).catch(error => {
                if (error.code !== 'ENOENT') throw error;
                return '';
              });
              await writeFile(operator, operatorContent);
              await readFile(target).catch(async error => {
                if (error.code !== 'ENOENT') throw error;
                await writeFile(target, '');
              });
              const merge = await runGitAsync(projectRoot, ['merge-file', target, baseline, operator]);
              if (!merge.ok) refuse({ state: 'retryable-failure', error: `operator text conflicts with upstream in ${path}; preserved without publication` });
            }
          }
        }
        const prepared = await prepareCompletionLogBatchOffThread({
          logPath: join(scratch, relativeLegacyLog),
          entries: entries.map(({ entry, promptLabel, authority }) => ({ entry, promptLabel, authority })),
        }, { timeoutMs: prepareTimeoutMs });
        if (!isCurrent()) refuse({ state: 'superseded', stale: true, error: 'completion source revision changed' });
        added = prepared.entries.filter(entry => !entry.alreadyPresent).length;
        return { changed: added > 0 || Boolean(residueDecision) };
      },
      syncCanonicalCheckout: async ({ previousTip, newTip }) => {
        const current = await completionProjectionTargetSnapshot(projectRoot, paths, runGitAsync);
        const observedTip = await runGitAsync(projectRoot, ['rev-parse', '--verify', canonicalRef]);
        if (current.ok && current.clean && observedTip.stdout.trim() === newTip) {
          log(`[completion-log-publish] ${projectSlug}: canonical clean=true level=true commit=${newTip}`);
          const cleared = clearImmediateAutonomyAlarm(db, { conditionId: COMPLETION_RESIDUE_CONDITION, instanceKey });
          if (cleared) emitTelemetrySafely(emitTelemetry, cleared);
          return { ok: true, clean: true, level: true };
        }
        if (!current.ok || JSON.stringify(current.hashes) !== JSON.stringify(targetFence.hashes)) {
          return { error: 'completion log changed during publication; concurrent edits preserved', preservationReason: 'concurrent-log-edit' };
        }
        if (residueDecision) {
          // Only after origin accepts the commit, the explicit operator choice
          // permits clearing these exact bytes. New content arrives via FF.
          const dirtyPaths = paths.filter(path => targetFence.status.includes(path));
          for (const path of dirtyPaths) {
            const tracked = await runGitAsync(projectRoot, ['ls-files', '--', path]);
            if (tracked.stdout.trim()) {
              const restore = await runGitAsync(projectRoot, ['restore', '--source=HEAD', '--staged', '--worktree', '--', path]);
              if (!restore.ok) return { error: restore.stderr || 'operator residue restore failed' };
            } else await rm(join(projectRoot, path), { force: true });
          }
        }
        const aligned = await publishCanonicalCommitWithAuthorityRouting({
          projectRoot, canonicalRef, newCommit: newTip, expectedOldCommit: previousTip,
          caller: 'worktree-completion-projection:published-checkout', runGit,
        });
        if (!aligned.ok) return { error: aligned.stderr || aligned.code || 'canonical fast-forward refused' };
        const clean = await completionProjectionTargetSnapshot(projectRoot, paths, runGitAsync);
        const tip = await runGitAsync(projectRoot, ['rev-parse', '--verify', canonicalRef]);
        if (!clean.ok || !clean.clean || tip.stdout.trim() !== newTip) return { error: 'canonical log clean/level verification failed' };
        log(`[completion-log-publish] ${projectSlug}: canonical clean=true level=true commit=${newTip}`);
        const cleared = clearImmediateAutonomyAlarm(db, { conditionId: COMPLETION_RESIDUE_CONDITION, instanceKey });
        if (cleared) emitTelemetrySafely(emitTelemetry, cleared);
        return { ok: true, clean: true, level: true };
      },
    });
    if (!outcome.ok) {
      const reason = outcome.detail || outcome.reason || 'publication refused';
      if (/identity.*hydration|hydration.*pending|authority_unavailable/i.test(reason)) {
        return { state: 'deferred', reason, added: 0 };
      }
      return { state: 'retryable-failure', error: reason, added: 0,
        diagnostics: { contentionCount: (outcome.attempts - 1) + (outcome.contention ? 1 : 0) } };
    }
    const projectionCommit = outcome.commit;
    gateOutcome = 'completion-projection-push-complete';
    // A no-op replay still records the accepted publication-base evidence.
    if (!projectionCommit) return { state: 'retryable-failure', error: 'publication commit unavailable' };
    if (outcome.sync?.ok !== true) {
      const syncError = outcome.sync?.error || 'canonical checkout synchronization unconfirmed';
      surfaceCanonicalCheckoutSync({ db, projectRoot, project: projectSlug, canonicalRef,
        newTip: projectionCommit, syncResult: { ...outcome.sync, error: syncError }, emitTelemetry, log });
      return { state: 'retryable-failure', projectionCommit, publishedTo: upstream ? 'upstream' : 'canonical', error: syncError };
    }
    const afterHashes = (await completionProjectionTargetSnapshot(projectRoot, paths, runGitAsync)).hashes;
    for (const entry of entries) entry.recordEvidence(projectionCommit, relativeLegacyLog, {
      state: outcome.changed ? 'projected' : 'already-projected',
      receipt: { schemaVersion: 1, projectionCommit, afterHashes },
    });
    log(`[completion-log-publish] ${projectSlug}: published ${added} entries in one commit ${projectionCommit}`);
    return { state: outcome.changed ? 'projected' : 'already-projected', added,
      projectionCommit, publishedTo: upstream ? 'upstream' : 'canonical', upstreamRef: upstream?.trackingRef };
  } catch (error) {
    const result = error.projectionResult || { state: 'retryable-failure', error: error.message };
    return result;
  } finally {
    if (writerGatePermitsMutation(writerGate)) completePublicationMutation(writerGate, gateOutcome);
  }
}

function residueMetadata(db, instanceKey, snapshot, queueRowIds) {
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'autonomy_stall_incidents'").get();
  const old = exists && db.prepare(`SELECT metadata_json FROM autonomy_stall_incidents
    WHERE condition_id = ? AND instance_key = ? AND cleared_at IS NULL`).get(COMPLETION_RESIDUE_CONDITION, instanceKey);
  const prior = old ? JSON.parse(old.metadata_json || '{}') : {};
  return { paths: snapshot.paths, hashes: snapshot.hashes, residueLines: snapshot.diff,
    queueRowIds: [...new Set([...(prior.queueRowIds || []), ...queueRowIds])],
    ...(JSON.stringify(prior.hashes) === JSON.stringify(snapshot.hashes) && prior.decision ? { decision: prior.decision } : {}) };
}

function parsedEvidence(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch { return { raw: String(value) }; }
}

function recordIntegrationFailureEvidence(db, queueRowId, reason, evidence = {}) {
  if (!db?.prepare || !Number.isInteger(Number(queueRowId)) || Number(queueRowId) <= 0) return false;
  const failureReason = String(reason || '').trim() || 'Integration failed without a recorded reason.';
  const columns = promptColumnNames(db);
  const sets = [];
  const values = [];
  if (columns.has('error')) {
    sets.push('error = ?');
    values.push(failureReason);
  }
  if (columns.has('terminal_reason')) {
    sets.push('terminal_reason = ?');
    values.push(JSON.stringify({
      state: 'INTEGRATION_FAILED',
      reason: failureReason,
      headline: failureReason,
      retryable: false,
      evidence: { source: 'worktree-run-integration', ...evidence },
    }));
  }
  if (sets.length === 0) return false;
  values.push(Number(queueRowId));
  return db.prepare(`UPDATE prompts SET ${sets.join(', ')} WHERE id = ?`).run(...values).changes > 0;
}

function canonicalPublicationFailure(cas) {
  const gateResult = String(cas?.writerGate?.result || '').trim();
  const gateReason = String(cas?.writerGate?.reason || '').trim();
  if (cas?.code === 'PUBLICATION_WRITER_GATE_REFUSED') {
    return `publication writer gate refused canonical publication: ${gateResult || 'unknown'}${gateReason ? ` / ${gateReason}` : ''}`;
  }
  return String(cas?.stderr || cas?.stdout || 'canonical compare-and-swap failed').trim();
}

export function publicationFailureEvidence(cas) {
  return {
    outcome: 'refused',
    code: cas?.code || null,
    writerGate: cas?.writerGate || null,
    canonicalRef: cas?.canonicalRef || null,
    blockingPaths: Array.isArray(cas?.blockingPaths) ? cas.blockingPaths : [],
  };
}
