import { registerManagedWorktreeLocation, managedWorktreeRoot, managedWorktreeKind, managedWorktreeMigrationFile, assertExternalWorktreeCreation } from './managed-worktree-locations.js';
import { withRunTrailer } from './orbit-run-trailer.js';
import { resolveGitExecution, refreshGitEnvironment, gitProbeDirectory, gitCapabilityFromResults, assertGitCapability, getGitCapability } from './git-capability.js';
// Worktree isolation — Phase 1 execution isolation (design: context/design-worktree-isolation.md v2).
//
// APPROVED GIT-WRITER MODULE. This module owns run-worktree provisioning and
// cleanup for isolated queue runs. It consumes the Phase 0 contracts in
// ./worktree-isolation-contracts.js (never reinvents them) and enforces:
//
//   - run branches key on the STABLE queue row id: run/q<rowId>
//   - baseline resolved ONCE at claim time, never re-resolved
//   - ownership record persisted atomically WITH the queue claim (claim hook)
//   - provisioning failure NEVER silently falls back to shared-tree execution
//   - cleanup authority = `git worktree list --porcelain` + run metadata,
//     never a directory name alone; Windows locks → cleanup-pending, retried
//
// Dependency-light on purpose: no Electron, no direct DB driver import (callers
// inject the db handle), injectable git runner so tests exercise every path.

// Raw spawnSync on purpose: defaultRunGit below is the central sync-git seam
// and brackets its own blocked section with a git-specific owner label, so
// routing through the instrumented facade would record the same hold twice.
import { execFile, spawn, spawnSync } from './managed-child-process.js';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { access, lstat as lstatAsync, mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { constants as osConstants, setPriority } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  getDependencyOutcomeRows,
  dependencyOutcomeChangedFields,
  dependencyOutcomeFingerprint,
  resolvePromptOutcomeRow,
} from './prompt-outcome-row.js';
import { getById } from './queue.js';
import { beginRowCleanup, beginRowCleanups } from './row-cleanup-gate.js';
import { resolveDependencySatisfaction } from './dependency-satisfaction.js';
import { spawnableDirectory } from './spawnable-directory.js';
import {
  RUN_LIFECYCLE_STATES,
  SWEEP_CANDIDATE_STATES,
  reservationOccupiesCapacity,
  isValidLifecycleTransition,
  buildRunOwnershipRecord,
  runBranchNameForRow,
  canonicalRefForBranch,
  normalizeWorktreeConfig,
  isConfiguredWorkspaceBranch,
  POOL_SLOT_PRESERVED_AFTER_CRASH,
  isPreservedAfterCrashCleanupError,
} from './worktree-isolation-contracts.js';
import { GUARD_RETIREMENT_TELEMETRY_EVENTS } from './worktree-guard-retirement.js';
import { verifyWorktreeNativeRuntime, verifyWorktreeNativeRuntimeAsync } from './worktree-native-verification.js';
import { assertPoolWorkerRuntimeCompatibility } from './worktree-isolation-prerequisites.js';
import { assertCanonicalRootLinksSafe } from './canonical-root-link-guard.js';
import { brokerResumeOwnership, recoveryMetadata, inspectBrokerWorktree } from './opencode-broker-recovery.js';
import { runGitInWorker } from './git-executor.js';
import { diagnoseMissingCanonicalCommit } from './project-first-commit.js';
import { runScanTaskInWorker, isScanCapacityError } from './scan-executor.js';
import { jobLifecycleIdempotencyKey, observeJobLifecycleEvent } from './job-lifecycle-ledger.js';
import { getCachedLaunchGitQuery } from './launch-git-query-cache.js';
import { runSynchronousSubprocess } from './launch-subprocess-guard.js';
import { beginBlockedSection, endBlockedSection } from './blocked-section-recorder.js';
import {
  DEPENDENCY_FINGERPRINT_RESULT_MARKER,
  computeDependencyTreeFingerprint,
} from './worktree-dependency-fingerprint.js';
import { LINKABLE_DEPENDENCY_DIRS } from './worktree-dependency-policy.js';
import {
  checkLinkedNativeModules,
  checkLinkedNativeModulesAsync,
  assertLinkedDependenciesReady,
  inspectLinkedDependencyIdentity,
  linkCanonicalDependencies,
  linkCanonicalDependenciesInWorker,
  linkedDependencyDriftAtExit,
} from './worktree-linked-dependencies.js';
import { isProcessAlive } from './utils/process-alive.js';
import { releaseDependencyPoolSlotToAvailable } from './dependency-pool-slot-release.js';
import { getLaunchAttempt, recordLaunchAttemptOutcome } from './launch-attempt-settlement.js';
import { ensureGitExcludeEntry, ensureGitExcludeEntryAsync } from './git-exclude.js';
import { POOL_OWNER_MARKER, isCurrentProvisionerMarker } from './pool-owner-file-contract.js';
import { parseGitStatusPorcelainZ } from './runner-commit.js';
import { RUN_OWNER_MARKER } from './run-owner-file-contract.js';
import { isOrbitWorktreeScaffoldPath } from './worktree-scaffold-paths.js';
import { withoutLineEndingOnlyChanges } from './line-ending-only-changes.js';
import { detectPersistentServicesRootedInWorktree } from './persistent-service-detectors.js';
import { detectLiveProcessesRootedInWorktree } from './live-worktree-processes.js';
import { removeOwnedWorktree } from './worktree-removal-authority.js';
import { physicalPathKey, physicalPathKey as normalizedTreeKey, samePhysicalPath } from './physical-path-identity.js';
import { projectRepositoryBoundary, projectPathInWorktree, resolveNestedProjectScope, repositoryPathAllowed } from './project-repository-boundary.js';
import { resolvePublicationContract, assertReviewPublicationContract } from './publication-contract.js';
import { provePoolContentSync, provePoolContentAsync } from './pool-content-proof.js';
import { notifySalvageRefChanged } from './salvage-ref-events.js';
import { removeRunOrPoolTreeAsync } from './worktree-delete-containment.js';
import { cleanupPoolScratchAsync, cleanupPoolScratchSync, priorPoolOwnerSettled } from './pool-scratch-cleanup.js';
import { LaunchAttemptOwnershipError } from './launch-stage-deadline.js';
import { sweepLockedInitializingRegistrations, sweepLockedInitializingRegistrationsAsync } from './locked-worktree-registration-janitor.js';
import {
  CANONICAL_DEPENDENCY_INTEGRITY_TELEMETRY_EVENT,
  assertCanonicalDependencyIntegrity,
  assertCanonicalDependencyRuntime,
} from './canonical-dependency-integrity.js';
import {
  PROCESS_IDENTITY_RESULTS,
  isProcessIdentityLive,
  isProcessIdentityLiveAsync,
  processStartIdentity,
  processStartIdentityAsync,
  verifyProcessIdentity,
} from './process-identity-authority.js';

export {
  isProcessIdentityLive,
  isProcessIdentityLiveAsync,
  processStartIdentity,
  processStartIdentityAsync,
  verifyProcessIdentity,
};

export const RUN_WORKTREE_DIRNAME = '.worktrees';
export const RUN_WORKTREE_PREFIX = 'run-q';
export { RUN_OWNER_MARKER } from './run-owner-file-contract.js';
export { POOL_OWNER_MARKER } from './pool-owner-file-contract.js';
// Concurrency and pool depth are DIFFERENT questions and used to share one
// number. How many prompts may run at once is settings.maxParallelSessions;
// how many prepared worktrees exist is this. Sizing the pool to the session cap
// left zero headroom, so a single slot that failed to return cost a third of
// throughput and three cost all of it — measured 2026-08-18, when all three blc
// slots sat 'cleanup-pending' with no live owner and eleven approved prompts
// dispatched nothing.
//
// The pool is therefore the session cap PLUS headroom. Spare slots absorb a
// slot that leaks, is quarantined, or is pinned by an edge case, and dispatch
// keeps running while the stuck one is dealt with. Raising this does NOT raise
// how many prompts run at once — that gate is maxParallelSessions and it does
// not consult this value.
export const DEFAULT_MAX_PARALLEL_SESSIONS = 3;
export const DEPENDENCY_POOL_HEADROOM_SLOTS = 2;
export const DEPENDENCY_POOL_SIZE = DEFAULT_MAX_PARALLEL_SESSIONS + DEPENDENCY_POOL_HEADROOM_SLOTS;
// Configuration ceiling for worktree.canarySlots, kept above the default so an
// operator running a higher maxParallelSessions can still buy headroom. Each
// slot is a full prepared checkout, so this is bounded rather than open.
export const DEPENDENCY_POOL_MAX_SLOTS = 8;
export const DEFAULT_MAX_RUN_WORKTREES = DEPENDENCY_POOL_SIZE;
// Link mode has no dependency pool to size the cap. Four times the default
// project parallelism leaves room for cleanup backlog while still bounding
// retained worktree/disk usage when a run leaks its tree.
export const DEFAULT_LINK_MAX_RUN_WORKTREES = 12;
export const SUPPORTED_DEPENDENCY_MODES = Object.freeze(['none', 'install', 'pool', 'link']);
// Kept as an alias for callers/tests from Phase 1.
export const PHASE1_DEPENDENCY_MODES = SUPPORTED_DEPENDENCY_MODES;
export const DEPENDENCY_POOL_DIRNAME = 'dependency-pool';
export const DEPENDENCY_POOL_WORKER_RESULT_MARKER = 'ORBIT_DEPENDENCY_POOL_WORKER=';
const DEPENDENCY_SOURCE_FILES = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
]);
// Directories a worktree may hold as a verified link into the canonical checkout.
export { LINKABLE_DEPENDENCY_DIRS };
export { linkedDependencyDriftAtExit };
export const NULL_OWNER_DEAD_GRACE_MS = 120_000;
// A cleanup-pending row whose recorded owner is OS-proven absent gets one
// bounded automatic-retry window. The comparison is inclusive and uses the
// lifecycle row's persisted updated_at from entry into cleanup-pending; retry
// failures update cleanup_error without refreshing that age basis.
export const DEAD_OWNER_CLEANUP_PENDING_ESCALATION_MS = 15 * 60 * 1000;
export const POOL_PLAIN_WORKTREE_FALLBACK_TELEMETRY_EVENT = 'pool-plain-worktree-fallback';
export const ISOLATION_TELEMETRY_EVENTS = Object.freeze([
  'provisioning-failure', 'cleanup-failure', 'integration-conflict', 'cas-contention', 'completion-projection', 'stale-ownership-discarded',
  'cleanup-branch-preserved',
  'stale-metadata-prune-failure',
  // Emitted by the spawn path's quarantine escalation (server.js) — was
  // missing from this allowlist, so the telemetry ABOUT a provisioning
  // failure itself threw and crashed spawnClaudeCode (2026-08-07).
  'provisioning-quarantine-escalated',
  'provisioning-quarantine-cleared',
  'pool-repair-superseded',
  // Emitted when dependency-pool setup fails but launch safely continues in a
  // plain isolated worktree. This is an expected recovery event; rejecting it
  // turns the recovery path itself into an unhandled spawn rejection.
  POOL_PLAIN_WORKTREE_FALLBACK_TELEMETRY_EVENT,
  'persistent-service-rooted-in-worktree',
  'slot-ownership-invariant-sweep',
  'slot-ownership-escalated',
  'slot-state-lease-enforced',
  CANONICAL_DEPENDENCY_INTEGRITY_TELEMETRY_EVENT,
  ...GUARD_RETIREMENT_TELEMETRY_EVENTS,
]);

const COMMIT_RE = /^[0-9a-f]{7,64}$/i;
const ZERO_OID = '0000000000000000000000000000000000000000';
const RECOVERY_COMMIT_IDENTITY = Object.freeze({
  GIT_AUTHOR_NAME: 'Orbit Recovery',
  GIT_AUTHOR_EMAIL: 'orbit@sivants.local',
  GIT_COMMITTER_NAME: 'Orbit Recovery',
  GIT_COMMITTER_EMAIL: 'orbit@sivants.local',
});
export const MAX_PERSISTED_ISOLATION_ERROR_CHARS = 16_384;
export const MAX_RETAINED_GIT_OUTPUT_CHARS = 64 * 1024;
const DEFAULT_GIT_MAX_BUFFER_BYTES = 256 * 1024 * 1024;

function boundedText(value, limit, label = 'output') {
  const text = String(value || '');
  if (text.length <= limit) return text;
  const marker = `\n[Orbit ${label} truncated: retained ${limit} of ${text.length} characters]`;
  return `${text.slice(0, Math.max(0, limit - marker.length))}${marker}`;
}

// The 64KB clamp above exists so huge git output cannot be retained or
// persisted. That is right for logs and DB fields and WRONG for output a caller
// intends to use as DATA -- #6565 hashed two clamped `git diff` results and
// compared them, and since the marker embeds the original length ("retained
// 65536 of 68657" versus "of 68664") the two patches could not possibly hash
// equal. A correct integration candidate was rejected as not preserving the run
// patch, and the row settled Partial with no commit.
//
// Callers that need the bytes pass retainFullOutput; everyone else keeps the
// clamp, and every result now reports whether it was clamped so no caller can
// hash a fragment without knowing.
function clampGitStream(value, label, retainFullOutput) {
  const text = String(value || '');
  if (retainFullOutput) return { text, truncated: false };
  const clamped = boundedText(text, MAX_RETAINED_GIT_OUTPUT_CHARS, label);
  return { text: clamped, truncated: clamped.length !== text.length };
}

export function boundedIsolationError(value) {
  const readable = String(value || '')
    .replace(/\r\n/g, '\n')
    .split('\r').at(-1)
    .replace(/[\t ]+/g, ' ')
    .trim();
  return boundedText(readable, MAX_PERSISTED_ISOLATION_ERROR_CHARS, 'database error');
}

function assertBoundedPersistedIsolationText(value, label) {
  if (String(value || '').length > MAX_PERSISTED_ISOLATION_ERROR_CHARS) {
    throw new Error(`${label} exceeds MAX_PERSISTED_ISOLATION_ERROR_CHARS after bounding`);
  }
}

async function resolveOwnerIdentity({ verifyOwner, ownerIsLive, pid, expectedStartedAt, expectedRegistrationToken }) {
  if (typeof ownerIsLive === 'function') {
    return await ownerIsLive(pid, expectedStartedAt)
      ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS
      : PROCESS_IDENTITY_RESULTS.DEAD;
  }
  if (typeof ownerIsLive === 'boolean') {
    return ownerIsLive ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS : PROCESS_IDENTITY_RESULTS.DEAD;
  }
  return verifyOwner({ pid, expectedStartedAt, expectedRegistrationToken });
}

function processIdentityRequiresPreservation(result) {
  return result !== PROCESS_IDENTITY_RESULTS.DEAD && result !== PROCESS_IDENTITY_RESULTS.PID_REUSED;
}

async function recordDeadOwnerCleanupPendingEscalation(db, {
  lifecycle,
  queueRowId,
  pendingAgeMs,
  lastError,
  now,
} = {}) {
  // Dynamic import avoids weakening the reconciler's existing import of this
  // module. This path only opens one narrow, deduplicated record after the
  // removal authority has proved the owner pid absent and removal still fails.
  const {
    ensureSlotOwnershipReconcilerSchema,
    SLOT_OWNERSHIP_ESCALATION_OWNER,
  } = await import('./slot-ownership-reconciler.js');
  ensureSlotOwnershipReconcilerSchema(db);
  const observedAt = new Date(now).toISOString();
  const retryAfter = new Date(now + DEAD_OWNER_CLEANUP_PENDING_ESCALATION_MS).toISOString();
  const rowId = Number(queueRowId);
  const key = `dead-owner-cleanup-pending:${lifecycle.slug}:${rowId}`;
  const ageMinutes = Math.floor(Math.max(0, pendingAgeMs) / 60_000);
  const action = `Inspect and unblock worktree removal for q${rowId}; its recorded owner process is confirmed absent.`;
  const detail = `${lifecycle.slug} q${rowId} has remained cleanup-pending for ${ageMinutes} minutes `
    + `(threshold: at least ${DEAD_OWNER_CLEANUP_PENDING_ESCALATION_MS / 60_000} minutes from lifecycle updated_at) `
    + `after its owner pid was proven absent. Last removal result: ${lastError}.`;
  db.prepare(`INSERT INTO worktree_slot_ownership_escalations
    (dedupe_key, slug, slot_id, queue_row_id, divergence_class, status,
     named_owner, action, detail, retry_after, first_seen_at, last_seen_at, resolved_at)
    VALUES (?, ?, NULL, ?, 'dead-owner-cleanup-pending-stall', 'open', ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(dedupe_key) DO UPDATE SET
      status = 'open', named_owner = excluded.named_owner, action = excluded.action,
      detail = excluded.detail,
      retry_after = CASE
        WHEN worktree_slot_ownership_escalations.retry_after <= excluded.last_seen_at
          THEN excluded.retry_after
        ELSE worktree_slot_ownership_escalations.retry_after
      END,
      last_seen_at = excluded.last_seen_at, resolved_at = NULL, resolution_reason = NULL`)
    .run(key, lifecycle.slug, rowId, SLOT_OWNERSHIP_ESCALATION_OWNER,
      action, boundedIsolationError(detail), retryAfter, observedAt, observedAt);
  return db.prepare('SELECT * FROM worktree_slot_ownership_escalations WHERE dedupe_key = ?').get(key);
}

function nullLifecycleOwnerIsDead(lifecycle, { now = Date.now(), graceMs = NULL_OWNER_DEAD_GRACE_MS } = {}) {
  if (Number.isSafeInteger(Number(lifecycle?.owner_pid)) && Number(lifecycle.owner_pid) > 0) return false;
  const updatedMs = Date.parse(lifecycle?.updated_at || lifecycle?.created_at || 0);
  return Number.isFinite(updatedMs) && now - updatedMs >= graceMs;
}

function hasTable(db, tableName) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(String(tableName)));
}

function sameRunOwnership(left, right) {
  return Number(left?.queueRowId) === Number(right?.queueRowId)
    && String(left?.runToken || '') === String(right?.runToken || '')
    && String(left?.launchAttemptId || '') === String(right?.launchAttemptId || '');
}

// The ordinary claim hook is the only writer of this lifecycle ownership. Chain
// and Antigravity claims are separate isolation systems: seeing either one for
// this row is a fence mismatch, not authority to erase another system's newer
// generation. Their own recovery paths must retire them.
function conflictingExternalOwnership(db, queueRowId, ownership) {
  const conflicts = [];
  if (hasTable(db, 'runner_launch_claims')) {
    const claim = db.prepare('SELECT run_token FROM runner_launch_claims WHERE queue_row_id = ?').get(Number(queueRowId));
    if (claim && String(claim.run_token || '') !== String(ownership.runToken || '')) conflicts.push('runner_launch_claims');
  }
  if (hasTable(db, 'chain_workspaces')) {
    const lease = db.prepare(`SELECT chain_id FROM chain_workspaces
      WHERE lease_holder_row_id = ? AND lease_token IS NOT NULL`).all(Number(queueRowId));
    if (lease.length) conflicts.push('chain_workspaces');
  }
  return conflicts;
}

export function retireAbsentRunOwnershipTransaction(db, { queueRowId, ownership, lifecycle, retainLaunchAttempt = false }) {
  return immediateTransaction(db, () => {
    // This is deliberately immediately before the write. A provisioner which
    // resumed after our filesystem probe must fail this exact attempt fence.
    const current = getRunLifecycle(db, queueRowId);
    if (!current || !sameRunOwnership(current.ownership, ownership)
      || String(current.owner_pid || '') !== String(lifecycle.owner_pid || '')
      || String(current.owner_process_started_at || '') !== String(lifecycle.owner_process_started_at || '')) {
      return { ok: false, reason: 'ownership-fence-mismatch' };
    }
    const prompt = db.prepare('SELECT metadata, launch_attempt_id FROM prompts WHERE id = ?').get(Number(queueRowId));
    let metadata = {};
    try { metadata = prompt?.metadata ? JSON.parse(prompt.metadata) || {} : {}; } catch { return { ok: false, reason: 'ownership-metadata-invalid' }; }
    // ABSENCE OF A CLAIM IS NOT A RIVAL CLAIM (2026-08-30). This fence exists to
    // stop one attempt retiring another's ownership, and a recorded ownership
    // that DISAGREES still refuses below. But when the prompt records no
    // ownership at all, this comparison could never succeed -- so the row was
    // permanently unlaunchable: three attempts spent on an impossible check,
    // then "FAILED / attempt-fence-mismatch", every poll, forever. Measured on
    // worldgen q11229 and hereforit q11226; the second had already shipped
    // 7208a87c to origin/master and still read as failed. The rival-proving
    // fences below (a different live launch attempt, a newer claimed/settling
    // attempt, an external claim) are untouched and still refuse.
    const recordedOwnership = metadata.worktreeRunOwnership;
    if (recordedOwnership && !sameRunOwnership(recordedOwnership, ownership)) {
      return { ok: false, reason: 'attempt-fence-mismatch' };
    }
    const promptAttemptId = String(prompt?.launch_attempt_id || '').trim();
    const ownershipAttemptId = String(ownership.launchAttemptId || '').trim();
    if (promptAttemptId && promptAttemptId !== ownershipAttemptId) {
      return { ok: false, reason: 'attempt-fence-mismatch' };
    }
    // Pre-launch holds settle the durable attempt and clear the prompt pointer
    // before the shared release primitive runs. That ordering is intentional:
    // the row must stop being launch-eligible first. Accept the cleared pointer
    // only when no different launch generation is active for the same row.
    if (!promptAttemptId && hasTable(db, 'prompt_launch_attempts')) {
      const newerAttempt = db.prepare(`SELECT 1 FROM prompt_launch_attempts
        WHERE queue_row_id = ? AND state IN ('claimed', 'settling')
          AND launch_attempt_id <> ? LIMIT 1`)
        .get(Number(queueRowId), ownershipAttemptId);
      if (newerAttempt) return { ok: false, reason: 'newer-attempt-fence-mismatch' };
    }
    const conflicts = conflictingExternalOwnership(db, queueRowId, ownership);
    if (conflicts.length) return { ok: false, reason: 'external-ownership-fence-mismatch', conflicts };

    // Antigravity uses the same token shape. Only an exact token match is this
    // attempt; a different token was rejected above rather than being deleted.
    if (hasTable(db, 'runner_launch_claims')) {
      db.prepare('DELETE FROM runner_launch_claims WHERE queue_row_id = ? AND run_token = ?')
        .run(Number(queueRowId), ownership.runToken);
    }
    // Legacy absent-claim recovery shares the immutable outcome authority.
    // Timeout callers already settled their exact attempt before reaching us.
    // #8362 — a launch that releases its claimed slot and CONTINUES under the
    // same attempt (plain-worktree fallback, chain or alternate isolation) is
    // not abandoned. Settling it here queued a `launch_abandoned` application
    // that the next queue poll applied while the attempt was still preparing
    // its worktree: the row went back to pending, the live attempt then failed
    // ownership at its next stage, and the watchdogs re-dispatched it forever
    // (tellsafe q13010) without ever counting a launch failure.
    if (!retainLaunchAttempt && hasTable(db, 'prompt_launch_attempts') && ownership.launchAttemptId) {
      const attempt = getLaunchAttempt(db, queueRowId, ownership.launchAttemptId);
      if (attempt && ['claimed', 'settling'].includes(attempt.state)) {
        const outcome = recordLaunchAttemptOutcome(db, { queueRowId,
          launchAttemptId: ownership.launchAttemptId, outcome: attempt.intended_outcome || 'launch_abandoned',
          failureReason: 'worktree provisioning never began', failureStage: 'absent_worktree_recovery' });
        if (!outcome.ok) return { ok: false, reason: outcome.reason };
      }
    }

    if (ownership.slotId) {
      const released = releaseDependencyPoolSlotToAvailable(db, {
        slug: lifecycle.slug,
        slotId: Number(ownership.slotId),
        ownerQueueRowId: Number(queueRowId),
        ownerRunToken: ownership.runToken,
      });
      if (released !== 1) return { ok: false, reason: 'pool-ownership-fence-mismatch' };
    }
    delete metadata.worktreeRunOwnership;
    delete metadata.worktreeRunIsolation;
    db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), Number(queueRowId));
    const retired = db.prepare(`UPDATE worktree_run_lifecycle
      SET state = ?, cleanup_error = NULL, owner_pid = NULL, owner_process_started_at = NULL, updated_at = ?
      WHERE queue_row_id = ? AND ownership_json = ?`)
      .run(RUN_LIFECYCLE_STATES.CLEANED, new Date().toISOString(), Number(queueRowId), JSON.stringify(ownership));
    if (Number(retired.changes || 0) !== 1) return { ok: false, reason: 'lifecycle-fence-mismatch' };
    return { ok: true };
  });
}

function boundedIsolationMetadata(metadata) {
  const serialized = JSON.stringify(metadata || {});
  if (serialized.length <= MAX_PERSISTED_ISOLATION_ERROR_CHARS) return serialized;
  return JSON.stringify({
    truncated: true,
    originalLength: serialized.length,
    summary: boundedText(serialized, Math.floor(MAX_PERSISTED_ISOLATION_ERROR_CHARS / 2), 'metadata'),
  });
}

function emitTelemetrySafely(emitTelemetry, telemetry) {
  try { emitTelemetry(telemetry); } catch { /* telemetry never changes lifecycle behavior */ }
}

// ── git runner (same env hygiene as antigravity-isolation) ───────────────────

// THE central synchronous git seam: defaultRunGit is the default `runGit` for
// ~80 call sites across ~25 modules, so bracketing it here attributes that
// whole class of main-thread hold without touching a single caller.
// Module-level builder, invoked only when the section clears the threshold.
function runGitSectionOwner(args) {
  if (!Array.isArray(args) || args.length === 0) return 'runGit:git';
  let preview = '';
  for (let index = 0; index < args.length && index < 3; index += 1) preview += ` ${String(args[index])}`;
  return `runGit:git${preview.slice(0, 100)}`;
}

export function defaultRunGit(cwd, args, {
  env = {}, timeout = 60_000, input = undefined, trimOutput = true,
  discardStdout = false, discardStderr = false, retainFullOutput = false,
} = {}) {
  const childEnv = { ...process.env };
  delete childEnv.GIT_INDEX_FILE;
  delete childEnv.GIT_DIR;
  delete childEnv.GIT_WORK_TREE;
  const configCount = Number.parseInt(String(childEnv.GIT_CONFIG_COUNT || '0'), 10);
  if (Number.isFinite(configCount) && configCount > 0) {
    for (let i = 0; i < configCount; i += 1) {
      delete childEnv[`GIT_CONFIG_KEY_${i}`];
      delete childEnv[`GIT_CONFIG_VALUE_${i}`];
    }
  }
  delete childEnv.GIT_CONFIG_COUNT;
  childEnv.GIT_TERMINAL_PROMPT = '0';
  childEnv.MEMTRACE_PRECOMMIT = 'off';
  Object.assign(childEnv, Object.fromEntries(Object.entries(env).filter(([, v]) => v != null)));
  const gitArgs = childEnv.ORBIT_TEST_DISABLE_GIT_HOOKS === '1'
    ? ['-c', 'core.hooksPath=/dev/null', ...args]
    : args;
  const sectionStartedMono = beginBlockedSection();
  const execution = resolveGitExecution(childEnv);
  let result;
  try {
    result = execution.executable ? runSynchronousSubprocess('spawnSync', 'git', () => spawnSync(execution.executable, gitArgs, {
      cwd,
      env: execution.env,
      encoding: 'utf8',
      timeout,
      input,
      windowsHide: process.platform === 'win32',
      stdio: [input == null ? 'ignore' : 'pipe', discardStdout ? 'ignore' : 'pipe', discardStderr ? 'ignore' : 'pipe'],
      maxBuffer: DEFAULT_GIT_MAX_BUFFER_BYTES,
    })) : { status: -1, error: Object.assign(new Error('Git executable is absent.'), { code: 'ENOENT' }) };
  } finally {
    endBlockedSection(sectionStartedMono, 'sync-git', runGitSectionOwner, gitArgs);
  }
  const stdoutStream = clampGitStream(result.stdout, 'git stdout', retainFullOutput);
  const stderrStream = clampGitStream(result.stderr, 'git stderr', retainFullOutput);
  const stdout = stdoutStream.text;
  const stderr = stderrStream.text;
  return {
    ok: result.status === 0,
    status: result.status,
    stdoutTruncated: stdoutStream.truncated,
    stderrTruncated: stderrStream.truncated,
    stdout: trimOutput ? stdout.trim() : stdout,
    stderr: trimOutput ? stderr.trim() : stderr,
    error: result.error || null,
  };
}

export async function defaultRunGitAsync(cwd, args, {
  env = {}, timeout = 60_000, input = undefined, trimOutput = true,
  discardStdout = false, discardStderr = false, retainFullOutput = false,
} = {}) {
  const childEnv = { ...process.env };
  delete childEnv.GIT_INDEX_FILE;
  delete childEnv.GIT_DIR;
  delete childEnv.GIT_WORK_TREE;
  const configCount = Number.parseInt(String(childEnv.GIT_CONFIG_COUNT || '0'), 10);
  if (Number.isFinite(configCount) && configCount > 0) {
    for (let i = 0; i < configCount; i += 1) {
      delete childEnv[`GIT_CONFIG_KEY_${i}`];
      delete childEnv[`GIT_CONFIG_VALUE_${i}`];
    }
  }
  delete childEnv.GIT_CONFIG_COUNT;
  childEnv.GIT_TERMINAL_PROMPT = '0';
  childEnv.MEMTRACE_PRECOMMIT = 'off';
  Object.assign(childEnv, Object.fromEntries(Object.entries(env).filter(([, v]) => v != null)));
  const gitArgs = childEnv.ORBIT_TEST_DISABLE_GIT_HOOKS === '1'
    ? ['-c', 'core.hooksPath=/dev/null', ...args]
    : args;
  try {
    // Keep Git's process status as data here.  In particular, merge-base
    // --is-ancestor uses status 1 to answer "no", which callers must be able
    // to distinguish from an execution failure (for example status 128).
    const result = await runGitInWorker(cwd, gitArgs, {
      label: 'launch-worktree-isolation',
      env: childEnv,
      encoding: 'utf8',
      timeout,
      input,
      discardStdout,
      discardStderr,
      windowsHide: process.platform === 'win32',
      maxBuffer: DEFAULT_GIT_MAX_BUFFER_BYTES,
    });
    const stdoutStream = clampGitStream(result.stdout, 'git stdout', retainFullOutput);
    const stderrStream = clampGitStream(result.stderr, 'git stderr', retainFullOutput);
    const stdout = stdoutStream.text;
    const stderr = stderrStream.text;
    const status = Number.isInteger(result.status) ? result.status : -1;
    const error = result.error || (status === 0
      ? null
      : new Error(stderr || stdout || `git exited with status ${status}`));
    if (error && !error.status) error.status = status;
    return {
      ok: status === 0,
      status,
      stdoutTruncated: stdoutStream.truncated,
      stderrTruncated: stderrStream.truncated,
      stdout: trimOutput ? stdout.trim() : stdout,
      stderr: trimOutput ? stderr.trim() : stderr,
      error,
    };
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : (Number(error?.code) || -1);
    const stdout = boundedText(error?.stdout, MAX_RETAINED_GIT_OUTPUT_CHARS, 'git stdout');
    return {
      ok: false,
      status,
      stdout: trimOutput ? stdout.trim() : stdout,
      stderr: boundedText(error?.stderr || error?.message, MAX_RETAINED_GIT_OUTPUT_CHARS, 'git stderr'),
      error,
    };
  }
}

function gitError(label, result) {
  return new Error(`${label}: ${result.stderr || result.stdout || result.error?.message || `exit ${result.status}`}`);
}

function immediateTransaction(db, fn) {
  if (typeof db.transaction === 'function') return db.transaction(fn).immediate();
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
    throw error;
  }
}

// ── config resolution ────────────────────────────────────────────────────────

/**
 * Resolve a project's worktree config from its registry entry. THROWS on an
 * invalid config (contract rule: a typo must never silently disable
 * isolation). Returns the normalized frozen config.
 */
export function worktreeConfigForProject(projectEntry) {
  return normalizeWorktreeConfig(projectEntry?.settings?.worktree ?? null);
}

// A detached HEAD and absent fallback refs are normal probe answers.  Keep this
// list alongside the probe definitions so a future probe cannot accidentally
// turn a negative answer into an infrastructure failure.
const CANONICAL_REF_PROBES = Object.freeze([
  Object.freeze({ name: 'symbolic-ref HEAD', args: ['symbolic-ref', '-q', 'HEAD'], expectedNegativeStatuses: [1] }),
  Object.freeze({ name: 'master fallback', args: ['show-ref', '--verify', '--quiet', 'refs/heads/master'], expectedNegativeStatuses: [1] }),
  Object.freeze({ name: 'main fallback', args: ['show-ref', '--verify', '--quiet', 'refs/heads/main'], expectedNegativeStatuses: [1] }),
  // Used by canonical-ref consumers when verifying a ref; status 1 means the
  // requested ref is absent, not that the Git worker or repository failed.
  Object.freeze({ name: 'rev-parse --verify', args: ['rev-parse', '--verify', '--quiet'], expectedNegativeStatuses: [1] }),
]);

function canonicalProbeFailure(probe, result) {
  const sourceError = result?.error;
  const code = sourceError?.code;
  let kind = 'git_nonzero';
  if (code === 'ETIMEDOUT') kind = 'timeout';
  else if (code === 'EACCES' || code === 'EPERM') kind = 'permission';
  else if (sourceError) kind = 'worker_spawn';
  const error = new Error(`resolveCanonicalRef: ${probe.name} failed (${kind})`);
  error.kind = kind;
  error.probe = probe.name;
  error.status = Number.isInteger(result?.status) ? result.status : null;
  error.code = code ?? (kind === 'worker_spawn' ? 'WORKER_SPAWN' : null);
  error.timeout = kind === 'timeout' ? (sourceError?.timeout ?? 10_000) : null;
  error.stderr = boundedText(result?.stderr, MAX_RETAINED_GIT_OUTPUT_CHARS, 'git stderr');
  return error;
}

function canonicalNoBranchResult(projectRoot, probes) {
  const error = new Error(`resolveCanonicalRef: no canonical branch for ${projectRoot} (detached HEAD and no master/main)`);
  // This is a definitive diagnostic result, rather than an error kind.  The
  // resolver still throws because callers cannot provision a worktree without
  // a ref, but consumers can distinguish it from an execution failure.
  error.result = Object.freeze({ kind: 'no_canonical_branch', probes: Object.freeze(probes) });
  return error;
}

function resolveCanonicalRefFromProbeResults(projectRoot, runProbe) {
  const probes = [];
  for (const probe of CANONICAL_REF_PROBES.slice(0, 3)) {
    const result = runProbe(probe);
    const status = Number.isInteger(result?.status) ? result.status : null;
    if (result?.ok) {
      if (probe.name === 'symbolic-ref HEAD') {
        if (String(result.stdout || '').startsWith('refs/heads/')) return { ref: result.stdout, probes };
      } else {
        return { ref: probe.args.at(-1), probes };
      }
    }
    if (!probe.expectedNegativeStatuses.includes(status)) throw canonicalProbeFailure(probe, result);
    probes.push(Object.freeze({ name: probe.name, kind: 'expected_negative', status }));
  }
  throw canonicalNoBranchResult(projectRoot, probes);
}

/**
 * Resolve the canonical branch ref for a project. Precedence:
 *   1. explicit settings.worktree.canonicalBranch
 *   2. symbolic-ref HEAD of the live checkout (attached HEAD)
 *   3. refs/heads/master, then refs/heads/main, if they exist
 * Throws when none resolves — an isolated run without a canonical ref is a
 * provisioning failure, not a guess.
 */
export function resolveCanonicalRef({ projectRoot, configuredBranch = null, runGit = defaultRunGit }) {
  if (configuredBranch) return canonicalRefForBranch(String(configuredBranch));
  return resolveCanonicalRefFromProbeResults(projectRoot, probe => runGit(projectRoot, probe.args, { timeout: 10_000 })).ref;
}

export function configuredCanonicalBranchForProject(projectEntry = {}) {
  const hasWorkspace = Boolean(String(projectEntry?.settings?.worktree?.workspaceBranch || '').trim());
  return hasWorkspace
    ? String(projectEntry?.gitPublish?.branch || '').trim() || null
    : projectEntry?.settings?.worktree?.canonicalBranch ?? null;
}

function dependencyToken(value, ownProject = null) {
  const match = String(value || '').trim().match(/^(?:([a-z][a-z0-9-]*)\s*#\s*)?#?(\d+(?:[a-z]+|~\d+)?)(?:\s|\(|$)/i);
  if (!match) return null;
  const project = String(match[1] || ownProject || '').trim().toLowerCase();
  if (!project) return null;
  const promptNumber = match[2].toLowerCase();
  return { project, promptNumber, label: `${project}#${promptNumber}` };
}

function dependencyRefsForRow(row = {}) {
  const sourceRow = row || {};
  const ownProject = String(sourceRow.project || '').trim().toLowerCase();
  const declared = String(sourceRow.depends_on || '').trim()
    || String(sourceRow.content || '').match(/^\s*depends_on\s*:\s*(.+)$/im)?.[1]
    || '';
  const seen = new Set();
  const refs = [];
  let tokens = declared.split(',');
  if (declared.startsWith('[')) {
    try {
      tokens = JSON.parse(declared);
      if (!Array.isArray(tokens)) throw new Error('expected dependency array');
    } catch {
      const error = new Error('Dependency baseline blocked: malformed dependency declaration');
      error.code = 'DEPENDENCY_BASELINE_BLOCKED';
      throw error;
    }
  }
  for (const raw of tokens) {
    const ref = dependencyToken(raw, ownProject);
    if (!ref && String(raw || '').trim()) {
      const error = new Error('Dependency baseline blocked: invalid dependency reference');
      error.code = 'DEPENDENCY_BASELINE_BLOCKED';
      throw error;
    }
    if (!ref || seen.has(ref.label)) continue;
    seen.add(ref.label);
    refs.push(ref);
  }
  return refs;
}

function validCommitHash(value) {
  const hash = String(value || '').trim().toLowerCase();
  return COMMIT_RE.test(hash) ? hash : null;
}

function sameCommitHash(left, right) {
  const a = validCommitHash(left);
  const b = validCommitHash(right);
  return !!a && !!b && (a === b || a.startsWith(b) || b.startsWith(a));
}

function evidenceHashes(db, table, row, predicate = () => true) {
  if (!hasTable(db, table)) return [];
  const records = db.prepare(`SELECT * FROM ${table} WHERE queue_row_id = ?`).all(Number(row.id));
  let ownership = null;
  try { ownership = (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata)?.worktreeRunOwnership; } catch { /* legacy rows may lack ownership */ }
  return records.filter(record => (!record.project || String(record.project).toLowerCase() === String(row.project).toLowerCase())
      && (!record.run_token || !ownership?.runToken || record.run_token === ownership.runToken) && predicate(record))
    .map(record => validCommitHash(record.commit_hash)).filter(Boolean);
}

function uniqueEquivalentHash(hashes) {
  const values = hashes.map(validCommitHash).filter(Boolean);
  if (!values.length) return { hash: null, ambiguous: false };
  const longest = values.reduce((best, value) => value.length > best.length ? value : best, values[0]);
  return values.every(value => sameCommitHash(value, longest))
    ? { hash: longest, ambiguous: false }
    : { hash: null, ambiguous: true };
}

export function resolveDependencyContentCommits({ db, candidateRow, deferEvidenceAncestry = false }) {
  const refs = dependencyRefsForRow(candidateRow);
  return refs.map(ref => {
    try {
      const rows = getDependencyOutcomeRows(db, ref.project, ref.promptNumber);
      const outcome = resolvePromptOutcomeRow({ row: rows[0], rows });
      if (outcome.error || outcome.successorQueueRowId || !outcome.row) {
        throw new Error(outcome.error || (outcome.successorQueueRowId
          ? `successor q${outcome.successorQueueRowId} is unavailable` : 'no queue row'));
      }
      const row = outcome.row;
      const readiness = resolveDependencySatisfaction({ dependency: ref.promptNumber, queueRows: rows });
      if (!readiness.satisfied) throw new Error(`outcome q${row.id} is ${readiness.resolvedState}`);
      const attempt = String(row.launch_attempt_id || '').trim();
      const terminal = evidenceHashes(db, 'prompt_terminal_records', row, record =>
        String(record.launch_attempt_id || '').trim() === attempt
        && ['shipped', 'completed'].includes(String(record.semantic || record.status || '').toLowerCase()));
      const completion = evidenceHashes(db, 'prompt_completion_evidence', row, record =>
        String(record.launch_attempt_id || '').trim() === attempt
        && ['shipped', 'completed'].includes(String(record.status || '').toLowerCase()));
      const recorded = evidenceHashes(db, 'prompt_run_commits', row, record =>
        !Object.hasOwn(record, 'launch_attempt_id') || String(record.launch_attempt_id || '').trim() === attempt);
      const method = String(row.integration_method || '').trim().toLowerCase();
      const run = validCommitHash(row.run_commit_hash);
      const integrated = validCommitHash(row.integrated_commit_hash);
      const verified = validCommitHash(row.commit_verified_hash);
      const mappedSourceCommit = method === 'cherry_pick' ? run || verified : null;
      let hashes = [run, ...terminal, ...completion, verified].filter(Boolean);
      let sourceEvidenceCommits = [];
      let source = run ? 'run_commit_hash' : terminal.length || completion.length ? 'completion_evidence' : 'commit_verified_hash';
      if (method === 'cherry_pick') {
        // Source hashes are intentionally not ancestors of a cherry-pick. Only
        // the recorded integration mapping can name its canonical counterpart.
        if (!integrated) throw new Error('cherry_pick has no integrated commit mapping');
        sourceEvidenceCommits = hashes.filter(hash => !sameCommitHash(hash, integrated) && !sameCommitHash(hash, mappedSourceCommit));
        if (sourceEvidenceCommits.length && !deferEvidenceAncestry) throw new Error('conflicting cherry-pick completion commits (ancestry proof required)');
        hashes = [integrated];
        source = 'integrated_commit_hash:cherry_pick';
      } else if (!hashes.length) {
        hashes = recorded;
        source = 'prompt_run_commits';
      }
      const authoritative = uniqueEquivalentHash(hashes);
      if (!hashes.length) throw new Error('no unambiguous authoritative content-bearing commit');
      if (authoritative.ambiguous && !deferEvidenceAncestry) throw new Error('conflicting authoritative completion commits (ancestry proof required)');
      const identity = dependencyOutcomeFingerprint(rows);
      const evidenceIdentity = JSON.stringify([terminal, completion, recorded]);
      return Object.freeze({ ...ref, queueRowId: Number(row.id), launchAttemptId: attempt,
        commit: authoritative.hash || hashes[0], source, evidenceCommits: [...new Set(hashes)],
        mappedSourceCommit, sourceEvidenceCommits, identity, evidenceIdentity });
    } catch (cause) {
      const error = new Error(`Dependency baseline blocked: ${ref.label} ${cause.message}`);
      error.code = 'DEPENDENCY_BASELINE_BLOCKED';
      error.dependencies = [{
        label: ref.label,
        project: ref.project,
        promptNumber: ref.promptNumber,
      }];
      error.missingDependencies = error.dependencies;
      throw error;
    }
  });
}

// Pure DB revalidation also runs inside the claim transaction. A linked retry,
// changed attempt, or changed evidence cannot inherit a previously pinned baseline.
export function reassertDependencyOutcomeIdentity(db, dependencies = [], candidateRow = null) {
  const current = resolveDependencyContentCommits({ db,
    candidateRow: candidateRow || { depends_on: dependencies.map(item => item.label).join(',') },
    deferEvidenceAncestry: true });
  const changes = [];
  const count = Math.max(current.length, dependencies.length);
  for (let index = 0; index < count; index += 1) {
    const prior = dependencies[index];
    const next = current[index];
    const label = next?.label || prior?.label || `dependency[${index}]`;
    const fields = new Set();
    if (!prior || !next || prior.label !== next.label) fields.add('dependencyLabel');
    if (prior?.identity !== next?.identity) {
      for (const field of dependencyOutcomeChangedFields(prior?.identity, next?.identity)) fields.add(field);
    }
    if (prior?.evidenceIdentity !== next?.evidenceIdentity) fields.add('contentEvidenceCommits');
    if (fields.size) changes.push({ label, fields: [...fields].sort(), prior, current: next });
  }
  if (changes.length) {
    const named = changes.map(change => `${change.label} (${change.fields.join(', ')})`).join('; ');
    const error = new Error(`Dependency baseline blocked: dependency outcome identity changed before claim: ${named}`);
    error.code = 'DEPENDENCY_BASELINE_BLOCKED';
    error.dependencies = changes.map(change => ({
      label: change.label,
      project: change.current?.project || change.prior?.project || null,
      promptNumber: change.current?.promptNumber || change.prior?.promptNumber || null,
      queueRowId: change.current?.queueRowId || change.prior?.queueRowId || null,
      changedFields: change.fields,
    }));
    error.missingDependencies = [];
    error.dependencyIdentityChanges = changes.map(change => ({ label: change.label, fields: change.fields }));
    error.dependencyStillSatisfied = true;
    throw error;
  }
  return true;
}

function dependencyBaselineError({ dependencies, missing, baselineCommit, upstreamRef, upstreamCommit, detail, publicationContract = null }) {
  const missingSet = new Set((missing || dependencies).map(item => item.label));
  const named = dependencies
    .filter(item => missingSet.has(item.label))
    .map(item => `${item.label} commit ${item.commit}`)
    .join(', ');
  const upstream = upstreamRef
    ? `${upstreamRef}${upstreamCommit ? ` (${upstreamCommit})` : ''}`
    : '(no authoritative upstream-tracking ref)';
  const error = new Error(`Dependency baseline blocked: missing ${named}; baseline=${baselineCommit}; upstream=${upstream}${detail ? `; ${detail}` : ''}`);
  error.code = 'DEPENDENCY_BASELINE_BLOCKED';
  error.dependencies = dependencies;
  error.missingDependencies = missing || dependencies;
  error.baselineCommit = baselineCommit;
  error.upstreamRef = upstreamRef || null;
  error.upstreamCommit = upstreamCommit || null;
  error.publicationContract = publicationContract;
  return error;
}

function checkedCommit(result) {
  const hash = String(result?.stdout || '').trim().toLowerCase();
  return result?.ok && COMMIT_RE.test(hash) ? hash : null;
}

function syncIsAncestor(projectRoot, ancestor, descendant, runGit) {
  const result = runGit(projectRoot, ['merge-base', '--is-ancestor', ancestor, descendant], { timeout: 10_000 });
  if (result?.ok) return true;
  if (result?.status === 1) return false;
  throw new Error(`git ancestry check failed for ${ancestor} -> ${descendant} (status=${result?.status ?? 'unknown'})`);
}

async function asyncIsAncestor(projectRoot, ancestor, descendant, runGit) {
  const result = await runGit(projectRoot, ['merge-base', '--is-ancestor', ancestor, descendant], { timeout: 10_000 });
  if (result?.ok) return true;
  if (result?.status === 1) return false;
  throw new Error(`git ancestry check failed for ${ancestor} -> ${descendant} (status=${result?.status ?? 'unknown'})`);
}

function localOnlyCommitList(result) {
  if (!result?.ok) return [];
  return String(result.stdout || '').split(/\r?\n/).filter(Boolean).map((line) => {
    const [hash, ...subjectParts] = line.split('\0');
    return { hash: String(hash || '').trim().toLowerCase(), subject: subjectParts.join('\0').trim() };
  }).filter(item => COMMIT_RE.test(item.hash));
}

function canonicalDivergenceEvidence({ projectRoot, canonicalRef, localTip, upstreamRef, upstreamCommit, runGit }) {
  if (!upstreamRef || !upstreamCommit || localTip === upstreamCommit) return null;
  if (syncIsAncestor(projectRoot, localTip, upstreamCommit, runGit)
      || syncIsAncestor(projectRoot, upstreamCommit, localTip, runGit)) return null;
  const localOnly = localOnlyCommitList(runGit(projectRoot, [
    'log', '--format=%H%x00%s', `${upstreamRef}..${canonicalRef}`,
  ], { timeout: 30_000, trimOutput: false }));
  const branch = String(canonicalRef).replace(/^refs\/heads\//, '');
  const upstream = String(upstreamRef).replace(/^refs\/remotes\//, '');
  return {
    localRef: canonicalRef,
    upstreamRef,
    localTip,
    upstreamCommit,
    localOnlyCommits: localOnly,
    repairAction: `In the canonical checkout, merge ${upstream} into ${branch}, resolve conflicts, then push ${branch}.`,
  };
}

async function canonicalDivergenceEvidenceAsync({ projectRoot, canonicalRef, localTip, upstreamRef, upstreamCommit, runGit }) {
  if (!upstreamRef || !upstreamCommit || localTip === upstreamCommit) return null;
  if (await asyncIsAncestor(projectRoot, localTip, upstreamCommit, runGit)
      || await asyncIsAncestor(projectRoot, upstreamCommit, localTip, runGit)) return null;
  const localOnly = localOnlyCommitList(await runGit(projectRoot, [
    'log', '--format=%H%x00%s', `${upstreamRef}..${canonicalRef}`,
  ], { timeout: 30_000, trimOutput: false }));
  const branch = String(canonicalRef).replace(/^refs\/heads\//, '');
  const upstream = String(upstreamRef).replace(/^refs\/remotes\//, '');
  return {
    localRef: canonicalRef,
    upstreamRef,
    localTip,
    upstreamCommit,
    localOnlyCommits: localOnly,
    repairAction: `In the canonical checkout, merge ${upstream} into ${branch}, resolve conflicts, then push ${branch}.`,
  };
}

function attachCanonicalDivergence(error, divergence) {
  if (!divergence || String(error?.code || '') !== 'DEPENDENCY_BASELINE_BLOCKED') return error;
  const commits = divergence.localOnlyCommits
    .map(item => `${item.hash} ${item.subject}`.trim())
    .join('; ') || '(local-only commit list unavailable)';
  error.canonicalDivergence = divergence;
  error.message = `${error.message}; canonical divergence: ${divergence.localRef} and ${divergence.upstreamRef}; local-only commits: ${commits}; repair: ${divergence.repairAction}`;
  return error;
}

// Every launch starts from the remote canonical ref when the canonical branch
// tracks one; the local canonical tip is the baseline only for a repository with
// no remote (constitution 1.6; Chris, 2026-09-12). The operator's checkout being
// behind, diverged, or dirty no longer decides what a run is based on. 2026-09-12:
// #7413, #7416 and #7418 waited 2.5 hours on dependencies already on origin because
// the local tip was 97 behind and 4 ahead. No fetch here: the remote-tracking ref
// is whatever Orbit last observed, and a dependency not yet on it waits.
function launchBaselineFromUpstream(localTip, upstreamProbe, upstreamCommit) {
  const upstreamRef = upstreamRefFromProbe(upstreamProbe);
  return upstreamRef && upstreamCommit
    ? { baselineCommit: upstreamCommit, upstreamRef }
    : { baselineCommit: localTip, upstreamRef: null };
}

function upstreamRefFromProbe(upstreamProbe) {
  return upstreamProbe?.ok && String(upstreamProbe.stdout || '').trim().startsWith('refs/remotes/')
    ? String(upstreamProbe.stdout).trim()
    : null;
}

function configuredPublicationUpstreamRef(publicationContract) {
  const remote = String(publicationContract?.remote || '').trim();
  const branch = String(publicationContract?.branch || '').trim().replace(/^refs\/heads\//, '');
  return remote && branch ? `refs/remotes/${remote}/${branch}` : null;
}

function publicationAuthorityUnavailableError({ localTip, upstreamRef, publicationContract }) {
  const target = upstreamRef || `${publicationContract?.remote || 'configured remote'}/${publicationContract?.branch || 'canonical branch'}`;
  const error = new Error(`Dependency baseline blocked: remote publication authority ${target} is unavailable locally; baseline=${localTip}`);
  error.code = 'DEPENDENCY_BASELINE_BLOCKED';
  error.dependencies = [];
  error.missingDependencies = [];
  error.baselineCommit = localTip;
  error.upstreamRef = upstreamRef;
  error.upstreamCommit = null;
  error.publicationContract = publicationContract;
  return error;
}

function syncLaunchBaseline({ projectRoot, canonicalRef, localTip, publicationContract, runGit }) {
  if (publicationContract?.publicationRequired !== true) {
    return { baselineCommit: localTip, upstreamRef: null };
  }
  const configuredUpstreamRef = configuredPublicationUpstreamRef(publicationContract);
  const upstreamProbe = configuredUpstreamRef
    ? { ok: true, stdout: configuredUpstreamRef }
    : runGit(projectRoot, ['for-each-ref', '--format=%(upstream)', canonicalRef], { timeout: 10_000 });
  const upstreamRef = configuredUpstreamRef || upstreamRefFromProbe(upstreamProbe);
  const upstreamCommit = upstreamRef
    ? checkedCommit(runGit(projectRoot, ['rev-parse', `${upstreamRef}^{commit}`], { timeout: 10_000 }))
    : null;
  if (publicationContract?.reviewOnly && upstreamRef && !upstreamCommit
      && runGit(projectRoot, ['show-ref', '--verify', '--quiet', upstreamRef], { timeout: 10_000 })?.status === 1) {
    return { baselineCommit: localTip, upstreamRef: null };
  }
  if (!upstreamRef || !upstreamCommit) throw publicationAuthorityUnavailableError({ localTip, upstreamRef, publicationContract });
  return launchBaselineFromUpstream(localTip, upstreamProbe, upstreamCommit);
}

async function asyncLaunchBaseline({ projectRoot, canonicalRef, localTip, publicationContract, runGit }) {
  if (publicationContract?.publicationRequired !== true) {
    return { baselineCommit: localTip, upstreamRef: null };
  }
  const configuredUpstreamRef = configuredPublicationUpstreamRef(publicationContract);
  const upstreamProbe = configuredUpstreamRef
    ? { ok: true, stdout: configuredUpstreamRef }
    : await runGit(projectRoot, ['for-each-ref', '--format=%(upstream)', canonicalRef], { timeout: 10_000 });
  const upstreamRef = configuredUpstreamRef || upstreamRefFromProbe(upstreamProbe);
  const upstreamCommit = upstreamRef
    ? checkedCommit(await runGit(projectRoot, ['rev-parse', `${upstreamRef}^{commit}`], { timeout: 10_000 }))
    : null;
  if (publicationContract?.reviewOnly && upstreamRef && !upstreamCommit
      && (await runGit(projectRoot, ['show-ref', '--verify', '--quiet', upstreamRef], { timeout: 10_000 }))?.status === 1) {
    return { baselineCommit: localTip, upstreamRef: null };
  }
  if (!upstreamRef || !upstreamCommit) throw publicationAuthorityUnavailableError({ localTip, upstreamRef, publicationContract });
  return launchBaselineFromUpstream(localTip, upstreamProbe, upstreamCommit);
}

function dependencyNotInBaselineError({ dependencies, missing, baselineCommit, upstreamRef, publicationContract }) {
  return dependencyBaselineError({
    dependencies,
    missing,
    baselineCommit,
    upstreamRef,
    upstreamCommit: upstreamRef ? baselineCommit : null,
    detail: upstreamRef ? `commit is not on ${upstreamRef} yet` : 'commit is not in the canonical tip',
    publicationContract,
  });
}

function syncPinDependencyBaseline({ projectRoot, proposedBaseline, upstreamRef = null, dependencies, publicationContract, runGit }) {
  const exactDependencies = dependencies.map((dependency) => {
    for (const evidence of dependency.sourceEvidenceCommits || []) {
      if (!syncIsAncestor(projectRoot, evidence, dependency.commit, runGit)
          && !(dependency.mappedSourceCommit && syncIsAncestor(projectRoot, evidence, dependency.mappedSourceCommit, runGit))) {
        throw dependencyBaselineError({ dependencies, baselineCommit: proposedBaseline, detail: `${dependency.label} has conflicting cherry-pick completion commits` });
      }
    }
    let selected = dependency.commit;
    for (const evidence of dependency.evidenceCommits || []) {
      if (sameCommitHash(selected, evidence)) continue;
      if (syncIsAncestor(projectRoot, selected, evidence, runGit)) selected = evidence;
      else if (!syncIsAncestor(projectRoot, evidence, selected, runGit)) {
        throw dependencyBaselineError({ dependencies, baselineCommit: proposedBaseline, detail: `${dependency.label} has conflicting authoritative completion commits` });
      }
    }
    const commit = checkedCommit(runGit(projectRoot, ['rev-parse', `${selected}^{commit}`], { timeout: 10_000 }));
    if (!commit) throw dependencyBaselineError({ dependencies, baselineCommit: proposedBaseline, detail: `${dependency.label} commit object is unavailable locally` });
    return Object.freeze({ ...dependency, commit });
  });
  const missing = exactDependencies.filter(dependency => !syncIsAncestor(projectRoot, dependency.commit, proposedBaseline, runGit));
  if (!missing.length) return { baselineCommit: proposedBaseline, dependencyCommits: exactDependencies, upstreamRef };
  throw dependencyNotInBaselineError({ dependencies: exactDependencies, missing, baselineCommit: proposedBaseline, upstreamRef, publicationContract });
}

async function asyncPinDependencyBaseline({ projectRoot, proposedBaseline, upstreamRef = null, dependencies, publicationContract, runGit }) {
  const exactDependencies = [];
  for (const dependency of dependencies) {
    for (const evidence of dependency.sourceEvidenceCommits || []) {
      if (!await asyncIsAncestor(projectRoot, evidence, dependency.commit, runGit)
          && !(dependency.mappedSourceCommit && await asyncIsAncestor(projectRoot, evidence, dependency.mappedSourceCommit, runGit))) {
        throw dependencyBaselineError({ dependencies, baselineCommit: proposedBaseline, detail: `${dependency.label} has conflicting cherry-pick completion commits` });
      }
    }
    let selected = dependency.commit;
    for (const evidence of dependency.evidenceCommits || []) {
      if (sameCommitHash(selected, evidence)) continue;
      if (await asyncIsAncestor(projectRoot, selected, evidence, runGit)) selected = evidence;
      else if (!await asyncIsAncestor(projectRoot, evidence, selected, runGit)) {
        throw dependencyBaselineError({ dependencies, baselineCommit: proposedBaseline, detail: `${dependency.label} has conflicting authoritative completion commits` });
      }
    }
    const commit = checkedCommit(await runGit(projectRoot, ['rev-parse', `${selected}^{commit}`], { timeout: 10_000 }));
    if (!commit) throw dependencyBaselineError({ dependencies, baselineCommit: proposedBaseline, detail: `${dependency.label} commit object is unavailable locally` });
    exactDependencies.push(Object.freeze({ ...dependency, commit }));
  }
  const missing = [];
  for (const dependency of exactDependencies) {
    if (!await asyncIsAncestor(projectRoot, dependency.commit, proposedBaseline, runGit)) missing.push(dependency);
  }
  if (!missing.length) return { baselineCommit: proposedBaseline, dependencyCommits: exactDependencies, upstreamRef };
  throw dependencyNotInBaselineError({ dependencies: exactDependencies, missing, baselineCommit: proposedBaseline, upstreamRef, publicationContract });
}

export function reassertPinnedDependencyBaseline({ projectRoot, baselineCommit, dependencyCommits = [], runGit = defaultRunGit }) {
  const pinnedDependencies = dependencyCommits.filter(dependency => dependency.baselinePinned !== false);
  const missing = pinnedDependencies.filter(dependency => !syncIsAncestor(projectRoot, dependency.commit, baselineCommit, runGit));
  if (missing.length) throw dependencyBaselineError({ dependencies: pinnedDependencies, missing, baselineCommit, detail: 'final pre-claim ancestry re-assertion failed' });
  return true;
}

export async function reassertPinnedDependencyBaselineAsync({ projectRoot, baselineCommit, dependencyCommits = [], runGit = defaultRunGitAsync }) {
  const pinnedDependencies = dependencyCommits.filter(dependency => dependency.baselinePinned !== false);
  const missing = [];
  for (const dependency of pinnedDependencies) {
    if (!await asyncIsAncestor(projectRoot, dependency.commit, baselineCommit, runGit)) missing.push(dependency);
  }
  if (missing.length) throw dependencyBaselineError({ dependencies: pinnedDependencies, missing, baselineCommit, detail: 'final pre-claim ancestry re-assertion failed' });
  return true;
}

function dependencyMetadataForLaunchProject(dependencies, pinnedDependencies) {
  const pinnedByLabel = new Map(pinnedDependencies.map(dependency => [dependency.label, dependency]));
  return dependencies.map(dependency => Object.freeze({
    ...(pinnedByLabel.get(dependency.label) || dependency),
    baselinePinned: pinnedByLabel.has(dependency.label),
  }));
}

/**
 * Pre-claim context: canonical ref + pinned baseline, resolved ONCE. Runs
 * BEFORE the queue claim so the claim hook is pure-DB and the claim
 * transaction never shells out to git.
 */
function brokerResumeClaimContext({ db, candidateRow, projectEntry }) {
  const ownership = brokerResumeOwnership(candidateRow);
  if (!ownership) return null;
  const lifecycle = db?.prepare('SELECT ownership_json FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(candidateRow.id);
  const prior = JSON.parse(lifecycle?.ownership_json || '{}');
  if (prior.runToken !== ownership.runToken || prior.worktreePath !== ownership.worktreePath) {
    throw new Error('broker recovery lost its original worktree lease');
  }
  const worktreeConfig = worktreeConfigForProject(projectEntry);
  if (Boolean(ownership.slotId) !== (worktreeConfig.dependencyMode === 'pool')) {
    throw new Error('broker recovery worktree configuration changed; original worktree preserved');
  }
  return { enabled: true, worktreeConfig, canonicalRef: ownership.canonicalRef,
    baselineCommit: ownership.baselineCommit, queueRowId: Number(candidateRow.id), dependencyCommits: [],
    publicationContract: resolvePublicationContract({ row: candidateRow, projectConfig: projectEntry }) };
}

export function prepareRunClaimContext({ projectRoot, projectEntry, db = null, candidateRow = null, runGit = defaultRunGit }) {
  if (projectEntry?.id) registerManagedWorktreeLocation(projectRoot, { projectId: projectEntry.id });
  if (runGit === defaultRunGit) {
    refreshGitEnvironment();
    const execution = resolveGitExecution();
    const cwd = gitProbeDirectory(projectRoot);
    const version = execution.executable ? runGit(cwd, ['--version']) : null;
    const identity = {};
    if (version?.ok) {
      for (const [field, key] of [['name', 'user.name'], ['email', 'user.email']]) {
        const result = runGit(cwd, ['config', '--get', key]);
        identity[field] = result.stdout;
        if (![0, 1].includes(result.status)) identity.error = result.stderr || result.error?.message;
      }
    }
    assertGitCapability(gitCapabilityFromResults(execution, version, identity));
  }
  const repositoryAuthority = existsSync(projectRoot) ? projectRepositoryBoundary(projectRoot) : null;
  assertCanonicalRootLinksSafe(projectRoot);
  const resumed = brokerResumeClaimContext({ db, candidateRow, projectEntry });
  if (resumed) return resumed;
  const dependencies = resolveDependencyContentCommits({ db, candidateRow, deferEvidenceAncestry: true });
  const launchingProject = String(candidateRow?.project || '').trim().toLowerCase();
  const baselineDependencies = dependencies.filter(dependency => dependency.project === launchingProject);
  const worktreeConfig = worktreeConfigForProject(projectEntry);
  const publicationContract = resolvePublicationContract({ row: candidateRow, projectConfig: projectEntry });
  assertReviewPublicationContract(publicationContract);
  if (worktreeConfig.dependencyMode === 'link') {
    assertCanonicalDependencyIntegrity({
      projectRoot,
      nativeModules: worktreeConfig.nativeModules,
      startMonitor: true,
    });
  }
  const canonicalRef = resolveCanonicalRef({
    projectRoot,
    configuredBranch: publicationContract.reviewOnly ? publicationContract.branch : configuredCanonicalBranchForProject(projectEntry),
    runGit,
  });
  const res = runGit(projectRoot, ['rev-parse', `${canonicalRef}^{commit}`], { timeout: 10_000 });
  const baselineCommit = res.stdout.toLowerCase();
  if (!res.ok || !COMMIT_RE.test(baselineCommit)) {
    const diagnosis = diagnoseMissingCanonicalCommit(canonicalRef);
    let step = diagnosis.next();
    while (!step.done) step = diagnosis.next(runGit(projectRoot, step.value, { timeout: 10_000 }));
  }
  const launchBase = syncLaunchBaseline({ projectRoot, canonicalRef, localTip: baselineCommit, publicationContract, runGit });
  let pinned;
  try {
    pinned = baselineDependencies.length
      ? syncPinDependencyBaseline({ projectRoot, proposedBaseline: launchBase.baselineCommit, upstreamRef: launchBase.upstreamRef, dependencies: baselineDependencies, publicationContract, runGit })
      : { ...launchBase, dependencyCommits: [] };
  } catch (error) {
    throw attachCanonicalDivergence(error, canonicalDivergenceEvidence({
      projectRoot, canonicalRef, localTip: baselineCommit,
      upstreamRef: launchBase.upstreamRef, upstreamCommit: launchBase.baselineCommit, runGit,
    }));
  }
  if (dependencies.length) reassertDependencyOutcomeIdentity(db, dependencies, candidateRow);
  return {
    enabled: true,
    repositoryAuthority,
    worktreeConfig,
    canonicalRef,
    queueRowId: Number(candidateRow?.id) || null,
    publicationContract,
    ...pinned,
    dependencyCommits: dependencyMetadataForLaunchProject(dependencies, pinned.dependencyCommits),
  };
}

export async function resolveCanonicalRefAsync({ projectRoot, configuredBranch = null, runGit = defaultRunGitAsync }) {
  if (configuredBranch) return canonicalRefForBranch(String(configuredBranch));
  const probes = [];
  for (const probe of CANONICAL_REF_PROBES.slice(0, 3)) {
    const result = await runGit(projectRoot, probe.args, { timeout: 10_000 });
    const status = Number.isInteger(result?.status) ? result.status : null;
    if (result?.ok) {
      if (probe.name === 'symbolic-ref HEAD') {
        if (String(result.stdout || '').startsWith('refs/heads/')) return result.stdout;
      } else {
        return probe.args.at(-1);
      }
    }
    if (!probe.expectedNegativeStatuses.includes(status)) throw canonicalProbeFailure(probe, result);
    probes.push(Object.freeze({ name: probe.name, kind: 'expected_negative', status }));
  }
  throw canonicalNoBranchResult(projectRoot, probes);
}

export async function prepareRunClaimContextAsync({ projectRoot, projectEntry, db = null, candidateRow = null, runGit = defaultRunGitAsync }) {
  if (projectEntry?.id) registerManagedWorktreeLocation(projectRoot, { projectId: projectEntry.id });
  if (runGit === defaultRunGitAsync) assertGitCapability(await getGitCapability({ directory: projectRoot }));
  const repositoryAuthority = existsSync(projectRoot) ? projectRepositoryBoundary(projectRoot) : null;
  assertCanonicalRootLinksSafe(projectRoot);
  const resumed = brokerResumeClaimContext({ db, candidateRow, projectEntry });
  if (resumed) return resumed;
  const dependencies = resolveDependencyContentCommits({ db, candidateRow, deferEvidenceAncestry: true });
  const launchingProject = String(candidateRow?.project || '').trim().toLowerCase();
  const baselineDependencies = dependencies.filter(dependency => dependency.project === launchingProject);
  const worktreeConfig = worktreeConfigForProject(projectEntry);
  const publicationContract = resolvePublicationContract({ row: candidateRow, projectConfig: projectEntry });
  assertReviewPublicationContract(publicationContract);
  if (worktreeConfig.dependencyMode === 'link') {
    assertCanonicalDependencyIntegrity({
      projectRoot,
      nativeModules: worktreeConfig.nativeModules,
      startMonitor: true,
    });
  }
  const canonicalRef = await resolveCanonicalRefAsync({
    projectRoot,
    configuredBranch: publicationContract.reviewOnly ? publicationContract.branch : configuredCanonicalBranchForProject(projectEntry),
    runGit,
  });
  const res = await runGit(projectRoot, ['rev-parse', `${canonicalRef}^{commit}`], { timeout: 10_000 });
  const baselineCommit = res.stdout.toLowerCase();
  if (!res.ok || !COMMIT_RE.test(baselineCommit)) {
    const diagnosis = diagnoseMissingCanonicalCommit(canonicalRef);
    let step = diagnosis.next();
    while (!step.done) step = diagnosis.next(await runGit(projectRoot, step.value, { timeout: 10_000 }));
  }
  const launchBase = await asyncLaunchBaseline({ projectRoot, canonicalRef, localTip: baselineCommit, publicationContract, runGit });
  let pinned;
  try {
    pinned = baselineDependencies.length
      ? await asyncPinDependencyBaseline({ projectRoot, proposedBaseline: launchBase.baselineCommit, upstreamRef: launchBase.upstreamRef, dependencies: baselineDependencies, publicationContract, runGit })
      : { ...launchBase, dependencyCommits: [] };
  } catch (error) {
    throw attachCanonicalDivergence(error, await canonicalDivergenceEvidenceAsync({
      projectRoot, canonicalRef, localTip: baselineCommit,
      upstreamRef: launchBase.upstreamRef, upstreamCommit: launchBase.baselineCommit, runGit,
    }));
  }
  if (dependencies.length) reassertDependencyOutcomeIdentity(db, dependencies, candidateRow);
  return {
    enabled: true,
    repositoryAuthority,
    worktreeConfig,
    canonicalRef,
    queueRowId: Number(candidateRow?.id) || null,
    publicationContract,
    ...pinned,
    dependencyCommits: dependencyMetadataForLaunchProject(dependencies, pinned.dependencyCommits),
  };
}

export function runWorktreePathForRow(projectRoot, queueRowId) {
  return join(managedWorktreeRoot(projectRoot), `${RUN_WORKTREE_PREFIX}${Number(queueRowId)}`);
}

export function dependencyPoolSlotPath(projectRoot, slotId) {
  const slot = Number(slotId);
  if (!Number.isInteger(slot) || slot < 1 || slot > DEPENDENCY_POOL_MAX_SLOTS) {
    throw new Error(`dependency pool slotId must be 1-${DEPENDENCY_POOL_MAX_SLOTS}`);
  }
  return join(managedWorktreeRoot(projectRoot), DEPENDENCY_POOL_DIRNAME, `slot-${slot}`);
}

/**
 * Identity of the tracked inputs that an install command consumes.
 *
 * The dependency-tree fingerprint proves that a slot's node_modules directory
 * has not mutated since Orbit provisioned it. It deliberately cannot prove
 * that the tree still corresponds to a newer package-lock.json. Keep that
 * second identity separate so an ordinary source-only commit does not rebuild
 * every warm slot, while dependency manifest/lockfile changes always do.
 */
export function dependencySourceFingerprintAtCommit(projectRoot, baselineCommit, runGit = defaultRunGit) {
  const subpath = existsSync(projectRoot) ? projectRepositoryBoundary(projectRoot)?.projectRelativePath || '' : '';
  const prefix = subpath ? `${subpath}/` : '';
  const tree = runGit(projectRoot, ['ls-tree', '-r', '--full-tree', baselineCommit], { timeout: 30_000, retainFullOutput: true });
  if (!tree.ok) throw gitError('dependency source fingerprint failed', tree);
  if (tree.stdoutTruncated) throw new Error('dependency source fingerprint failed: git ls-tree output was truncated');
  const trackedInputs = String(tree.stdout || '').split(/\r?\n/).filter(Boolean).filter((line) => {
    const tab = line.indexOf('\t');
    const repoPath = tab >= 0 ? line.slice(tab + 1).replace(/\\/g, '/') : '';
    if (prefix && !repoPath.startsWith(prefix)) return false;
    const path = repoPath.slice(prefix.length);
    const name = path.split('/').pop() || '';
    return DEPENDENCY_SOURCE_FILES.has(name) || path.startsWith('vendor/');
  }).sort();
  return createHash('sha256').update(trackedInputs.join('\n')).digest('hex');
}

async function dependencySourceFingerprintAtCommitAsync(projectRoot, baselineCommit, runGit = defaultRunGitAsync) {
  const subpath = existsSync(projectRoot) ? projectRepositoryBoundary(projectRoot)?.projectRelativePath || '' : '';
  const prefix = subpath ? `${subpath}/` : '';
  const tree = await runGit(projectRoot, ['ls-tree', '-r', '--full-tree', baselineCommit], { timeout: 30_000, retainFullOutput: true });
  if (!tree.ok) throw gitError('dependency source fingerprint failed', tree);
  if (tree.stdoutTruncated) throw new Error('dependency source fingerprint failed: git ls-tree output was truncated');
  const trackedInputs = String(tree.stdout || '').split(/\r?\n/).filter(Boolean).filter((line) => {
    const tab = line.indexOf('\t');
    const repoPath = tab >= 0 ? line.slice(tab + 1).replace(/\\/g, '/') : '';
    if (prefix && !repoPath.startsWith(prefix)) return false;
    const path = repoPath.slice(prefix.length);
    const name = path.split('/').pop() || '';
    return DEPENDENCY_SOURCE_FILES.has(name) || path.startsWith('vendor/');
  }).sort();
  return createHash('sha256').update(trackedInputs.join('\n')).digest('hex');
}

// ── lifecycle persistence (additive table; operational authority) ────────────

export function ensureRunLifecycleSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS worktree_run_lifecycle (
      queue_row_id INTEGER PRIMARY KEY,
      slug TEXT NOT NULL,
      state TEXT NOT NULL,
      ownership_json TEXT NOT NULL,
      owner_pid INTEGER,
      owner_process_started_at TEXT,
      cleanup_error TEXT,
      cleanup_observation_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_worktree_run_lifecycle_slug_state
      ON worktree_run_lifecycle(slug, state);
    -- #7215a. The slot-capacity revision term reads
    -- COUNT(*)/MAX(updated_at) per slug. idx_..._slug_state answers the WHERE
    -- but not updated_at, so every row was fetched from the table, dragging the
    -- wide ownership_json and cleanup_observation_json columns off disk.
    -- Measured 2026-09-12, temporary database, 6,000 lifecycle rows across 30
    -- projects polled in rotation: 976 us/read before, 39 us/read after
    -- (COVERING INDEX idx_worktree_run_lifecycle_slug_updated). That term was
    -- 976 us of the 2,253 us whole-revision read.
    CREATE INDEX IF NOT EXISTS idx_worktree_run_lifecycle_slug_updated
      ON worktree_run_lifecycle(slug, updated_at);
    CREATE TABLE IF NOT EXISTS worktree_dependency_pool (
      slug TEXT NOT NULL,
      slot_id INTEGER NOT NULL,
      worktree_path TEXT NOT NULL,
      state TEXT NOT NULL,
      dependency_fingerprint TEXT,
      dependency_source_fingerprint TEXT,
      native_verification_json TEXT,
      owner_queue_row_id INTEGER,
      released_from_queue_row_id INTEGER,
      owner_run_token TEXT,
      owner_pid INTEGER,
      owner_process_started_at TEXT,
      last_error TEXT,
      repair_generation INTEGER NOT NULL DEFAULT 0,
      repair_token TEXT,
      repair_owner_pid INTEGER,
      repair_started_at TEXT,
      repair_expires_at TEXT,
      dependency_diagnostic_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (slug, slot_id),
      UNIQUE (worktree_path)
    );
    CREATE INDEX IF NOT EXISTS idx_worktree_dependency_pool_slug_state
      ON worktree_dependency_pool(slug, state);
    CREATE TABLE IF NOT EXISTS worktree_isolation_telemetry (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL,
      queue_row_id INTEGER,
      event_type TEXT NOT NULL,
      severity TEXT NOT NULL,
      detail TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_worktree_isolation_telemetry_slug_created
      ON worktree_isolation_telemetry(slug, created_at DESC);
  `);
  const poolColumns = db.prepare('PRAGMA table_info(worktree_dependency_pool)').all();
  if (!poolColumns.some(column => column.name === 'native_verification_json')) {
    db.exec('ALTER TABLE worktree_dependency_pool ADD COLUMN native_verification_json TEXT');
  }
  const lifecycleColumns = db.prepare('PRAGMA table_info(worktree_run_lifecycle)').all();
  if (!lifecycleColumns.some(column => column.name === 'cleanup_observation_json')) {
    db.exec('ALTER TABLE worktree_run_lifecycle ADD COLUMN cleanup_observation_json TEXT');
  }
  for (const [column, type] of [
    ['lease_armed_at', 'TEXT'], ['lease_expires_at', 'TEXT'], ['lease_state', 'TEXT'],
    ['released_from_queue_row_id', 'INTEGER'],
    ['repair_generation', 'INTEGER NOT NULL DEFAULT 0'],
    ['repair_token', 'TEXT'],
    ['repair_owner_pid', 'INTEGER'],
    ['repair_started_at', 'TEXT'],
    ['repair_expires_at', 'TEXT'],
    ['dependency_diagnostic_json', 'TEXT'],
    ['dependency_source_fingerprint', 'TEXT'],
  ]) {
    if (!poolColumns.some(entry => entry.name === column)) {
      db.exec(`ALTER TABLE worktree_dependency_pool ADD COLUMN ${column} ${type}`);
    }
  }
}

export function recordIsolationTelemetry(db, {
  slug, queueRowId = null, eventType, severity = 'warning', detail, metadata = {},
} = {}) {
  ensureRunLifecycleSchema(db);
  if (!ISOLATION_TELEMETRY_EVENTS.includes(eventType)) throw new Error(`unknown isolation telemetry event '${eventType}'`);
  const createdAt = new Date().toISOString();
  const boundedDetail = boundedIsolationError(detail || eventType);
  const boundedMetadata = boundedIsolationMetadata(metadata);
  assertBoundedPersistedIsolationText(boundedDetail, 'isolation telemetry detail');
  assertBoundedPersistedIsolationText(boundedMetadata, 'isolation telemetry metadata');
  const info = db.prepare(`INSERT INTO worktree_isolation_telemetry
    (slug, queue_row_id, event_type, severity, detail, metadata_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(String(slug || 'unknown'), queueRowId == null ? null : Number(queueRowId), eventType,
      String(severity), boundedDetail, boundedMetadata, createdAt);
  return Object.freeze({
    id: Number(info.lastInsertRowid), slug: String(slug || 'unknown'),
    queueRowId: queueRowId == null ? null : Number(queueRowId), eventType,
    severity: String(severity), detail: boundedDetail, metadata,
    createdAt,
  });
}

export function listIsolationTelemetry(db, { slug = null, limit = 100 } = {}) {
  ensureRunLifecycleSchema(db);
  const bounded = Math.max(1, Math.min(500, Number(limit) || 100));
  const rows = slug
    ? db.prepare(`SELECT id, slug, queue_row_id, event_type, severity,
        substr(detail, 1, ${MAX_PERSISTED_ISOLATION_ERROR_CHARS}) AS detail,
        substr(metadata_json, 1, ${MAX_PERSISTED_ISOLATION_ERROR_CHARS}) AS metadata_json, created_at
       FROM worktree_isolation_telemetry WHERE slug = ? ORDER BY id DESC LIMIT ?`).all(String(slug), bounded)
    : db.prepare(`SELECT id, slug, queue_row_id, event_type, severity,
        substr(detail, 1, ${MAX_PERSISTED_ISOLATION_ERROR_CHARS}) AS detail,
        substr(metadata_json, 1, ${MAX_PERSISTED_ISOLATION_ERROR_CHARS}) AS metadata_json, created_at
       FROM worktree_isolation_telemetry ORDER BY id DESC LIMIT ?`).all(bounded);
  return rows.map(row => {
    let metadata = {};
    try { metadata = JSON.parse(row.metadata_json || '{}'); } catch { /* preserve empty metadata */ }
    return {
      id: row.id, slug: row.slug, queueRowId: row.queue_row_id,
      eventType: row.event_type, severity: row.severity, detail: row.detail,
      metadata, createdAt: row.created_at,
    };
  });
}

// Perf recovery (Needs You summary poll, 2026-08-24): this table is
// unbounded telemetry history. The unbounded `.all()` here was scanning the
// full history of 'provisioning-quarantine-escalated' rows on every Needs
// You poll (routed through _isoListProvisioningQuarantines in server.js).
// Only the latest escalation per project ever survives the `latestByProject`
// dedup below, and the number of projects is small, so a generous recent
// window always contains every project's latest row — mirrors the
// OPEN_INTEGRITY_FLAGS_MAX_ROWS bound in src/queue.js.
export const PROVISIONING_QUARANTINE_ALERTS_MAX_ROWS = 1000;

export function listProvisioningQuarantineAlerts(db) {
  const hasTelemetry = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'worktree_isolation_telemetry'").get();
  if (!hasTelemetry) return [];
  const escalations = db.prepare(`SELECT id, slug, queue_row_id, detail, metadata_json, created_at
    FROM worktree_isolation_telemetry
    WHERE event_type = 'provisioning-quarantine-escalated'
    ORDER BY id DESC
    LIMIT ${PROVISIONING_QUARANTINE_ALERTS_MAX_ROWS}`).all();
  const latestByProject = new Map();
  for (const escalation of escalations) {
    if (!latestByProject.has(escalation.slug)) latestByProject.set(escalation.slug, escalation);
  }
  const alerts = [];
  for (const escalation of latestByProject.values()) {
    const cleared = db.prepare(`SELECT id FROM worktree_isolation_telemetry
      WHERE slug = ? AND event_type = 'provisioning-quarantine-cleared' AND id > ?
      ORDER BY id DESC LIMIT 1`).get(escalation.slug, Number(escalation.id));
    if (cleared) continue;
    const failure = db.prepare(`SELECT id, detail, metadata_json, created_at
      FROM worktree_isolation_telemetry
      WHERE slug = ? AND event_type = 'provisioning-failure'
      ORDER BY id DESC LIMIT 1`).get(escalation.slug);
    const exactDetail = String(failure?.detail || escalation.detail || '');
    const previousClear = db.prepare(`SELECT MAX(id) AS id FROM worktree_isolation_telemetry
      WHERE slug = ? AND event_type = 'provisioning-quarantine-cleared' AND id < ?`)
      .get(escalation.slug, Number(escalation.id));
    const occurrence = db.prepare(`SELECT COUNT(*) AS count, MIN(created_at) AS first_at, MAX(created_at) AS last_at
      FROM worktree_isolation_telemetry
      WHERE slug = ? AND event_type = 'provisioning-failure' AND id > ?`)
      .get(escalation.slug, Number(previousClear?.id || 0));
    let escalationMetadata = {};
    let failureMetadata = {};
    try { escalationMetadata = JSON.parse(escalation.metadata_json || '{}'); } catch { /* keep evidence readable */ }
    try { failureMetadata = JSON.parse(failure?.metadata_json || '{}'); } catch { /* keep evidence readable */ }
    alerts.push({
      id: Number(escalation.id),
      project: escalation.slug,
      queueRowId: escalation.queue_row_id == null ? null : Number(escalation.queue_row_id),
      detail: exactDetail,
      escalationDetail: escalation.detail,
      consecutiveFailures: Number(failureMetadata.consecutiveFailures || escalationMetadata.consecutiveFailures || occurrence?.count || 0),
      firstOccurrenceAt: occurrence?.first_at || failure?.created_at || escalation.created_at,
      lastOccurrenceAt: occurrence?.last_at || failure?.created_at || escalation.created_at,
      escalatedAt: escalation.created_at,
      metadata: { ...escalationMetadata, ...failureMetadata },
    });
  }
  return alerts.sort((left, right) => String(left.project).localeCompare(String(right.project)));
}

// Perf recovery (Needs You summary poll, 2026-08-24): unbounded join across
// the full telemetry table (mirrors the cap above and the
// OPEN_INTEGRITY_FLAGS_MAX_ROWS pattern in src/queue.js). Alerts dedupe to
// one per (queueRowId, manager, service, cwd, worktreePath) below, so a
// generous recent window loses only very old, already-cleaned backlog.
export const PERSISTENT_SERVICE_WORKTREE_ALERTS_MAX_ROWS = 1000;

export function listPersistentServiceWorktreeAlerts(db) {
  const hasTelemetry = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'worktree_isolation_telemetry'").get();
  const hasLifecycle = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'worktree_run_lifecycle'").get();
  if (!hasTelemetry || !hasLifecycle) return [];
  const rows = db.prepare(`SELECT t.id, t.slug, t.queue_row_id, t.detail, t.metadata_json, t.created_at
    FROM worktree_isolation_telemetry t
    JOIN worktree_run_lifecycle l ON l.queue_row_id = t.queue_row_id
    WHERE t.event_type = 'persistent-service-rooted-in-worktree'
      AND l.state <> 'cleaned'
    ORDER BY t.id DESC
    LIMIT ${PERSISTENT_SERVICE_WORKTREE_ALERTS_MAX_ROWS}`).all();
  const alerts = new Map();
  for (const row of rows) {
    let metadata = {};
    try { metadata = JSON.parse(row.metadata_json || '{}'); } catch { /* preserve the verbatim detail */ }
    const key = [row.queue_row_id, metadata.manager, metadata.service, metadata.cwd, metadata.worktreePath].join('\u0000');
    if (alerts.has(key)) continue;
    alerts.set(key, {
      id: Number(row.id),
      project: row.slug,
      queueRowId: row.queue_row_id == null ? null : Number(row.queue_row_id),
      detail: String(row.detail || ''),
      createdAt: row.created_at,
      manager: metadata.manager || null,
      service: metadata.service || null,
      cwd: metadata.cwd || null,
      execPath: metadata.execPath || null,
      worktreePath: metadata.worktreePath || null,
      metadata,
    });
  }
  return [...alerts.values()].sort((left, right) => Number(left.id) - Number(right.id));
}

export function listGuardRetirementTelemetry(db, slug) {
  ensureRunLifecycleSchema(db);
  const project = String(slug || '');
  const marker = db.prepare(`SELECT id FROM worktree_isolation_telemetry
    WHERE slug = ? AND event_type = 'retirement-canary-started' ORDER BY id DESC LIMIT 1`).get(project);
  if (!marker?.id) return [];
  const rows = db.prepare(`SELECT id, slug, queue_row_id, event_type, severity,
    substr(detail, 1, ${MAX_PERSISTED_ISOLATION_ERROR_CHARS}) AS detail,
    substr(metadata_json, 1, ${MAX_PERSISTED_ISOLATION_ERROR_CHARS}) AS metadata_json, created_at
    FROM worktree_isolation_telemetry
    WHERE slug = ? AND id >= ? ORDER BY id ASC`).all(project, Number(marker.id));
  return rows.map(row => {
    let metadata = {};
    try { metadata = JSON.parse(row.metadata_json || '{}'); } catch { /* preserve empty metadata */ }
    return {
      id: row.id, slug: row.slug, queueRowId: row.queue_row_id,
      eventType: row.event_type, severity: row.severity, detail: row.detail,
      metadata, createdAt: row.created_at,
    };
  });
}

export function listDependencyPoolSlots(db, slug) {
  ensureRunLifecycleSchema(db);
  return db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? ORDER BY slot_id').all(String(slug));
}

// Explicitly removed cache capacity is healthy, absent capacity. It replaces
// treating an intentional deletion as an unavailable slot needing idle repair.
export function isReclaimedPoolSlot(slot) {
  return slot?.state === 'reclaimed' && slot.owner_queue_row_id == null
    && slot.owner_run_token == null && slot.owner_pid == null && slot.owner_process_started_at == null
    && slot.released_from_queue_row_id == null && slot.repair_token == null;
}

// Queue statuses that mean a run is genuinely using its dependency slot.
// Declared here rather than reusing the ACTIVE_QUEUE_STATUSES set defined far
// below: that one sits ~3000 lines later and referencing it from here is a
// use-before-define the scope guard correctly rejects. 'finalizing' and
// 'pending_confirmation' are included because a run in either still owns its
// working tree, which the leaner contract-level list does not cover.
const POOL_OCCUPYING_QUEUE_STATUSES = new Set([
  'launching', 'running', 'finalizing', 'awaiting_input', 'needs_input',
  'cancel_requested', 'pending_confirmation',
]);

/**
 * How many dependency-pool slots can a new run take RIGHT NOW.
 *
 * Availability is DERIVED. It was `state = 'available'` until 2026-08-18, which
 * made a slot's usability depend on a cleanup step having RUN -- the same defect
 * already removed from the antigravity launch-claim gate, left in place here
 * because the two gates are separate code paths.
 *
 * Measured 2026-08-18: all three `blc` pool slots read 'cleanup-pending' with
 * `owner_pid = NULL` and no live owning row. Nothing was running in any of them
 * and nothing would ever return: the process that would have finished the
 * cleanup was gone. The stored state reported 0 available, so the project could
 * dispatch NOTHING while eleven approved prompts waited.
 *
 * A slot is occupied only while something is actually using it -- a live owner
 * process, or an owning queue row that is still active. Absent both, it is free,
 * with no cleanup step required to say so. This is deliberately the opposite
 * bias from reservationOccupiesCapacity: for a launch claim an unknown owner
 * must keep its slot (a wrong answer double-dispatches), while for a dependency
 * slot an unknown owner must release it (a wrong answer costs a re-provision,
 * and provisioning already re-prepares a slot before reuse). Capacity
 * bookkeeping must never be the reason a project cannot run.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} slug
 * @param {{isAlive?: (pid:number)=>boolean}} [probes]
 */
export function countAvailableDependencyPoolSlots(db, slug, { isAlive = isProcessAlive } = {}) {
  ensureRunLifecycleSchema(db);
  const rows = db.prepare(`
    SELECT p.state AS state, p.owner_pid AS owner_pid, q.status AS owner_status
      FROM worktree_dependency_pool p
      LEFT JOIN prompts q ON q.id = p.owner_queue_row_id
     WHERE p.slug = ?
  `).all(String(slug));
  return rows.filter((row) => {
    if (String(row.state || '') === 'available') return true;
    if (POOL_OCCUPYING_QUEUE_STATUSES.has(String(row.owner_status || ''))) return false;
    const pid = Number(row.owner_pid);
    if (!Number.isSafeInteger(pid) || pid <= 0) return true;   // nobody to come back
    try { return !isAlive(pid); } catch { return false; }      // cannot probe -> leave held
  }).length;
}

const OBTAINABLE_REBUILD_POOL_STATES = new Set(['reclaimed', 'unavailable', 'rebuilding', 'provisioning', 'preparing', 'native_verifying', 'native_verified']);
const TERMINAL_POOL_HOLDER_STATUSES = new Set([
  'completed', 'complete', 'partial', 'failed', 'failed_setup', 'launch_failed',
  'cancelled', 'superseded', 'evidence_incomplete', 'evidence_conflict',
  'complete_unknown', 'cleared_error',
]);

/**
 * #8368 — can a NEW run obtain a compatible dependency-pool slot right now,
 * before anything is claimed? This is the claim-side reading of the same pool
 * rows `countAvailableDependencyPoolSlots` reads, and deliberately stricter:
 * that count treats an owned slot as free once its owner is inactive, but the
 * launch claim only ever takes an `available` slot, so a slot a dead row still
 * owns is NOT obtainable until its release runs.
 *
 * Obtainable: an idle `available` slot; an idle slot provisioning rebuilds on
 * demand for a concrete run (`reclaimed`, a configured slot with no row, or an
 * unowned slot left mid-repair with no live repair lease); or a slot the asking
 * row itself still owns (its own pre-claim recovery returns it). Busy: owned,
 * cleanup-pending, blocked, or under a repair lease. Busy slots whose owner row
 * is terminal are reported as `terminalOwned` so the caller can run the
 * existing release path for them.
 */
export function dependencyPoolSlotObtainability(db, slug, {
  slotLimit = DEPENDENCY_POOL_SIZE, queueRowId = null,
} = {}) {
  ensureRunLifecycleSchema(db);
  const limit = Math.max(1, Number(slotLimit) || DEPENDENCY_POOL_SIZE);
  const rows = db.prepare(`SELECT p.*, q.status AS owner_status
      FROM worktree_dependency_pool p
      LEFT JOIN prompts q ON q.id = p.owner_queue_row_id
     WHERE p.slug = ? AND p.slot_id <= ? ORDER BY p.slot_id`).all(String(slug), limit);
  const byId = new Map(rows.map(row => [Number(row.slot_id), row]));
  const free = [];
  const rebuildable = [];
  const own = [];
  const busy = [];
  const terminalOwned = [];
  for (let slotId = 1; slotId <= limit; slotId += 1) {
    const slot = byId.get(slotId);
    if (!slot) { rebuildable.push({ slotId, state: 'missing' }); continue; }
    const state = String(slot.state || '');
    const ownerRowId = slot.owner_queue_row_id == null ? null : Number(slot.owner_queue_row_id);
    const entry = { slotId, state, ownerQueueRowId: ownerRowId, ownerStatus: slot.owner_status || null };
    if (ownerRowId != null && queueRowId != null && ownerRowId === Number(queueRowId)) { own.push(entry); continue; }
    if (ownerRowId == null && !slot.repair_token && !slot.owner_run_token) {
      if (state === 'available') { free.push(entry); continue; }
      if (OBTAINABLE_REBUILD_POOL_STATES.has(state)) { rebuildable.push(entry); continue; }
    }
    busy.push(entry);
    if (ownerRowId != null && state !== 'blocked' && state !== POOL_SLOT_PRESERVED_AFTER_CRASH
        && TERMINAL_POOL_HOLDER_STATUSES.has(String(slot.owner_status || '').toLowerCase())) {
      terminalOwned.push(entry);
    }
  }
  const obtainable = free.length + rebuildable.length + own.length > 0;
  return {
    obtainable,
    reason: obtainable ? null : 'waiting_for_slot',
    free, rebuildable, own, busy, terminalOwned,
    summary: [...free, ...rebuildable, ...own, ...busy]
      .sort((a, b) => a.slotId - b.slotId)
      .map(slot => `slot ${slot.slotId}=${slot.state}${slot.ownerQueueRowId != null ? `:q${slot.ownerQueueRowId}${slot.ownerStatus ? `(${slot.ownerStatus})` : ''}` : ''}`)
      .join(' '),
  };
}

const DEPENDENCY_FINGERPRINT_HELPER_PATH = fileURLToPath(
  new URL('./worktree-dependency-fingerprint.js', import.meta.url),
);
const DEPENDENCY_POOL_WORKER_PATH = fileURLToPath(
  new URL('./worktree-dependency-pool-worker.js', import.meta.url),
);
// The helper scripts themselves may live inside app.asar and still be loadable,
// because the runtime reads them through the patched fs. Their directory can
// never be a spawn cwd though, so it is resolved to a real one once here.
const DEPENDENCY_HELPER_CWD = spawnableDirectory(dirname(DEPENDENCY_FINGERPRINT_HELPER_PATH));
const dependencyPoolProvisioningByProject = new Map();

export function dependencyPoolSlotLimit(worktreeConfig = {}) {
  const configured = worktreeConfig?.canarySlots == null
    ? DEPENDENCY_POOL_SIZE
    : Number(worktreeConfig.canarySlots);
  if (!Number.isInteger(configured) || configured < 1 || configured > DEPENDENCY_POOL_MAX_SLOTS) {
    throw new Error(`worktree.canarySlots must be an integer from 1 through ${DEPENDENCY_POOL_MAX_SLOTS}`);
  }
  // The default pool carries operational headroom beyond the three-session
  // design point. Explicit canary sizing remains an intentional test/rollout
  // override and must not silently expand.
  return configured;
}

/**
 * Electron-as-Node keeps a Windows handle open on Electron's default_app.asar
 * after a recursive stat walk. The server is long-lived, so an in-process walk
 * makes the next `npm ci` fail with EBUSY forever. Run the Windows walk in a
 * short-lived helper; process exit is the hard handle-release boundary.
 */
export function dependencyTreeFingerprint(worktreePath, {
  platform = process.platform,
  execPath = process.execPath,
  spawnImpl = spawnSync,
} = {}) {
  if (platform !== 'win32') return computeDependencyTreeFingerprint(worktreePath);
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
  };
  const result = spawnImpl(execPath, [DEPENDENCY_FINGERPRINT_HELPER_PATH, resolve(worktreePath)], {
    cwd: DEPENDENCY_HELPER_CWD,
    env,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
    shell: false,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || String(result.stderr || '').trim() || `exit ${result.status}`;
    throw new Error(`dependency fingerprint helper failed: ${detail}`);
  }
  const line = String(result.stdout || '').split(/\r?\n/)
    .find(value => value.startsWith(DEPENDENCY_FINGERPRINT_RESULT_MARKER));
  if (!line) throw new Error('dependency fingerprint helper emitted no result');
  try {
    return JSON.parse(line.slice(DEPENDENCY_FINGERPRINT_RESULT_MARKER.length)).fingerprint ?? null;
  } catch {
    throw new Error('dependency fingerprint helper emitted invalid JSON');
  }
}

export const DEPENDENCY_FINGERPRINT_WORKER_CONCURRENCY = 2;
const dependencyFingerprintQueue = [];
let activeDependencyFingerprints = 0;

function drainDependencyFingerprintQueue() {
  while (activeDependencyFingerprints < DEPENDENCY_FINGERPRINT_WORKER_CONCURRENCY && dependencyFingerprintQueue.length) {
    const queued = dependencyFingerprintQueue.shift();
    activeDependencyFingerprints += 1;
    let running;
    try { running = queued.task(); }
    catch (error) { running = Promise.reject(error); }
    Promise.resolve(running).then(queued.resolve, queued.reject).finally(() => {
      activeDependencyFingerprints -= 1;
      drainDependencyFingerprintQueue();
    });
  }
}

export function dependencyTreeFingerprintAsync(worktreePath, options = {}) {
  return new Promise((resolveFingerprint, rejectFingerprint) => {
    dependencyFingerprintQueue.push({
      task: () => runDependencyTreeFingerprintAsync(worktreePath, options),
      resolve: resolveFingerprint,
      reject: rejectFingerprint,
    });
    drainDependencyFingerprintQueue();
  });
}

function isDependencyTreeDamageError(error) {
  // A full background lane is not a damaged tree. Missing node_modules returns
  // null from the helper; only a linked tree, or a helper that reports one,
  // is damage that the caller may repair.
  if (isScanCapacityError(error) || isScanCapacityError(error?.cause)) return false;
  const message = String(error?.message || '');
  if (/scan executor is (?:saturated|busy)\b/i.test(message)) return false;
  return message.includes('dependency pool node_modules must be a real private directory')
    || message.startsWith('dependency fingerprint helper failed:');
}

async function runDependencyTreeFingerprintAsync(worktreePath, {
  execPath = process.execPath,
  execFileImpl = execFile,
  runtimeSpawnImpl = spawnSync,
  signal = null,
  waitForCapacity = false,
} = {}) {
  // This process is Orbit's own Electron binary in production. Prove it still
  // exists and can start before any project-specific fingerprint work begins;
  // otherwise every project would misclassify the same host failure as a dirty
  // dependency slot and enter its isolated-install retry path.
  assertCanonicalDependencyRuntime({
    projectRoot: resolve(dirname(DEPENDENCY_FINGERPRINT_HELPER_PATH), '..'),
    runtimePath: execPath,
    runtimeSpawnImpl,
  });
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  // #7188 - this walk is not Git and must not consume Git worker capacity. It
  // ran through the Git pool only because that pool was already off the main
  // thread; with two Git lanes, one 120-second fingerprint held half of Orbit's
  // Git capacity while launch and completion work queued behind it. It keeps
  // its off-main-thread execution in the scan domain instead.
  // #8421 - launch passes waitForCapacity with its existing abort signal.
  // The fingerprint stays on the background lane: the launch lane is one
  // worker reserved for short reviewed mutations, and this walk is up to 120s.
  const result = execFileImpl === execFile
    ? await runScanTaskInWorker('dependency-tree-fingerprint', {
      execPath,
      helperDirectory: DEPENDENCY_HELPER_CWD,
      helperPath: DEPENDENCY_FINGERPRINT_HELPER_PATH,
      worktreePath: resolve(worktreePath),
      timeoutMs: 120_000,
    }, {
      signal,
      ...(waitForCapacity === true ? { waitForCapacity: true } : {}),
    })
    : await new Promise((resolveResult) => {
      const child = execFileImpl(execPath, [DEPENDENCY_FINGERPRINT_HELPER_PATH, resolve(worktreePath)], {
        cwd: DEPENDENCY_HELPER_CWD,
        env,
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: true,
        shell: false,
        maxBuffer: 64 * 1024 * 1024,
      }, (error, stdout, stderr) => resolveResult({
        status: error ? (Number.isInteger(Number(error.code)) ? Number(error.code) : -1) : 0,
        stdout: String(stdout || error?.stdout || ''),
        stderr: String(stderr || error?.stderr || ''),
        error,
      }));
      // Injectable tests keep their process seam; production creation stays in
      // the reviewed worker task above.
      try { if (child?.pid) setPriority(child.pid, osConstants.priority.PRIORITY_NORMAL); } catch { /* best-effort */ }
    });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || result.stderr.trim() || `exit ${result.status}`;
    throw new Error(`dependency fingerprint helper failed: ${detail}`);
  }
  const line = result.stdout.split(/\r?\n/)
    .find(value => value.startsWith(DEPENDENCY_FINGERPRINT_RESULT_MARKER));
  if (!line) throw new Error('dependency fingerprint helper emitted no result');
  try {
    return JSON.parse(line.slice(DEPENDENCY_FINGERPRINT_RESULT_MARKER.length)).fingerprint ?? null;
  } catch {
    throw new Error('dependency fingerprint helper emitted invalid JSON');
  }
}

// Windows npm/npx/yarn are .cmd shims, and Node's shell:false spawn both fails to
// find a bare name (`npm` → ENOENT) AND, since the CVE-2024-27980 fix, refuses to
// execute a .cmd/.bat image directly (EINVAL). The correct way to run a .cmd is
// through cmd.exe. We route the typed command + args through `cmd.exe /d /s /c`
// with the command and args as SEPARATE argv elements (Node still quotes them —
// this is NOT a free-form shell string, so the typed-command security posture
// holds) so cmd.exe resolves PATHEXT and runs npm.cmd. Direct .exe commands also
// run fine this way. Non-Windows is unchanged (spawn the command directly).
function runTypedCommand(spec, cwd, spawnImpl, label) {
  if (!spec?.command) throw new Error(`${label} requires a typed { command, args }`);
  const onWin = process.platform === 'win32';
  const directWindowsExecutable = onWin && /\.(?:exe|com)$/i.test(String(spec.command));
  const command = onWin && !directWindowsExecutable ? 'cmd.exe' : spec.command;
  const args = onWin && !directWindowsExecutable
    ? ['/d', '/s', '/c', spec.command, ...(spec.args || [])]
    : (spec.args || []);
  const result = spawnImpl(command, args, {
    cwd, encoding: 'utf8', timeout: spec.timeoutMs,
    windowsHide: onWin, shell: false,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`${label} failed (${spec.command} ${spec.args.join(' ')}): ${result.error?.message || `exit ${result.status}`}: ${String(result.stderr || '').slice(-500)}`);
  }
}

async function runTypedCommandAsync(spec, cwd, execFileImpl, label) {
  if (!spec?.command) throw new Error(`${label} requires a typed { command, args }`);
  const onWin = process.platform === 'win32';
  const directWindowsExecutable = onWin && /\.(?:exe|com)$/i.test(String(spec.command));
  const command = onWin && !directWindowsExecutable ? 'cmd.exe' : spec.command;
  const args = onWin && !directWindowsExecutable
    ? ['/d', '/s', '/c', spec.command, ...(spec.args || [])]
    : (spec.args || []);
  const result = await new Promise((resolveResult) => {
    execFileImpl(command, args, {
      cwd, encoding: 'utf8', timeout: spec.timeoutMs,
      windowsHide: onWin, shell: false,
      maxBuffer: 64 * 1024 * 1024,
    }, (error, stdout, stderr) => resolveResult({
      status: error ? (Number.isInteger(Number(error.code)) ? Number(error.code) : -1) : 0,
      stdout: String(stdout || error?.stdout || ''),
      stderr: String(stderr || error?.stderr || ''),
      error,
    }));
  });
  if (result.error || result.status !== 0) {
    throw new Error(`${label} failed (${spec.command} ${spec.args.join(' ')}): ${result.error?.message || `exit ${result.status}`}: ${result.stderr.slice(-500)}`);
  }
}

const LEASED_POOL_STATES = new Set([
  'cleanup-pending', 'provisioning', 'preparing', 'native_verifying', 'rebuilding',
]);
const SLOT_STATE_LEASE_MS = {
  'cleanup-pending': 30 * 1000,
  'provisioning': 10 * 60 * 1000,
  'preparing': 10 * 60 * 1000,
  'native_verifying': 10 * 60 * 1000,
  'rebuilding': 15 * 60 * 1000,
};
export const POOL_REPAIR_LEASE_MS = 15 * 60 * 1000;

function applyPoolStateLeaseAssignments(assignments, values, state, nowIso) {
  if (LEASED_POOL_STATES.has(String(state))) {
    const ttl = SLOT_STATE_LEASE_MS[state] || SLOT_STATE_LEASE_MS['cleanup-pending'];
    assignments.push('lease_armed_at = ?', 'lease_expires_at = ?', 'lease_state = ?');
    values.push(nowIso, new Date(Date.parse(nowIso) + ttl).toISOString(), String(state));
    return;
  }
  assignments.push('lease_armed_at = NULL', 'lease_expires_at = NULL', 'lease_state = NULL');
}

export function setPoolSlotState(db, slug, slotId, state, {
  dependencyFingerprint = undefined,
  dependencySourceFingerprint = undefined,
  nativeVerification = undefined,
  lastError = undefined,
  clearOwner = false,
  expectedState = null,
  releasedFromQueueRowId = undefined,
  repairGeneration = null,
  repairToken = null,
  releaseRepair = false,
  expectedOwner = undefined,
} = {}) {
  const nowIso = new Date().toISOString();
  if (state === 'available') {
    const changed = releaseDependencyPoolSlotToAvailable(db, {
      slug: String(slug),
      slotId: Number(slotId),
      ...(expectedOwner !== undefined ? { ownerQueueRowId: expectedOwner?.queueRowId ?? null, ownerRunToken: expectedOwner?.runToken ?? null } : {}),
      ...(expectedState ? { state: expectedState } : {}),
      ...(repairGeneration != null || repairToken != null
        ? { repairGeneration: Number(repairGeneration), repairToken: String(repairToken || '') }
        : { requireRepairIdle: true }),
      now: nowIso,
      lastError: lastError == null ? null : boundedIsolationError(lastError),
    });
    if (repairToken == null && changed !== 1) {
      const active = db.prepare(`SELECT repair_generation, repair_token, repair_expires_at
        FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?`).get(String(slug), Number(slotId));
      if (active?.repair_token) {
        const error = new Error(`dependency pool slot ${slotId} has active repair generation ${active.repair_generation}; mutation coalesced`);
        error.code = 'POOL_REPAIR_ACTIVE';
        throw error;
      }
    }
    if ((expectedState || repairToken != null) && changed !== 1) {
      const error = new Error(`dependency pool slot ${slotId} repair was superseded before ${expectedState || 'current'} → ${state}`);
      error.code = 'POOL_REPAIR_SUPERSEDED';
      throw error;
    }
    return;
  }
  const assignments = ['state = ?', 'updated_at = ?'];
  const values = [state, nowIso];
  applyPoolStateLeaseAssignments(assignments, values, state, nowIso);
  if (dependencyFingerprint !== undefined) {
    assignments.push('dependency_fingerprint = ?');
    values.push(dependencyFingerprint);
  }
  if (dependencySourceFingerprint !== undefined) {
    assignments.push('dependency_source_fingerprint = ?');
    values.push(dependencySourceFingerprint);
  }
  if (nativeVerification !== undefined) {
    assignments.push('native_verification_json = ?');
    values.push(nativeVerification == null ? null : JSON.stringify(nativeVerification));
  }
  if (lastError !== undefined) {
    assignments.push('last_error = ?');
    values.push(lastError == null ? null : boundedIsolationError(lastError));
  }
  if (clearOwner) {
    assignments.push(
      'owner_queue_row_id = NULL',
      'owner_run_token = NULL',
      'owner_pid = NULL',
      'owner_process_started_at = NULL',
    );
    if (releasedFromQueueRowId === undefined && state !== 'cleanup-pending') {
      assignments.push('released_from_queue_row_id = NULL');
    }
  }
  if (releasedFromQueueRowId !== undefined) {
    assignments.push('released_from_queue_row_id = ?');
    values.push(releasedFromQueueRowId == null ? null : Number(releasedFromQueueRowId));
  }
  if (releaseRepair) {
    assignments.push(
      'repair_token = NULL',
      'repair_owner_pid = NULL',
      'repair_started_at = NULL',
      'repair_expires_at = NULL',
    );
  } else if (repairGeneration != null && repairToken != null) {
    assignments.push('repair_owner_pid = ?', 'repair_expires_at = ?');
    values.push(process.pid, new Date(Date.parse(nowIso) + POOL_REPAIR_LEASE_MS).toISOString());
  }
  values.push(String(slug), Number(slotId));
  let where = 'slug = ? AND slot_id = ?';
  if (expectedOwner !== undefined) {
    where += ' AND owner_queue_row_id IS ? AND owner_run_token IS ?';
    values.push(expectedOwner?.queueRowId ?? null, expectedOwner?.runToken ?? null);
  }
  if (expectedState) {
    where += ' AND state = ?';
    values.push(expectedState);
  }
  if (repairGeneration != null || repairToken != null) {
    where += ' AND repair_generation = ? AND repair_token = ?';
    values.push(Number(repairGeneration), String(repairToken || ''));
  } else {
    // Cleanup/on-demand writers that do not own the active generation must
    // coalesce instead of changing state underneath its worker.
    where += ' AND repair_token IS NULL';
  }
  const changed = db.prepare(`UPDATE worktree_dependency_pool SET ${assignments.join(', ')} WHERE ${where}`).run(...values);
  if (repairToken == null && Number(changed.changes || 0) !== 1) {
    const active = db.prepare(`SELECT repair_generation, repair_token, repair_expires_at
      FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?`).get(String(slug), Number(slotId));
    if (active?.repair_token) {
      const error = new Error(`dependency pool slot ${slotId} has active repair generation ${active.repair_generation}; mutation coalesced`);
      error.code = 'POOL_REPAIR_ACTIVE';
      throw error;
    }
  }
  if ((expectedState || repairToken != null) && Number(changed.changes || 0) !== 1) {
    const error = new Error(`dependency pool slot ${slotId} repair was superseded before ${expectedState || 'current'} → ${state}`);
    error.code = 'POOL_REPAIR_SUPERSEDED';
    throw error;
  }
}

// #8362 — a pool slot whose working-copy folder is gone from disk holds no
// material work: there is nothing to salvage, reset or protect. Treating it as
// an inventory failure refused every launch forever (tellsafe slot 1, whose
// whole dependency-pool directory had been removed). Only idle, unowned rows
// qualify; an owned slot, an active repair or a live owner process keeps the
// existing protective path.
const ABSENCE_RECLAIMABLE_POOL_STATES = new Set(['available', 'unavailable']);

export function poolSlotAbsenceCandidate(slot, { isAlive = isProcessAlive } = {}) {
  if (!slot || !ABSENCE_RECLAIMABLE_POOL_STATES.has(String(slot.state))) return false;
  if (slot.owner_queue_row_id != null || slot.owner_run_token != null || slot.repair_token != null) return false;
  const ownerPid = Number(slot.owner_pid);
  return !(Number.isSafeInteger(ownerPid) && ownerPid > 0 && isAlive(ownerPid));
}

// Only ENOENT is absence. Permission or I/O errors are not evidence that the
// folder is gone and keep today's behaviour.
export async function poolSlotFolderAbsentAsync(worktreePath) {
  if (!worktreePath) return false;
  try {
    await lstatAsync(worktreePath);
    return false;
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

/**
 * Records an absent, unowned pool slot as `reclaimed` through the existing
 * state CAS, after pruning a Git registration whose directory no longer exists.
 * On-demand provisioning then rebuilds it exactly like operator-reclaimed
 * capacity. Called where assignment/repair would otherwise discover the
 * missing folder; it is not a sweep and owns no timer.
 */
export async function reclaimAbsentPoolSlotAsync({
  db, slug, slotId, projectRoot, runGit = defaultRunGitAsync, isAlive = isProcessAlive, log = console.info,
} = {}) {
  const readSlot = () => db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
    .get(String(slug), Number(slotId));
  const slot = readSlot();
  if (!poolSlotAbsenceCandidate(slot, { isAlive })) return { reclaimed: false, reason: 'not-eligible' };
  if (!await poolSlotFolderAbsentAsync(slot.worktree_path)) return { reclaimed: false, reason: 'present' };
  if (!projectRoot || !existsSync(projectRoot)) return { reclaimed: false, reason: 'project-root-unavailable' };
  let registration = await worktreeIsRegisteredAsync(projectRoot, slot.worktree_path, runGit);
  if (!registration.known) return { reclaimed: false, reason: 'registration-unknown' };
  let pruned = false;
  if (registration.registered) {
    // The directory is gone, so this registration cannot be a live worktree.
    // Prune it through Git's own administration so a later `worktree add` of
    // the same path is not refused as "missing but already registered".
    const prune = await runGit(projectRoot, ['worktree', 'prune'], { timeout: 30_000 });
    registration = await worktreeIsRegisteredAsync(projectRoot, slot.worktree_path, runGit);
    if (!prune.ok || !registration.known || registration.registered) {
      return { reclaimed: false, reason: 'stale-registration-retained' };
    }
    pruned = true;
  }
  if (!await poolSlotFolderAbsentAsync(slot.worktree_path)) return { reclaimed: false, reason: 'present' };
  // No await between this re-read and the CAS below.
  const current = readSlot();
  if (!poolSlotAbsenceCandidate(current, { isAlive }) || current.worktree_path !== slot.worktree_path) {
    return { reclaimed: false, reason: 'state-changed' };
  }
  try {
    setPoolSlotState(db, slug, slotId, 'reclaimed', {
      expectedState: current.state,
      expectedOwner: null,
      clearOwner: true,
      lastError: null,
      dependencyFingerprint: null,
      nativeVerification: null,
    });
  } catch (error) {
    if (['POOL_REPAIR_ACTIVE', 'POOL_REPAIR_SUPERSEDED'].includes(error?.code)) return { reclaimed: false, reason: 'state-changed' };
    throw error;
  }
  try {
    log(`[dependency-pool] ${slug} slot ${slotId}: working copy ${slot.worktree_path} is absent; recorded as reclaimed (was ${current.state}${pruned ? ', stale Git registration pruned' : ''}); it is rebuilt when a run needs it`);
  } catch { /* logging never changes slot state */ }
  return { reclaimed: true, previousState: current.state, pruned };
}

/**
 * Claims the sole mutation authority for one dependency-pool slot. The CAS is
 * deliberately stored on the slot row so worker processes, cleanup paths, and
 * the long-lived server all observe the same fence. An expired operation can
 * be reclaimed; a live operation is coalesced instead of competed with.
 */
export function claimPoolSlotRepair(db, {
  slug,
  slotId,
  expectedStates = ['unavailable', 'rebuilding', 'provisioning', 'preparing', 'native_verifying'],
  targetState = 'provisioning',
  now = new Date(),
  leaseMs = POOL_REPAIR_LEASE_MS,
  token = `repair-${randomUUID()}`,
  expectedOwner = undefined,
} = {}) {
  ensureRunLifecycleSchema(db);
  const at = new Date(now).toISOString();
  const expiresAt = new Date(new Date(now).getTime() + leaseMs).toISOString();
  const states = [...new Set(expectedStates.map(String))];
  const placeholders = states.map(() => '?').join(',');
  const current = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
    .get(String(slug), Number(slotId));
  // An elapsed lease is not proof that an installer or delete helper exited.
  // Keep the existing repair authority while its process may still mutate.
  if (current?.repair_token && (!Number(current.repair_owner_pid) || isProcessAlive(current.repair_owner_pid))) {
    return { ok: false, coalesced: true, reason: 'repair-active', slot: current };
  }
  const ownerWhere = expectedOwner === undefined ? '' : ' AND owner_queue_row_id IS ? AND owner_run_token IS ?';
  const ownerValues = expectedOwner === undefined ? [] : [expectedOwner?.queueRowId ?? null, expectedOwner?.runToken ?? null];
  const changed = db.prepare(`UPDATE worktree_dependency_pool
    SET state = ?, repair_generation = COALESCE(repair_generation, 0) + 1,
        repair_token = ?, repair_owner_pid = ?, repair_started_at = ?,
        repair_expires_at = ?, last_error = NULL, updated_at = ?
    WHERE slug = ? AND slot_id = ?
      AND state IN (${placeholders})
      AND (repair_token IS NULL OR repair_expires_at IS NULL OR repair_expires_at <= ?)${ownerWhere}`)
    .run(String(targetState), token, process.pid, at, expiresAt, at,
      String(slug), Number(slotId), ...states, at, ...ownerValues);
  const slot = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
    .get(String(slug), Number(slotId));
  if (Number(changed.changes || 0) !== 1) {
    return {
      ok: false,
      coalesced: Boolean(slot?.repair_token && slot.repair_expires_at > at),
      reason: slot?.repair_token ? 'repair-active' : 'state-changed',
      slot,
    };
  }
  return {
    ok: true,
    token,
    generation: Number(slot.repair_generation),
    slot,
    expiresAt,
  };
}

export function poolSlotRepairOwned(db, { slug, slotId, generation, token } = {}) {
  const row = db.prepare(`SELECT state, repair_generation, repair_token
    FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?`).get(String(slug), Number(slotId));
  return Boolean(row
    && Number(row.repair_generation) === Number(generation)
    && String(row.repair_token || '') === String(token || ''));
}

function prepareAndVerifyDependencies({
  worktreePath,
  worktreeConfig,
  spawnImpl,
  provisionLabel,
  runProvision = true,
  runPrepare = true,
  verifyNative = verifyWorktreeNativeRuntime,
} = {}) {
  if (runProvision) runTypedCommand(worktreeConfig?.provision, worktreePath, spawnImpl, provisionLabel);
  if (runPrepare && worktreeConfig?.prepare) {
    runTypedCommand(worktreeConfig.prepare, worktreePath, spawnImpl, 'dependency prepare');
  }
  return verifyNative({ worktreePath, worktreeConfig, spawnImpl });
}

function assertNoneModeNativeVerificationInvariant(worktreePath, worktreeConfig) {
  if (!(worktreeConfig?.nativeModules?.length > 0)) return;
  const evidence = worktreeConfig?.slotLocalDependencyEvidence;
  const dependencyPath = join(resolve(worktreePath), 'node_modules');
  let localDirectory = false;
  try {
    const info = lstatSync(dependencyPath);
    localDirectory = info.isDirectory() && !info.isSymbolicLink();
  } catch { /* invariant below reports the actionable contract */ }
  if (!localDirectory || evidence?.hydrated !== true || evidence?.verified !== true) {
    const error = new Error("dependencyMode 'none' cannot enter native verification with declared native modules until verified slot-local dependencies already exist");
    error.code = 'NATIVE_VERIFICATION_BEFORE_HYDRATION';
    throw error;
  }
}

function isolatedInstallEvidence(worktreeConfig, worktreePath, nativeVerification) {
  if (!worktreeConfig?.fallbackMode) return null;
  return {
    dependencyModeRequested: worktreeConfig.fallbackFromDependencyMode || 'pool',
    dependencyModeEffective: 'install',
    dependencyFallbackMode: worktreeConfig.fallbackMode,
    dependencyWorktreePath: resolve(worktreePath),
    dependencyProvisionCommand: worktreeConfig.provision
      ? { command: worktreeConfig.provision.command, args: [...(worktreeConfig.provision.args || [])] }
      : null,
    dependencyPrepareCommand: worktreeConfig.prepare
      ? { command: worktreeConfig.prepare.command, args: [...(worktreeConfig.prepare.args || [])] }
      : null,
    dependencyHydratedLocally: true,
    dependencyNativeVerified: Boolean(nativeVerification),
    dependencyProvisionedAt: new Date().toISOString(),
    canonicalDependencyTreeUsed: false,
  };
}

function assertIsolatedFallbackInstallTarget(projectRoot, worktreePath, worktreeConfig) {
  if (!worktreeConfig?.fallbackMode) return;
  const canonicalRoot = resolve(projectRoot);
  const isolatedRoot = resolve(worktreePath);
  if (canonicalRoot === isolatedRoot) {
    throw new Error('isolated dependency fallback refused the canonical project root');
  }
  const dependencyPath = join(isolatedRoot, 'node_modules');
  try {
    const info = lstatSync(dependencyPath);
    if (info.isSymbolicLink()) throw new Error('isolated dependency fallback refuses linked node_modules');
    const canonicalDependencyPath = join(canonicalRoot, 'node_modules');
    if (existsSync(canonicalDependencyPath)
        && realpathSync.native(dependencyPath) === realpathSync.native(canonicalDependencyPath)) {
      throw new Error('isolated dependency fallback refuses canonical node_modules identity');
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

function poolSalvageRef(slotId, queueRowId, now = new Date()) {
  // Basic ISO 8601 is a valid refname-safe rendering of an instant; colon is
  // forbidden in Git refnames, so the usual extended ISO representation cannot
  // be used here.
  const stamp = now.toISOString().replace(/[-:.]/g, '');
  return `refs/salvage/slot-${Number(slotId)}-q${Number(queueRowId)}-${stamp}`;
}

/**
 * The pool-owner marker is an OBSERVATION on disk that survives every database
 * clear, including quarantineSlot({ clearOwner: true }). Exported since #6817
 * so the protection inspector can name a quarantined slot's run branch instead
 * of reading back a column the quarantine itself nulled.
 */
export function previousPoolOwner(worktreePath) {
  try {
    const marker = JSON.parse(readFileSync(join(worktreePath, POOL_OWNER_MARKER), 'utf8'));
    const queueRowId = Number(marker?.queueRowId);
    return Number.isSafeInteger(queueRowId) && queueRowId > 0 ? { queueRowId } : null;
  } catch {
    return null;
  }
}

export function dependencyDirtyEvidence(slot, observedFingerprint, worktreeConfig, ownership, reason = 'dependency tree changed before assignment') {
  const declared = (worktreeConfig?.nativeModules || []).slice(0, 32).map((entry) => ({
    name: typeof entry === 'string' ? entry : String(entry?.name || entry?.module || ''),
    lockedVersion: typeof entry === 'object' ? (entry.version || entry.lockedVersion || null) : null,
    artifactIdentity: typeof entry === 'object' ? (entry.artifactIdentity || entry.binary || null) : null,
  })).filter(entry => entry.name);
  return {
    reason,
    storedFingerprint: slot?.dependency_fingerprint || null,
    observedFingerprint: observedFingerprint || null,
    changedComponent: observedFingerprint ? 'dependency-tree' : 'dependency-tree-missing',
    lockedDependencies: declared,
    nativeRuntime: worktreeConfig?.nativeRuntime || null,
    previousOwningRow: slot?.owner_queue_row_id ?? ownership?.queueRowId ?? null,
    slotState: slot?.state || null,
    repairGeneration: Number(slot?.repair_generation || 0),
    recordedAt: new Date().toISOString(),
  };
}

function markDependencyPoolSlotDirty(db, slot, observedFingerprint, worktreeConfig, ownership) {
  const evidence = dependencyDirtyEvidence(slot, observedFingerprint, worktreeConfig, ownership);
  const diagnostic = boundedIsolationMetadata(evidence);
  db.prepare(`UPDATE worktree_dependency_pool SET state = 'unavailable', last_error = ?,
      dependency_diagnostic_json = ?, lease_armed_at = NULL, lease_expires_at = NULL,
      lease_state = NULL, updated_at = ?
    WHERE slug = ? AND slot_id = ? AND state = ? AND owner_run_token IS ?`)
    .run('Orbit is repairing a problem with its project dependencies and will retry automatically.',
      diagnostic, new Date().toISOString(), slot.slug, slot.slot_id, slot.state, slot.owner_run_token ?? null);
  return evidence;
}

function poolSlotHeadFailure(slotId, result) {
  const detail = String(result?.stderr || result?.stdout || result?.error?.message || `exit ${result?.status ?? 'unknown'}`)
    .replace(/\s+/g, ' ')
    .trim();
  return `dependency pool slot ${slotId} has an unresolvable HEAD (${detail || 'unknown Git failure'})`;
}

function readablePoolSlotHead(worktreePath, runGit) {
  const result = runGit(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}'], { timeout: 10_000 });
  const head = String(result?.stdout || '').trim().toLowerCase();
  return {
    ok: Boolean(result?.ok && COMMIT_RE.test(head)),
    head,
    result,
  };
}

async function readablePoolSlotHeadAsync(worktreePath, runGit) {
  const result = await runGit(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}'], { timeout: 10_000 });
  const head = String(result?.stdout || '').trim().toLowerCase();
  return {
    ok: Boolean(result?.ok && COMMIT_RE.test(head)),
    head,
    result,
  };
}

function quarantineUnresolvablePoolSlot({
  db, slot, queueRowId, detail, emitTelemetry = () => {}, phase,
}) {
  // Do not reset this checkout here. A missing HEAD makes a temporary-index
  // salvage impossible to verify, and an eager checkout/reset could discard the
  // only remaining bytes from the failed run. The slot is deliberately refused
  // until an explicit pool repair provisions it from a known baseline.
  setPoolSlotState(db, slot.slug, slot.slot_id, 'unavailable', {
    lastError: detail,
    clearOwner: true,
  });
  transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANED, {
    cleanupError: detail,
    force: true,
  });
  const telemetry = recordIsolationTelemetry(db, {
    slug: slot.slug,
    queueRowId,
    eventType: 'cleanup-failure',
    severity: 'error',
    detail: `${detail}; slot quarantined and refused until repair.`,
    metadata: {
      slotId: slot.slot_id,
      phase,
      unresolvableHead: true,
      refusedUntilRepair: true,
    },
  });
  emitTelemetrySafely(emitTelemetry, telemetry);
}

/**
 * #7620 — park what a run left in a pool slot before ANY reset can destroy it.
 *
 * The reset that follows runs `checkout --detach --force`, `reset --hard` and
 * `git clean -ffd` over the previous owner's working tree. This pair used to
 * stage TRACKED paths only: the inventory dropped every `??`/`!!` entry and the
 * overlay was `git add -u`, so an untracked file an agent created was deleted by
 * `clean -ffd` with no ref naming it (the q11218 class this module's own
 * reconciler documents), and a tip the worktree HEAD did not point at was never
 * parked at all. Measured 2026-09-17 on q12278: the ref that path DID create
 * (refs/salvage/slot-1-q12278-20260917T210711847Z) holds the three generated
 * rule files and nothing else, and the run's material work is unrecoverable.
 *
 * Both halves now:
 *   - inventory material paths INCLUDING untracked ones (Orbit scaffolding,
 *     node_modules and .orbit/runs stay excluded, exactly as
 *     inspectMaterialWorktreePaths decides them);
 *   - park the tip too when the canonical ref does not contain it, so a run whose
 *     commits the canonical ref cannot reach keeps a refs/salvage ref even with a
 *     clean tree;
 *   - record the ref on the owning row (metadata.worktreePoolSalvage) so the card
 *     can offer it;
 *   - REFUSE the reset when parking fails: discarding the bytes is the one
 *     outcome this must never choose;
 *   - park nothing when there is nothing to park, so an ordinary completed run
 *     produces no salvage ref.
 *
 * Both drivers share poolContentProof's index/worktree snapshots and canonical
 * history object proof. Both write
 * refs/salvage/slot-<slot>-q<row>-<stamp>, so a reader sees one kind of ref.
 */
/**
 * Whose work is being parked. The pool-owner marker on disk is the authoritative
 * answer: a reuse parks the PREVIOUS owner's bytes, and their card is the one that
 * must offer the ref. The caller's row id is only a fallback for a slot whose
 * marker is gone (a rebuild or a reconciler release).
 */
// #8368 — the identity a caller presents as the current holder of a slot fence.
function poolSlotHolder(ownership) {
  const queueRowId = Number(ownership?.queueRowId);
  if (!Number.isSafeInteger(queueRowId) || queueRowId <= 0 || !ownership?.runToken) return null;
  return { queueRowId, runToken: ownership.runToken, launchAttemptId: ownership.launchAttemptId || null };
}

function poolSlotParkIdentity({ slotId, queueRowId, worktreePath }) {
  const marker = previousPoolOwner(worktreePath);
  const ownerRowId = marker?.queueRowId || (Number(queueRowId) || null);
  return {
    ownerRowId,
    namespace: `slot-${Number(slotId)}-q${ownerRowId ?? 'unknown'}`,
    message: `Orbit salvaged dependency-pool slot ${Number(slotId)} work from q${ownerRowId ?? 'unknown'}`,
  };
}

function recordPoolSlotSalvage(db, queueRowId, salvage) {
  if (!db?.prepare || !Number.isSafeInteger(Number(queueRowId)) || Number(queueRowId) <= 0) return null;
  try {
    const row = db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(Number(queueRowId));
    if (!row) return null;
    let metadata = {};
    try { metadata = row.metadata ? JSON.parse(row.metadata) || {} : {}; } catch { metadata = {}; }
    const prior = metadata.worktreePoolSalvage && typeof metadata.worktreePoolSalvage === 'object'
      ? metadata.worktreePoolSalvage
      : {};
    metadata.worktreePoolSalvage = {
      ...prior,
      ref: salvage.ref,
      slotId: Number(salvage.slotId),
      commit: salvage.commit || null,
      changedFiles: Array.isArray(salvage.changedFiles) ? salvage.changedFiles : [],
      containsRunCommits: salvage.containsRunCommits === true,
      salvagedAt: salvage.salvagedAt,
    };
    db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), Number(queueRowId));
    return metadata.worktreePoolSalvage;
  } catch {
    return null;
  }
}

function salvageLogLine({ slotId, ownerRowId, ref, paths, subject }) {
  return `[worktree-isolation] salvaged dependency-pool slot=${Number(slotId)} previousQueueRowId=${ownerRowId ?? 'unknown'} ref=${ref} files=${paths.join(',')}${subject?.unintegrated ? ` tip=${String(subject.tip || '').slice(0, 12)}` : ''}`;
}

/**
 * True when `commit` is NOT contained in the canonical ref. Unreadable or
 * unresolvable inputs answer TRUE: an unproven containment must preserve the
 * commit, never the reverse.
 *
 * Ancestry is not the only way work lands. The reconciler already learned this
 * (2026-08-29: a slot was held for a commit whose patch was already on
 * origin/master under a different sha), so a tip that is not an ancestor but IS
 * patch-equivalent upstream is contained too — otherwise every cherry-picked or
 * rebased successful run would leave a salvage ref behind.
 */
function tipNotContainedInCanonical({ projectRoot, commit, canonicalRef, runGit }) {
  if (!COMMIT_RE.test(String(commit || ''))) return true;
  if (!canonicalRef) return true;
  const canonicalTip = runGit(projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], { timeout: 10_000 });
  if (!canonicalTip?.ok) return true;
  const tip = String(canonicalTip.stdout || '').trim().toLowerCase();
  if (!COMMIT_RE.test(tip)) return true;
  const ancestor = runGit(projectRoot, ['merge-base', '--is-ancestor', commit, tip], { timeout: 15_000 });
  if (Number(ancestor?.status) === 0) return false;
  // status 1 is a clean "not an ancestor"; anything else could not answer.
  if (Number(ancestor?.status) !== 1) return true;
  return !tipIsPatchEquivalentUpstream({ projectRoot, commit, canonicalRef, runGit });
}

/**
 * `git cherry <upstream> <head>` marks every commit whose patch is already
 * upstream with `-`. Every line prefixed `-` therefore means the work landed,
 * under some sha. A failed or empty answer proves nothing and preserves.
 */
function tipIsPatchEquivalentUpstream({ projectRoot, commit, canonicalRef, runGit }) {
  const cherry = runGit(projectRoot, ['cherry', canonicalRef, commit], { timeout: 20_000, retainFullOutput: true });
  if (!cherry?.ok) return false;
  const lines = String(cherry.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return lines.length > 0 && lines.every(line => line.startsWith('-'));
}

async function tipNotContainedInCanonicalAsync({ projectRoot, commit, canonicalRef, runGit }) {
  if (!COMMIT_RE.test(String(commit || ''))) return true;
  if (!canonicalRef) return true;
  const canonicalTip = await runGit(projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], { timeout: 10_000 });
  if (!canonicalTip?.ok) return true;
  const tip = String(canonicalTip.stdout || '').trim().toLowerCase();
  if (!COMMIT_RE.test(tip)) return true;
  const ancestor = await runGit(projectRoot, ['merge-base', '--is-ancestor', commit, tip], { timeout: 15_000 });
  if (Number(ancestor?.status) === 0) return false;
  if (Number(ancestor?.status) !== 1) return true;
  return !(await tipIsPatchEquivalentUpstreamAsync({ projectRoot, commit, canonicalRef, runGit }));
}

async function tipIsPatchEquivalentUpstreamAsync({ projectRoot, commit, canonicalRef, runGit }) {
  const cherry = await runGit(projectRoot, ['cherry', canonicalRef, commit], { timeout: 20_000, retainFullOutput: true });
  if (!cherry?.ok) return false;
  const lines = String(cherry.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return lines.length > 0 && lines.every(line => line.startsWith('-'));
}

function slotParkSubject({ projectRoot, worktreePath, canonicalRef, runGit }) {
  const head = runGit(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}'], { timeout: 10_000 });
  const tip = head?.ok ? String(head.stdout || '').trim().toLowerCase() : '';
  if (!COMMIT_RE.test(tip)) return { tip: null, unintegrated: false, headUnreadable: true };
  return {
    tip,
    headUnreadable: false,
    unintegrated: tipNotContainedInCanonical({ projectRoot, commit: tip, canonicalRef, runGit }),
  };
}

async function slotParkSubjectAsync({ projectRoot, worktreePath, canonicalRef, runGit }) {
  const head = await runGit(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}'], { timeout: 10_000 });
  const tip = head?.ok ? String(head.stdout || '').trim().toLowerCase() : '';
  if (!COMMIT_RE.test(tip)) return { tip: null, unintegrated: false, headUnreadable: true };
  return {
    tip,
    headUnreadable: false,
    unintegrated: await tipNotContainedInCanonicalAsync({ projectRoot, commit: tip, canonicalRef, runGit }),
  };
}

function allocatePoolSalvageRef({ runGit, worktreePath, slotId, ownerRowId, now, commit }) {
  const prefix = poolSalvageRef(Number(slotId), ownerRowId ?? 0, now);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = attempt === 0 ? prefix : `${prefix}-${attempt + 1}`;
    const created = runGit(worktreePath, ['update-ref', candidate, commit, ZERO_OID], { timeout: 15_000 });
    if (created.ok) { notifySalvageRefChanged(worktreePath); return candidate; }
  }
  return null;
}

/**
 * Synchronous park. The temporary index starts as the prior index (so staged
 * content is retained), then `add -A` overlays the material paths — tracked AND
 * untracked — before write-tree/commit-tree creates a durable salvage commit
 * whose parent is the tip, so the ref holds both the commits and the overlay.
 * Returns null when there is nothing to park.
 */
export function salvagePoolSlotBeforeReuse({
  db, slotId, queueRowId = null, projectRoot, worktreePath, runGit = defaultRunGit, log = console.info, now = new Date(),
} = {}) {
  const identity = poolSlotParkIdentity({ slotId, queueRowId, worktreePath });
  const status = runGit(worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    timeout: 30_000, trimOutput: false, retainFullOutput: true,
  });
  if (!status?.ok || status.stdoutTruncated) throw gitError('dependency pool status inspection failed', status);
  const entries = materialWorktreeStatusEntries(status.stdout,
    existsSync(projectRoot) ? projectRepositoryBoundary(projectRoot)?.projectRelativePath : '');
  const changedFiles = [...new Set(entries.map(entry => entry.path))];
  let canonicalRef = null;
  try { canonicalRef = resolveCanonicalRef({ projectRoot, runGit }) || null; } catch { canonicalRef = null; }
  const subject = slotParkSubject({ projectRoot, worktreePath, canonicalRef, runGit });
  if (!changedFiles.length && !subject.unintegrated) return null;

  const at = now instanceof Date ? now : new Date(now);
  if (!changedFiles.length) {
    // Nothing dirty, but the tip is not in the canonical ref. The ref IS the
    // durable copy; without it the commits die with the run branch.
    const ref = allocatePoolSalvageRef({ runGit, worktreePath, slotId, ownerRowId: identity.ownerRowId, now: at, commit: subject.tip });
    if (!ref) throw new Error(`dependency pool salvage could not allocate a ref for slot ${slotId}`);
    recordPoolSlotSalvage(db, identity.ownerRowId, {
      ref, slotId, commit: subject.tip, changedFiles: [], containsRunCommits: true, salvagedAt: at.toISOString(),
    });
    log(salvageLogLine({ slotId, ownerRowId: identity.ownerRowId, ref, paths: [], subject }));
    return { ref, queueRowId: identity.ownerRowId, changedFiles: [], commit: subject.tip, containsRunCommits: true };
  }

  const proof = provePoolContentSync({ worktreePath, canonicalRef, paths: changedFiles, tip: subject.tip,
    message: identity.message, runGit });
  if (!proof.unique && !subject.unintegrated) {
    log(`[dependency-pool] slot ${slotId}: content already in canonical history; reset permitted`);
    return null;
  }
  const commit = proof.unique ? proof.commit : subject.tip;
  const ref = allocatePoolSalvageRef({ runGit, worktreePath, slotId, ownerRowId: identity.ownerRowId, now: at, commit });
  if (!ref) throw new Error(`dependency pool salvage could not allocate a ref for slot ${slotId}`);
  recordPoolSlotSalvage(db, identity.ownerRowId, {
    ref, slotId, commit, changedFiles, containsRunCommits: subject.unintegrated, salvagedAt: at.toISOString(),
  });
  log(salvageLogLine({ slotId, ownerRowId: identity.ownerRowId, ref, paths: changedFiles, subject }));
  return { ref, queueRowId: identity.ownerRowId, changedFiles, commit, containsRunCommits: subject.unintegrated };
}

/**
 * Asynchronous twin. Both drivers use the same index/worktree content proof;
 * a durable ref is required only for unique bytes or unintegrated commits.
 */
export async function salvagePoolSlotBeforeReuseAsync({
  db, slotId, queueRowId = null, projectRoot, worktreePath, runGit = defaultRunGitAsync, log = console.info, now = new Date(),
} = {}) {
  const identity = poolSlotParkIdentity({ slotId, queueRowId, worktreePath });
  const endCleanup = beginRowCleanup(identity.ownerRowId);
  try {
  const material = await inspectMaterialWorktreePaths(worktreePath, runGit, projectRoot, { raw: true });
  if (!material.ok) throw new Error(`dependency pool parking could not inventory ${worktreePath} (${material.error || material.reason}); refusing the destructive reset`);
  const changedFiles = material.paths;
  let canonicalRef = null;
  try { canonicalRef = String(await resolveCanonicalRefAsync({ projectRoot, runGit }) || '').trim() || null; } catch { canonicalRef = null; }
  const subject = await slotParkSubjectAsync({ projectRoot, worktreePath, canonicalRef, runGit });
  if (!changedFiles.length && !subject.unintegrated) return null;
  const at = now instanceof Date ? now : new Date(now);
  const proof = changedFiles.length ? await provePoolContentAsync({
    worktreePath, canonicalRef, paths: changedFiles, tip: subject.tip, message: identity.message, runGit,
  }) : null;
  if (proof && !proof.unique && !subject.unintegrated) {
    log(`[dependency-pool] slot ${slotId}: content already in canonical history; reset permitted`);
    return null;
  }
  const commit = proof?.unique ? proof.commit : subject.tip;
  const prefix = poolSalvageRef(Number(slotId), identity.ownerRowId ?? 0, at);
  let refName = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = attempt ? `${prefix}-${attempt + 1}` : prefix;
    const created = await runGit(worktreePath, ['update-ref', candidate, commit, ZERO_OID], { timeout: 15_000 });
    if (created.ok) { notifySalvageRefChanged(worktreePath); refName = candidate; break; }
  }
  if (!refName) throw new Error(`dependency pool slot ${slotId}: salvage ref creation failed; preserve the slot and repair Git access`);
  const parked = { refName, commit, paths: changedFiles };
  recordPoolSlotSalvage(db, identity.ownerRowId, {
    ref: parked.refName,
    slotId,
    commit: parked.commit,
    changedFiles: parked.paths,
    containsRunCommits: subject.unintegrated,
    salvagedAt: at.toISOString(),
  });
  log(salvageLogLine({ slotId, ownerRowId: identity.ownerRowId, ref: parked.refName, paths: parked.paths, subject }));
  return {
    ref: parked.refName,
    queueRowId: identity.ownerRowId,
    changedFiles: parked.paths,
    commit: parked.commit,
    containsRunCommits: subject.unintegrated,
  };
  } finally {
    endCleanup();
  }
}

function poolDependencyCleanArgs(projectRoot) {
  const authority = existsSync(projectRoot) ? projectRepositoryBoundary(projectRoot) : null;
  const prefix = authority?.projectRelativePath ? `${authority.projectRelativePath}/` : '';
  return ['clean', '-ffd', '-e', `${prefix}node_modules`, '-e', `${prefix}node_modules/**`,
    '-e', 'node_modules', '-e', '.orbit', '-e', `${prefix}.orbit`,
    '-e', '.memdb', '-e', '.memtrace', '-e', `${prefix}.memdb`, '-e', `${prefix}.memtrace`];
}

function resetPoolSlotSource({
  projectRoot, worktreePath, baselineCommit, runGit,
  // #7620 — the reset is the parking site. Callers that know the slot and row
  // pass them so the salvage ref is recorded on the row whose work it holds;
  // callers that do not still park, with the owner read from the pool-owner
  // marker on disk.
  db = null, slotId = null, queueRowId = null, log = console.info, now = new Date(),
  // #8368 — the run/repair that holds this slot's fence while it resets it.
  slotOwner = null,
}) {
  const park = salvagePoolSlotBeforeReuse({ db, slotId, queueRowId, worktreePath, projectRoot, runGit, log, now });
  cleanupPoolScratchSync({ db, slotId, projectRoot, worktreePath, runGit, log, slotOwner });
  const readable = runGit(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}'], { timeout: 10_000 });
  if (!readable.ok) {
    const canonicalRef = resolveCanonicalRef({ projectRoot, runGit });
    const canonical = runGit(projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], { timeout: 10_000 });
    if (!canonical.ok) throw gitError('dependency pool canonical tip unreadable; repair Git access', canonical);
    baselineCommit = String(canonical.stdout).trim();
    const repaired = runGit(worktreePath, ['update-ref', '--no-deref', 'HEAD', baselineCommit], { timeout: 15_000 });
    if (!repaired.ok) throw gitError('dependency pool HEAD repair failed; inspect Git administration', repaired);
  }
  const detach = runGit(worktreePath, ['checkout', '--detach', '--force', baselineCommit], { timeout: 60_000 });
  if (!detach.ok) throw gitError('dependency pool detach failed', detach);
  const reset = runGit(worktreePath, ['reset', '--hard', baselineCommit], { timeout: 60_000 });
  if (!reset.ok) throw gitError('dependency pool reset failed', reset);
  const clean = runGit(worktreePath, poolDependencyCleanArgs(projectRoot), { timeout: 120_000 });
  if (!clean.ok) throw gitError('dependency pool clean failed', clean);
  const registered = worktreeIsRegistered(projectRoot, worktreePath, runGit);
  if (!registered.known || !registered.registered) throw new Error('dependency pool slot is not registered with git worktree authority');
  return park;
}

export async function resetPoolSlotSourceAsync({
  projectRoot, worktreePath, baselineCommit, runGit,
  db = null, slotId = null, queueRowId = null, log = console.info, now = new Date(),
  repairFence = null,
  assertMutation = () => {},
  // #8368 — the exact holder of this slot's fence ({ queueRowId, runToken,
  // launchAttemptId? }) when the caller is that holder. Scratch cleanup then
  // reads the slot's current owner as the caller, not as "ownership changed".
  slotOwner = null,
}) {
  // Salvage preserves material Git work. Ignored scratch has its own discard
  // contract and is never made safe merely by a successful salvage.
  const park = await salvagePoolSlotBeforeReuseAsync({ db, slotId, queueRowId, worktreePath, projectRoot, runGit, log, now });
  assertMutation();
  const { isActiveSessionClaim } = await import('./session-worktree-isolation.js');
  try {
    await cleanupPoolScratchAsync({ db, slotId, projectRoot, worktreePath, runGit, log, assertMutation,
      slotOwner: slotOwner ? { ...slotOwner, repairToken: repairFence?.repairToken ?? slotOwner.repairToken ?? null } : null,
      isSessionClaimed: (kind, sessionId) => isActiveSessionClaim(projectRoot, kind, sessionId) });
  } catch (error) {
    if (isScanCapacityError(error)) throw error;
    assertMutation();
    if (db && hasTable(db, 'worktree_dependency_pool')) {
      const slot = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id = ? AND worktree_path = ?')
        .get(slotId, worktreePath);
      if (slot && slot.state !== POOL_SLOT_PRESERVED_AFTER_CRASH && (!slot.repair_token || repairFence)) setPoolSlotState(db, slot.slug, slotId, 'unavailable', {
        lastError: error.message, expectedState: slot.state, ...(repairFence || {}),
      });
    }
    throw error;
  }
  assertMutation();
  const readable = await runGit(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}'], { timeout: 10_000 });
  if (!readable.ok) {
    const canonicalRef = await resolveCanonicalRefAsync({ projectRoot, runGit });
    const canonical = await runGit(projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], { timeout: 10_000 });
    if (!canonical.ok) throw gitError('dependency pool canonical tip unreadable; repair Git access', canonical);
    baselineCommit = String(canonical.stdout).trim();
    const repaired = await runGit(worktreePath, ['update-ref', '--no-deref', 'HEAD', baselineCommit], { timeout: 15_000 });
    if (!repaired.ok) throw gitError('dependency pool HEAD repair failed; inspect Git administration', repaired);
  }
  assertMutation();
  const detach = await runGit(worktreePath, ['checkout', '--detach', '--force', baselineCommit], { timeout: 60_000 });
  if (!detach.ok) throw gitError('dependency pool detach failed', detach);
  assertMutation();
  const reset = await runGit(worktreePath, ['reset', '--hard', baselineCommit], { timeout: 60_000 });
  if (!reset.ok) throw gitError('dependency pool reset failed', reset);
  assertMutation();
  const clean = await runGit(worktreePath, poolDependencyCleanArgs(projectRoot), { timeout: 120_000 });
  if (!clean.ok) throw gitError('dependency pool clean failed', clean);
  const registered = await worktreeIsRegisteredAsync(projectRoot, worktreePath, runGit);
  if (!registered.known || !registered.registered) throw new Error('dependency pool slot is not registered with git worktree authority');
  return park;
}

function provisionOnePoolSlot({
  db, slug, projectRoot, slotId, baselineCommit, worktreeConfig, runGit, spawnImpl,
  verifyNative = verifyWorktreeNativeRuntime, forceProvision = false, log = console.info,
}) {
  const worktreePath = db.prepare('SELECT worktree_path FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
    .get(String(slug), Number(slotId))?.worktree_path || dependencyPoolSlotPath(projectRoot, slotId);
  const authority = existsSync(projectRoot) ? projectRepositoryBoundary(projectRoot) : null;
  const projectWorktreePath = projectPathInWorktree(worktreePath, authority);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO worktree_dependency_pool (slug, slot_id, worktree_path, state, created_at, updated_at)
    VALUES (?, ?, ?, 'unavailable', ?, ?)
    ON CONFLICT(slug, slot_id) DO NOTHING`)
    .run(String(slug), slotId, worktreePath, now, now);
  const repair = claimPoolSlotRepair(db, {
    slug,
    slotId,
    expectedStates: ['unavailable', 'rebuilding', 'provisioning', 'preparing', 'native_verifying', 'reclaimed'],
    targetState: 'provisioning',
  });
  if (!repair.ok) {
    return {
      slotId,
      worktreePath,
      coalesced: repair.coalesced === true,
      repairGeneration: Number(repair.slot?.repair_generation || 0),
      repairToken: repair.slot?.repair_token || null,
    };
  }
  const repairFence = { repairGeneration: repair.generation, repairToken: repair.token };
  try {
    if (!existsSync(worktreePath)) {
      assertExternalWorktreeCreation(projectRoot, worktreePath);
      mkdirSync(dirname(worktreePath), { recursive: true });
      sweepLockedInitializingRegistrations({ projectRoot, runGit });
      const add = runGit(authority?.repositoryRoot || projectRoot, ['worktree', 'add', '--quiet', '--detach', worktreePath, baselineCommit], { timeout: 120_000 });
      if (!add.ok) throw gitError('dependency pool worktree add failed', add);
    } else {
      resetPoolSlotSource({ projectRoot, worktreePath, baselineCommit, runGit, db, slotId, log });
    }
    setPoolSlotState(db, slug, slotId, 'preparing', {
      lastError: null,
      expectedState: 'provisioning',
      ...repairFence,
    });
    const nodeModules = join(projectWorktreePath, 'node_modules');
    // The presence of a node_modules DIRECTORY is not evidence that the
    // dependency tree is intact. An install killed partway leaves the directory
    // in place but incomplete, and skipping provision on that basis makes the
    // damage permanent: native verification fails, the slot latches
    // `unavailable`, and every later attempt takes this same skip and fails
    // identically. That is exactly how canary slot-1 died — a run was SIGKILLed
    // mid-`npm ci`, leaving node_modules present but missing @electron/get and
    // the Electron binary, after which no dispatch could ever provision again.
    // A slot that previously failed must re-run provision from scratch.
    const needsProvision = forceProvision || !existsSync(nodeModules);
    if (needsProvision) runTypedCommand(worktreeConfig?.provision, projectWorktreePath, spawnImpl, 'dependency pool provision');
    if (worktreeConfig?.prepare) runTypedCommand(worktreeConfig.prepare, projectWorktreePath, spawnImpl, 'dependency pool prepare');
    const fingerprint = dependencyTreeFingerprint(projectWorktreePath);
    if (!fingerprint) throw new Error('dependency pool provision produced no node_modules');
    const dependencySourceFingerprint = dependencySourceFingerprintAtCommit(projectRoot, baselineCommit, runGit);
    setPoolSlotState(db, slug, slotId, 'native_verifying', {
      dependencyFingerprint: fingerprint,
      dependencySourceFingerprint,
      nativeVerification: null,
      lastError: null,
      expectedState: 'preparing',
      ...repairFence,
    });
    const nativeVerification = verifyNative({ worktreePath: projectWorktreePath, worktreeConfig, spawnImpl });
    setPoolSlotState(db, slug, slotId, 'native_verified', {
      dependencyFingerprint: fingerprint,
      nativeVerification,
      lastError: null,
      expectedState: 'native_verifying',
      ...repairFence,
    });
    setPoolSlotState(db, slug, slotId, 'available', {
      clearOwner: true,
      lastError: null,
      expectedState: 'native_verified',
      releaseRepair: true,
      ...repairFence,
    });
    return {
      slotId,
      worktreePath,
      fingerprint,
      dependencySourceFingerprint,
      nativeVerification,
      repairGeneration: repair.generation,
      repairToken: repair.token,
    };
  } catch (error) {
    if (poolSlotRepairOwned(db, { slug, slotId, generation: repair.generation, token: repair.token })) {
      const current = db.prepare('SELECT state FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
        .get(String(slug), Number(slotId));
      setPoolSlotState(db, slug, slotId, 'unavailable', {
        lastError: error?.message || error,
        expectedState: current?.state || null,
        releaseRepair: true,
        ...repairFence,
      });
    } else {
      recordIsolationTelemetry(db, {
        slug,
        eventType: 'pool-repair-superseded',
        severity: 'info',
        detail: `Dependency pool slot ${slotId} repair generation ${repair.generation} was superseded; its failure was ignored.`,
        metadata: { slotId, repairGeneration: repair.generation, repairToken: repair.token },
      });
      return { slotId, worktreePath, superseded: true, repairGeneration: repair.generation };
    }
    throw error;
  }
}

// Replaces the old repoint-first reconciler. The journal is evidence of the
// supported Git move, not a second cleanup mechanism. The slot's old path stays
// authoritative until both Git registration and the database CAS succeed.
export function reconcileDependencyPoolSlotPath(db, {
  slug, slotId, projectRoot, baselineCommit, worktreeConfig,
  runGit = defaultRunGit, verifyNative = verifyWorktreeNativeRuntime, spawnImpl = spawnSync,
}) {
  const expectedPath = dependencyPoolSlotPath(projectRoot, slotId);
  const readSlot = () => db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
    .get(String(slug), Number(slotId));
  const existing = readSlot();
  const journalPath = managedWorktreeMigrationFile(projectRoot, slotId);
  let journal = null;
  if (existsSync(journalPath)) {
    journal = JSON.parse(readFileSync(journalPath, 'utf8'));
    if (!samePhysicalPath(journal.to, expectedPath)
        || !samePhysicalPath(journal.from, existing?.worktree_path || expectedPath)) {
      // A completed database update may have been interrupted before unlink.
      if (samePhysicalPath(existing?.worktree_path, expectedPath) && samePhysicalPath(journal.to, expectedPath)) {
        unlinkSync(journalPath);
        return existing;
      }
      throw new Error(`Working-copy migration evidence needs recovery: ${journalPath}`);
    }
  }
  if (!existing || samePhysicalPath(existing.worktree_path, expectedPath)) return existing;
  // Never rewrite arbitrary historical records or move a user's worktree.
  const legacy = join(resolve(projectRoot), '.worktrees', DEPENDENCY_POOL_DIRNAME, `slot-${Number(slotId)}`);
  if (!samePhysicalPath(existing.worktree_path, legacy) || managedWorktreeKind(projectRoot, legacy) !== 'pool') {
    throw new Error(`Dependency slot ${slotId} retains a different registered location (${existing.worktree_path}). Recover or retire that copy through worktree maintenance before reusing this slot; Orbit will not repoint or share it.`);
  }
  if (isReclaimedPoolSlot(existing) && !existsSync(existing.worktree_path)) {
    // The operator already removed this legacy copy through the authority.
    // New demand creates outside the repository; there is nothing left to move.
    db.prepare(`UPDATE worktree_dependency_pool SET worktree_path = ?
      WHERE slug = ? AND slot_id = ? AND worktree_path = ? AND state = 'reclaimed'
        AND repair_token IS NULL AND owner_queue_row_id IS NULL AND owner_run_token IS NULL
        AND owner_pid IS NULL AND repair_generation = ?`)
      .run(expectedPath, String(slug), Number(slotId), existing.worktree_path, existing.repair_generation);
    return readSlot();
  }
  if (existing.owner_queue_row_id || existing.owner_pid || existing.owner_run_token
      || ['owned', 'cleanup-pending'].includes(existing.state)) return existing;
  if (existing.repair_token && (!existing.repair_owner_pid || isProcessAlive(existing.repair_owner_pid))) return existing;
  // A detached or terminal attempt can still hold unsalvaged work. Preserve it
  // until the owning recovery authority has explicitly cleaned its lifecycle.
  const records = db.prepare("SELECT ownership_json FROM worktree_run_lifecycle WHERE state <> 'cleaned'").all();
  for (const row of records) {
    let owner;
    try { owner = JSON.parse(row.ownership_json); } catch { return existing; }
    if (samePhysicalPath(owner?.worktreePath, existing.worktree_path)) return existing;
  }
  if (hasTable(db, 'runner_launch_claims')) {
    const claims = db.prepare('SELECT worktree_path FROM runner_launch_claims WHERE worktree_path IS NOT NULL').all();
    if (claims.some(row => samePhysicalPath(row.worktree_path, existing.worktree_path))) return existing;
  }
  const source = existsSync(existing.worktree_path) ? existing.worktree_path : journal?.to;
  if (!source || !existsSync(source)) return existing; // Missing legacy evidence is never repointed.
  if (existsSync(existing.worktree_path) && existsSync(expectedPath)) {
    throw new Error(`Both working-copy migration paths exist; retain and inspect ${journalPath}`);
  }
  for (const marker of [POOL_OWNER_MARKER, RUN_OWNER_MARKER]) {
    if (!existsSync(join(source, marker))) continue;
    let owner;
    try { owner = JSON.parse(readFileSync(join(source, marker), 'utf8')); } catch { return existing; }
    if (owner.ownerPid && isProcessAlive(owner.ownerPid)) return existing;
  }
  const status = runGit(source, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    timeout: 30_000, trimOutput: false, retainFullOutput: true,
  });
  if (!status.ok || status.stdoutTruncated) return existing;
  const boundary = projectRepositoryBoundary(projectRoot);
  let entries;
  try { entries = parseGitStatusPorcelainZ(status.stdout); } catch { return existing; }
  const prefix = boundary?.projectRelativePath ? `${boundary.projectRelativePath}/` : '';
  if (entries.some(entry => {
    const local = prefix && entry.path.startsWith(prefix) ? entry.path.slice(prefix.length) : entry.path;
    return ![POOL_OWNER_MARKER, RUN_OWNER_MARKER].includes(entry.path)
      && local !== 'node_modules' && !local.startsWith('node_modules/');
  })) return existing;
  const merged = runGit(source, ['merge-base', '--is-ancestor', 'HEAD', baselineCommit], { timeout: 10_000 });
  if (!merged.ok) return existing;
  const registration = worktreeIsRegistered(projectRoot, source, runGit);
  if (!registration.known || !registration.registered) return existing;
  const repair = claimPoolSlotRepair(db, { slug, slotId,
    expectedStates: [existing.state], targetState: 'rebuilding', expectedOwner: null });
  if (!repair.ok) return readSlot();
  const fence = { repairGeneration: repair.generation, repairToken: repair.token };
  try {
    if (!journal) {
      journal = { from: existing.worktree_path, to: expectedPath, state: existing.state };
      writeFileSync(journalPath, JSON.stringify(journal), { flag: 'wx' });
    }
    if (samePhysicalPath(source, existing.worktree_path)) {
      mkdirSync(dirname(expectedPath), { recursive: true });
      const moved = runGit(projectRoot, ['worktree', 'move', existing.worktree_path, expectedPath], { timeout: 120_000 });
      if (!moved.ok) throw gitError('External working-copy migration could not move the legacy slot; its original record is retained', moved);
    }
    const destination = worktreeIsRegistered(projectRoot, expectedPath, runGit);
    if (!destination.known || !destination.registered || existsSync(existing.worktree_path)) {
      throw new Error(`Working-copy migration is incomplete; recover using ${journalPath}`);
    }
    // Moving preserves the private dependency tree. Recheck its identity and
    // native evidence in the destination; never replace it with shared links.
    const projectTree = projectPathInWorktree(expectedPath, boundary);
    const fingerprint = dependencyTreeFingerprint(projectTree);
    const wasVerified = journal.state === 'available' && fingerprint && fingerprint === existing.dependency_fingerprint;
    const verification = wasVerified ? verifyNative({ worktreePath: projectTree, worktreeConfig, spawnImpl }) : null;
    immediateTransaction(db, () => {
      const changed = db.prepare(`UPDATE worktree_dependency_pool SET worktree_path = ?, state = ?,
          native_verification_json = ?, updated_at = ?
        WHERE slug = ? AND slot_id = ? AND worktree_path = ? AND repair_token = ?
          AND repair_generation = ? AND owner_queue_row_id IS NULL AND owner_pid IS NULL`)
        .run(expectedPath, wasVerified ? 'native_verified' : 'unavailable',
          verification ? JSON.stringify(verification) : null, new Date().toISOString(),
          String(slug), Number(slotId), existing.worktree_path, repair.token, repair.generation);
      if (Number(changed.changes) !== 1) throw new Error(`Working-copy migration lost its fence; recover using ${journalPath}`);
      setPoolSlotState(db, slug, slotId, wasVerified ? 'available' : 'unavailable', {
        expectedState: wasVerified ? 'native_verified' : 'unavailable', releaseRepair: true, ...fence,
      });
    });
    unlinkSync(journalPath);
    return readSlot();
  } catch (error) {
    // Both locations remain in the journal even if Git moved successfully but
    // the database publication failed. Recovery resumes that exact move.
    if (poolSlotRepairOwned(db, { slug, slotId, generation: repair.generation, token: repair.token })) {
      const current = readSlot();
      setPoolSlotState(db, slug, slotId, current.state, {
        lastError: `${error.message}; migration evidence: ${journalPath}`, releaseRepair: true, ...fence,
      });
    }
    throw error;
  }
}

// Select one unit of demand, never the configured capacity. Persisted repair
// authority wins even after its deadline: a second path is not a repair.
function poolProvisioningDemand(db, { slug, projectRoot, worktreeConfig, queueRowId = null }) {
  const slots = [];
  let preferredSlotId = null;
  for (let slotId = 1; slotId <= dependencyPoolSlotLimit(worktreeConfig); slotId += 1) {
    slots.push(db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
      .get(String(slug), slotId) || { slot_id: slotId });
  }
  if (queueRowId != null) {
    const lifecycle = getRunLifecycle(db, queueRowId);
    preferredSlotId = lifecycle?.ownership?.slotId;
    const unsettled = hasTable(db, 'prompt_launch_attempts') && db.prepare(`SELECT 1 FROM prompt_launch_attempts
      WHERE queue_row_id = ? AND state IN ('claimed', 'settling') LIMIT 1`).get(Number(queueRowId));
    if ((lifecycle && lifecycle.state !== RUN_LIFECYCLE_STATES.CLEANED)
        || unsettled
        || slots.some(slot => Number(slot.owner_queue_row_id) === Number(queueRowId))) {
      const error = new Error(`queue row q${queueRowId} still owns isolated launch resources; settle its exact attempt before provisioning`);
      error.code = 'POOL_OWNERSHIP_PENDING';
      throw error;
    }
  }
  const free = slots.filter(slot => slot.state === 'available' && !slot.repair_token && !slot.owner_queue_row_id);
  free.sort((a, b) => Number(b.slot_id === preferredSlotId) - Number(a.slot_id === preferredSlotId));
  if (free.length) return free;
  // Retry the existing incomplete install before considering another copy.
  const repairable = slot => slot.worktree_path && !slot.owner_queue_row_id
    && (slot.state !== 'reclaimed' || queueRowId != null)
    && !['owned', 'cleanup-pending'].includes(slot.state);
  // #8368 — a slot already being prepared under another live repair is busy:
  // demanding it only coalesces onto that repair, and the concrete run then
  // finds nothing claimable (tellsafe #259: slot 1 `preparing` for another row
  // while slots 2-5 sat `reclaimed`). Prefer an idle repairable or reclaimed
  // slot; fall back to the busy one only when it is the only candidate.
  const repairBusy = slot => Boolean(slot.repair_token);
  const idleRepair = slots.find(slot => repairable(slot) && !repairBusy(slot));
  if (idleRepair) return [idleRepair];
  const missing = slots.filter(slot => !slot.worktree_path).slice(0, 1);
  if (queueRowId != null && missing.length) return missing;
  const repair = slots.find(repairable);
  // Explicitly reclaimed capacity stays absent until a concrete run needs it.
  if (!repair && queueRowId == null && slots.some(slot => slot.state === 'reclaimed')) return [];
  return repair ? [repair] : missing;
}

export function provisionDependencyPool({
  db, slug, projectRoot, baselineCommit, worktreeConfig, runGit = defaultRunGit,
  spawnImpl = spawnSync, verifyNative = verifyWorktreeNativeRuntime, log = console.info,
  queueRowId = null,
}) {
  assertCanonicalRootLinksSafe(projectRoot);
  ensureRunLifecycleSchema(db);
  if (worktreeConfig?.dependencyMode !== 'pool') return { mode: worktreeConfig?.dependencyMode || 'none', provisioned: 0 };
  assertPoolWorkerRuntimeCompatibility(worktreeConfig);
  if (!worktreeConfig?.provision?.command) throw new Error("dependencyMode 'pool' requires a typed worktree.provision { command, args }");
  const slotLimit = dependencyPoolSlotLimit(worktreeConfig);
  const ready = [];
  const dependencySourceFingerprint = dependencySourceFingerprintAtCommit(projectRoot, baselineCommit, runGit);
  for (const candidate of poolProvisioningDemand(db, { slug, projectRoot, worktreeConfig, queueRowId })) {
    const slotId = candidate.slot_id;
    const existing = reconcileDependencyPoolSlotPath(db, { slug, slotId, projectRoot, baselineCommit, worktreeConfig, runGit, verifyNative, spawnImpl });
    const nativeEvidenceRequired = (worktreeConfig?.nativeModules?.length || 0) > 0;
    const stableExisting = existing && ['available', 'owned', 'cleanup-pending', 'rebuilding'].includes(existing.state);
    const sourceMatches = existing?.dependency_source_fingerprint === dependencySourceFingerprint;
    if (stableExisting && sourceMatches && (!nativeEvidenceRequired || existing.native_verification_json)) {
      ready.push(existing);
      break;
    }
    if (stableExisting && !sourceMatches && ['owned', 'cleanup-pending'].includes(existing.state)) {
      ready.push(existing);
      continue;
    }
    if (existing?.state === 'available' && !sourceMatches) {
      setPoolSlotState(db, slug, slotId, 'unavailable', {
        lastError: 'Dependency manifests changed; Orbit is rebuilding this slot before reuse.',
        expectedState: 'available',
      });
    }
    ready.push(provisionOnePoolSlot({
      db, slug, projectRoot, slotId, baselineCommit, worktreeConfig, runGit, spawnImpl, verifyNative,
      log,
      // Any persisted intermediate state means the prior provision was
      // interrupted before availability became durable. Its dependency tree
      // is no more trustworthy than an explicitly unavailable slot: rebuild
      // instead of re-verifying a half-installed node_modules forever.
      forceProvision: Boolean(existing) && (!stableExisting || !sourceMatches),
    }));
    break;
  }
  return { mode: 'pool', provisioned: ready.length, slotLimit, slots: ready };
}

async function dependencyPoolProvisioningNeeded(db, slug, projectRoot, baselineCommit, worktreeConfig, queueRowId, {
  runGit = defaultRunGitAsync,
} = {}) {
  if (worktreeConfig?.dependencyMode !== 'pool') return false;
  const nativeEvidenceRequired = (worktreeConfig?.nativeModules?.length || 0) > 0;
  let dependencySourceFingerprint = null;
  let demand = poolProvisioningDemand(db, { slug, projectRoot, worktreeConfig, queueRowId });
  // #8362 — this is where assignment selects the slot a run will claim. A
  // selected idle slot whose folder is gone is absent capacity, not a ready
  // slot: record it reclaimed so demand provisions it (or falls through)
  // instead of the claim taking a slot whose repair can never inventory it.
  let reclaimedAbsent = false;
  for (const candidate of demand) {
    if (!candidate?.worktree_path) continue;
    const absent = await reclaimAbsentPoolSlotAsync({ db, slug, slotId: candidate.slot_id, projectRoot, runGit });
    if (absent.reclaimed) reclaimedAbsent = true;
  }
  if (reclaimedAbsent) demand = poolProvisioningDemand(db, { slug, projectRoot, worktreeConfig, queueRowId });
  for (const candidate of demand) {
    const slotId = candidate.slot_id;
    const existing = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
      .get(String(slug), slotId);
    if (existing && resolve(existing.worktree_path) !== resolve(dependencyPoolSlotPath(projectRoot, slotId))) return true;
    if (existing?.repair_token) return true;
    const stableExisting = existing && ['available', 'owned', 'cleanup-pending', 'rebuilding'].includes(existing.state);
    if (!stableExisting || (nativeEvidenceRequired && !existing.native_verification_json)) return true;
    if (existing.state === 'available') {
      dependencySourceFingerprint ||= await dependencySourceFingerprintAtCommitAsync(projectRoot, baselineCommit);
      if (existing.dependency_source_fingerprint !== dependencySourceFingerprint) return true;
      return false;
    }
  }
  return false;
}

function runDependencyPoolWorker(payload, {
  spawnImpl = spawn,
  execPath = process.execPath,
} = {}) {
  return new Promise((resolveWorker, rejectWorker) => {
    let child;
    try {
      child = spawnImpl(execPath, [DEPENDENCY_POOL_WORKER_PATH], {
        cwd: spawnableDirectory(payload.projectRoot),
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
        },
        windowsHide: process.platform === 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      rejectWorker(error);
      return;
    }

    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on?.('data', chunk => { stdout += String(chunk); });
    child.stderr?.on?.('data', chunk => { stderr += String(chunk); });
    child.once('error', rejectWorker);
    child.once('close', (code, signal) => {
      const resultLine = stdout.split(/\r?\n/)
        .find(line => line.startsWith(DEPENDENCY_POOL_WORKER_RESULT_MARKER));
      let envelope = null;
      if (resultLine) {
        try {
          envelope = JSON.parse(resultLine.slice(DEPENDENCY_POOL_WORKER_RESULT_MARKER.length));
        } catch {
          rejectWorker(new Error('dependency pool worker emitted invalid JSON'));
          return;
        }
      }
      if (code !== 0 || envelope?.ok !== true) {
        const detail = envelope?.error || stderr.trim() || `exit ${code}${signal ? ` signal ${signal}` : ''}`;
        rejectWorker(new Error(`dependency pool worker failed: ${detail}`));
        return;
      }
      resolveWorker(envelope.result);
    });
    child.stdin?.once?.('error', rejectWorker);
    child.stdin?.end?.(JSON.stringify(payload));
  });
}

/**
 * Provision heavyweight dependency pools outside Orbit's main process.
 *
 * `npm ci`, native verification, and dependency fingerprinting can each take
 * minutes. Running their synchronous implementations in the Electron main
 * process freezes HTTP, SSE, MCP, queue reconciliation, and the dashboard.
 * The worker keeps the proven synchronous provisioning contract, while this
 * async boundary keeps Orbit responsive. Calls for the same project coalesce,
 * and different projects serialize to avoid an npm/disk storm after a global
 * queue resume.
 */
export async function provisionDependencyPoolAsync({
  db,
  dbPath,
  slug,
  projectRoot,
  baselineCommit,
  worktreeConfig,
  queueRowId = null,
  spawnImpl = spawn,
  execPath = process.execPath,
  runGit = defaultRunGitAsync,
}) {
  ensureRunLifecycleSchema(db);
  if (worktreeConfig?.dependencyMode !== 'pool') {
    return { mode: worktreeConfig?.dependencyMode || 'none', provisioned: 0 };
  }
  try {
    assertPoolWorkerRuntimeCompatibility(worktreeConfig);
  } catch (error) {
    return Promise.reject(error);
  }
  if (!worktreeConfig?.provision?.command) {
    return Promise.reject(new Error("dependencyMode 'pool' requires a typed worktree.provision { command, args }"));
  }
  if (!dbPath) return Promise.reject(new Error('dependency pool worker requires a file-backed queue database'));

  const slotLimit = dependencyPoolSlotLimit(worktreeConfig);
  if (!await dependencyPoolProvisioningNeeded(db, slug, projectRoot, baselineCommit, worktreeConfig, queueRowId, { runGit })) {
    return { mode: 'pool', provisioned: countAvailableDependencyPoolSlots(db, slug), slotLimit, reused: true };
  }

  const key = `${resolve(projectRoot)}\0${String(slug)}`;
  const existing = dependencyPoolProvisioningByProject.get(key);
  if (existing) return existing;

  const payload = {
    dbPath: resolve(dbPath),
    slug: String(slug),
    projectRoot: resolve(projectRoot),
    baselineCommit: String(baselineCommit),
    worktreeConfig,
    queueRowId,
  };
  // Each project owns its own provisioning child. A slow repository must not
  // queue an unrelated project's warmup behind a node-global promise tail.
  const endCleanup = beginRowCleanup(queueRowId);
  let scheduled;
  try {
    scheduled = runDependencyPoolWorker(payload, { spawnImpl, execPath });
  } catch (error) {
    endCleanup();
    throw error;
  }
  const tracked = scheduled.finally(() => {
    dependencyPoolProvisioningByProject.delete(key);
    endCleanup();
  });
  dependencyPoolProvisioningByProject.set(key, tracked);
  return tracked;
}

// #8482 — the orphan reaper's hold on a crashed run's worktree and pool slot.
export function preservedAfterCrashHold(db, { queueRowId, slotId = null, slug = null, lifecycle = undefined } = {}) {
  if (!db?.prepare) return false;
  try {
    const current = lifecycle === undefined
      ? (hasTable(db, 'worktree_run_lifecycle')
        ? db.prepare('SELECT cleanup_error FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(Number(queueRowId))
        : null)
      : lifecycle;
    if (isPreservedAfterCrashCleanupError(current?.cleanup_error)) return true;
    if (slotId == null || !hasTable(db, 'worktree_dependency_pool')) return false;
    const slot = slug
      ? db.prepare('SELECT state FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?').get(String(slug), Number(slotId))
      : db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = ? AND owner_queue_row_id = ?').get(Number(slotId), Number(queueRowId));
    return slot?.state === POOL_SLOT_PRESERVED_AFTER_CRASH;
  } catch { return false; }
}

export function getRunLifecycle(db, queueRowId) {
  ensureRunLifecycleSchema(db);
  const row = db.prepare(`SELECT queue_row_id, slug, state, ownership_json, owner_pid,
    owner_process_started_at, substr(cleanup_error, 1, ${MAX_PERSISTED_ISOLATION_ERROR_CHARS}) AS cleanup_error,
    cleanup_observation_json,
    created_at, updated_at FROM worktree_run_lifecycle WHERE queue_row_id = ?`).get(Number(queueRowId)) || null;
  if (row) {
    try { row.ownership = JSON.parse(row.ownership_json); } catch { row.ownership = null; }
    try { row.cleanupObservation = row.cleanup_observation_json ? JSON.parse(row.cleanup_observation_json) : null; } catch { row.cleanupObservation = null; }
  }
  return row;
}

/**
 * Validated lifecycle transition (contract: RUN_LIFECYCLE_TRANSITIONS). Throws
 * on an invalid transition — a silently-absorbed bad transition is exactly the
 * ambiguous evidence this design exists to kill.
 */
export function transitionRunLifecycle(db, queueRowId, toState, { cleanupError = null, force = false, recovery = null } = {}) {
  ensureRunLifecycleSchema(db);
  const current = db.prepare('SELECT state FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(Number(queueRowId));
  if (!current) throw new Error(`transitionRunLifecycle: no lifecycle row for q${queueRowId}`);
  if (current.state === toState) return current.state;
  if (!force && !isValidLifecycleTransition(current.state, toState)) {
    throw new Error(`transitionRunLifecycle: invalid transition ${current.state} → ${toState} for q${queueRowId}`);
  }
  db.prepare(`
    UPDATE worktree_run_lifecycle
       SET state = ?, cleanup_error = COALESCE(?, cleanup_error), updated_at = ?
     WHERE queue_row_id = ?
  `).run(String(toState), cleanupError == null ? null : boundedIsolationError(cleanupError), new Date().toISOString(), Number(queueRowId));
  if (recovery?.preserved) {
    const row = db.prepare('SELECT ownership_json FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(Number(queueRowId));
    db.prepare('UPDATE worktree_run_lifecycle SET ownership_json = ? WHERE queue_row_id = ?')
      .run(JSON.stringify({ ...JSON.parse(row.ownership_json), recovery }), Number(queueRowId));
  }
  return toState;
}

/**
 * Runs currently in flight for a project, DERIVED (contract:
 * reservationOccupiesCapacity). The lifecycle row's own `state` column is not
 * an input — it is a stored assertion about the past, and reading it made this
 * gate wrong in both directions: `cleanup-pending` residue denied dispatch for
 * hours while its runs were long over, and later the same column read
 * `cleanup-pending` for four runs whose queue rows were still `running`, so a
 * cap of 3 counted zero. A run occupies a worktree slot exactly while its queue
 * row is live and its owner process has not provably died, so however many
 * worktrees or lifecycle rows are sitting on disk, the slots available to new
 * work depend only on how many runs are actually going.
 */
export function countCapWorktrees(db, slug, { isAlive = isProcessAlive } = {}) {
  ensureRunLifecycleSchema(db);
  return db.prepare(`
    SELECT l.owner_pid AS owner_pid, p.status AS queue_status
      FROM worktree_run_lifecycle l
      LEFT JOIN prompts p ON p.id = l.queue_row_id
     WHERE l.slug = ?
  `).all(String(slug))
    .filter(row => reservationOccupiesCapacity(
      { queueStatus: row.queue_status, ownerPid: row.owner_pid }, { isAlive },
    )).length;
}

const BRANCH_PROTECTED_QUEUE_STATUSES = new Set(['running', 'finalizing']);

function persistRunBranchRecovery(db, queueRowId, ownership, result) {
  if (!db || !queueRowId) return;
  const row = db.prepare('SELECT status, metadata FROM prompts WHERE id = ?').get(Number(queueRowId));
  let metadata = {};
  try { metadata = row?.metadata ? JSON.parse(row.metadata) || {} : {}; } catch { metadata = {}; }
  metadata.worktreeRunBranchRecovery = {
    action: result.action,
    originalBranch: ownership.runBranch,
    branch: result.branch || null,
    commit: result.commit || null,
    reason: result.reason || null,
    at: result.at,
  };
  if (result.action === 'salvaged' && result.branch && String(row?.status || '').toLowerCase() !== 'launching') {
    const nextOwnership = { ...ownership, runBranch: result.branch };
    metadata.worktreeRunOwnership = nextOwnership;
    db.prepare('UPDATE worktree_run_lifecycle SET ownership_json = ?, updated_at = ? WHERE queue_row_id = ?')
      .run(JSON.stringify(nextOwnership), result.at, Number(queueRowId));
  }
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), Number(queueRowId));
}

function branchRecoveryAllowed(row, ownership) {
  const status = String(row?.status || '').toLowerCase();
  if (BRANCH_PROTECTED_QUEUE_STATUSES.has(status)) return false;
  if (status !== 'launching') return true;
  return Boolean(ownership?.launchAttemptId)
    && String(row?.launch_attempt_id || '') === String(ownership.launchAttemptId)
    && !Number(row?.owner_pid);
}

function salvageBranchStem(queueRowId, at) {
  return `salvage/q${Number(queueRowId)}-${String(at).slice(0, 10)}`;
}

/** Reconcile one stale run ref without ever deleting commits past baseline. */
function recoverUnoccupiedRunBranch({ db, projectRoot, queueRowId, ownership, worktreeConfig = null, runGit = defaultRunGit, now = new Date(), allowActive = false } = {}) {
  if (!ownership?.runBranch || !ownership?.baselineCommit) return { ok: true, action: 'absent' };
  if (isConfiguredWorkspaceBranch(worktreeConfig, ownership.runBranch)) {
    return { ok: false, action: 'preserved', reason: 'reserved-workspace-branch', branch: ownership.runBranch };
  }
  const row = db?.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(queueRowId));
  if (!allowActive && !branchRecoveryAllowed(row, ownership)) return { ok: true, action: 'untouched-active', status: row?.status || null };
  const ref = `refs/heads/${ownership.runBranch}`;
  const probe = runGit(projectRoot, ['rev-parse', '--verify', `${ref}^{commit}`], { timeout: 10_000 });
  if (!probe.ok) return { ok: true, action: 'absent' };
  const tip = String(probe.stdout || '').trim().toLowerCase();
  const checkedOut = runGit(projectRoot, ['worktree', 'list', '--porcelain'], { retainFullOutput: true });
  if (!checkedOut.ok || checkedOut.stdoutTruncated) return { ok: false, action: 'preserved', reason: 'worktree authority unreadable; retry branch recovery' };
  if (String(checkedOut.stdout).split(/\r?\n/).includes(`branch ${ref}`)) {
    return { ok: false, action: 'preserved', reason: `branch checked out: ${ownership.runBranch}; return or detach its worktree before retiring the branch` };
  }
  const count = runGit(projectRoot, ['rev-list', '--count', `${ownership.baselineCommit}..${tip}`], { timeout: 15_000 });
  if (!count.ok) return { ok: false, action: 'preserved', reason: count.stderr || count.stdout || 'could not count commits past baseline' };
  const commitCount = Number(String(count.stdout || '').trim());
  const at = new Date(now).toISOString();
  if (commitCount === 0) {
    const deleted = runGit(projectRoot, ['update-ref', '-d', ref, tip], { timeout: 15_000 });
    if (!deleted.ok) return { ok: false, action: 'preserved', commit: tip, reason: deleted.stderr || deleted.stdout || 'branch delete CAS failed' };
    const result = { ok: true, action: 'deleted', commit: tip, commitCount: 0, at };
    persistRunBranchRecovery(db, queueRowId, ownership, result);
    return result;
  }
  const stem = salvageBranchStem(queueRowId, at);
  let branch = stem;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const exists = runGit(projectRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { timeout: 10_000 });
    if (!exists.ok) break;
    branch = `${stem}-${suffix}`;
  }
  const created = runGit(projectRoot, ['update-ref', `refs/heads/${branch}`, tip], { timeout: 15_000 });
  if (!created.ok) return { ok: false, action: 'preserved', commit: tip, reason: created.stderr || created.stdout || 'salvage ref creation failed' };
  const retired = runGit(projectRoot, ['update-ref', '-d', ref, tip], { timeout: 15_000 });
  if (!retired.ok) return { ok: false, action: 'preserved-with-salvage-copy', branch, commit: tip, reason: retired.stderr || retired.stdout || 'original ref retirement failed' };
  const result = { ok: true, action: 'salvaged', branch, commit: tip, commitCount, at };
  persistRunBranchRecovery(db, queueRowId, ownership, result);
  return result;
}

// Recovery can invoke asynchronous owner/process inspection. Both exported
// entry points share that authority; synchronous provisioning uses the narrower
// unoccupied-ref helper above after resetting its own slot.
export async function recoverStaleRunBranch(options = {}) {
  return recoverStaleRunBranchAsync(options);
}

export async function recoverStaleRunBranchAsync({ db, projectRoot, queueRowId, ownership, worktreeConfig = null, runGit = defaultRunGitAsync, now = new Date(), allowActive = false, verifyOwner = verifyProcessIdentity, detectWorktreeProcesses = detectLiveProcessesRootedInWorktree, detectPersistentServices = detectPersistentServicesRootedInWorktree, log = console.info } = {}) {
  if (!ownership?.runBranch || !ownership?.baselineCommit) return { ok: true, action: 'absent' };
  if (isConfiguredWorkspaceBranch(worktreeConfig, ownership.runBranch)) {
    return { ok: false, action: 'preserved', reason: 'reserved-workspace-branch', branch: ownership.runBranch };
  }
  const row = db?.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(queueRowId));
  if (!allowActive && !branchRecoveryAllowed(row, ownership)) return { ok: true, action: 'untouched-active', status: row?.status || null };
  const ref = `refs/heads/${ownership.runBranch}`;
  const probe = await runGit(projectRoot, ['rev-parse', '--verify', `${ref}^{commit}`], { timeout: 10_000 });
  if (!probe.ok) return { ok: true, action: 'absent' };
  const tip = String(probe.stdout || '').trim().toLowerCase();
  const checkedOut = await runGit(projectRoot, ['worktree', 'list', '--porcelain'], { retainFullOutput: true });
  if (!checkedOut.ok || checkedOut.stdoutTruncated) return { ok: false, action: 'preserved', reason: 'worktree authority unreadable; retry branch recovery' };
  if (String(checkedOut.stdout).split(/\r?\n/).includes(`branch ${ref}`)) {
    const held = { ok: false, action: 'preserved', reason: `branch checked out: ${ownership.runBranch}; return or detach its worktree before retiring the branch` };
    const records = String(checkedOut.stdout).split(/\r?\n\r?\n/);
    const record = records.find(entry => entry.split(/\r?\n/).includes(`branch ${ref}`));
    const worktreePath = record?.split(/\r?\n/).find(line => line.startsWith('worktree '))?.slice(9);
    if (!db || !worktreePath || !isDependencyPoolSlotPath(projectRoot, worktreePath)) return held;
    const slug = ownership.slug || row?.project;
    const slotId = Number(/slot-(\d+)$/.exec(normalizedTreeKey(worktreePath))?.[1]);
    if (!slug || !slotId) return held;
    const slot = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ? LIMIT 1').get(slug, slotId);
    if (!slot || !samePhysicalPath(slot.worktree_path, worktreePath)) return held;
    let marker;
    try { marker = JSON.parse(readFileSync(join(worktreePath, POOL_OWNER_MARKER), 'utf8')); } catch { return held; }
    if (Number(marker.queueRowId) !== Number(queueRowId)) return held;
    const { enforceExpiredSlotLease } = await import('./slot-state-leases.js');
    const release = await enforceExpiredSlotLease(db, slot, {
      force: true, allowUnleasedOwnerless: true, projectRoot, runGit, verifyOwner,
      detectWorktreeProcesses, detectPersistentServices, log,
      failedClaimOwnership: { ...marker, queueRowId: Number(queueRowId), worktreePath,
        runBranch: ownership.runBranch, baselineCommit: ownership.baselineCommit },
    });
    if (!release.released) return { ...held, release };
    // Re-read Git after release; never retire a ref that became checked out
    // again, or whose tip changed while the asynchronous probes ran.
    const after = await runGit(projectRoot, ['worktree', 'list', '--porcelain'], { retainFullOutput: true });
    const currentTip = await runGit(projectRoot, ['rev-parse', '--verify', `${ref}^{commit}`]);
    if (!after.ok || after.stdoutTruncated || String(after.stdout).split(/\r?\n/).includes(`branch ${ref}`)
        || !currentTip.ok || String(currentTip.stdout).trim().toLowerCase() !== tip) return held;
  }
  const count = await runGit(projectRoot, ['rev-list', '--count', `${ownership.baselineCommit}..${tip}`], { timeout: 15_000 });
  if (!count.ok) return { ok: false, action: 'preserved', reason: count.stderr || count.stdout || 'could not count commits past baseline' };
  const commitCount = Number(String(count.stdout || '').trim());
  const at = new Date(now).toISOString();
  if (commitCount === 0) {
    const deleted = await runGit(projectRoot, ['update-ref', '-d', ref, tip], { timeout: 15_000 });
    if (!deleted.ok) return { ok: false, action: 'preserved', commit: tip, reason: deleted.stderr || deleted.stdout || 'branch delete CAS failed' };
    const result = { ok: true, action: 'deleted', commit: tip, commitCount: 0, at };
    persistRunBranchRecovery(db, queueRowId, ownership, result);
    return result;
  }
  const stem = salvageBranchStem(queueRowId, at);
  let branch = stem;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const exists = await runGit(projectRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { timeout: 10_000 });
    if (!exists.ok) break;
    branch = `${stem}-${suffix}`;
  }
  const created = await runGit(projectRoot, ['update-ref', `refs/heads/${branch}`, tip], { timeout: 15_000 });
  if (!created.ok) return { ok: false, action: 'preserved', commit: tip, reason: created.stderr || created.stdout || 'salvage ref creation failed' };
  const retired = await runGit(projectRoot, ['update-ref', '-d', ref, tip], { timeout: 15_000 });
  if (!retired.ok) return { ok: false, action: 'preserved-with-salvage-copy', branch, commit: tip, reason: retired.stderr || retired.stdout || 'original ref retirement failed' };
  const result = { ok: true, action: 'salvaged', branch, commit: tip, commitCount, at };
  persistRunBranchRecovery(db, queueRowId, ownership, result);
  return result;
}

/**
 * The claim hook: runs INSIDE the queue-claim transaction (queue.js threads it
 * through claimPromptForRunner). Builds the ownership record for the freshly
 * claimed row id, merges it into prompts.metadata, and inserts the lifecycle
 * row ('provisioning') — all-or-nothing with the claim itself. Pure DB: the
 * baseline was resolved before the claim (prepareRunClaimContext).
 */
export function makeIsolationClaimHook({
  slug, projectRoot, canonicalRef, baselineCommit,
  repositoryAuthority = null,
  expectedQueueRowId = null,
  dependencyCommits = null,
  dependencyMode = 'none', poolSlotLimit = DEPENDENCY_POOL_SIZE,
}) {
  repositoryAuthority ||= existsSync(projectRoot) ? projectRepositoryBoundary(projectRoot) : null;
  const runRoot = managedWorktreeRoot(projectRoot);
  return function isolationClaimHook(d, rowId) {
    if (expectedQueueRowId != null && Number(rowId) !== Number(expectedQueueRowId)) {
      throw new Error(`isolation claim context was prepared for q${expectedQueueRowId}, not q${rowId}`);
    }
    if (dependencyCommits) reassertDependencyOutcomeIdentity(d, dependencyCommits, d.prepare('SELECT * FROM prompts WHERE id = ?').get(rowId));
    ensureRunLifecycleSchema(d);
    // Sandbox-session rows and coordinator children already own a different
    // isolation surface (sub-branch / subtask worktrees). They keep it; the
    // run-worktree path applies only to ordinary queue rows.
    // SELECT * keeps older fixture/database schemas readable while the optional
    // launch identity columns roll out. Missing properties naturally remain null.
    const claimedRow = d.prepare('SELECT * FROM prompts WHERE id = ?').get(rowId);
    const resumed = brokerResumeOwnership(claimedRow);
    if (resumed) {
      const lifecycle = d.prepare('SELECT * FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(rowId);
      const prior = JSON.parse(lifecycle?.ownership_json || '{}');
      if (prior.runToken !== resumed.runToken || prior.worktreePath !== resumed.worktreePath
          || Number(prior.queueRowId) !== Number(rowId)) throw new Error('broker resume worktree ownership changed');
      const ownership = buildRunOwnershipRecord({ ...resumed, runToken: null,
        launchAttemptId: claimedRow.launch_attempt_id, claimedAt: null });
      if (ownership.slotId) {
        const transferred = d.prepare(`UPDATE worktree_dependency_pool SET owner_run_token = ?, owner_pid = ?,
          owner_process_started_at = ?, updated_at = ? WHERE slug = ? AND slot_id = ?
          AND state = 'owned' AND owner_queue_row_id = ? AND owner_run_token = ?`)
          .run(ownership.runToken, process.pid, processStartIdentity(), new Date().toISOString(),
            slug, ownership.slotId, rowId, resumed.runToken).changes;
        if (transferred !== 1) throw new Error('broker resume pool lease changed');
      }
      const metadata = recoveryMetadata(claimedRow);
      metadata.worktreeRunOwnership = ownership;
      metadata.runnerConnectionRecovery = { ...metadata.runnerConnectionRecovery, state: 'resuming', ownership };
      d.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), rowId);
      d.prepare(`UPDATE worktree_run_lifecycle SET state = 'provisioning', ownership_json = ?,
        owner_pid = ?, owner_process_started_at = ?, updated_at = ? WHERE queue_row_id = ?`)
        .run(JSON.stringify(ownership), process.pid, processStartIdentity(), new Date().toISOString(), rowId);
      return ownership;
    }
    if (claimedRow?.sandbox_session_id || claimedRow?.coordinator_id || claimedRow?.cwd_override) return null;
    const priorLifecycle = getRunLifecycle(d, rowId);
    if (hasTable(d, 'prompt_launch_attempts') && d.prepare(`SELECT 1 FROM prompt_launch_attempts
      WHERE queue_row_id = ? AND state IN ('claimed', 'settling') AND launch_attempt_id <> ? LIMIT 1`)
      .get(Number(rowId), String(claimedRow.launch_attempt_id || ''))) {
      throw new Error(`queue row q${rowId} has an unsettled prior launch attempt; settle cleanup before claiming again`);
    }
    if (priorLifecycle && priorLifecycle.state !== RUN_LIFECYCLE_STATES.CLEANED) {
      throw new Error(dependencyMode === 'pool' && priorLifecycle.ownership?.slotId
        ? `queue row q${rowId} already owns dependency-pool slot(s) ${priorLifecycle.ownership.slotId}; settle cleanup before claiming again`
        : `queue row q${rowId} still owns an isolated attempt (${priorLifecycle.state}); settle cleanup before claiming again`);
    }
    let poolSlot = null;
    // dependencyMode 'link' deliberately follows the ordinary per-run path
    // below. It never claims a dependency-pool slot or creates pool ownership.
    if (dependencyMode === 'pool') {
      const existingSlots = d.prepare(`SELECT slot_id FROM worktree_dependency_pool
        WHERE slug = ? AND owner_queue_row_id = ? ORDER BY slot_id`)
        .all(String(slug), Number(rowId));
      if (existingSlots.length) {
        throw new Error(
          `queue row q${rowId} already owns dependency-pool slot(s) ${existingSlots.map(slot => slot.slot_id).join(', ')}; retire stale ownership before claiming again`,
        );
      }
      // This update occurs inside the same BEGIN IMMEDIATE claim transaction as
      // the queue row. A slot can therefore have exactly one run token/row owner.
      const candidates = d.prepare(`SELECT * FROM worktree_dependency_pool
        WHERE slug = ? AND state = 'available' AND repair_token IS NULL AND slot_id <= ? ORDER BY slot_id`)
        .all(String(slug), Number(poolSlotLimit))
        .filter(slot => isDependencyPoolSlotPath(projectRoot, slot.worktree_path));
      // Reclamation is asynchronous and typed. A claim transaction only consumes
      // a slot already declared available; it never treats a failed probe as stale.
      poolSlot = candidates.find(slot => slot.slot_id === priorLifecycle?.ownership?.slotId) || candidates[0] || null;
      if (!poolSlot) throw new Error(`dependency pool capacity exhausted for ${slug}; all ${poolSlotLimit} enabled slots are consumed or unavailable`);
    }
    const ownership = buildRunOwnershipRecord({
      slug,
      ...(repositoryAuthority || {}),
      ...resolveNestedProjectScope(repositoryAuthority, claimedRow?.content),
      queueRowId: rowId,
      canonicalRef,
      baselineCommit,
      worktreePath: poolSlot?.worktree_path || join(runRoot, `${RUN_WORKTREE_PREFIX}${Number(rowId)}`),
      slotId: poolSlot?.slot_id || null,
      launchAttemptId: claimedRow.launch_attempt_id || null,
      promptNumber: claimedRow.prompt_number || null,
    });
    if (poolSlot) {
      const claimed = d.prepare(`UPDATE worktree_dependency_pool SET state = 'owned', owner_queue_row_id = ?,
        released_from_queue_row_id = NULL,
        owner_run_token = ?, owner_pid = ?, owner_process_started_at = ?,
        lease_armed_at = NULL, lease_expires_at = NULL, lease_state = NULL, updated_at = ?
        WHERE slug = ? AND slot_id = ? AND state = 'available' AND repair_token IS NULL`)
        .run(rowId, ownership.runToken, process.pid, processStartIdentity(), new Date().toISOString(), String(slug), poolSlot.slot_id);
      if (Number(claimed.changes || 0) !== 1) throw new Error(`dependency pool slot ${poolSlot.slot_id} was claimed concurrently`);
    }
    const row = d.prepare('SELECT metadata FROM prompts WHERE id = ?').get(rowId);
    let metadata = {};
    try { metadata = row?.metadata ? JSON.parse(row.metadata) || {} : {}; } catch { metadata = {}; }
    metadata.worktreeRunOwnership = ownership;
    if (dependencyMode === 'link') {
      metadata.dependencyModeRequested = 'link';
      metadata.dependencyModeEffective = 'link';
    }
    d.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), rowId);
    const now = new Date().toISOString();
    d.prepare(`
      INSERT INTO worktree_run_lifecycle (
        queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(queue_row_id) DO UPDATE SET
        slug = excluded.slug,
        state = excluded.state,
        ownership_json = excluded.ownership_json,
        owner_pid = excluded.owner_pid,
        owner_process_started_at = excluded.owner_process_started_at,
        cleanup_error = NULL,
        updated_at = excluded.updated_at
    `).run(rowId, String(slug), RUN_LIFECYCLE_STATES.PROVISIONING, JSON.stringify(ownership),
      process.pid, processStartIdentity(), now, now);
    // #5963 — fail LOUDLY at the point of failure. If, after every write above,
    // the database does not actually reflect this run's ownership, the hook must
    // throw HERE rather than return an ownership object the claim cannot stand
    // behind. A guard 200 lines downstream inferring "claim hook bypassed?" from a
    // missing record is exactly the silent failure this read-back prevents: the
    // hook now either reserves ownership or raises a claim error — never neither.
    const persistedRow = d.prepare('SELECT metadata FROM prompts WHERE id = ?').get(rowId);
    let persistedMetadata = {};
    try { persistedMetadata = persistedRow?.metadata ? JSON.parse(persistedRow.metadata) || {} : {}; } catch { persistedMetadata = {}; }
    if (persistedMetadata.worktreeRunOwnership?.runToken !== ownership.runToken) {
      throw new Error(`isolation claim hook for q${rowId}: run-ownership metadata write did not land (expected runToken ${ownership.runToken})`);
    }
    const persistedLifecycle = d.prepare('SELECT state FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(rowId);
    if (!persistedLifecycle) {
      throw new Error(`isolation claim hook for q${rowId}: run-lifecycle row did not land`);
    }
    return ownership;
  };
}

// ── provisioning ─────────────────────────────────────────────────────────────

/**
 * Provision the run worktree from the pinned baseline:
 *   git worktree add -b run/q<rowId> <registered-external-root>/run-q<rowId> <baselineCommit>
 * Verifies the provisioned HEAD equals the baseline and the worktree has its
 * own git dir, writes the owner marker, transitions provisioning → ready.
 * Throws on any failure — the CALLER decides pause/hold per isolation mode;
 * this module never falls back.
 */
export function provisionRunWorktree({
  db, projectRoot, ownership, worktreeConfig = null, runGit = defaultRunGit,
  spawnImpl = spawnSync, verifyNative = verifyWorktreeNativeRuntime, log = console.info,
}) {
  if (!ownership?.worktreePath || !ownership?.runBranch || !ownership?.baselineCommit) {
    throw new Error('provisionRunWorktree: ownership record incomplete');
  }
  const registeredProjectRoot = projectRoot;
  projectRoot = ownership.repositoryRoot || projectRoot;
  const worktreePath = resolve(ownership.worktreePath);
  const projectWorktreePath = projectPathInWorktree(worktreePath, ownership);
  if (ownership.slotId) {
    const slot = db?.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id = ? AND owner_queue_row_id = ?').get(ownership.slotId, ownership.queueRowId);
    if (!slot || slot.owner_run_token !== ownership.runToken || slot.state !== 'owned') {
      throw new Error(`dependency pool slot ${ownership.slotId} ownership does not match q${ownership.queueRowId}/${ownership.runToken}`);
    }
    const head = readablePoolSlotHead(worktreePath, runGit);
    if (!head.ok) {
      const detail = poolSlotHeadFailure(ownership.slotId, head.result);
      quarantineUnresolvablePoolSlot({
        db,
        slot,
        queueRowId: ownership.queueRowId,
        detail,
        phase: 'pool-acquisition',
      });
      throw new Error(`${detail}; refusing acquisition until the pool slot is repaired`);
    }
    const currentFingerprint = dependencyTreeFingerprint(projectWorktreePath);
    const dependencySourceFingerprint = dependencySourceFingerprintAtCommit(registeredProjectRoot, ownership.baselineCommit, runGit);
    if (slot.dependency_source_fingerprint !== dependencySourceFingerprint) {
      markDependencyPoolSlotDirty(db, slot, currentFingerprint, worktreeConfig, ownership);
      throw new Error(`dependency pool slot ${ownership.slotId} was provisioned for stale dependency manifests and is unavailable`);
    }
    if (!currentFingerprint || currentFingerprint !== slot.dependency_fingerprint) {
      markDependencyPoolSlotDirty(db, slot, currentFingerprint, worktreeConfig, ownership);
      throw new Error(`dependency pool slot ${ownership.slotId} is dependency-dirty and unavailable`);
    }
    // A pool slot is reused in place. Its checkout/reset destroys the prior
    // owner's working tree, so resetPoolSlotSource parks everything that owner
    // left behind — material paths INCLUDING untracked ones, plus a tip the
    // canonical ref does not contain — before it touches the tree (#7620).
    resetPoolSlotSource({
      projectRoot: registeredProjectRoot, worktreePath, baselineCommit: ownership.baselineCommit, runGit,
      db, slotId: ownership.slotId, queueRowId: ownership.queueRowId, log,
      slotOwner: poolSlotHolder(ownership),
    });
    const branchExists = runGit(projectRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${ownership.runBranch}`], { timeout: 10_000 });
    if (branchExists.ok) {
      const recovered = recoverUnoccupiedRunBranch({ db, projectRoot, queueRowId: ownership.queueRowId, ownership, worktreeConfig, runGit });
      if (!recovered.ok || recovered.action === 'untouched-active') {
        throw new Error(`provisionRunWorktree: branch ${ownership.runBranch} could not be recovered safely (${recovered.reason || recovered.action})`);
      }
    }
    const checkout = runGit(worktreePath, ['checkout', '-b', ownership.runBranch, ownership.baselineCommit], { timeout: 60_000 });
    if (!checkout.ok) throw gitError('dependency pool run branch checkout failed', checkout);
    try {
      const nativeVerification = verifyNative({
        worktreePath: projectWorktreePath,
        worktreeConfig: worktreeConfig || { nativeModules: [] },
        spawnImpl,
      });
      db.prepare(`UPDATE worktree_dependency_pool
        SET native_verification_json = ?, last_error = NULL, updated_at = ?
        WHERE slug = ? AND slot_id = ? AND state = 'owned'`)
        .run(JSON.stringify(nativeVerification), new Date().toISOString(), slot.slug, ownership.slotId);
    } catch (error) {
      db.prepare(`UPDATE worktree_dependency_pool
        SET state = 'unavailable', native_verification_json = NULL, last_error = ?,
            lease_armed_at = NULL, lease_expires_at = NULL, lease_state = NULL, updated_at = ?
        WHERE slug = ? AND slot_id = ?`)
        .run(boundedIsolationError(error?.message || error), new Date().toISOString(), slot.slug, ownership.slotId);
      throw error;
    }
    writeFileSync(join(worktreePath, POOL_OWNER_MARKER), `${JSON.stringify({
      schemaVersion: 1, queueRowId: ownership.queueRowId, runToken: ownership.runToken,
      launchAttemptId: ownership.launchAttemptId, ownerRole: 'provisioner',
      slotId: ownership.slotId, ownerPid: process.pid, ownerProcessStartedAt: processStartIdentity(),
    }, null, 2)}\n`, 'utf8');
    const gitDir = runGit(worktreePath, ['rev-parse', '--absolute-git-dir'], { timeout: 10_000 });
    if (!gitDir.ok) throw gitError('dependency pool git-dir verification failed', gitDir);
    if (db) transitionRunLifecycle(db, ownership.queueRowId, RUN_LIFECYCLE_STATES.READY);
    return { worktreePath, gitDir: gitDir.stdout, slotId: ownership.slotId, pooled: true };
  }
  if (existsSync(worktreePath)) throw new Error(`provisionRunWorktree: path already exists: ${worktreePath}`);
  const branchExists = runGit(projectRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${ownership.runBranch}`], { timeout: 10_000 });
  if (branchExists.ok) {
    const recovered = recoverUnoccupiedRunBranch({ db, projectRoot, queueRowId: ownership.queueRowId, ownership, worktreeConfig, runGit });
    if (!recovered.ok || recovered.action === 'untouched-active') {
      throw new Error(`provisionRunWorktree: branch ${ownership.runBranch} could not be recovered safely (${recovered.reason || recovered.action})`);
    }
  }
  assertExternalWorktreeCreation(registeredProjectRoot, worktreePath);
  mkdirSync(dirname(worktreePath), { recursive: true });
  sweepLockedInitializingRegistrations({ projectRoot, runGit });
  const add = runGit(projectRoot, ['worktree', 'add', '--quiet', '-b', ownership.runBranch, worktreePath, ownership.baselineCommit], { timeout: 120_000 });
  if (!add.ok) throw gitError('git worktree add failed', add);

  const head = runGit(worktreePath, ['rev-parse', '--verify', 'HEAD'], { timeout: 10_000 });
  const gitDir = runGit(worktreePath, ['rev-parse', '--absolute-git-dir'], { timeout: 10_000 });
  if (!head.ok || head.stdout.toLowerCase().slice(0, ownership.baselineCommit.length) !== ownership.baselineCommit || !gitDir.ok) {
    throw new Error('provisionRunWorktree: provisioned worktree did not preserve the pinned baseline or a distinct git dir');
  }
  if (!ensureGitExcludeEntry(worktreePath, RUN_OWNER_MARKER)) {
    throw new Error(`provisionRunWorktree: could not exclude ${RUN_OWNER_MARKER} from Git status`);
  }
  writeFileSync(join(worktreePath, RUN_OWNER_MARKER), `${JSON.stringify({
    schemaVersion: 1,
    ...ownership,
    ownerRole: 'provisioner',
    ownerPid: process.pid,
    ownerProcessStartedAt: processStartIdentity(),
    provisionedAt: new Date().toISOString(),
  }, null, 2)}\n`, 'utf8');
  if (db) transitionRunLifecycle(db, ownership.queueRowId, RUN_LIFECYCLE_STATES.READY);
  return { worktreePath, gitDir: gitDir.stdout };
}

async function cachedRunBranches(projectSlug, projectRoot, runGit) {
  const shape = 'git branch --all --list run/* --format=%(refname:short)';
  return getCachedLaunchGitQuery(projectSlug || projectRoot, shape, async () => {
    const result = await runGit(projectRoot, ['branch', '--all', '--list', 'run/*', '--format=%(refname:short)'], {
      timeout: 10_000,
      retainFullOutput: true,
    });
    if (!result.ok) return { ok: false, branches: new Set(), result };
    return {
      ok: true,
      branches: new Set(String(result.stdout || '').split(/\r?\n/).map(value => value.trim()).filter(Boolean)),
      result,
    };
  });
}

// Worktree creation is a process-and-disk-heavy domain. Keep two independent
// lanes so separate projects still make progress together while a burst of
// admitted launches cannot fan out an unbounded number of Git/AV scans. The
// launch lease remains owned while queued here; this is not admission or a
// node-global one-launch gate.
export const WORKTREE_PROVISION_CONCURRENCY = 2;
const worktreeProvisionQueue = [];
let activeWorktreeProvisions = 0;

function drainWorktreeProvisionQueue() {
  while (activeWorktreeProvisions < WORKTREE_PROVISION_CONCURRENCY && worktreeProvisionQueue.length > 0) {
    const task = worktreeProvisionQueue.shift();
    activeWorktreeProvisions += 1;
    Promise.resolve()
      .then(() => provisionRunWorktreeAsyncImpl(task.options))
      .then(task.resolve, task.reject)
      .finally(() => {
        activeWorktreeProvisions = Math.max(0, activeWorktreeProvisions - 1);
        drainWorktreeProvisionQueue();
      });
  }
}

export function worktreeProvisionDiagnostics() {
  return Object.freeze({
    concurrency: WORKTREE_PROVISION_CONCURRENCY,
    active: activeWorktreeProvisions,
    queued: worktreeProvisionQueue.length,
  });
}

export function provisionRunWorktreeAsync(options) {
  return new Promise((resolveProvision, rejectProvision) => {
    worktreeProvisionQueue.push({ options, resolve: resolveProvision, reject: rejectProvision });
    drainWorktreeProvisionQueue();
  });
}

function parseLfsFileRows(output) {
  return String(output || '').split(/\0|\r?\n/).map(row => row.trim()).filter(Boolean).map(row => {
    const match = row.match(/^([a-f0-9]{64})\s+[-*]\s+(.+)$/i);
    return match ? { oid: match[1].toLowerCase(), path: match[2] } : null;
  }).filter(Boolean);
}

function repositoryUsesLfs(projectRoot) {
  try {
    return /filter\s*=\s*lfs\b/i.test(readFileSync(join(projectRoot, '.gitattributes'), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function localLfsMediaDirectory(worktreePath, commonDir, runGit) {
  const environment = await runGit(worktreePath, ['lfs', 'env'], { timeout: 15_000, retainFullOutput: true });
  if (!environment.ok) throw gitError('Git LFS environment inspection failed', environment);
  const match = String(environment.stdout || '').match(/^LocalMediaDir=(.+)$/m);
  const configured = match?.[1]?.trim();
  if (!configured) return join(commonDir, 'lfs', 'objects');
  return isAbsolute(configured) ? resolve(configured) : resolve(commonDir, configured);
}

async function materializeLocalLfsObjects({ worktreePath, runGit }) {
  const listed = await runGit(worktreePath, ['lfs', 'ls-files', '-l'], {
    timeout: 30_000,
    trimOutput: false,
    retainFullOutput: true,
    env: { GIT_LFS_SKIP_SMUDGE: '1' },
  });
  if (!listed.ok) throw gitError('Git LFS file inventory failed', listed);
  const files = parseLfsFileRows(listed.stdout);
  if (!files.length) return { strategy: 'none', files: 0, logicalBytes: 0, copiedBytes: 0,
    hardlinkedFiles: 0, copiedFiles: 0, deferredFiles: 0 };
  const common = await runGit(worktreePath, ['rev-parse', '--absolute-git-common-dir'], { timeout: 10_000 });
  if (!common.ok) throw gitError('Git common directory inspection failed', common);
  const mediaDir = await localLfsMediaDirectory(worktreePath, common.stdout.trim(), runGit);
  const totals = { strategy: 'pointer-on-demand', files: files.length, logicalBytes: 0,
    copiedBytes: 0, hardlinkedFiles: 0, copiedFiles: 0, deferredFiles: files.length,
    onDemandCommand: 'git lfs pull --include=<repo-relative-path>' };
  for (const file of files) {
    const objectPath = join(mediaDir, file.oid.slice(0, 2), file.oid.slice(2, 4), file.oid);
    if (!existsSync(objectPath)) throw new Error(`Git LFS object is unavailable for ${file.path} (${file.oid})`);
    totals.logicalBytes += statSync(objectPath).size;
  }
  return totals;
}

async function discardIncompleteRunProvision({ projectRoot, worktreePath, ownership, runGit, log }) {
  if (existsSync(worktreePath)) {
    try {
      await writeFile(join(worktreePath, RUN_OWNER_MARKER), `${JSON.stringify({
        schemaVersion: 1,
        ...ownership,
        ownerRole: 'provisioner',
        incompleteProvision: true,
        worktreePath,
      }, null, 2)}\n`, 'utf8');
    } catch { /* Git registration remains the primary removal authority. */ }
  }
  await runGit(projectRoot, ['worktree', 'unlock', worktreePath], { timeout: 10_000 });
  const removal = await removeOwnedWorktree({
    projectRoot,
    worktreePath,
    force: true,
    ownership: { rowActive: false, rowState: 'provisioning-failed', ownerPid: null, worktreePath },
    runGit,
    attempts: 2,
    initialBackoffMs: 50,
    timeout: 30_000,
    log,
  });
  await runGit(projectRoot, ['worktree', 'prune', '--expire', 'now'], { timeout: 15_000 });
  const branch = await runGit(projectRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${ownership.runBranch}`], { timeout: 10_000 });
  let branchRemoved = !branch.ok && Number(branch.status) === 1;
  if (branch.ok) {
    const deleted = await runGit(projectRoot, ['branch', '-D', ownership.runBranch], { timeout: 15_000 });
    branchRemoved = deleted.ok;
  }
  const observation = await observeRunWorktreeCleanup({
    projectRoot,
    worktreePath,
    runBranch: ownership.runBranch,
    runGit,
  });
  return { ok: removal.ok && branchRemoved && observation.result === 'clean', removal, branchRemoved, observation };
}

async function provisionRunWorktreeAsyncImpl({
  db,
  projectSlug = '',
  projectRoot,
  ownership,
  worktreeConfig = null,
  runGit = defaultRunGitAsync,
  verifyNative = verifyWorktreeNativeRuntimeAsync,
  fingerprint = dependencyTreeFingerprintAsync,
  execFileImpl = execFile,
  signal = null,
  detectWorktreeProcesses = detectLiveProcessesRootedInWorktree,
  log = console.info,
}) {
  if (!ownership?.worktreePath || !ownership?.runBranch || !ownership?.baselineCommit) {
    throw new Error('provisionRunWorktree: ownership record incomplete');
  }
  const registeredProjectRoot = projectRoot;
  projectRoot = ownership.repositoryRoot || projectRoot;
  const worktreePath = resolve(ownership.worktreePath);
  const projectWorktreePath = projectPathInWorktree(worktreePath, ownership);
  const recovery = recoveryMetadata(db?.prepare('SELECT * FROM prompts WHERE id = ?').get(ownership.queueRowId)).runnerConnectionRecovery;
  if (recovery?.state === 'resuming' && recovery.ownership?.runToken === ownership.runToken) {
    const evidence = await inspectBrokerWorktree({ worktreePath, baseline: recovery.baseline });
    const branch = await runGit(worktreePath, ['symbolic-ref', '--short', 'HEAD']);
    const gitDir = await runGit(worktreePath, ['rev-parse', '--absolute-git-dir']);
    if (evidence.hasWork !== false || !branch.ok || branch.stdout.trim() !== ownership.runBranch || !gitDir.ok) {
      throw new Error('broker resume worktree changed; preserving it without reprovisioning');
    }
    // Adopt in place. In particular, do not run pool reset/clean or stale-branch
    // recovery against the approved run's original worktree.
    const marker = ownership.slotId ? POOL_OWNER_MARKER : RUN_OWNER_MARKER;
    await writeFile(join(worktreePath, marker), `${JSON.stringify({ schemaVersion: 1, ...ownership, ownerRole: 'provisioner',
      ownerPid: process.pid, ownerProcessStartedAt: await processStartIdentityAsync() }, null, 2)}\n`, 'utf8');
    transitionRunLifecycle(db, ownership.queueRowId, RUN_LIFECYCLE_STATES.READY);
    return { worktreePath, gitDir: gitDir.stdout, slotId: ownership.slotId, resumed: true };
  }
  const branchState = await cachedRunBranches(projectSlug, projectRoot, runGit);
  const staleBranchExists = branchState.ok
    ? branchState.branches.has(ownership.runBranch)
    : (await runGit(projectRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${ownership.runBranch}`], { timeout: 10_000 })).ok;

  if (ownership.slotId) {
    const assertOwner = () => {
      if (signal?.aborted) throw signal.reason || new LaunchAttemptOwnershipError('worktree_preparation');
      const current = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id = ? AND owner_queue_row_id = ?')
        .get(ownership.slotId, ownership.queueRowId);
      if (!current || current.state !== 'owned' || current.owner_run_token !== ownership.runToken || current.repair_token) {
        throw new LaunchAttemptOwnershipError('worktree_preparation');
      }
      return current;
    };
    let slot = db?.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id = ? AND owner_queue_row_id = ?').get(ownership.slotId, ownership.queueRowId);
    if (!slot || slot.owner_run_token !== ownership.runToken) {
      throw new LaunchAttemptOwnershipError('worktree_preparation');
    }
    const head = await readablePoolSlotHeadAsync(worktreePath, runGit);
    // Same options on the check before repair and the check after it. A busy
    // background lane waits under this launch's abort signal; it does not
    // discard a good slot or a repair that just finished.
    const fingerprintOptions = { signal, waitForCapacity: true };
    let currentFingerprint = null;
    try {
      currentFingerprint = await fingerprint(projectWorktreePath, fingerprintOptions);
    } catch (error) {
      if (!isDependencyTreeDamageError(error)) throw error;
    }
    const dependencySourceFingerprint = await dependencySourceFingerprintAtCommitAsync(registeredProjectRoot, ownership.baselineCommit, runGit);
    if (!head.ok || slot.state !== 'owned' || slot.repair_token
        || slot.dependency_source_fingerprint !== dependencySourceFingerprint
        || !currentFingerprint || currentFingerprint !== slot.dependency_fingerprint) {
      await repairDependencyPoolSlotAsync({ db, slot, projectRoot: registeredProjectRoot,
        baselineCommit: ownership.baselineCommit, worktreeConfig, runGit, execFileImpl, verifyNative,
        ownership, signal, log, detectWorktreeProcesses });
      slot = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
        .get(slot.slug, ownership.slotId);
      currentFingerprint = await fingerprint(projectWorktreePath, fingerprintOptions);
    }
    slot = assertOwner();
    if (slot.dependency_source_fingerprint !== dependencySourceFingerprint
        || !currentFingerprint || currentFingerprint !== slot.dependency_fingerprint) {
      const error = new Error(`dependency pool slot ${ownership.slotId} repair did not produce compatible dependencies for ${ownership.baselineCommit}`);
      error.code = 'POOL_REPAIR_FAILED';
      throw error;
    }
    // #7620 — the reset parks the prior owner's material paths and unintegrated
    // tip before it can destroy them; there is no separate salvage step left to
    // drift out of sync with it.
    await resetPoolSlotSourceAsync({
      projectRoot: registeredProjectRoot, worktreePath, baselineCommit: ownership.baselineCommit, runGit,
      db, slotId: ownership.slotId, queueRowId: ownership.queueRowId, log,
      assertMutation: assertOwner,
      // #8368 — this run holds the slot (assertOwner fences it). A marker left
      // by the slot's previous, finished holder must not read as a takeover.
      slotOwner: poolSlotHolder(ownership),
    });
    assertOwner();
    if (staleBranchExists) {
      const recovered = await recoverStaleRunBranchAsync({ db, projectRoot, queueRowId: ownership.queueRowId, ownership, worktreeConfig, runGit });
      if (!recovered.ok || recovered.action === 'untouched-active') {
        throw new Error(`provisionRunWorktree: branch ${ownership.runBranch} could not be recovered safely (${recovered.reason || recovered.action})`);
      }
    }
    const checkout = await runGit(worktreePath, ['checkout', '-b', ownership.runBranch, ownership.baselineCommit], { timeout: 60_000 });
    if (!checkout.ok) throw gitError('dependency pool run branch checkout failed', checkout);
    assertOwner();
    try {
      const nativeVerification = await verifyNative({
        worktreePath: projectWorktreePath,
        worktreeConfig: worktreeConfig || { nativeModules: [] },
      });
      assertOwner();
      db.prepare(`UPDATE worktree_dependency_pool
        SET native_verification_json = ?, last_error = NULL, updated_at = ?
        WHERE slug = ? AND slot_id = ? AND state = 'owned' AND owner_queue_row_id = ? AND owner_run_token = ? AND repair_token IS NULL`)
        .run(JSON.stringify(nativeVerification), new Date().toISOString(), slot.slug, ownership.slotId, ownership.queueRowId, ownership.runToken);
    } catch (error) {
      if (error instanceof LaunchAttemptOwnershipError || signal?.aborted) throw error;
      db.prepare(`UPDATE worktree_dependency_pool
        SET state = 'unavailable', native_verification_json = NULL, last_error = ?,
            lease_armed_at = NULL, lease_expires_at = NULL, lease_state = NULL, updated_at = ?
        WHERE slug = ? AND slot_id = ? AND owner_queue_row_id = ? AND owner_run_token = ? AND repair_token IS NULL`)
        .run(boundedIsolationError(error?.message || error), new Date().toISOString(), slot.slug, ownership.slotId, ownership.queueRowId, ownership.runToken);
      error.code = 'POOL_REPAIR_FAILED';
      throw error;
    }
    writeFileSync(join(worktreePath, POOL_OWNER_MARKER), `${JSON.stringify({
      schemaVersion: 1, queueRowId: ownership.queueRowId, runToken: ownership.runToken,
      launchAttemptId: ownership.launchAttemptId, ownerRole: 'provisioner',
      slotId: ownership.slotId, ownerPid: process.pid, ownerProcessStartedAt: await processStartIdentityAsync(),
    }, null, 2)}\n`, 'utf8');
    const gitDir = await runGit(worktreePath, ['rev-parse', '--absolute-git-dir'], { timeout: 10_000 });
    if (!gitDir.ok) throw gitError('dependency pool git-dir verification failed', gitDir);
    assertOwner();
    if (db) transitionRunLifecycle(db, ownership.queueRowId, RUN_LIFECYCLE_STATES.READY);
    return { worktreePath, gitDir: gitDir.stdout, slotId: ownership.slotId, pooled: true };
  }

  try {
    await access(worktreePath);
    throw new Error(`provisionRunWorktree: path already exists: ${worktreePath}`);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (staleBranchExists) {
    const recovered = await recoverStaleRunBranchAsync({ db, projectRoot, queueRowId: ownership.queueRowId, ownership, worktreeConfig, runGit });
    if (!recovered.ok || recovered.action === 'untouched-active') {
      throw new Error(`provisionRunWorktree: branch ${ownership.runBranch} could not be recovered safely (${recovered.reason || recovered.action})`);
    }
  }
  assertExternalWorktreeCreation(registeredProjectRoot, worktreePath);
  await mkdir(dirname(worktreePath), { recursive: true });
  await sweepLockedInitializingRegistrationsAsync({ projectRoot, runGit });
  const provisionStartedAt = Date.now();
  let provisionStep = 'git-worktree-add';
  try {
    const usesLfs = repositoryUsesLfs(projectRoot);
    const add = await runGit(projectRoot, ['worktree', 'add', '--quiet', '-b', ownership.runBranch, worktreePath, ownership.baselineCommit], {
      timeout: 120_000,
      env: usesLfs ? { GIT_LFS_SKIP_SMUDGE: '1' } : {},
    });
    if (!add.ok) throw gitError('git worktree add failed', add);
    provisionStep = 'git-lfs-materialization';
    const lfsMaterialization = usesLfs
      ? await materializeLocalLfsObjects({ worktreePath, runGit })
      : { strategy: 'none', files: 0, logicalBytes: 0, copiedBytes: 0,
        hardlinkedFiles: 0, copiedFiles: 0, deferredFiles: 0 };
    provisionStep = 'worktree-verification';
    const [head, gitDir] = await Promise.all([
      runGit(worktreePath, ['rev-parse', '--verify', 'HEAD'], { timeout: 10_000 }),
      runGit(worktreePath, ['rev-parse', '--absolute-git-dir'], { timeout: 10_000 }),
    ]);
    if (!head.ok || head.stdout.toLowerCase().slice(0, ownership.baselineCommit.length) !== ownership.baselineCommit || !gitDir.ok) {
      throw new Error('provisionRunWorktree: provisioned worktree did not preserve the pinned baseline or a distinct git dir');
    }
    if (!await ensureGitExcludeEntryAsync(worktreePath, RUN_OWNER_MARKER)) {
      throw new Error(`provisionRunWorktree: could not exclude ${RUN_OWNER_MARKER} from Git status`);
    }
    await writeFile(join(worktreePath, RUN_OWNER_MARKER), `${JSON.stringify({
      schemaVersion: 1,
      ...ownership,
      ownerRole: 'provisioner',
      ownerPid: process.pid,
      ownerProcessStartedAt: await processStartIdentityAsync(),
      provisionedAt: new Date().toISOString(),
    }, null, 2)}\n`, 'utf8');
    if (db) transitionRunLifecycle(db, ownership.queueRowId, RUN_LIFECYCLE_STATES.READY);
    return { worktreePath, gitDir: gitDir.stdout, lfsMaterialization,
      provisionDurationMs: Date.now() - provisionStartedAt };
  } catch (error) {
    const durationMs = Date.now() - provisionStartedAt;
    const discarded = await discardIncompleteRunProvision({ projectRoot, worktreePath, ownership, runGit, log });
    const detail = discarded.ok ? 'partial run copy discarded' : `partial run copy cleanup incomplete (${discarded.observation?.result || discarded.removal?.reason || 'unknown'})`;
    error.message = `run worktree provisioning failed at ${provisionStep} after ${durationMs}ms; ${detail}: ${error.message}`;
    error.provisioningStep = provisionStep;
    error.provisioningDurationMs = durationMs;
    error.incompleteProvisionDiscard = discarded;
    throw error;
  }
}

function beginLinkedDependencyProvisioning({
  projectRoot,
  worktreePath,
  linkDependencies,
}) {
  const dependencyIdentity = inspectLinkedDependencyIdentity({ projectRoot, worktreePath });
  let dependencyLink;
  try {
    dependencyLink = linkDependencies(projectRoot, worktreePath);
  } catch (error) {
    dependencyLink = {
      status: 'link_failed',
      linked: false,
      error: String(error?.message || error || 'dependency link failed'),
      links: [],
    };
  }
  if (!['linked', 'source_missing', 'link_failed'].includes(dependencyLink?.status)) {
    dependencyLink = {
      ...dependencyLink,
      status: 'link_failed',
      linked: false,
      error: dependencyLink?.error || 'dependency linker returned an invalid status',
    };
  }
  return { dependencyIdentity, dependencyLink };
}

// Async sibling of beginLinkedDependencyProvisioning for the server launch
// path: the linker may return a promise (worker-thread hardlink mirror) so the
// multi-minute node_modules walk never holds the event loop. Same result
// contract and the same invalid-status normalization.
async function beginLinkedDependencyProvisioningAsync({
  projectRoot,
  worktreePath,
  linkDependencies,
}) {
  const dependencyIdentity = inspectLinkedDependencyIdentity({ projectRoot, worktreePath });
  let dependencyLink;
  try {
    dependencyLink = await linkDependencies(projectRoot, worktreePath);
  } catch (error) {
    dependencyLink = {
      status: 'link_failed',
      linked: false,
      error: String(error?.message || error || 'dependency link failed'),
      links: [],
    };
  }
  if (!['linked', 'source_missing', 'link_failed'].includes(dependencyLink?.status)) {
    dependencyLink = {
      ...dependencyLink,
      status: 'link_failed',
      linked: false,
      error: dependencyLink?.error || 'dependency linker returned an invalid status',
    };
  }
  return { dependencyIdentity, dependencyLink };
}

function linkedDependencyProvisioningResult({ dependencyIdentity, dependencyLink, nativeLoad }) {
  const identity = {
    lockfileHash: dependencyIdentity.lockfileHash,
    manifestHash: dependencyIdentity.manifestHash,
    runtimeAbi: dependencyIdentity.runtimeAbi,
    canonicalPath: dependencyIdentity.canonicalPath,
  };
  return {
    mode: 'link',
    ran: false,
    linked: dependencyLink.status === 'linked',
    metadata: {
      dependencyModeRequested: 'link',
      dependencyModeEffective: dependencyLink.status === 'linked' ? 'link' : 'none',
      dependencyLinkStatus: dependencyLink.status,
      dependencyIdentity: identity,
      nativeModuleLoadCheck: nativeLoad.status,
      dependencyDriftAtExit: 'unknown',
      dependencyLinkEvidence: {
        source: dependencyLink.source || null,
        target: dependencyLink.target || null,
        error: dependencyLink.error || null,
      },
      dependencyNativeModuleLoads: nativeLoad.modules || [],
      dependencyNativeModuleLoadReason: nativeLoad.reason || null,
    },
  };
}

function skippedLinkedNativeLoad(dependencyLink) {
  return {
    status: 'skipped',
    reason: `dependency-link-${dependencyLink.status}`,
    modules: [],
  };
}

function assertInstallProvisioningMode(mode) {
  if (mode !== 'install') {
    throw new Error(`dependency provisioning mutation refused for mode '${mode}'; only dependencyMode 'install' may run provision, prepare, or native rebuild commands`);
  }
}

/**
 * Dependency provisioning for run modes. 'none' and 'pool' are no-ops here,
 * 'link' shares only the canonical allowlisted dependency directory, and
 * 'install' executes the project's typed provision command.
 */
export function provisionRunDependencies({
  projectRoot, worktreeConfig, worktreePath, spawnImpl = spawnSync,
  verifyNative = verifyWorktreeNativeRuntime,
  linkDependencies = linkCanonicalDependencies,
  checkNativeModules = checkLinkedNativeModules,
}) {
  const mode = worktreeConfig?.dependencyMode || 'none';
  if (!SUPPORTED_DEPENDENCY_MODES.includes(mode)) {
    throw new Error(`dependencyMode '${mode}' is unavailable (supported: ${SUPPORTED_DEPENDENCY_MODES.join(', ')})`);
  }
  if (mode === 'pool') return { mode, ran: false };
  if (mode === 'link') {
    const linked = beginLinkedDependencyProvisioning({ projectRoot, worktreePath, linkDependencies });
    assertLinkedDependenciesReady(linked.dependencyLink);
    let nativeLoad = skippedLinkedNativeLoad(linked.dependencyLink);
    if (linked.dependencyLink.status === 'linked') {
      try {
        nativeLoad = checkNativeModules({ worktreePath, worktreeConfig, spawnImpl });
      } catch (error) {
        nativeLoad = { status: 'failed', reason: String(error?.message || error), modules: [] };
      }
    }
    return linkedDependencyProvisioningResult({ ...linked, nativeLoad });
  }
  if (mode === 'none') {
    if (!worktreeConfig?.nativeModules?.length) return { mode, ran: false };
    assertNoneModeNativeVerificationInvariant(worktreePath, worktreeConfig);
    const nativeVerification = verifyNative({ worktreePath, worktreeConfig, spawnImpl });
    return { mode, ran: false, nativeVerification };
  }
  // Construction invariant: every link-mode path returned above. Even if a
  // future edit breaks that branch, this assertion fires before Orbit can run
  // an install, prepare/postinstall, or native rebuild against canonical deps.
  assertInstallProvisioningMode(mode);
  assertIsolatedFallbackInstallTarget(projectRoot, worktreePath, worktreeConfig);
  const provision = worktreeConfig?.provision;
  if (!provision?.command) throw new Error("dependencyMode 'install' requires a typed worktree.provision { command, args }");
  const nativeVerification = prepareAndVerifyDependencies({
    worktreePath,
    worktreeConfig,
    spawnImpl,
    provisionLabel: 'dependency provision',
    verifyNative,
  });
  const metadata = isolatedInstallEvidence(worktreeConfig, worktreePath, nativeVerification);
  return worktreeConfig?.nativeModules?.length
    ? { mode, ran: true, nativeVerification, ...(metadata ? { metadata } : {}) }
    : { mode, ran: true, ...(metadata ? { metadata } : {}) };
}

export async function provisionRunDependenciesAsync({
  projectRoot,
  worktreeConfig,
  worktreePath,
  execFileImpl = execFile,
  verifyNative = verifyWorktreeNativeRuntimeAsync,
  // Worker-thread mirror by default: the synchronous walk held the server
  // event loop 51s in production (agent-spawn:orbit:queue, 2026-08-25).
  linkDependencies = linkCanonicalDependenciesInWorker,
  checkNativeModules = checkLinkedNativeModulesAsync,
}) {
  const mode = worktreeConfig?.dependencyMode || 'none';
  if (!SUPPORTED_DEPENDENCY_MODES.includes(mode)) {
    throw new Error(`dependencyMode '${mode}' is unavailable (supported: ${SUPPORTED_DEPENDENCY_MODES.join(', ')})`);
  }
  if (mode === 'pool') return { mode, ran: false };
  if (mode === 'link') {
    const linked = await beginLinkedDependencyProvisioningAsync({ projectRoot, worktreePath, linkDependencies });
    assertLinkedDependenciesReady(linked.dependencyLink);
    let nativeLoad = skippedLinkedNativeLoad(linked.dependencyLink);
    if (linked.dependencyLink.status === 'linked') {
      try {
        nativeLoad = await checkNativeModules({ worktreePath, worktreeConfig, execFileImpl });
      } catch (error) {
        nativeLoad = { status: 'failed', reason: String(error?.message || error), modules: [] };
      }
    }
    return linkedDependencyProvisioningResult({ ...linked, nativeLoad });
  }
  if (mode === 'none') {
    if (!worktreeConfig?.nativeModules?.length) return { mode, ran: false };
    assertNoneModeNativeVerificationInvariant(worktreePath, worktreeConfig);
    const nativeVerification = await verifyNative({ worktreePath, worktreeConfig, execFileImpl });
    return { mode, ran: false, nativeVerification };
  }
  // Keep the async command boundary guarded independently of routing. Link mode
  // may inspect/load dependencies, but Orbit itself can never mutate them.
  assertInstallProvisioningMode(mode);
  assertIsolatedFallbackInstallTarget(projectRoot, worktreePath, worktreeConfig);
  const provision = worktreeConfig?.provision;
  if (!provision?.command) throw new Error("dependencyMode 'install' requires a typed worktree.provision { command, args }");
  await runTypedCommandAsync(provision, worktreePath, execFileImpl, 'dependency provision');
  if (worktreeConfig?.prepare) {
    await runTypedCommandAsync(worktreeConfig.prepare, worktreePath, execFileImpl, 'dependency prepare');
  }
  const nativeVerification = await verifyNative({ worktreePath, worktreeConfig, execFileImpl });
  const metadata = isolatedInstallEvidence(worktreeConfig, worktreePath, nativeVerification);
  return worktreeConfig?.nativeModules?.length
    ? { mode, ran: true, nativeVerification, ...(metadata ? { metadata } : {}) }
    : { mode, ran: true, ...(metadata ? { metadata } : {}) };
}

// ── failure classification (no silent fallback — spec failure condition) ─────

/**
 * What to do when provisioning fails: the row is released back to pending and
 * retried on a later poll. Failures are row-scoped — a provisioning failure
 * never pauses the project queue. Repeating failures are escalated per row by
 * the signature-based failure streak (see evaluateRowProvisioningFailureStreak)
 * and wait for an operator instead of becoming a silent terminal failure.
 */
export function classifyProvisioningFailure(_isolationMode, error) {
  const message = String(error?.message || error || 'worktree provisioning failed');
  const safetyRefusal = error?.kind === 'safety_refusal' || error?.code === 'POOL_WORKER_RUNTIME_SAFETY_REFUSAL';
  const programmingError = error instanceof TypeError;
  const reasonCode = safetyRefusal ? 'safety-refusal' : programmingError ? 'programming-error' : 'provisioning-error';
  const detail = safetyRefusal
    ? `safety-refusal: ${message}`
    : programmingError
      ? `programming-error: TypeError: ${message}`
      : message;
  return Object.freeze({
    action: 'retry-row',
    state: 'WORKTREE_PROVISIONING_RETRY',
    retryable: true,
    headline: 'Worktree provisioning failed — the row was released for an automatic isolated retry. No work ran; the project queue stays available.',
    detail,
    reasonCode,
  });
}

/**
 * Advance the per-project consecutive-provisioning-failure streak and decide
 * whether THIS failure crosses the escalation threshold. `required` isolation
 * has no shared-tree fallback, so a persistent provisioning failure would
 * otherwise repeat every queue tick with no ceiling. The escalation fires
 * exactly once (justEscalated true only on the crossing tick); callers suppress
 * the identical per-tick failure log once `escalated` latches, and reset the
 * streak on the next success.
 */
export function evaluateProvisioningFailureStreak(previous, { escalateAfter = 3 } = {}) {
  const count = Number(previous?.count || 0) + 1;
  const wasEscalated = Boolean(previous?.escalated);
  const justEscalated = !wasEscalated && count >= Math.max(1, Number(escalateAfter) || 1);
  return Object.freeze({ count, escalated: wasEscalated || justEscalated, justEscalated });
}

/**
 * Stable-cause detection for row-scoped provisioning retries. A provisioning
 * failure releases the row for one automatic retry. If the same stage and same
 * reason fail again, retrying is a loop rather than recovery, so the caller must
 * park that row for operator action. A changed stage or reason resets only the
 * consecutive streak; the full attempt history remains available for diagnosis.
 */
export function evaluateRowProvisioningFailureStreak(prior, {
  stage = 'run-provision',
  reason = '',
  signature = null,
  timestamp = new Date().toISOString(),
  stableAfter = 2,
  // Backward-compatible option for older callers/tests. Production uses the
  // explicit stableAfter contract above.
  max = null,
} = {}) {
  const normalizedStage = String(stage || 'run-provision');
  const normalizedReason = String(reason || 'worktree provisioning failed');
  const sig = String(signature ?? `${normalizedStage}:${normalizedReason}`);
  const priorSig = prior && typeof prior === 'object' ? String(prior.signature ?? '') : '';
  const priorCount = prior && typeof prior === 'object' ? Number(prior.count) || 0 : 0;
  const count = priorSig === sig ? priorCount + 1 : 1;
  const threshold = Math.max(2, Number(max ?? stableAfter) || 2);
  const stable = count >= threshold;
  const wasEscalatedForCause = priorSig === sig && Boolean(prior?.escalated);
  const attempts = [
    ...(Array.isArray(prior?.attempts) ? prior.attempts : []),
    Object.freeze({ stage: normalizedStage, reason: normalizedReason, timestamp: String(timestamp) }),
  ];
  return Object.freeze({
    signature: sig,
    stage: normalizedStage,
    reason: normalizedReason,
    count,
    stable,
    converged: stable,
    escalated: wasEscalatedForCause || stable,
    justEscalated: stable && !wasEscalatedForCause,
    attempts: Object.freeze(attempts),
  });
}

/**
 * Persist one provisioning attempt on the queue row using the same shape read
 * by the launch path and Needs You. Kept dependency-injected so regression tests
 * exercise the production metadata writer without starting an agent process.
 */
export function recordRowProvisioningFailureAttempt(db, row, {
  stage = 'run-provision',
  reason = 'worktree provisioning failed',
  timestamp = new Date().toISOString(),
  stableAfter = 2,
} = {}) {
  if (!db || !row?.id) return { stable: false, converged: false, count: 0, attempts: [] };
  const dbRow = db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(row.id);
  if (!dbRow) return { stable: false, converged: false, count: 0, attempts: [] };
  let metadata = {};
  if (dbRow.metadata) {
    try { metadata = JSON.parse(dbRow.metadata) || {}; } catch { metadata = {}; }
  }
  const prior = metadata.worktreeIsolationApprovalLoop && typeof metadata.worktreeIsolationApprovalLoop === 'object'
    ? metadata.worktreeIsolationApprovalLoop
    : {};
  const evaluated = evaluateRowProvisioningFailureStreak(prior, {
    stage: String(stage || 'run-provision').slice(0, 120),
    reason: String(reason || 'worktree provisioning failed').slice(0, 500),
    timestamp,
    stableAfter,
  });
  metadata.worktreeIsolationApprovalLoop = {
    signature: evaluated.signature,
    stage: evaluated.stage,
    reason: evaluated.reason,
    count: evaluated.count,
    stable: evaluated.stable,
    escalated: evaluated.escalated,
    lastAt: timestamp,
    attempts: evaluated.attempts,
  };
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), row.id);
  return evaluated;
}

/**
 * Retire the active provisioning-failure state once the row's worktree
 * provisioned successfully: the approval-loop streak, its stable-failure
 * operator message, a plain-worktree provisioning hold, and (#7849) a
 * dependency-pool fallback the plain worktree replaced. The fallback's history
 * stays in the pool-plain-worktree-fallback telemetry, not on the row. A real
 * pre-registration failure is never a fallback stamp and is left alone.
 */
export function clearRowProvisioningFailure(db, row) {
  if (!db || !row?.id) return { changed: false };
  const dbRow = db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(row.id);
  if (!dbRow?.metadata) return { changed: false };
  let meta = {};
  try { meta = JSON.parse(dbRow.metadata) || {}; } catch { return { changed: false }; }
  const resolvedPoolFallback = meta.launchPreparation?.fallback === true;
  if (meta.worktreeIsolationApprovalLoop == null && meta.operatorMessages?.['stable-provisioning-failure'] == null
      && !resolvedPoolFallback && meta.fallback_reason == null && meta.fallback_stage == null) {
    return { changed: false };
  }
  delete meta.worktreeIsolationApprovalLoop;
  if (meta.operatorMessages && typeof meta.operatorMessages === 'object') {
    delete meta.operatorMessages['stable-provisioning-failure'];
    if (Object.keys(meta.operatorMessages).length === 0) delete meta.operatorMessages;
  }
  if (resolvedPoolFallback
      || (meta.launchPreparation?.stage === 'plain-worktree-provisioning'
        && meta.launchPreparation?.operatorMessage?.actionRequired === true)) {
    delete meta.launchPreparation;
  }
  delete meta.fallback_reason;
  delete meta.fallback_stage;
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(meta), row.id);
  return { changed: true };
}

export function resolveRunProvisioningDecision({
  ownership = null,
  claimError = null,
  anomalousMissingOwnership = false,
} = {}) {
  return Object.freeze({
    isolationMode: 'required',
    shouldProvision: Boolean(ownership) || Boolean(claimError) || Boolean(anomalousMissingOwnership),
    discardStaleOwnership: false,
  });
}

export function buildCapacityPauseReason({ slug, capCount, maxWorktrees }) {
  return Object.freeze({
    type: 'worktree-capacity',
    state: 'WORKTREE_CAPACITY_EXHAUSTED',
    headline: `All ${maxWorktrees} run-worktree slots for ${slug} are consumed (${capCount} provisioning/running/finalizing/cleanup-pending). New isolated runs are paused until cleanup frees a slot.`,
    detail: 'Orbit will re-check the isolated run slots and resume this project automatically as soon as cleanup returns one.',
    capCount,
    maxWorktrees,
  });
}

export function isCapacityPauseReason(reason) {
  return Boolean(reason)
    && typeof reason === 'object'
    && !Array.isArray(reason)
    && (reason.type === 'worktree-capacity' || reason.state === 'WORKTREE_CAPACITY_EXHAUSTED');
}

export function maxRunWorktreesFor(projectEntry) {
  const worktree = projectEntry?.settings?.worktree || {};
  const dependencyMode = String(worktree.dependencyMode || 'none');
  if (dependencyMode === 'pool') {
    if (worktree.maxWorktrees != null) {
      throw new Error("worktree.maxWorktrees is only valid for dependencyMode 'link'; use worktree.canarySlots for pool mode");
    }
    return dependencyPoolSlotLimit(worktree);
  }
  if (dependencyMode === 'link') {
    if (worktree.canarySlots != null) {
      throw new Error("worktree.canarySlots is only valid for dependencyMode 'pool'; use worktree.maxWorktrees for link mode");
    }
    if (worktree.maxWorktrees == null) return DEFAULT_LINK_MAX_RUN_WORKTREES;
    const configured = Number(worktree.maxWorktrees);
    if (!Number.isInteger(configured) || configured < 1) {
      throw new Error('worktree.maxWorktrees must be a positive integer');
    }
    return configured;
  }
  if (worktree.canarySlots != null || worktree.maxWorktrees != null) {
    throw new Error('worktree run-worktree cap configuration requires dependencyMode pool or link');
  }
  return DEFAULT_MAX_RUN_WORKTREES;
}

// ── cleanup + sweeps ─────────────────────────────────────────────────────────

function worktreeRegistrationFromPorcelain(worktreePath, porcelain) {
  const requested = physicalPathKey(worktreePath);
  if (!requested) return { known: false, registered: false };
  for (const line of porcelain.split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue;
    const registered = physicalPathKey(line.slice('worktree '.length));
    // A registration we cannot identify cannot safely establish ownership.
    if (!registered) return { known: false, registered: false };
    if (registered === requested) return { known: true, registered: true };
  }
  return { known: true, registered: false };
}

export function worktreeIsRegistered(projectRoot, worktreePath, runGit) {
  const listed = runGit(projectRoot, ['worktree', 'list', '--porcelain'], { timeout: 30_000, retainFullOutput: true });
  if (!listed.ok) return { known: false, registered: false };
  return worktreeRegistrationFromPorcelain(worktreePath, listed.stdout);
}

export async function worktreeIsRegisteredAsync(projectRoot, worktreePath, runGit) {
  const listed = await runGit(projectRoot, ['worktree', 'list', '--porcelain'], { timeout: 30_000, retainFullOutput: true });
  if (!listed.ok) return { known: false, registered: false };
  return worktreeRegistrationFromPorcelain(worktreePath, listed.stdout);
}

/**
 * What is actually in a run worktree, right now — one observation, no verdict.
 *
 * #6817. Orbit used to tell operators "No work ran" after a launch failed at
 * process registration. For q11218 that sentence was false: the worktree held
 * 894 insertions across 14 modified files plus six new files the agent had
 * created, and slot reuse runs `git clean -ffd`, which preserves only TRACKED
 * work. Tracked and untracked are therefore counted separately — untracked is
 * the number that is unrecoverable once the slot is reused.
 *
 * An absent worktree returns dirtyPaths: null, not 0. Absent is not empty, and
 * an unreadable repository is not an empty one: both must stay distinguishable
 * from a tree that was looked at and found clean.
 */
export async function observeRunWorktreeContents({ worktreePath, runGit = defaultRunGitAsync } = {}) {
  const absent = { exists: false, readable: false, dirtyPaths: null, tracked: null, untracked: null, worktreePath: worktreePath || null };
  if (!worktreePath || !existsSync(worktreePath)) return Object.freeze(absent);
  const status = await runGit(worktreePath, ['status', '--porcelain', '--untracked-files=all'], {
    timeout: 15_000,
    retainFullOutput: true,
  });
  if (!status.ok) {
    return Object.freeze({
      ...absent,
      exists: true,
      error: String(status.stderr || status.stdout || 'git status failed'),
    });
  }
  const lines = String(status.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const untracked = lines.filter(line => line.startsWith('??')).length;
  return Object.freeze({
    exists: true,
    readable: true,
    worktreePath,
    tracked: lines.length - untracked,
    untracked,
    dirtyPaths: lines.length,
  });
}

/**
 * Persist one worktree observation on the queue row so the finalization
 * resolver — which is synchronous and must never touch the disk — can report
 * what was there. Best effort by design: failing to record an observation must
 * never fail a cleanup, and an absent observation makes the card say the tree
 * was not inspected, which is the honest fallback.
 */
export function recordRunWorktreeObservation(db, queueRowId, observation) {
  if (!db || !queueRowId || !observation) return null;
  try {
    const row = db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(Number(queueRowId));
    if (!row) return null;
    let metadata = {};
    try { metadata = row.metadata ? JSON.parse(row.metadata) || {} : {}; } catch { metadata = {}; }
    metadata.runWorktreeObservation = {
      worktreePath: observation.worktreePath ?? null,
      exists: observation.exists === true,
      readable: observation.readable === true,
      dirtyPaths: Number.isFinite(Number(observation.dirtyPaths)) ? Number(observation.dirtyPaths) : null,
      tracked: Number.isFinite(Number(observation.tracked)) ? Number(observation.tracked) : null,
      untracked: Number.isFinite(Number(observation.untracked)) ? Number(observation.untracked) : null,
      observedAt: new Date().toISOString(),
    };
    db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), Number(queueRowId));
    return metadata.runWorktreeObservation;
  } catch {
    return null;
  }
}

// A cleanup outcome is evidence, never an assertion that an attempted remove
// probably worked.  The path, Git's worktree registry, and the durable run ref
// are independent signals.  In particular, a vanished directory with a stale
// registry entry is inconsistent, not clean.
export async function observeRunWorktreeCleanup({ projectRoot, worktreePath, runBranch, runGit = defaultRunGitAsync } = {}) {
  let path;
  try {
    lstatSync(worktreePath);
    path = { known: true, exists: true };
  } catch (error) {
    path = error?.code === 'ENOENT'
      ? { known: true, exists: false }
      : { known: false, exists: false, error: error?.message || String(error) };
  }
  const registry = await worktreeIsRegisteredAsync(projectRoot, worktreePath, runGit);
  const ref = runBranch ? `refs/heads/${runBranch}` : null;
  let branch = { known: true, exists: false, ref };
  if (ref) {
    const result = await runGit(projectRoot, ['show-ref', '--verify', '--quiet', ref], { timeout: 10_000 });
    branch = result?.ok
      ? { known: true, exists: true, ref }
      : (Number(result?.status) === 1
        ? { known: true, exists: false, ref }
        : { known: false, exists: false, ref, error: String(result?.stderr || result?.error?.message || 'run branch could not be verified') });
  }
  const signals = { path, registry, branch };
  const disagreements = [];
  if (path.known && registry.known && path.exists !== registry.registered) {
    disagreements.push(path.exists ? 'path-exists-but-registry-missing' : 'path-absent-but-registry-remains');
  }
  const result = !path.known || !registry.known || !branch.known
    ? 'unknown'
    : (disagreements.length > 0
      ? 'inconsistent'
      : (!path.exists && !registry.registered && !branch.exists ? 'clean' : 'not_clean'));
  return Object.freeze({ result, signals: Object.freeze(signals), disagreements: Object.freeze(disagreements) });
}

export function recordRunWorktreeCleanupObservation(db, queueRowId, observation) {
  ensureRunLifecycleSchema(db);
  const serialized = boundedIsolationMetadata(observation || { result: 'unknown' });
  db.prepare(`UPDATE worktree_run_lifecycle SET cleanup_observation_json = ?, updated_at = ? WHERE queue_row_id = ?`)
    .run(serialized, new Date().toISOString(), Number(queueRowId));
  return observation;
}

function recoveryTokenPart(value) {
  return String(value || 'unknown').replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'unknown';
}

function zeroDelimitedPaths(value) {
  return String(value || '').split('\0').map(path => path.trim()).filter(Boolean);
}

function normalizedRecoveryPath(path) {
  return String(path || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function materialWorktreeStatusEntries(output, projectRelativePath = '') {
  return String(output || '').split('\0').filter(Boolean)
    .map(entry => (/^[ MADRCU?!]{2} /.test(entry)
      ? { code: entry.slice(0, 2), path: normalizedRecoveryPath(entry.slice(3)) }
      : { code: null, path: normalizedRecoveryPath(entry) }))
    .filter(({ path }) => {
      const localPath = projectRelativePath && path.startsWith(`${projectRelativePath}/`)
        ? path.slice(projectRelativePath.length + 1) : path;
      return path && localPath !== 'node_modules'
        && !localPath.startsWith('node_modules/')
        && !localPath.startsWith('.orbit/runs/')
        && localPath !== '.orbit/tmp' && !localPath.startsWith('.orbit/tmp/')
        && !isOrbitWorktreeScaffoldPath(localPath);
    });
}

export async function inspectMaterialWorktreePaths(worktreePath, runGit, projectRoot = null, { raw = false, projectRelativePath } = {}) {
  const status = await runGit(worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    timeout: 30_000,
    trimOutput: false,
    retainFullOutput: true,
  });
  if (!status.ok || status.stdoutTruncated) {
    return { ok: false, paths: [], reason: 'dirty-inventory-failed', error: status.stderr || status.stdout };
  }
  const entries = materialWorktreeStatusEntries(status.stdout,
    projectRelativePath ?? (projectRoot && existsSync(projectRoot) ? projectRepositoryBoundary(projectRoot)?.projectRelativePath : ''));
  return { ok: true, paths: raw ? [...new Set(entries.map(entry => entry.path))] : await withoutLineEndingOnlyChanges({ worktreePath, entries, runGit }) };
}

function terminalDirtyWorktreeDetail(slot, queueRowId, changedPaths) {
  const paths = [...new Set((changedPaths || []).map(normalizedRecoveryPath).filter(Boolean))].sort();
  const shown = paths.slice(0, 50);
  const remainder = paths.length - shown.length;
  return `BLOCKED: Dependency pool slot ${slot?.slot_id ?? 'unknown'} retained after terminal q${Number(queueRowId)} because ${paths.length} uncommitted agent path${paths.length === 1 ? '' : 's'} would be destroyed by reuse: ${shown.join(', ')}${remainder > 0 ? `, and ${remainder} more` : ''}.`;
}

export function blockTerminalDependencyPoolSlot({ db, slot, queueRowId, changedPaths, now = new Date() } = {}) {
  const paths = [...new Set((changedPaths || []).map(normalizedRecoveryPath).filter(Boolean))].sort();
  if (!db?.prepare || !slot || !Number.isSafeInteger(Number(queueRowId)) || paths.length === 0) {
    return { ok: false, blocked: false, reason: 'terminal-slot-dirty-block-incomplete', changedPaths: paths };
  }
  const updatedAt = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const detail = terminalDirtyWorktreeDetail(slot, queueRowId, paths);
  const changed = db.prepare(`UPDATE worktree_dependency_pool SET
      state = 'blocked', last_error = ?, lease_armed_at = NULL,
      lease_expires_at = NULL, lease_state = NULL, updated_at = ?
    WHERE slug = ? AND slot_id = ? AND owner_queue_row_id = ?
      AND owner_run_token IS ? AND state IN ('owned', 'cleanup-pending', 'blocked', 'unavailable')`)
    .run(detail, updatedAt, slot.slug, Number(slot.slot_id), Number(queueRowId), slot.owner_run_token ?? null);
  if (Number(changed.changes || 0) !== 1) {
    return { ok: false, blocked: false, reason: 'slot-fence-changed', changedPaths: paths, error: detail };
  }
  transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, {
    cleanupError: detail,
    force: true,
  });
  return { ok: true, blocked: true, reason: 'dirty-working-tree', changedPaths: paths, error: detail };
}

async function dirtyWorktreePaths(worktreePath, baselineCommit, runGit) {
  const status = await runGit(worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    timeout: 30_000,
    trimOutput: false,
    retainFullOutput: true,
  });
  if (!status.ok) throw gitError('dirty worktree inventory failed', status);
  if (!materialWorktreeStatusEntries(status.stdout).length) return [];
  const tracked = await runGit(worktreePath, ['diff', '--name-only', '-z', baselineCommit, '--'], {
    timeout: 30_000,
    trimOutput: false,
    retainFullOutput: true,
  });
  if (!tracked.ok) throw gitError('dirty worktree baseline diff failed', tracked);
  const untracked = await runGit(worktreePath, ['ls-files', '--others', '--exclude-standard', '-z'], {
    timeout: 30_000,
    trimOutput: false,
    retainFullOutput: true,
  });
  if (!untracked.ok) throw gitError('dirty worktree untracked inventory failed', untracked);
  const candidates = [...new Set([...zeroDelimitedPaths(tracked.stdout), ...zeroDelimitedPaths(untracked.stdout)])]
    .map(normalizedRecoveryPath)
    .filter(path => path && !path.startsWith('.orbit/runs/') && !isOrbitWorktreeScaffoldPath(path))
    .sort();
  if (!candidates.length) return [];
  const ignored = await runGit(worktreePath, ['check-ignore', '--no-index', '-z', '--stdin'], {
    timeout: 30_000,
    trimOutput: false,
    retainFullOutput: true,
    input: `${candidates.join('\0')}\0`,
  });
  // git check-ignore uses status 1 for the valid "none matched" result.
  if (!ignored.ok && ignored.status !== 1) throw gitError('dirty worktree ignore classification failed', ignored);
  const ignoredPaths = new Set(zeroDelimitedPaths(ignored.stdout).map(normalizedRecoveryPath));
  return candidates.filter(path => !ignoredPaths.has(path));
}

function sha256File(path) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

/**
 * Preserve every dirty isolated-run path before cleanup can reset or remove its
 * worktree. The recovery commit is written through a temporary index, so the
 * run's branch, index, and working copy remain untouched. A durable namespaced
 * ref plus a binary patch and manifest make restoration independent of the
 * worktree slot that produced the artifact.
 */
export async function preserveDirtyRunWorktree({
  db,
  projectRoot,
  queueRowId,
  ownership,
  runGit = defaultRunGitAsync,
} = {}) {
  const worktreePath = resolve(String(ownership?.worktreePath || ''));
  const baselineCommit = String(ownership?.baselineCommit || '').trim().toLowerCase();
  if (!ownership?.runToken || !ownership?.runBranch || !COMMIT_RE.test(baselineCommit) || !existsSync(worktreePath)) {
    return { ok: false, preserved: false, reason: 'recovery-identity-incomplete' };
  }
  let changedPaths;
  try {
    changedPaths = await dirtyWorktreePaths(worktreePath, baselineCommit, runGit);
  } catch (error) {
    return { ok: false, preserved: false, reason: 'dirty-inventory-failed', error: error?.message || String(error) };
  }
  if (changedPaths.length === 0) return { ok: true, preserved: false, clean: true, changedPaths: [] };

  const tokenPart = recoveryTokenPart(ownership.runToken);
  const recoveryDir = join(resolve(projectRoot), '.orbit', 'recovery', `q${Number(queueRowId)}-${tokenPart}`);
  const indexPath = join(recoveryDir, 'recovery.index');
  const patchPath = join(recoveryDir, 'recovery.patch');
  const manifestPath = join(recoveryDir, 'manifest.json');
  const pathspecPath = join(recoveryDir, 'recovery-paths.bin');
  const recoveryRef = `refs/orbit/recovery/q${Number(queueRowId)}/${tokenPart}`;
  const indexEnv = { GIT_INDEX_FILE: indexPath };
  try {
    mkdirSync(recoveryDir, { recursive: true });
    try { rmSync(indexPath, { force: true }); } catch { /* a fresh temporary index is required below */ }
    writeFileSync(pathspecPath, `${changedPaths.join('\0')}\0`, 'utf8');
    const readTree = await runGit(worktreePath, ['read-tree', baselineCommit], { env: indexEnv, timeout: 30_000 });
    if (!readTree.ok) return { ok: false, preserved: false, reason: 'recovery-index-init-failed', error: readTree.stderr || readTree.stdout };
    const staged = await runGit(worktreePath, [
      '-c', 'core.safecrlf=false', 'add', '-A',
      `--pathspec-from-file=${pathspecPath}`, '--pathspec-file-nul',
    ], { env: indexEnv, timeout: 120_000, discardStderr: true });
    if (!staged.ok) return { ok: false, preserved: false, reason: 'recovery-index-stage-failed', error: staged.stderr || staged.stdout };
    const tree = await runGit(worktreePath, ['write-tree'], { env: indexEnv, timeout: 30_000 });
    if (!tree.ok || !COMMIT_RE.test(tree.stdout)) return { ok: false, preserved: false, reason: 'recovery-tree-write-failed', error: tree.stderr || tree.stdout };
    const baselineTree = await runGit(worktreePath, ['rev-parse', `${baselineCommit}^{tree}`], { timeout: 30_000 });
    if (baselineTree.ok && baselineTree.stdout.toLowerCase() === tree.stdout.toLowerCase()) {
      return { ok: true, preserved: false, clean: true, changedPaths: [] };
    }
    const message = `Orbit recovery q${Number(queueRowId)} ${ownership.promptNumber ? `#${ownership.promptNumber} ` : ''}${ownership.runToken}`;
    const commit = await runGit(worktreePath, ['commit-tree', tree.stdout, '-p', baselineCommit, '-m', withRunTrailer(message, ownership.launchAttemptId)], {
      env: RECOVERY_COMMIT_IDENTITY,
      timeout: 30_000,
    });
    if (!commit.ok || !COMMIT_RE.test(commit.stdout)) return { ok: false, preserved: false, reason: 'recovery-commit-write-failed', error: commit.stderr || commit.stdout };
    const updateRef = await runGit(projectRoot, ['update-ref', recoveryRef, commit.stdout], { timeout: 30_000 });
    if (!updateRef.ok) return { ok: false, preserved: false, reason: 'recovery-ref-write-failed', error: updateRef.stderr || updateRef.stdout };
    const patch = await runGit(projectRoot, [
      '-c', 'core.safecrlf=false', 'diff', '--binary', '--full-index',
      `--output=${patchPath}`, baselineCommit, commit.stdout, '--',
    ], {
      timeout: 60_000,
      discardStderr: true,
    });
    const patchBytes = patch.ok && existsSync(patchPath) ? statSync(patchPath).size : 0;
    if (!patch.ok || patchBytes === 0) return { ok: false, preserved: false, reason: 'recovery-patch-write-failed', error: patch.stderr || patch.stdout };
    try { rmSync(indexPath, { force: true }); } catch { /* validation recreates it below */ }
    const validationTree = await runGit(worktreePath, ['read-tree', baselineCommit], { env: indexEnv, timeout: 30_000 });
    const validation = validationTree.ok
      ? await runGit(worktreePath, ['apply', '--cached', '--check', patchPath], { env: indexEnv, timeout: 60_000 })
      : validationTree;
    const refCheck = await runGit(projectRoot, ['rev-parse', '--verify', `${recoveryRef}^{commit}`], { timeout: 30_000 });
    if (!validation.ok || !refCheck.ok || refCheck.stdout.toLowerCase() !== commit.stdout.toLowerCase()) {
      return {
        ok: false,
        preserved: false,
        reason: 'recovery-artifact-validation-failed',
        error: validation.stderr || validation.stdout || refCheck.stderr || refCheck.stdout,
      };
    }
    const row = db?.prepare?.('SELECT * FROM prompts WHERE id = ?')?.get?.(Number(queueRowId)) || {};
    const manifest = {
      schemaVersion: 1,
      repository: resolve(projectRoot),
      queueRowId: Number(queueRowId),
      promptNumber: ownership.promptNumber || row.prompt_number || null,
      launchAttemptId: ownership.launchAttemptId || row.launch_attempt_id || null,
      runToken: ownership.runToken,
      worktreePath,
      runBranch: ownership.runBranch,
      canonicalRef: ownership.canonicalRef || null,
      baselineCommit,
      changedPaths,
      recoveryRef,
      recoveryCommit: commit.stdout.toLowerCase(),
      patchPath,
      patchBytes,
      patchSha256: await sha256File(patchPath),
      restore: {
        verify: `git rev-parse --verify ${recoveryRef}^{commit}`,
        patch: `git apply --index ${patchPath}`,
        branch: `git branch orbit-recovered-q${Number(queueRowId)} ${recoveryRef}`,
      },
    };
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return { ok: true, preserved: true, changedPaths, manifestPath, patchPath, recoveryRef, recoveryCommit: commit.stdout.toLowerCase(), manifest };
  } catch (error) {
    return { ok: false, preserved: false, reason: 'recovery-artifact-write-failed', error: error?.message || String(error) };
  } finally {
    try { rmSync(indexPath, { force: true }); } catch { /* temporary only */ }
    try { rmSync(pathspecPath, { force: true }); } catch { /* temporary only */ }
  }
}

function recordTerminalSlotRecovery({ db, slug, queueRowId, slotId, recovery, emitTelemetry = null }) {
  if (!recovery?.preserved) return;
  const detail = `Dependency pool slot ${slotId} preserved terminal q${queueRowId} at ${recovery.recoveryRef}; patch ${recovery.patchPath}; manifest ${recovery.manifestPath}.`;
  emitTelemetrySafely(emitTelemetry, recordIsolationTelemetry(db, {
    slug: slug || 'unknown', queueRowId, eventType: 'cleanup-success', severity: 'info', detail,
    metadata: { slotId, recoveryRef: recovery.recoveryRef, patchPath: recovery.patchPath,
      manifestPath: recovery.manifestPath, changedPaths: recovery.changedPaths },
  }));
}

const TERMINAL_POOL_OWNER_STATUSES = new Set([
  'completed', 'complete', 'partial', 'failed', 'failed_setup', 'launch_failed',
  'cancelled', 'superseded', 'evidence_incomplete', 'evidence_conflict',
  'complete_unknown', 'cleared_error', 'finalizing_blocked',
]);

export function isTerminalDependencyPoolOwner(db, queueRowId) {
  const row = db ? getById(Number(queueRowId), { db, decorateDispatch: false }) : null;
  return !row || TERMINAL_POOL_OWNER_STATUSES.has(String(row.status || '').trim().toLowerCase());
}

/**
 * Physical half of the terminal-slot release shared by finalization, the
 * invariant reconciler, and the operator route. Material files must have a
 * validated recovery ref, patch and manifest before reuse. The run branch is
 * never deleted here. Empty dirty-file preservation requires no ref; the
 * existing committed-tip preservation still protects unintegrated branches.
 */
export async function prepareTerminalDependencyPoolSlotRelease({
  db,
  projectRoot,
  queueRowId,
  ownership,
  worktreePath = ownership?.worktreePath,
  runGit = defaultRunGitAsync,
  slot = null,
  emitTelemetry = null,
} = {}) {
  if (!projectRoot || !ownership || Number(ownership.queueRowId) !== Number(queueRowId)
      || !ownership.slotId || !COMMIT_RE.test(String(ownership.baselineCommit || ''))) {
    return { ok: false, reason: 'terminal-slot-ownership-incomplete' };
  }
  // #8482 — a slot preserved after a crash stays exactly as its run left it
  // until the author or an explicit cleanup clears the hold.
  if (preservedAfterCrashHold(db, { queueRowId, slotId: ownership.slotId, slug: slot?.slug || ownership.slug })) {
    return { ok: false, reason: POOL_SLOT_PRESERVED_AFTER_CRASH, preserved: false };
  }
  // Historical-only dirt and broken HEADs use the common reset authority.
  // Readable unique work retains the existing operator patch/manifest contract.
  const head = await readablePoolSlotHeadAsync(worktreePath, runGit);
  const inventory = await inspectMaterialWorktreePaths(worktreePath, runGit, projectRoot, { raw: true });
  if (!inventory.ok) return { ...inventory, preserved: false };
  if (inventory.paths.length || !head.ok) {
    let parked;
    try {
      parked = await salvagePoolSlotBeforeReuseAsync({ db, projectRoot, worktreePath, runGit,
        slotId: ownership.slotId, queueRowId });
    } catch (error) {
      const blocked = slot ? blockTerminalDependencyPoolSlot({ db, slot, queueRowId, changedPaths: inventory.paths }) : null;
      return { ok: false, reason: 'dirty-working-tree', preservationReason: error.message,
        error: blocked?.error || error.message, changedPaths: inventory.paths };
    }
    if (!parked || !head.ok) {
      await resetPoolSlotSourceAsync({ db, projectRoot, worktreePath, runGit,
        baselineCommit: ownership.baselineCommit, slotId: ownership.slotId, queueRowId,
        slotOwner: poolSlotHolder(ownership) });
      return { ok: true, preserved: { ok: true, preserved: Boolean(parked),
        recoveryRef: parked?.ref, recoveryCommit: parked?.commit, changedPaths: parked?.changedFiles || [] } };
    }
  }
  let preserved = { ok: true, preserved: false, clean: true, changedPaths: [] };
  if (existsSync(worktreePath)) {
    const material = await inspectMaterialWorktreePaths(worktreePath, runGit,
      ownership.repositoryRoot ? projectPathInWorktree(ownership.repositoryRoot, ownership) : projectRoot);
    if (!material.ok) return { ...material, preserved: false };
    if (material.paths.length > 0) {
      const branchState = await runBranchIntegrationState({ projectRoot, ownership, db, queueRowId, runGit });
      if (branchState.holdsUnintegrated) return { ok: false, reason: 'unintegrated-run-branch', changedPaths: material.paths };
      preserved = await preserveDirtyRunWorktree({ db, projectRoot, queueRowId, ownership, runGit });
      if (!preserved.ok || !preserved.preserved) {
        const blocked = slot ? blockTerminalDependencyPoolSlot({ db, slot, queueRowId, changedPaths: material.paths }) : null;
        return { ...preserved, ok: false, reason: 'dirty-working-tree', preservationReason: preserved.reason || 'material-recovery-required',
          changedPaths: material.paths, error: blocked?.error || terminalDirtyWorktreeDetail({ slot_id: ownership.slotId }, queueRowId, material.paths) };
      }
      recordTerminalSlotRecovery({ db, slug: slot?.slug || ownership.slug, queueRowId,
        slotId: ownership.slotId, recovery: preserved, emitTelemetry });
    }
  } else {
    return { ok: false, preserved: false, reason: 'recovery-identity-incomplete' };
  }
  if (existsSync(worktreePath)) {
    // Committed work is separate from an empty dirty-file preservation. Keep
    // the existing protection for an unintegrated branch without overwriting
    // an earlier overlay that uses the run's recovery-ref namespace.
    if (!preserved.preserved) {
      const branchState = await runBranchIntegrationState({ projectRoot, ownership, db, queueRowId, runGit });
      if (branchState.holdsUnintegrated) {
        const runTip = String(branchState.runTip || '').trim().toLowerCase();
        if (!COMMIT_RE.test(runTip)) return { ok: false, reason: 'recovery-run-branch-unreadable' };
        const recoveryRef = `refs/orbit/recovery/q${Number(queueRowId)}/${recoveryTokenPart(ownership.runToken)}-committed`;
        const created = await runGit(projectRoot, ['update-ref', recoveryRef, runTip, ZERO_OID], { timeout: 30_000 });
        const verified = await runGit(projectRoot, ['rev-parse', '--verify', `${recoveryRef}^{commit}`], { timeout: 30_000 });
        if (!verified.ok || String(verified.stdout || '').trim().toLowerCase() !== runTip) {
          return { ok: false, reason: 'recovery-ref-write-failed', error: created.stderr || created.stdout };
        }
        preserved = { ok: true, preserved: true, committedRunBranch: true,
          recoveryRef, recoveryCommit: runTip, changedPaths: [] };
      }
    }
    const detached = await runGit(worktreePath, ['checkout', '--detach', '--force', ownership.baselineCommit], { timeout: 60_000 });
    if (!detached.ok) {
      return { ok: false, reason: 'terminal-slot-detach-failed', error: detached.stderr || detached.stdout };
    }
    const cleaned = await runGit(worktreePath, poolDependencyCleanArgs(projectRoot), { timeout: 60_000 });
    if (!cleaned.ok) return { ok: false, reason: 'terminal-slot-clean-failed', error: cleaned.stderr || cleaned.stdout };
    try { rmSync(join(worktreePath, POOL_OWNER_MARKER), { force: true }); } catch { /* DB fence remains authoritative */ }
  }
  return { ok: true, preserved };
}

/**
 * Database half of the shared terminal-slot release. Both ownership records
 * move to their reusable/cleaned states in one IMMEDIATE transaction, fenced
 * by the exact slot owner and lifecycle generation observed by the caller.
 */
export function commitTerminalDependencyPoolSlotRelease({
  db,
  slot,
  lifecycle,
  queueRowId = slot?.owner_queue_row_id ?? slot?.released_from_queue_row_id,
  now = new Date(),
  onStep = () => {},
  recovery = null,
} = {}) {
  if (!slot || !lifecycle) return { ok: false, reason: 'terminal-slot-ownership-incomplete' };
  const updatedAt = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  return immediateTransaction(db, () => {
    const slotChange = releaseDependencyPoolSlotToAvailable(db, {
      slug: slot.slug,
      slotId: slot.slot_id,
      ownerQueueRowId: slot.owner_queue_row_id ?? null,
      releasedFromQueueRowId: slot.released_from_queue_row_id ?? null,
      ownerRunToken: slot.owner_run_token ?? null,
      // #8368 — a failed preparation leaves the slot `unavailable` while the
      // terminal row still owns it; the same exact-owner fence releases it.
      states: ['owned', 'cleanup-pending', 'blocked', 'unavailable'],
      now: updatedAt,
    });
    if (slotChange !== 1) return { ok: false, reason: 'slot-fence-changed' };
    onStep('after-slot-release');
    const lifecycleChange = db.prepare(`UPDATE worktree_run_lifecycle SET
        state = ?, owner_pid = NULL, owner_process_started_at = NULL,
        cleanup_error = NULL, updated_at = ?, ownership_json = ?
      WHERE queue_row_id = ? AND state = ? AND ownership_json = ?
        AND owner_pid IS ? AND owner_process_started_at IS ?`)
      .run(RUN_LIFECYCLE_STATES.CLEANED, updatedAt,
        recovery?.preserved ? JSON.stringify({ ...JSON.parse(lifecycle.ownership_json), recovery }) : lifecycle.ownership_json,
        Number(queueRowId), lifecycle.state,
        lifecycle.ownership_json, lifecycle.owner_pid ?? null, lifecycle.owner_process_started_at ?? null);
    if (Number(lifecycleChange.changes || 0) !== 1) throw new Error('lifecycle fence changed before atomic terminal-slot release');
    onStep('after-lifecycle-clean');
    return { ok: true, slotId: Number(slot.slot_id), queueRowId: Number(queueRowId) };
  });
}

export async function releaseTerminalDependencyPoolSlot(options = {}) {
  const prepared = await prepareTerminalDependencyPoolSlotRelease(options);
  if (!prepared.ok) return { ...prepared, returned: false };
  const committed = commitTerminalDependencyPoolSlotRelease({ ...options, recovery: prepared.preserved });
  return committed.ok
    ? { ...committed, returned: true, recovery: prepared.preserved }
    : { ...committed, returned: false, recovery: prepared.preserved };
}

/**
 * Put meaningful dirty work from a failed isolated run onto that run's own
 * branch without touching its real index. This is durability only: callers
 * must preserve the process verdict and decide integration independently.
 */
export async function commitDirtyRunWorktreeForDurability({
  projectRoot,
  queueRowId,
  ownership,
  promptNumber = null,
  description = 'preserve failed-run work',
  runGit = defaultRunGitAsync,
} = {}) {
  const worktreePath = resolve(String(ownership?.worktreePath || ''));
  const runBranch = String(ownership?.runBranch || '').trim();
  if (!ownership?.runToken || !runBranch || !existsSync(worktreePath)) {
    return { ok: false, committed: false, reason: 'durability-identity-incomplete' };
  }
  const runRef = `refs/heads/${runBranch}`;
  const tip = await runGit(projectRoot, ['rev-parse', '--verify', `${runRef}^{commit}`], { timeout: 30_000 });
  const parentCommit = String(tip.stdout || '').trim().toLowerCase();
  if (!tip.ok || !COMMIT_RE.test(parentCommit)) {
    return { ok: false, committed: false, reason: 'durability-run-tip-unreadable', error: tip.stderr || tip.stdout };
  }
  let changedPaths;
  try {
    changedPaths = await dirtyWorktreePaths(worktreePath, parentCommit, runGit);
  } catch (error) {
    return { ok: false, committed: false, reason: 'durability-inventory-failed', error: error?.message || String(error) };
  }
  if (changedPaths.length === 0) return { ok: true, committed: false, clean: true, changedPaths: [] };
  changedPaths = changedPaths.filter(path => repositoryPathAllowed(path, ownership));
  if (changedPaths.length === 0) return { ok: true, committed: false, reason: 'outside-project-scope', changedPaths: [] };

  const tokenPart = recoveryTokenPart(ownership.runToken);
  const durabilityDir = join(resolve(projectRoot), '.orbit', 'durability', `q${Number(queueRowId)}-${tokenPart}`);
  const indexPath = join(durabilityDir, 'durability.index');
  const pathspecPath = join(durabilityDir, 'durability-paths.bin');
  mkdirSync(durabilityDir, { recursive: true });
  try { rmSync(indexPath, { force: true }); } catch { /* a fresh temporary index is required below */ }
  writeFileSync(pathspecPath, `${changedPaths.join('\0')}\0`, 'utf8');
  const indexEnv = { GIT_INDEX_FILE: indexPath };
  try {
    const readTree = await runGit(worktreePath, ['read-tree', parentCommit], { env: indexEnv, timeout: 30_000 });
    if (!readTree.ok) return { ok: false, committed: false, reason: 'durability-index-init-failed', error: readTree.stderr || readTree.stdout };
    const staged = await runGit(worktreePath, [
      '-c', 'core.safecrlf=false', 'add', '-A',
      `--pathspec-from-file=${pathspecPath}`, '--pathspec-file-nul',
    ], { env: indexEnv, timeout: 120_000, discardStderr: true });
    if (!staged.ok) return { ok: false, committed: false, reason: 'durability-index-stage-failed', error: staged.stderr || staged.stdout };
    const tree = await runGit(worktreePath, ['write-tree'], { env: indexEnv, timeout: 30_000 });
    if (!tree.ok || !COMMIT_RE.test(tree.stdout)) return { ok: false, committed: false, reason: 'durability-tree-write-failed', error: tree.stderr || tree.stdout };
    const parentTree = await runGit(worktreePath, ['rev-parse', `${parentCommit}^{tree}`], { timeout: 30_000 });
    if (parentTree.ok && parentTree.stdout.toLowerCase() === tree.stdout.toLowerCase()) {
      return { ok: true, committed: false, clean: true, changedPaths: [] };
    }
    const label = String(promptNumber || '').trim();
    const subject = label
      ? `[Orbit] Prompt #${label.replace(/^#/, '')} — ${description}`
      : `[Orbit] Queue q${Number(queueRowId)} — ${description}`;
    const commit = await runGit(worktreePath, ['commit-tree', tree.stdout, '-p', parentCommit, '-m', withRunTrailer(subject, ownership.launchAttemptId)], {
      env: RECOVERY_COMMIT_IDENTITY,
      timeout: 30_000,
    });
    if (!commit.ok || !COMMIT_RE.test(commit.stdout)) return { ok: false, committed: false, reason: 'durability-commit-write-failed', error: commit.stderr || commit.stdout };
    const updateRef = await runGit(projectRoot, ['update-ref', runRef, commit.stdout, parentCommit], { timeout: 30_000 });
    if (!updateRef.ok) return { ok: false, committed: false, reason: 'durability-run-ref-update-failed', error: updateRef.stderr || updateRef.stdout };
    return {
      ok: true,
      committed: true,
      commitHash: commit.stdout.toLowerCase(),
      parentCommit,
      runBranch,
      changedPaths,
    };
  } finally {
    try { rmSync(indexPath, { force: true }); } catch { /* temporary only */ }
    try { rmSync(pathspecPath, { force: true }); } catch { /* temporary only */ }
  }
}

async function preserveBeforeCleanup({ db, projectRoot, queueRowId, lifecycle, runGit, emitTelemetry }) {
  const agentMarkerPath = lifecycle?.ownership?.worktreePath
    ? join(lifecycle.ownership.worktreePath, lifecycle.ownership.slotId ? POOL_OWNER_MARKER : RUN_OWNER_MARKER)
    : null;
  let agentStarted = false;
  if (agentMarkerPath && existsSync(agentMarkerPath)) {
    try { agentStarted = JSON.parse(readFileSync(agentMarkerPath, 'utf8'))?.ownerRole === 'agent'; }
    catch { agentStarted = false; }
  }
  // Provisioning residue is Orbit's own partial checkout, not task work. The
  // process-registration seam changes the durable owner marker to `agent`
  // before any runner input can be accepted; absent that marker cleanup must
  // discard instead of manufacturing a recovery patch from checkout damage.
  if (!lifecycle?.ownership?.slotId && !agentStarted) {
    return { ok: true, preserved: false, clean: true, changedPaths: [],
      reason: 'agent-never-started-discard-provisioning-residue' };
  }
  // A runner may have made its only commit in a task-local repository after
  // Seatbelt denied writes to the linked worktree's common Git directory.
  // Preserve that repository outside the disposable pool slot before any
  // cleanup, regardless of whether its hash was captured by the report parser.
  const localRepo = lifecycle?.ownership?.worktreePath
    ? join(lifecycle.ownership.worktreePath, '.orbit', 'tmp', 'commit-repo') : null;
  if (localRepo && existsSync(join(localRepo, '.git'))) {
    const recoveryPath = join(resolve(projectRoot), '.orbit', 'recovery', `q${Number(queueRowId)}-commit-repo`);
    try {
      if (existsSync(recoveryPath)) throw new Error('a recovery copy already exists; inspect both copies before cleanup');
      mkdirSync(dirname(recoveryPath), { recursive: true });
      cpSync(localRepo, recoveryPath, { recursive: true, errorOnExist: true, force: false, dereference: false });
    } catch (error) {
      const detail = `RECOVERY_REQUIRED: task-local commit repository could not be preserved at ${recoveryPath}: ${error.message}`;
      transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, { cleanupError: detail, force: true });
      return { ok: false, cleanupPending: true, recoveryRequired: true, reason: 'task-local-repository-preservation-failed', error: detail };
    }
  }
  const recovery = await preserveDirtyRunWorktree({
    db,
    projectRoot,
    queueRowId,
    ownership: lifecycle?.ownership,
    runGit,
  });
  if (recovery.ok) return recovery;
  const detail = `RECOVERY_REQUIRED: Orbit retained the isolated worktree because durable recovery preservation failed (${recovery.reason}${recovery.error ? `: ${recovery.error}` : ''}).`;
  transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, { cleanupError: detail, force: true });
  emitTelemetrySafely(emitTelemetry, recordIsolationTelemetry(db, {
    slug: lifecycle?.slug || 'unknown',
    queueRowId,
    eventType: 'cleanup-failure',
    severity: 'error',
    detail,
    metadata: { recoveryState: 'RECOVERY_REQUIRED', preservationFailure: recovery },
  }));
  return { ...recovery, cleanupPending: true, recoveryRequired: true, error: detail };
}

export function bindRunOwnerProcess(db, queueRowId, pid, identity = processStartIdentity(pid)) {
  ensureRunLifecycleSchema(db);
  const lifecycle = getRunLifecycle(db, queueRowId);
  if (!lifecycle) throw new Error(`bindRunOwnerProcess: no lifecycle row for q${queueRowId}`);
  if (existsSync(lifecycle.ownership.worktreePath)) {
    const markerPath = join(lifecycle.ownership.worktreePath, lifecycle.ownership.slotId ? POOL_OWNER_MARKER : RUN_OWNER_MARKER);
    const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
    writeFileSync(markerPath, `${JSON.stringify({
      ...marker,
      ownerRole: 'agent',
      ownerPid: Number(pid),
      ownerProcessStartedAt: identity,
      agentStartedAt: new Date().toISOString(),
    }, null, 2)}\n`, 'utf8');
  }
  db.prepare('UPDATE worktree_run_lifecycle SET owner_pid = ?, owner_process_started_at = ?, updated_at = ? WHERE queue_row_id = ?')
    .run(Number(pid), identity, new Date().toISOString(), Number(queueRowId));
  if (lifecycle.ownership?.slotId) {
    db.prepare(`UPDATE worktree_dependency_pool SET owner_pid = ?, owner_process_started_at = ?, updated_at = ?
      WHERE slot_id = ? AND owner_queue_row_id = ? AND owner_run_token = ?`)
      .run(Number(pid), identity, new Date().toISOString(), lifecycle.ownership.slotId, Number(queueRowId), lifecycle.ownership.runToken);
  }
}

export async function bindRunOwnerProcessAsync(db, queueRowId, pid, identity = undefined) {
  const resolvedIdentity = identity === undefined ? await processStartIdentityAsync(pid) : identity;
  return bindRunOwnerProcess(db, queueRowId, pid, resolvedIdentity);
}

export function clearRunOwnerProcess(db, queueRowId) {
  ensureRunLifecycleSchema(db);
  const lifecycle = getRunLifecycle(db, queueRowId);
  if (!lifecycle) return false;
  db.prepare('UPDATE worktree_run_lifecycle SET owner_pid = NULL, owner_process_started_at = NULL, updated_at = ? WHERE queue_row_id = ?')
    .run(new Date().toISOString(), Number(queueRowId));
  if (lifecycle.ownership?.slotId) {
    db.prepare(`UPDATE worktree_dependency_pool SET owner_pid = NULL, owner_process_started_at = NULL, updated_at = ?
      WHERE slot_id = ? AND owner_queue_row_id = ? AND owner_run_token = ?`)
      .run(new Date().toISOString(), lifecycle.ownership.slotId, Number(queueRowId), lifecycle.ownership.runToken);
  }
  return true;
}

/**
 * Clear write-ahead server ownership only while the row is still eligible for
 * pre-claim recovery. The check and write share one immediate transaction so a
 * concurrent launch path cannot claim the row between them.
 */
export function clearRetryableRunOwnerProcess(db, queueRowId, {
  expectedOwnerPid = null,
  expectedOwnerProcessStartedAt = null,
  expectedRunToken = null,
} = {}) {
  ensureRunLifecycleSchema(db);
  return immediateTransaction(db, () => {
    const rowId = Number(queueRowId);
    const prompt = db.prepare('SELECT status FROM prompts WHERE id = ?').get(rowId);
    if (!['pending', 'queued', 'retrying'].includes(String(prompt?.status || '').toLowerCase())) {
      return { ok: false, cleared: false, reason: 'row-no-longer-retryable' };
    }
    if (hasTable(db, 'prompt_launch_attempts')) {
      const activeAttempt = db.prepare(`SELECT launch_attempt_id FROM prompt_launch_attempts
        WHERE queue_row_id = ? AND state IN ('claimed', 'settling') LIMIT 1`).get(rowId);
      if (activeAttempt) {
        return { ok: false, cleared: false, reason: 'active-launch-attempt', launchAttemptId: activeAttempt.launch_attempt_id };
      }
    }
    const lifecycle = getRunLifecycle(db, rowId);
    if (!lifecycle) return { ok: true, cleared: false, reason: 'no-lifecycle-row' };
    if (expectedOwnerPid != null && String(lifecycle.owner_pid || '') !== String(expectedOwnerPid || '')) {
      return { ok: false, cleared: false, reason: 'owner-pid-fence-mismatch' };
    }
    if (expectedOwnerProcessStartedAt != null
        && String(lifecycle.owner_process_started_at || '') !== String(expectedOwnerProcessStartedAt || '')) {
      return { ok: false, cleared: false, reason: 'owner-start-fence-mismatch' };
    }
    if (expectedRunToken != null
        && String(lifecycle.ownership?.runToken || '') !== String(expectedRunToken || '')) {
      return { ok: false, cleared: false, reason: 'owner-token-fence-mismatch' };
    }
    clearRunOwnerProcess(db, rowId);
    return { ok: true, cleared: true, reason: 'retryable-owner-cleared' };
  });
}

/**
 * Current config is authoritative at dispatch. If isolation was disabled after
 * a row was claimed, retire its stale lifecycle/reservation evidence and remove
 * only those runtime ownership keys from that row. Pool contents are not reset
 * or warmed here; a formerly owned slot is quarantined for a future enabled
 * pool warmup instead of being reused without validation.
 */
export function discardStaleRunOwnership(db, queueRowId, ownership = null) {
  ensureRunLifecycleSchema(db);
  return immediateTransaction(db, () => {
    const lifecycle = getRunLifecycle(db, queueRowId);
    const effectiveOwnership = ownership || lifecycle?.ownership || null;
    let reservationReleased = false;
    if (effectiveOwnership?.slotId) {
      const released = db.prepare(`UPDATE worktree_dependency_pool
        SET state = 'unavailable', owner_queue_row_id = NULL, owner_run_token = NULL,
            owner_pid = NULL, owner_process_started_at = NULL,
            last_error = 'stale ownership discarded because isolation is disabled',
            lease_armed_at = NULL, lease_expires_at = NULL, lease_state = NULL, updated_at = ?
        WHERE slot_id = ? AND owner_queue_row_id = ? AND owner_run_token = ?`)
        .run(new Date().toISOString(), effectiveOwnership.slotId, Number(queueRowId), effectiveOwnership.runToken);
      reservationReleased = Number(released.changes || 0) === 1;
    }
    if (lifecycle) transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANED, { force: true });

    let metadataCleared = false;
    const prompt = db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(Number(queueRowId));
    try {
      const metadata = prompt?.metadata ? JSON.parse(prompt.metadata) : {};
      if (metadata && typeof metadata === 'object' && (metadata.worktreeRunOwnership || metadata.worktreeRunIsolation)) {
        delete metadata.worktreeRunOwnership;
        delete metadata.worktreeRunIsolation;
        db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), Number(queueRowId));
        metadataCleared = true;
      }
    } catch {
      /* Preserve malformed metadata; dispatch still obeys current mode. */
    }
    return Object.freeze({
      lifecycleCleaned: Boolean(lifecycle),
      reservationReleased,
      metadataCleared,
      slotId: effectiveOwnership?.slotId || null,
    });
  });
}

/**
 * #6059 — operator abandonment of a blocked integration.
 *
 * This is the ONLY sanctioned way out of `finalizing_blocked` that does not
 * land the work, and it is deliberately git-free: no branch is deleted, no
 * worktree is reset, no ref is moved. The agent's commits on run/q<rowId> stay
 * the durable evidence, recoverable by hand forever.
 *
 * What DOES change:
 *   • the run lifecycle parks at `orphaned`. That parking is bookkeeping only:
 *     capacity was already released the moment the queue row went terminal,
 *     because occupancy is derived and never read from this column;
 *   • the dependency-pool slot stops being OWNED by this row. It is left
 *     `cleanup-pending` (not `available`): its working copy still holds the
 *     abandoned run, so it must be rebuilt before any other run may use it.
 *     Marking it available here would hand a dirty tree to the next prompt.
 */
export function abandonBlockedRunIntegration(db, queueRowId, {
  actor = 'dashboard-operator', note = null, conflictingPaths = [], promptNumber = null,
  emitTelemetry = () => {},
} = {}) {
  ensureRunLifecycleSchema(db);
  const lifecycle = getRunLifecycle(db, queueRowId);
  if (!lifecycle) return { ok: false, reason: 'no-lifecycle' };
  const ownership = lifecycle.ownership || null;
  const promptLabel = promptNumber ? `#${promptNumber}` : `q${queueRowId}`;
  const paths = (Array.isArray(conflictingPaths) ? conflictingPaths : []).map(String).filter(Boolean);
  const detail = `Integration of ${promptLabel} abandoned by ${actor}. Run branch ${ownership?.runBranch || `run/q${queueRowId}`} and its worktree are preserved untouched${paths.length ? `; unresolved conflicts: ${paths.join(', ')}` : ''}.${note ? ` Operator note: ${note}` : ''}`;
  const now = new Date().toISOString();
  let slotReleased = false;
  const result = immediateTransaction(db, () => {
    if (ownership?.slotId) {
      const released = db.prepare(`UPDATE worktree_dependency_pool
        SET released_from_queue_row_id = ?, owner_queue_row_id = NULL, owner_run_token = NULL, owner_pid = NULL,
            owner_process_started_at = NULL, state = 'cleanup-pending',
            last_error = ?, updated_at = ?
        WHERE slug = ? AND slot_id = ? AND owner_queue_row_id = ?`)
        .run(Number(queueRowId), boundedIsolationError(detail), now, lifecycle.slug, ownership.slotId, Number(queueRowId));
      slotReleased = Number(released.changes || 0) === 1;
      if (slotReleased) {
        setPoolSlotState(db, lifecycle.slug, ownership.slotId, 'cleanup-pending', {
          lastError: detail,
          clearOwner: true,
          releasedFromQueueRowId: queueRowId,
        });
      }
    }
    transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.ORPHANED, { cleanupError: detail, force: true });
    return Object.freeze({
      ok: true,
      queueRowId: Number(queueRowId),
      slug: lifecycle.slug,
      slotId: ownership?.slotId || null,
      slotReleased,
      runBranch: ownership?.runBranch || null,
      worktreePath: ownership?.worktreePath || null,
      abandonedAt: now,
      actor: String(actor),
      detail,
    });
  });
  emitTelemetrySafely(emitTelemetry, recordIsolationTelemetry(db, {
    slug: lifecycle.slug, queueRowId, eventType: 'stale-ownership-discarded', severity: 'warning',
    detail,
    metadata: {
      abandonedIntegration: true, actor: String(actor), slotId: ownership?.slotId || null,
      slotReleased, runBranch: ownership?.runBranch || null, conflictingPaths: paths,
      branchPreserved: true, worktreePreserved: true,
    },
  }));
  return result;
}

export async function repairDependencyPoolSlotAsync(options) {
  const release = beginRowCleanups([
    options?.slot?.owner_queue_row_id,
    options?.ownership?.queueRowId,
  ]);
  try {
    return await repairDependencyPoolSlotAsyncImpl(options);
  } finally {
    release();
  }
}

async function repairDependencyPoolSlotAsyncImpl({
  db, slot, projectRoot, baselineCommit, worktreeConfig, runGit = defaultRunGitAsync, execFileImpl = execFile,
  emitTelemetry, verifyNative = verifyWorktreeNativeRuntimeAsync, log = console.warn,
  ownership = null, signal = null,
  detectWorktreeProcesses = detectLiveProcessesRootedInWorktree,
}) {
  // Replaces fire-and-forget rebuild dispatch with an awaitable operation in
  // the existing provisioning flight registry. The DB generation/token remains
  // the cross-process authority. Different baselines serialize, never share
  // a result as evidence of compatibility.
  const key = `slot\0${physicalPathKey(slot.worktree_path)}\0${slot.slug}\0${slot.slot_id}`;
  const requiredSource = await dependencySourceFingerprintAtCommitAsync(projectRoot, baselineCommit, runGit);
  const active = dependencyPoolProvisioningByProject.get(key);
  if (active) {
    if (active.requiredSource === requiredSource) return active.promise;
    // Failure at another baseline is not evidence about this baseline. Wait
    // until that operation has stopped before attempting the required repair.
    await active.promise.catch(() => {});
    return repairDependencyPoolSlotAsyncImpl({
      db, slot, projectRoot, baselineCommit, worktreeConfig, runGit, execFileImpl,
      emitTelemetry, verifyNative, log, ownership, signal, detectWorktreeProcesses,
    });
  }
  const projectWorktreePath = projectPathInWorktree(slot.worktree_path,
    existsSync(projectRoot) ? projectRepositoryBoundary(projectRoot) : null);
  const detachCanonicalLink = (worktreePath) => {
    for (const name of LINKABLE_DEPENDENCY_DIRS) {
      const candidate = join(worktreePath, name);
      let info;
      try { info = lstatSync(candidate); } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
      if (!info.isSymbolicLink()) continue;
      const actual = realpathSync.native(candidate);
      const expected = realpathSync.native(join(projectRoot, name));
      if (!samePhysicalPath(actual, expected)) {
        throw new Error(`pool dependency link quarantine: ${candidate} targets ${actual}, expected ${expected}`);
      }
      try { unlinkSync(candidate); } catch (error) {
        if (process.platform !== 'win32') throw error;
        rmdirSync(candidate);
      }
    }
  };
  const rebuild = async () => {
    const currentSlot = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
      .get(slot.slug, slot.slot_id);
    const expectedOwner = ownership ? { queueRowId: ownership.queueRowId, runToken: ownership.runToken } : null;
    if (!currentSlot || currentSlot.owner_queue_row_id !== (expectedOwner?.queueRowId ?? null)
        || currentSlot.owner_run_token !== (expectedOwner?.runToken ?? null)) {
      throw new LaunchAttemptOwnershipError('worktree_preparation');
    }
    if (signal?.aborted) throw signal.reason || new LaunchAttemptOwnershipError('worktree_preparation');
    if (!ownership) {
      // #8362 — an idle slot whose folder is gone has nothing to repair in
      // place; its parking inventory can only fail. Record absent capacity and
      // leave the rebuild to on-demand provisioning. An owned slot keeps the
      // existing protective repair path below.
      const absent = await reclaimAbsentPoolSlotAsync({
        db, slug: slot.slug, slotId: slot.slot_id, projectRoot, runGit, log,
      });
      if (absent.reclaimed) return { ok: true, reclaimed: true, baselineCommit, dependencySourceFingerprint: requiredSource };
    }
    const processScan = await detectWorktreeProcesses({ worktreePath: slot.worktree_path, includeCommandLine: true });
    if (processScan?.processes?.length || processScan?.diagnostics?.length) {
      throw new LaunchAttemptOwnershipError('worktree_preparation');
    }
    const repair = claimPoolSlotRepair(db, {
      slug: slot.slug,
      slotId: slot.slot_id,
      expectedStates: ownership ? ['owned', 'rebuilding', 'unavailable'] : ['rebuilding', 'unavailable', 'available'],
      targetState: 'rebuilding',
      expectedOwner,
    });
    if (!repair.ok) {
      if (repair.coalesced) {
        recordIsolationTelemetry(db, {
          slug: slot.slug,
          queueRowId: slot.owner_queue_row_id,
          eventType: 'pool-repair-superseded',
          severity: 'info',
          detail: `Dependency pool slot ${slot.slot_id} rebuild coalesced with active repair generation ${repair.slot?.repair_generation || 'unknown'}.`,
          metadata: { slotId: slot.slot_id, activeRepairToken: repair.slot?.repair_token || null },
        });
      }
      // A worker outside this process owns the operation. Leave the launch in
      // the existing cancellation/retry lifecycle; this is not repair failure.
      throw new LaunchAttemptOwnershipError('worktree_preparation');
    }
    const repairFence = { repairGeneration: repair.generation, repairToken: repair.token, expectedOwner };
    const assertRepair = () => {
      const current = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
        .get(slot.slug, slot.slot_id);
      if (!poolSlotRepairOwned(db, { slug: slot.slug, slotId: slot.slot_id, generation: repair.generation, token: repair.token })
          || current.owner_queue_row_id !== (expectedOwner?.queueRowId ?? null)
          || current.owner_run_token !== (expectedOwner?.runToken ?? null)) {
        throw new LaunchAttemptOwnershipError('worktree_preparation');
      }
      if (signal?.aborted) throw signal.reason || new LaunchAttemptOwnershipError('worktree_preparation');
    };
    try {
      assertRepair();
      await resetPoolSlotSourceAsync({
        projectRoot, worktreePath: slot.worktree_path, baselineCommit, runGit,
        db, slotId: slot.slot_id, queueRowId: slot.owner_queue_row_id, log, repairFence, assertMutation: assertRepair,
        slotOwner: expectedOwner?.queueRowId != null ? poolSlotHolder(expectedOwner) : null,
      });
      assertRepair();
      const dependencyPath = join(projectWorktreePath, 'node_modules');
      // A pool slot must own a private tree (dependencyTreeFingerprint refuses a link).
      // fs.rmSync would leave a junction in place rather than replace it, so a slot that
      // drifted into being linked would rebuild into the canonical tree. Detach first so
      // the rebuild below always provisions a genuinely private directory.
      detachCanonicalLink(projectWorktreePath);
      // Off the server thread: this synchronous delete of ~687 packages held the
      // event loop 15-20 s (freeze captures 2026-10-01 19:13Z/21:17Z) and timed
      // out concurrent launches. The helper still deletes inside withoutAsar —
      // under Electron a `.asar` FILE reports as a DIRECTORY, and the walk died
      // with `ENOTDIR ... default_app.asar` (#5995) — but in its own process,
      // where process.noAsar cannot leak across this await.
      await removeRunOrPoolTreeAsync(
        dependencyPath,
        projectRoot,
        { recursive: true, force: true, maxRetries: 5, retryDelay: 100 },
        'dependency-pool-slot-rebuild',
      );
      assertRepair();
      if (existsSync(dependencyPath)) throw new Error('dependency directory remained locked after bounded retries');
      setPoolSlotState(db, slot.slug, slot.slot_id, 'preparing', {
        nativeVerification: null,
        lastError: null,
        expectedState: 'rebuilding',
        ...repairFence,
      });
      await runTypedCommandAsync(worktreeConfig?.provision, projectWorktreePath, execFileImpl, 'dependency pool rebuild');
      assertRepair();
      if (worktreeConfig?.prepare) await runTypedCommandAsync(worktreeConfig.prepare, projectWorktreePath, execFileImpl, 'dependency pool prepare');
      assertRepair();
      const fingerprint = await dependencyTreeFingerprintAsync(projectWorktreePath, { execFileImpl });
      if (!fingerprint) throw new Error('dependency pool rebuild produced no node_modules');
      setPoolSlotState(db, slot.slug, slot.slot_id, 'native_verifying', {
        dependencyFingerprint: fingerprint,
        dependencySourceFingerprint: requiredSource,
        expectedState: 'preparing',
        ...repairFence,
      });
      const nativeVerification = await verifyNative({
        worktreePath: projectWorktreePath,
        worktreeConfig,
        execFileImpl,
      });
      assertRepair();
      setPoolSlotState(db, slot.slug, slot.slot_id, 'native_verified', {
        dependencyFingerprint: fingerprint,
        nativeVerification,
        expectedState: 'native_verifying',
        ...repairFence,
      });
      setPoolSlotState(db, slot.slug, slot.slot_id, ownership ? 'owned' : 'available', {
        clearOwner: !ownership,
        lastError: null,
        expectedState: 'native_verified',
        releaseRepair: true,
        ...repairFence,
      });
      log(`[dependency-pool] ${slot.slug} slot ${slot.slot_id}: repair generation ${repair.generation} ready baseline=${baselineCommit} source=${requiredSource}`);
      return { ok: true, baselineCommit, dependencySourceFingerprint: requiredSource, repairGeneration: repair.generation };
    } catch (error) {
      if (!poolSlotRepairOwned(db, {
        slug: slot.slug,
        slotId: slot.slot_id,
        generation: repair.generation,
        token: repair.token,
      })) {
        recordIsolationTelemetry(db, {
          slug: slot.slug,
          queueRowId: slot.owner_queue_row_id,
          eventType: 'pool-repair-superseded',
          severity: 'info',
          detail: `Dependency pool slot ${slot.slot_id} rebuild generation ${repair.generation} was superseded; its failure was ignored.`,
          metadata: { slotId: slot.slot_id, repairGeneration: repair.generation },
        });
        throw new LaunchAttemptOwnershipError('worktree_preparation');
      }
      const current = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
        .get(String(slot.slug), Number(slot.slot_id));
      if (current.owner_queue_row_id !== (expectedOwner?.queueRowId ?? null)
          || current.owner_run_token !== (expectedOwner?.runToken ?? null)) {
        throw new LaunchAttemptOwnershipError('worktree_preparation');
      }
      if (isScanCapacityError(error)) {
        // Capacity says nothing about slot health. The next claim validates and
        // repairs dependencies through this same path under its owning fence.
        setPoolSlotState(db, slot.slug, slot.slot_id, ownership ? 'owned' : 'available', {
          lastError: null, expectedState: current.state, releaseRepair: true, ...repairFence,
        });
        throw error;
      }
      // The installer/delete has settled before catch runs. A changed owner
      // cannot be published by this generation, even when its token survived.
      setPoolSlotState(db, slot.slug, slot.slot_id, 'unavailable', {
        lastError: error?.message || error,
        expectedState: current?.state || null,
        releaseRepair: true,
        ...repairFence,
      });
      const telemetry = recordIsolationTelemetry(db, {
        slug: slot.slug, queueRowId: slot.owner_queue_row_id,
        eventType: 'cleanup-failure', severity: 'error',
        detail: `dependency pool slot ${slot.slot_id} rebuild failed: ${error?.message || error}`,
        metadata: { slotId: slot.slot_id, phase: 'rebuild' },
      });
      emitTelemetrySafely(emitTelemetry, telemetry);
      if (error instanceof LaunchAttemptOwnershipError || signal?.aborted) throw error;
      const failure = new Error(`dependency pool slot ${slot.slot_id} repair failed: ${error?.message || error}`, { cause: error });
      failure.code = 'POOL_REPAIR_FAILED';
      throw failure;
    }
  };
  const promise = Promise.resolve().then(rebuild).finally(() => {
    if (dependencyPoolProvisioningByProject.get(key)?.promise === promise) dependencyPoolProvisioningByProject.delete(key);
  });
  dependencyPoolProvisioningByProject.set(key, { requiredSource, promise });
  return promise;
}

function schedulePoolRebuildAsync(options) {
  const endCleanup = beginRowCleanup(options.slot?.owner_queue_row_id);
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    endCleanup();
  };
  try {
    options.schedule(() => {
      repairDependencyPoolSlotAsync(options).catch((error) => {
        try {
          emitTelemetrySafely(options.emitTelemetry, recordIsolationTelemetry(options.db, {
            slug: options.slot.slug,
            queueRowId: options.slot.owner_queue_row_id,
            eventType: 'cleanup-failure',
            severity: 'error',
            detail: `dependency pool slot ${options.slot.slot_id} rebuild promise failed: ${error?.message || error}`,
            metadata: { slotId: options.slot.slot_id, phase: 'rebuild-promise' },
          }));
        } catch { /* the scheduled background task is fully contained */ }
      }).finally(finish);
    });
  } catch (error) {
    finish();
    throw error;
  }
}

/**
 * #7144 §5 — return `unavailable` slots to service once their cause is cleared.
 *
 * `schedulePoolRebuildAsync` already accepts an `unavailable` slot, but only the
 * slot-RETURN paths ever call it. A slot pushed to `unavailable` by a
 * provisioning failure was never returned, so nothing ever offered it for
 * rebuild and it stayed dead. That is precisely how HereForIt pool slot 1 was
 * still unusable thirty hours after `npm ci` exit 4294963248 — the blocking Vite
 * process was the cause, but the permanent write-off was this missing edge.
 *
 * The caller supplies the plan (from `planUnavailableSlotRecovery`), which
 * excludes any slot that still has a live suspect under its worktree path. This
 * function performs no detection and no termination of its own; it only
 * schedules the existing, already-fenced rebuild.
 *
 * @param {object}   options
 * @param {Array}    options.eligible  `planUnavailableSlotRecovery().eligible`
 * @returns {{scheduled: Array, skipped: Array}}
 */
export function reserviceClearedUnavailablePoolSlots({
  db,
  eligible = [],
  projectRoot,
  baselineCommit,
  worktreeConfig,
  // Defaulted so the caller only has to supply project identity. The rebuild
  // itself is the existing, already-fenced path; nothing new runs here.
  runGit = defaultRunGitAsync,
  // Not `undefined`: the rebuild hands this straight to runTypedCommandAsync,
  // which calls it without a default of its own. An undefined value therefore
  // threw "execFileImpl is not a function" on the first provision step, the
  // slot was written back to `unavailable`, and the next sweep re-serviced it
  // into the same throw. An unavailable slot could never return to service.
  execFileImpl = execFile,
  schedule = (fn) => {
    const handle = setTimeout(fn, 0);
    if (typeof handle.unref === 'function') handle.unref();
    return handle;
  },
  emitTelemetry = null,
  verifyNative = verifyWorktreeNativeRuntimeAsync,
  log = () => {},
} = {}) {
  const scheduled = [];
  const skipped = [];
  for (const candidate of eligible) {
    const slot = db.prepare(
      'SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?',
    ).get(String(candidate.slug), Number(candidate.slotId));
    if (!slot) { skipped.push({ ...candidate, reason: 'slot-row-missing' }); continue; }
    // Re-read state under the same call rather than trusting the plan: a slot
    // can have been claimed between detection and here, and re-servicing a
    // live slot would rebuild a worktree an agent is using.
    if (slot.state !== 'unavailable') { skipped.push({ ...candidate, reason: `state-changed:${slot.state}` }); continue; }
    if (slot.owner_queue_row_id) { skipped.push({ ...candidate, reason: 'slot-owned' }); continue; }
    log(`[process-tree] re-servicing unavailable slot ${candidate.slug}#${candidate.slotId}: ${candidate.reason}`);
    schedulePoolRebuildAsync({
      db, slot, projectRoot, baselineCommit, worktreeConfig, runGit, execFileImpl,
      schedule, emitTelemetry, verifyNative,
    });
    scheduled.push(candidate);
  }
  return { scheduled, skipped };
}

function promptsHasColumn(db, name) {
  try { return db.prepare('PRAGMA table_info(prompts)').all().some(row => row.name === name); }
  catch { return false; }
}

/**
 * Does the run's own branch hold commits that were never integrated into the
 * canonical ref? Returns { holdsUnintegrated, runTip, runBranch, canonicalRef }.
 *
 * "Unintegrated" means the branch moved off its pinned baseline AND neither the
 * branch tip is reachable from the canonical ref (fast-forward integration) nor
 * is the row's recorded integrated hash reachable from it (patch-equivalent /
 * cherry-pick integration). In the healthy path the run branch is already deleted
 * by cleanupIntegratedRunBranch before the slot is returned, so this reports
 * false; it fires only when a slot is being reclaimed with the run's work still
 * stranded on its branch (Prompt #5960).
 */
async function runBranchIntegrationState({ projectRoot, ownership, db, queueRowId, runGit }) {
  const runBranch = String(ownership?.runBranch || '').trim();
  if (!runBranch) return { holdsUnintegrated: false };
  const branchRef = `refs/heads/${runBranch}`;
  const exists = await runGit(projectRoot, ['show-ref', '--verify', '--quiet', branchRef], { timeout: 10_000 });
  if (!exists.ok) return { holdsUnintegrated: false, runBranch }; // already deleted (normal integrated path)
  const tipProbe = await runGit(projectRoot, ['rev-parse', '--verify', `${branchRef}^{commit}`], { timeout: 10_000 });
  const runTip = String(tipProbe.stdout || '').trim().toLowerCase();
  const baseline = String(ownership.baselineCommit || '').trim().toLowerCase();
  if (!tipProbe.ok || !COMMIT_RE.test(runTip) || runTip === baseline) return { holdsUnintegrated: false, runBranch, runTip };
  const configuredCanonicalRef = ownership.canonicalRef || null;
  const { canonicalRefCandidates } = await import('./slot-ownership-reconciler.js');
  let canonicalRef = configuredCanonicalRef;
  let integrated = false;
  for (const ref of canonicalRefCandidates(configuredCanonicalRef)) {
    canonicalRef = ref;
    const canonTip = await runGit(projectRoot, ['rev-parse', '--verify', `${ref}^{commit}`], { timeout: 10_000 });
    if (canonTip.ok) {
      if ((await runGit(projectRoot, ['merge-base', '--is-ancestor', runTip, canonTip.stdout], { timeout: 15_000 })).ok) {
        integrated = true;
      } else if (promptsHasColumn(db, 'integrated_commit_hash')) {
        const row = getById(Number(queueRowId), { db, decorateDispatch: false });
        const integratedHash = String(row?.integrated_commit_hash || '').trim().toLowerCase();
        if (COMMIT_RE.test(integratedHash)
          && (await runGit(projectRoot, ['merge-base', '--is-ancestor', integratedHash, canonTip.stdout], { timeout: 15_000 })).ok) {
          integrated = true;
        }
      }
      // Tier 3 — ASK GIT, do not consult bookkeeping. Both tests above are
      // ancestry tests: tier 1 needs the tip itself on the canonical ref, tier 2
      // needs prompts.integrated_commit_hash to have been recorded. A recovery
      // performed by hand satisfies neither — the work lands under a NEW hash and
      // nothing writes that column — so the slot was pinned forever by a run whose
      // work was already shipped. Measured 2026-08-18: `merge-base --is-ancestor`
      // said run/q10757's tip was absent from master while `git cherry` reported
      // `-` for it, because it had landed as 9472e7893. Two Orbit slots were held
      // by that false negative, and every future cherry-pick recovery would poison
      // the slot it ran in.
      //
      // `git cherry <upstream> <head>` marks each commit `+` when no patch
      // equivalent exists upstream and `-` when one does. No `+` lines means every
      // commit on this branch is present by content, whatever its hash. Exit status
      // is 0 either way, so the verdict is in stdout, not in `ok`.
      if (!integrated) {
        const cherry = await runGit(projectRoot, ['cherry', canonicalRef, branchRef], {
          timeout: 20_000,
          retainFullOutput: true,
        });
        if (cherry.ok) {
          const outstanding = String(cherry.stdout || '')
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line.startsWith('+'));
          if (outstanding.length === 0) integrated = true;
        }
      }
    }
    if (integrated) break;
  }
  return { holdsUnintegrated: !integrated, runTip, runBranch, canonicalRef };
}

function recordUnintegratedRunBranchPreservation({ db, slot, queueRowId, branchState, emitTelemetry }) {
  const runCommit = String(branchState.runTip || '');
  const canonicalRef = branchState.canonicalRef || 'the canonical ref';
  const detail = `Run branch ${branchState.runBranch} preserves unintegrated commit ${runCommit.slice(0, 12)} outside dependency pool slot ${slot.slot_id}; the slot working tree can be reset and reused. Integrate or merge the branch into ${canonicalRef}.`;
  const alreadyRecorded = db.prepare(`SELECT 1 FROM worktree_isolation_telemetry
    WHERE queue_row_id = ? AND event_type = 'cleanup-branch-preserved' AND detail = ?
    ORDER BY id DESC LIMIT 1`).get(Number(queueRowId), detail);
  if (!alreadyRecorded) {
    emitTelemetrySafely(emitTelemetry, recordIsolationTelemetry(db, {
      slug: slot.slug, queueRowId, eventType: 'cleanup-branch-preserved', severity: 'info',
      detail,
      metadata: { slotId: slot.slot_id, runBranch: branchState.runBranch, runCommit, canonicalRef: branchState.canonicalRef || null, unintegratedRunBranch: true },
    }));
  }
}

function quarantinePostClaimRootedProcess({ db, lifecycle, slot, queueRowId, processScan, emitTelemetry }) {
  const rooted = Array.isArray(processScan?.processes) ? processScan.processes : [];
  const diagnostics = Array.isArray(processScan?.diagnostics) ? processScan.diagnostics : [];
  const processSummary = rooted.map(item => `pid ${item.pid}${item.command ? ` (${item.command})` : ''}`).join(', ');
  const diagnosticSummary = diagnostics.map(item => item.error || item.source || 'unknown scan error').join('; ');
  const detail = rooted.length
    ? `Dependency pool slot ${slot.slot_id} NOT returned: live process rooted in ${slot.worktree_path}: ${processSummary}.`
    : `Dependency pool slot ${slot.slot_id} NOT returned: Orbit could not prove the worktree process-free (${diagnosticSummary || 'process scan unavailable'}).`;
  setPoolSlotState(db, slot.slug, slot.slot_id, 'cleanup-pending', { lastError: detail });
  transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, { cleanupError: detail, force: true });
  const alreadyRecorded = db.prepare(`SELECT 1 FROM worktree_isolation_telemetry
    WHERE queue_row_id = ? AND event_type = 'cleanup-failure' AND detail = ?
    ORDER BY id DESC LIMIT 1`).get(Number(queueRowId), detail);
  if (!alreadyRecorded) {
    emitTelemetrySafely(emitTelemetry, recordIsolationTelemetry(db, {
      slug: lifecycle.slug, queueRowId, eventType: 'cleanup-failure', severity: 'error', detail,
      metadata: {
        slotId: slot.slot_id,
        rootedProcess: rooted.length > 0,
        processScanFailed: rooted.length === 0,
        processes: rooted,
        diagnostics,
      },
    }));
  }
  return { ok: false, retired: false, cleanupPending: true, quarantined: true, rootedProcesses: rooted, error: detail };
}

function isolationLogSafely(log, message) {
  try { log(message); } catch { /* logging never changes cleanup authority */ }
}

function singleLine(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

async function persistentServiceCleanupBlock({
  db,
  lifecycle,
  queueRowId,
  worktreePath,
  slot = null,
  detectPersistentServices = detectPersistentServicesRootedInWorktree,
  emitTelemetry = () => {},
  log = console.warn,
} = {}) {
  let scan;
  try {
    scan = await detectPersistentServices({ worktreePath });
  } catch (error) {
    isolationLogSafely(log, `[worktree-isolation] persistent-service-scan-failed manager=unknown source=detector error=${singleLine(error?.message || error)} run=q${queueRowId}`);
    return null;
  }
  for (const item of Array.isArray(scan?.diagnostics) ? scan.diagnostics : []) {
    isolationLogSafely(log, `[worktree-isolation] persistent-service-scan-failed manager=${singleLine(item.manager || 'unknown')} source=${singleLine(item.source || 'detector')} error=${singleLine(item.error)} run=q${queueRowId}`);
  }
  const services = Array.isArray(scan?.services) ? scan.services : [];
  if (!services.length) return null;

  const details = [];
  for (const service of services) {
    const name = singleLine(service.name || 'unknown');
    const cwd = String(service.cwd || service.matchedPath || worktreePath);
    const manager = singleLine(service.manager || 'unknown');
    const detail = `Persistent service "${name}" (${manager}) is rooted in worktree "${worktreePath}" with cwd "${cwd}". Orbit retained the worktree and did not stop, delete, or re-register the service.`;
    details.push(detail);
    isolationLogSafely(log, `[worktree-isolation] persistent-service-rooted-in-worktree service=${name} cwd=${singleLine(cwd)} run=q${queueRowId}`);
    const alreadyRecorded = db.prepare(`SELECT 1 FROM worktree_isolation_telemetry
      WHERE queue_row_id = ? AND event_type = 'persistent-service-rooted-in-worktree' AND detail = ?
      ORDER BY id DESC LIMIT 1`).get(Number(queueRowId), detail);
    if (!alreadyRecorded) {
      emitTelemetrySafely(emitTelemetry, recordIsolationTelemetry(db, {
        slug: lifecycle?.slug || 'unknown',
        queueRowId,
        eventType: 'persistent-service-rooted-in-worktree',
        severity: 'error',
        detail,
        metadata: {
          manager,
          service: name,
          cwd,
          execPath: service.execPath || null,
          matchedPath: service.matchedPath || null,
          sources: Array.isArray(service.sources) ? service.sources : [],
          worktreePath,
        },
      }));
    }
  }
  const cleanupError = details.join('\n');
  transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, { cleanupError, force: true });
  if (slot) {
    setPoolSlotState(db, slot.slug, slot.slot_id, 'cleanup-pending', { lastError: cleanupError });
  }
  return {
    ok: false,
    cleanupPending: true,
    persistentService: true,
    persistentServices: services,
    error: cleanupError,
  };
}

// A provisioner marker is not the agent record. Match its exact run before
// ignoring this server's own provisional PID; every foreign identity is probed.
async function verifyCleanupMarker({ db = null, ownership, verifyOwner }) {
  const path = join(ownership.worktreePath, ownership.slotId ? POOL_OWNER_MARKER : RUN_OWNER_MARKER);
  if (!existsSync(path)) return { ok: true, marker: null };
  try {
    if (lstatSync(path).isSymbolicLink()) return { ok: false, reason: 'owner marker is a link' };
    const marker = JSON.parse(readFileSync(path, 'utf8'));
    let priorOwner = null;
    if (Number(marker.queueRowId) !== Number(ownership.queueRowId) || marker.runToken !== ownership.runToken
        || Number(marker.slotId || 0) !== Number(ownership.slotId || 0)
        || (marker.launchAttemptId && marker.launchAttemptId !== ownership.launchAttemptId)) {
      // #8368 — a pool slot changes hands without its marker when the previous
      // holder's return never ran. A marker naming a provably finished earlier
      // holder (a terminal predecessor row, or an earlier settled attempt of
      // this same row) is stale, not "another attempt": it would otherwise keep
      // this slot owned by a dead row forever. The marker's own process is
      // still probed below; anything unproven keeps the slot.
      priorOwner = ownership.slotId ? priorPoolOwnerSettled(db, marker, {
        queueRowId: ownership.queueRowId, runToken: ownership.runToken,
        launchAttemptId: ownership.launchAttemptId || null, slotId: ownership.slotId,
      }) : null;
      // #8630 — a marker naming this row's own earlier attempt is the row's
      // own leftover, not another run's: the caller must not charge it to the
      // row's retry budget.
      if (!priorOwner) {
        return { ok: false, reason: 'owner marker belongs to another attempt',
          ownLeftover: Number(marker.queueRowId) === Number(ownership.queueRowId) };
      }
    }
    if (isCurrentProvisionerMarker(marker)) return { ok: true, marker, priorOwner };
    const identity = await resolveOwnerIdentity({ verifyOwner, pid: marker.ownerPid,
      expectedStartedAt: marker.ownerProcessStartedAt, expectedRegistrationToken: marker.runToken });
    return processIdentityRequiresPreservation(identity)
      ? { ok: false, reason: identity === PROCESS_IDENTITY_RESULTS.UNKNOWN
        ? 'recorded owner process identity cannot be verified' : 'recorded owner process is still running' }
      : { ok: true, marker, priorOwner };
  } catch { return { ok: false, reason: 'owner marker cannot be verified' }; }
}

function assertCleanupMarker(ownership, expected, { allowAbsentMarker = false } = {}) {
  const path = join(ownership.worktreePath, ownership.slotId ? POOL_OWNER_MARKER : RUN_OWNER_MARKER);
  if (!existsSync(path) && (!expected || allowAbsentMarker)) return;
  if (!existsSync(path) || lstatSync(path).isSymbolicLink()
      || JSON.stringify(JSON.parse(readFileSync(path, 'utf8'))) !== JSON.stringify(expected)) {
    throw new LaunchAttemptOwnershipError('cleanup_owner_marker');
  }
}

async function returnDependencyPoolSlotImpl({
  db, projectRoot, queueRowId, baselineCommit, worktreeConfig,
  verifyOwner = verifyProcessIdentity, ownerIsLive = null, runGit = defaultRunGitAsync, execFileImpl = execFile,
  preservationRunGit = null,
  schedule = (fn) => { const handle = setTimeout(fn, 0); if (typeof handle.unref === 'function') handle.unref(); },
  emitTelemetry = () => {}, verifyNative = verifyWorktreeNativeRuntimeAsync,
  detectPersistentServices = detectPersistentServicesRootedInWorktree, log = console.warn,
} = {}) {
  const lifecycle = getRunLifecycle(db, queueRowId);
  const ownership = lifecycle?.ownership;
  if (!ownership?.slotId) return { ok: false, returned: false, reason: 'not-pooled' };
  if (ownership.repositoryRoot) projectRoot = projectPathInWorktree(ownership.repositoryRoot, ownership);
  const slot = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
    .get(lifecycle.slug, ownership.slotId);
  const ownsSlot = slot?.owner_queue_row_id === Number(queueRowId)
    && slot?.owner_run_token === ownership.runToken;
  if (ownsSlot && slot.repair_token) {
    return { ok: false, returned: false, cleanupPending: true, reason: 'pool-repair-active' };
  }
  if (!ownsSlot) {
    const recordedSlotPath = physicalPathKey(slot?.worktree_path);
    const ownedSlotPath = physicalPathKey(ownership.worktreePath);
    const sameSlot = recordedSlotPath !== null && recordedSlotPath === ownedSlotPath;
    if (lifecycle.state === RUN_LIFECYCLE_STATES.CLEANED && sameSlot) {
      return {
        ok: true,
        returned: false,
        alreadyReturned: true,
        slotId: slot.slot_id,
        currentOwnerQueueRowId: slot.owner_queue_row_id ?? null,
      };
    }
    return { ok: false, returned: false, reason: 'slot-ownership-mismatch' };
  }
  // Lifecycle ownership follows the actual runner. The pool slot begins life
  // with the Orbit provisioning process and may retain that PID after the
  // runner has exited; treating the duplicated slot PID as authoritative turns
  // a terminal run into permanent capacity exhaustion.
  // #8368 — a lifecycle with NO recorded owner process (never registered, or
  // cleared at settlement) past the null-owner grace has no process to keep
  // alive: the same rule unregistered retirement already applies. Probing a
  // null PID only ever answers UNKNOWN, which kept every such terminal slot
  // `cleanup-pending`/`unavailable` forever under the post-ready sweep.
  const lifecycleOwnerIdentity = typeof ownerIsLive !== 'function' && typeof ownerIsLive !== 'boolean'
      && nullLifecycleOwnerIsDead(lifecycle) && isTerminalDependencyPoolOwner(db, queueRowId)
    ? PROCESS_IDENTITY_RESULTS.DEAD
    : await resolveOwnerIdentity({
      verifyOwner,
      ownerIsLive,
      pid: lifecycle.owner_pid,
      expectedStartedAt: lifecycle.owner_process_started_at,
      expectedRegistrationToken: lifecycle.ownership.runToken,
    });
  if (processIdentityRequiresPreservation(lifecycleOwnerIdentity)) {
    transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, { cleanupError: 'dependency pool owner process is still live', force: true });
    const telemetry = recordIsolationTelemetry(db, {
      slug: slot.slug, queueRowId, eventType: 'cleanup-failure',
      detail: 'Dependency pool cleanup deferred because the owner process is still live.',
      metadata: { slotId: slot.slot_id, liveOwner: true },
    });
    emitTelemetrySafely(emitTelemetry, telemetry);
    return {
      ok: false, returned: false, cleanupPending: true, liveOwner: true,
      slotId: slot.slot_id,
      // Callers log `error || reason || 'cleanup pending'`. Without one of these
      // this branch is indistinguishable from four other blockers in the log.
      reason: 'live-owner',
      error: `dependency pool owner process (pid ${lifecycle.owner_pid ?? 'unknown'}) still reads live`,
    };
  }
  const markerCheck = await verifyCleanupMarker({ db, ownership, verifyOwner, ownerIsLive });
  if (!markerCheck.ok) return { ok: false, returned: false, cleanupPending: true,
    error: `Keeping slot ${slot.slot_id}'s worktree and files: ${markerCheck.reason}.` };
  if (slot.owner_pid && slot.owner_pid !== lifecycle.owner_pid
      && !(isCurrentProvisionerMarker(markerCheck.marker) && Number(slot.owner_pid) === Number(markerCheck.marker.ownerPid))) {
    const identity = await resolveOwnerIdentity({ verifyOwner, pid: slot.owner_pid,
      expectedStartedAt: slot.owner_process_started_at, expectedRegistrationToken: slot.owner_run_token });
    if (processIdentityRequiresPreservation(identity)) return { ok: false, returned: false, cleanupPending: true,
      error: `Keeping slot ${slot.slot_id}'s worktree and files: its recorded process is still running or cannot be verified.` };
  }
  const assertMutation = (options) => {
    assertCleanupMarker(ownership, markerCheck.marker, options);
    const current = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?').get(slot.slug, slot.slot_id);
    const currentLifecycle = getRunLifecycle(db, queueRowId);
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(queueRowId));
    if (!current || current.owner_queue_row_id !== slot.owner_queue_row_id || current.owner_run_token !== slot.owner_run_token
        || current.owner_pid !== slot.owner_pid || current.owner_process_started_at !== slot.owner_process_started_at
        || current.repair_token || !sameRunOwnership(currentLifecycle?.ownership, ownership)
        || currentLifecycle.owner_pid !== lifecycle.owner_pid
        || (row?.launch_attempt_id && row.launch_attempt_id !== ownership.launchAttemptId)) {
      throw new LaunchAttemptOwnershipError('slot_return');
    }
  };
  assertMutation();
  const head = await readablePoolSlotHeadAsync(slot.worktree_path, runGit);
  const material = await inspectMaterialWorktreePaths(slot.worktree_path, runGit, projectRoot);
  if (!material.ok) {
    setPoolSlotState(db, slot.slug, slot.slot_id, 'cleanup-pending', { lastError: material.error || material.reason });
    transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, {
      cleanupError: String(material.error || material.reason),
      force: true,
    });
    return { ...material, returned: false, cleanupPending: true, slotId: slot.slot_id };
  }
  const snapshotGit = preservationRunGit || runGit;
  const persistentServiceBlock = await persistentServiceCleanupBlock({
    db, lifecycle, queueRowId, worktreePath: slot.worktree_path, slot,
    detectPersistentServices, emitTelemetry, log,
  });
  if (persistentServiceBlock) return { ...persistentServiceBlock, returned: false, slotId: slot.slot_id };
  if (material.paths.length && (!isTerminalDependencyPoolOwner(db, queueRowId)
      || (await runBranchIntegrationState({ projectRoot, ownership, db, queueRowId, runGit })).holdsUnintegrated)) {
    const blocked = blockTerminalDependencyPoolSlot({ db, slot, queueRowId, changedPaths: material.paths });
    return { ...blocked, ok: false, returned: false, cleanupPending: true, slotId: slot.slot_id };
  }
  let recovery;
  let parked;
  try {
    parked = await salvagePoolSlotBeforeReuseAsync({ db, projectRoot, worktreePath: slot.worktree_path,
      slotId: slot.slot_id, queueRowId, runGit: snapshotGit, log });
  } catch (error) {
    const blocked = blockTerminalDependencyPoolSlot({ db, slot, queueRowId, changedPaths: material.paths });
    return { ...blocked, ok: false, returned: false, cleanupPending: true, error: error.message };
  }
  if (!parked || !head.ok) {
    recovery = { ok: true, preserved: Boolean(parked), recoveryRef: parked?.ref,
      recoveryCommit: parked?.commit, changedPaths: parked?.changedFiles || [] };
  } else {
    recovery = await preserveBeforeCleanup({ db, projectRoot, queueRowId, lifecycle, runGit: snapshotGit, emitTelemetry });
    if (!recovery.ok || (material.paths.length && !recovery.preserved)) {
      const blocked = blockTerminalDependencyPoolSlot({ db, slot, queueRowId, changedPaths: material.paths });
      return { ...recovery, ...blocked, ok: false, returned: false, cleanupPending: true,
        preservationReason: recovery.reason || 'material-recovery-required', slotId: slot.slot_id };
    }
  }
  recordTerminalSlotRecovery({ db, slug: slot.slug, queueRowId, slotId: slot.slot_id, recovery, emitTelemetry });
  // The process-exit owner must return its reusable working tree even when
  // integration is blocked. The run branch remains a durable ref and the
  // preservation pass above captures dirty work before this working copy is
  // detached and reset; keeping the slot owned adds no durability.
  const branchState = await runBranchIntegrationState({ projectRoot, ownership, db, queueRowId, runGit });
  if (branchState.holdsUnintegrated) {
    recordUnintegratedRunBranchPreservation({ db, slot, queueRowId, branchState, emitTelemetry });
  }
  const markerPath = join(slot.worktree_path, POOL_OWNER_MARKER);
  let marker = null;
  try { marker = JSON.parse(readFileSync(markerPath, 'utf8')); } catch { /* unhealthy below */ }
  let fingerprint = null;
  try { fingerprint = await dependencyTreeFingerprintAsync(projectPathInWorktree(slot.worktree_path, existsSync(projectRoot) ? projectRepositoryBoundary(projectRoot) : null), { execFileImpl }); } catch { /* unhealthy: rebuild below */ }
  // #8368 — a stale marker of a proven-finished earlier holder (checked above
  // and fenced since) is as trustworthy as this run's own: health is then the
  // dependency fingerprint alone, so the slot returns available instead of
  // waiting on a rebuild it does not need.
  const markerIsVerified = markerCheck.priorOwner
    ? JSON.stringify(marker) === JSON.stringify(markerCheck.marker)
    : marker?.queueRowId === Number(queueRowId) && marker?.runToken === ownership.runToken;
  const healthy = markerIsVerified
    && fingerprint && fingerprint === slot.dependency_fingerprint;
  // #6817 — the LAST moment this is still true. The next two calls salvage
  // tracked work and then `git clean -ffd` the tree, after which nothing can
  // say what the run left behind. Record the observation before destroying its
  // subject, so a launch-failure card can report what was in the worktree
  // instead of asserting that nothing was.
  recordRunWorktreeObservation(db, queueRowId, await observeRunWorktreeContents({
    worktreePath: slot.worktree_path, runGit,
  }));
  try {
    await resetPoolSlotSourceAsync({
      projectRoot, worktreePath: slot.worktree_path, baselineCommit, runGit,
      db, slotId: slot.slot_id, queueRowId, log, assertMutation,
      slotOwner: poolSlotHolder(ownership),
    });
  } catch (error) {
    try { assertMutation({ allowAbsentMarker: true }); }
    catch { return { ok: false, returned: false, reason: 'ownership-superseded' }; }
    setPoolSlotState(db, slot.slug, slot.slot_id, 'cleanup-pending', { lastError: error?.message || error });
    transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, { cleanupError: String(error?.message || error), force: true });
    const telemetry = recordIsolationTelemetry(db, {
      slug: slot.slug, queueRowId, eventType: 'cleanup-failure', severity: 'error',
      detail: String(error?.message || error), metadata: { slotId: slot.slot_id, phase: 'slot-reset' },
    });
    emitTelemetrySafely(emitTelemetry, telemetry);
    return { ok: false, returned: false, cleanupPending: true, error: String(error?.message || error) };
  }
  assertMutation({ allowAbsentMarker: true });
  rmSync(markerPath, { force: true });
  if (healthy) {
    releaseDependencyPoolSlotToAvailable(db, { slug: slot.slug, slotId: slot.slot_id });
    transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANED, { force: true, recovery });
    emitTelemetrySafely(emitTelemetry, recordIsolationTelemetry(db, {
      slug: slot.slug, queueRowId, eventType: 'cleanup-success', severity: 'info',
      detail: `Dependency pool slot ${slot.slot_id} returned healthy.`,
      metadata: { slotId: slot.slot_id, dependencyHealthy: true },
    }));
    return { ok: true, returned: true, slotId: slot.slot_id, rebuilt: false, recovery };
  }
  setPoolSlotState(db, slot.slug, slot.slot_id, 'rebuilding', {
    lastError: 'dependency-dirty or unhealthy on return',
    clearOwner: true,
  });
  transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANED, { force: true, recovery });
  emitTelemetrySafely(emitTelemetry, recordIsolationTelemetry(db, {
    slug: slot.slug, queueRowId, eventType: 'cleanup-success', severity: 'info',
    detail: `Dependency pool slot ${slot.slot_id} quarantined for rebuild before reuse.`,
    metadata: { slotId: slot.slot_id, dependencyHealthy: false, rebuildScheduled: true },
  }));
  schedulePoolRebuildAsync({
    db, slot, projectRoot, baselineCommit, worktreeConfig, runGit, execFileImpl,
    schedule, emitTelemetry, verifyNative,
  });
  return { ok: true, returned: true, slotId: slot.slot_id, rebuilt: false, rebuildScheduled: true, recovery };
}

export async function returnDependencyPoolSlot(options = {}) {
  const queueRowId = Number(options.queueRowId);
  const endCleanup = beginRowCleanup(queueRowId);
  observeJobLifecycleEvent({
    queueRowId, eventType: 'cleanup_attempt',
    idempotencyKey: `slot-cleanup-attempt:${queueRowId}`,
    sourceSubsystem: 'worktree-isolation.slot-return', reason: 'slot-return',
  });
  try {
    const result = await returnDependencyPoolSlotImpl(options);
    observeJobLifecycleEvent({
      queueRowId, eventType: result?.returned || result?.alreadyReturned ? 'slot_released' : 'cleanup_result',
      idempotencyKey: jobLifecycleIdempotencyKey('slot-return-result', queueRowId, result?.slotId, result?.returned || result?.alreadyReturned ? 'released' : result?.reason),
      sourceSubsystem: 'worktree-isolation.slot-return', slotId: result?.slotId,
      cleanupResult: result?.ok ? 'clean' : result?.cleanupPending ? 'pending' : 'failed',
      reason: result?.reason || (result?.error ? 'cleanup-error' : null),
    });
    // Reuse the existing release event instead of sweeping every pool hourly.
    // Reclamation is best effort after release, with fresh eligibility and CAS.
    if (result?.returned && !result.rebuildScheduled) {
      try {
        const lifecycle = getRunLifecycle(options.db, queueRowId);
        const slot = options.db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
          .get(lifecycle.slug, result.slotId);
        const { reclaimWorkingCopies } = await import('./working-copy-space.js');
        const projectRoot = lifecycle.ownership?.repositoryRoot
          ? projectPathInWorktree(lifecycle.ownership.repositoryRoot, lifecycle.ownership) : options.projectRoot;
        const reclaimed = await reclaimWorkingCopies({ db: options.db, slug: lifecycle.slug, projectRoot,
          paths: [slot.worktree_path], configuredBranch: lifecycle.ownership?.canonicalRef,
          runGit: options.runGit || defaultRunGitAsync,
          ...(options.detectWorktreeProcesses ? { detectProcesses: options.detectWorktreeProcesses } : {}),
        });
        isolationLogSafely(options.log || console.warn,
          `[dependency-pool] release reclaim project=${lifecycle.slug} slot=${slot.slot_id} removed=${reclaimed.removed} kept=${reclaimed.kept}`);
      } catch (error) {
        isolationLogSafely(options.log || console.warn, `[dependency-pool] release reclaim kept slot=${result.slotId}: ${singleLine(error?.message || error)}`);
      }
    }
    return result;
  } catch (error) {
    observeJobLifecycleEvent({
      queueRowId, eventType: 'cleanup_result', idempotencyKey: jobLifecycleIdempotencyKey('slot-return-error', queueRowId, error?.code, error?.message),
      sourceSubsystem: 'worktree-isolation.slot-return', cleanupResult: 'failed', reason: error?.code || 'cleanup-error',
    });
    throw error;
  } finally {
    endCleanup();
  }
}

/**
 * Remove one run worktree with bounded backoff. The run BRANCH is always
 * preserved in Phase 1 — commits on run/q<rowId> are the only copy of the
 * agent's work until Phase 2 integration proves containment. Windows lock →
 * cleanup-pending with the error recorded; the sweep retries later.
 */
async function cleanupRunWorktreeImpl({
  db, projectRoot, queueRowId, terminalState = RUN_LIFECYCLE_STATES.CLEANED,
  attempts = 5, initialBackoffMs = 50, runGit = defaultRunGitAsync,
  preservationRunGit = null,
  verifyOwner = verifyProcessIdentity, ownerIsLive = null, worktreeConfig = null, execFileImpl = execFile, schedule = undefined,
  emitTelemetry = () => {}, detectPersistentServices = detectPersistentServicesRootedInWorktree, log = console.warn,
  now = Date.now(),
} = {}) {
  const lifecycle = getRunLifecycle(db, queueRowId);
  if (!lifecycle?.ownership?.worktreePath) return { ok: true, removed: false, reason: 'no-lifecycle-row' };
  if (lifecycle.state === RUN_LIFECYCLE_STATES.CLEANED) return { ok: true, removed: false, reason: 'already-cleaned' };
  if (preservedAfterCrashHold(db, { queueRowId, slotId: lifecycle.ownership.slotId, slug: lifecycle.slug, lifecycle })) {
    return { ok: false, removed: false, cleanupPending: true, recoveryRequired: true,
      reason: POOL_SLOT_PRESERVED_AFTER_CRASH, error: lifecycle.cleanup_error || 'worktree preserved after a crash' };
  }
  if (lifecycle.ownership.slotId) {
    return await returnDependencyPoolSlot({
      db, projectRoot, queueRowId, baselineCommit: lifecycle.ownership.baselineCommit,
      worktreeConfig, verifyOwner, ownerIsLive, runGit, execFileImpl, ...(schedule ? { schedule } : {}),
      emitTelemetry, preservationRunGit, detectPersistentServices, log,
    });
  }
  const worktreePath = lifecycle.ownership.worktreePath;
  const cleanupPendingSinceMs = lifecycle.state === RUN_LIFECYCLE_STATES.CLEANUP_PENDING
    ? Date.parse(lifecycle.updated_at || lifecycle.created_at || '')
    : NaN;
  const row = db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(Number(queueRowId));
  let rowMetadata = {};
  try { rowMetadata = row?.metadata ? JSON.parse(row.metadata) || {} : {}; } catch { /* removal defaults safely to link/none quarantine */ }

  const ownerIdentity = await resolveOwnerIdentity({
    verifyOwner,
    ownerIsLive,
    pid: lifecycle.owner_pid,
    expectedStartedAt: lifecycle.owner_process_started_at,
    expectedRegistrationToken: lifecycle.ownership.runToken,
  });
  if (processIdentityRequiresPreservation(ownerIdentity)) {
    transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, { cleanupError: 'run owner process is still live', force: true });
    const telemetry = recordIsolationTelemetry(db, {
      slug: lifecycle.slug, queueRowId, eventType: 'cleanup-failure',
      detail: 'Worktree cleanup deferred because the owner process is still live.',
      metadata: { liveOwner: true },
    });
    emitTelemetrySafely(emitTelemetry, telemetry);
    return { ok: false, removed: false, cleanupPending: true, liveOwner: true, error: 'run owner process is still live' };
  }

  const reg = await worktreeIsRegisteredAsync(projectRoot, worktreePath, runGit);
  if (reg.known && !reg.registered && !existsSync(worktreePath)) {
    // The filesystem and Git registration agree that the worktree is gone.
    // A run branch is deliberately retained by preservation, so it cannot keep
    // this worktree lifecycle row in cleanup-pending.
    transitionRunLifecycle(db, queueRowId, terminalState, { force: true });
    const observation = await observeRunWorktreeCleanup({
      projectRoot, worktreePath, runBranch: lifecycle.ownership.runBranch, runGit,
    });
    recordRunWorktreeCleanupObservation(db, queueRowId, observation);
    await runGit(projectRoot, ['worktree', 'prune'], { timeout: 10_000 });
    return { ok: true, removed: false, reason: 'not-registered', observation };
  }

  const snapshotGit = preservationRunGit || runGit;
  const recovery = await preserveBeforeCleanup({ db, projectRoot, queueRowId, lifecycle, runGit: snapshotGit, emitTelemetry });
  if (!recovery.ok) return { ...recovery, removed: false };

  const persistentServiceBlock = await persistentServiceCleanupBlock({
    db, lifecycle, queueRowId, worktreePath,
    detectPersistentServices, emitTelemetry, log,
  });
  if (persistentServiceBlock) return { ...persistentServiceBlock, removed: false };

  transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, {
    cleanupError: 'worktree removal authorized after preservation and dead-owner proof',
    force: true,
  });
  const removal = await removeOwnedWorktree({
    projectRoot,
    worktreePath,
    force: true, // run branch and preservation snapshot are durable before this point
    ownership: {
      rowActive: false,
      rowState: RUN_LIFECYCLE_STATES.CLEANUP_PENDING,
      ownerPid: lifecycle.owner_pid,
      ownerProcessStartedAt: lifecycle.owner_process_started_at,
      ownerRegistrationToken: lifecycle.ownership.runToken,
      projectRelativePath: lifecycle.ownership.projectRelativePath,
      // Durable provenance for the disowned-orphan reclaim: the removal authority
      // acts on an unregistered directory ONLY when the lifecycle record names
      // that exact path. Git registration is the identity proof everywhere else,
      // and it is precisely what is missing in that case.
      worktreePath: lifecycle.ownership.worktreePath,
    },
    verifyOwner: () => ownerIdentity,
    runGit,
    attempts,
    initialBackoffMs,
    timeout: 30_000,
    log,
    // This is intentionally row metadata, not a filesystem inference nor the
    // project default: Phase 01 can reroute a link-mode prompt to install.
    dependencyModeEffective: rowMetadata.dependencyModeEffective || 'none',
  });
  if (removal.ok) {
    // `removeOwnedWorktree` has just verified both that the directory is absent
    // and that Git no longer registers it. Terminalize immediately: the
    // preservation branch is separate evidence and must never stall the
    // terminal worktree-removal transition.
    transitionRunLifecycle(db, queueRowId, terminalState, { force: true });
    const observation = await observeRunWorktreeCleanup({
      projectRoot, worktreePath, runBranch: lifecycle.ownership.runBranch, runGit,
    });
    recordRunWorktreeCleanupObservation(db, queueRowId, observation);
    emitTelemetrySafely(emitTelemetry, recordIsolationTelemetry(db, {
      slug: lifecycle.slug, queueRowId, eventType: 'cleanup-success', severity: 'info',
      detail: 'Isolated run worktree cleanup completed.', metadata: { removed: removal.removed, detached: removal.detached, observation },
    }));
    return { ok: true, removed: removal.removed, recovery, observation };
  }
  const lastError = removal.error || removal.reason || 'worktree removal refused';
  // Keep updated_at as the start of this cleanup-pending stay. Refreshing it on
  // every failed retry made the pending-age bound impossible to reach.
  db.prepare('UPDATE worktree_run_lifecycle SET cleanup_error = ? WHERE queue_row_id = ?')
    .run(boundedIsolationError(lastError), Number(queueRowId));
  const telemetry = recordIsolationTelemetry(db, {
    slug: lifecycle.slug, queueRowId, eventType: 'cleanup-failure', severity: 'error',
    detail: String(lastError || 'worktree cleanup failed after bounded retries'),
    metadata: { attempts, cleanupPending: true },
  });
  emitTelemetrySafely(emitTelemetry, telemetry);
  const pendingAgeMs = Number.isFinite(cleanupPendingSinceMs) ? now - cleanupPendingSinceMs : 0;
  const escalation = ownerIdentity === PROCESS_IDENTITY_RESULTS.DEAD
    && lifecycle.state === RUN_LIFECYCLE_STATES.CLEANUP_PENDING
    && pendingAgeMs >= DEAD_OWNER_CLEANUP_PENDING_ESCALATION_MS
    ? await recordDeadOwnerCleanupPendingEscalation(db, {
      lifecycle, queueRowId, pendingAgeMs, lastError, now,
    })
    : null;
  return { ...removal, ok: false, removed: false, cleanupPending: true, error: lastError, escalation };
}

export async function cleanupRunWorktree(options = {}) {
  const queueRowId = Number(options.queueRowId);
  const endCleanup = beginRowCleanup(queueRowId);
  observeJobLifecycleEvent({
    queueRowId, eventType: 'cleanup_attempt',
    idempotencyKey: `worktree-cleanup-attempt:${queueRowId}`,
    sourceSubsystem: 'worktree-isolation.cleanup', reason: 'worktree-removal',
  });
  try {
    const result = await cleanupRunWorktreeImpl(options);
    observeJobLifecycleEvent({
      queueRowId, eventType: 'cleanup_result',
      idempotencyKey: jobLifecycleIdempotencyKey('worktree-cleanup-result', queueRowId, result?.ok ? 'clean' : result?.cleanupPending ? 'pending' : 'failed', result?.reason, result?.error),
      sourceSubsystem: 'worktree-isolation.cleanup',
      cleanupResult: result?.ok ? 'clean' : result?.cleanupPending ? 'pending' : 'failed',
      reason: result?.reason || (result?.error ? 'cleanup-error' : null),
    });
    return result;
  } catch (error) {
    observeJobLifecycleEvent({
      queueRowId, eventType: 'cleanup_result', idempotencyKey: jobLifecycleIdempotencyKey('worktree-cleanup-error', queueRowId, error?.code, error?.message),
      sourceSubsystem: 'worktree-isolation.cleanup', cleanupResult: 'failed', reason: error?.code || 'cleanup-error',
    });
    throw error;
  } finally {
    endCleanup();
  }
}

/**
 * Retire isolation that was provisioned for a launch which never registered an
 * agent process. Unlike ordinary post-run cleanup, this path may delete the run
 * branch — but only after proving its tip still equals the pinned baseline.
 * That proof makes retrying safe without risking unintegrated agent work.
 */
async function retireUnregisteredRunOwnershipImpl({
  db, projectRoot, queueRowId, worktreeConfig = null, expectedOwnership = null,
  verifyOwner = verifyProcessIdentity, ownerIsLive = null, runGit = defaultRunGitAsync,
  preservationRunGit = null,
  execFileImpl = execFile, schedule = undefined, emitTelemetry = () => {},
  detectPersistentServices = detectPersistentServicesRootedInWorktree, log = console.warn,
  detectWorktreeProcesses = detectLiveProcessesRootedInWorktree,
  now = Date.now(), nullOwnerGraceMs = NULL_OWNER_DEAD_GRACE_MS,
  // #8362 — true only when the caller's own launch attempt continues after
  // this retirement; the attempt's outcome then stays with that live launch.
  retainLaunchAttempt = false,
} = {}) {
  const lifecycle = getRunLifecycle(db, queueRowId);
  if (!lifecycle?.ownership) {
    return { ok: true, retired: false, reason: 'no-lifecycle-row' };
  }
  const ownership = lifecycle.ownership;
  let slotFence = null;
  let markerFence;
  const currentOwnership = () => {
    const current = getRunLifecycle(db, queueRowId);
    const prompt = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(queueRowId));
    const slot = slotFence ? db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
      .get(lifecycle.slug, slotFence.slot_id) : null;
    const recordedSlot = ownership.slotId ? db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
      .get(lifecycle.slug, ownership.slotId) : null;
    return sameRunOwnership(current?.ownership, ownership)
      && current.owner_pid === lifecycle.owner_pid
      && current.owner_process_started_at === lifecycle.owner_process_started_at
      && (!recordedSlot?.owner_queue_row_id || (Number(recordedSlot.owner_queue_row_id) === Number(queueRowId)
        && recordedSlot.owner_run_token === ownership.runToken))
      && (!expectedOwnership || sameRunOwnership(ownership, expectedOwnership))
      && (!slotFence || (slot?.owner_queue_row_id === slotFence.owner_queue_row_id
        && slot?.owner_run_token === slotFence.owner_run_token && slot?.repair_token === slotFence.repair_token
        && slot?.owner_pid === slotFence.owner_pid && slot?.owner_process_started_at === slotFence.owner_process_started_at))
      && (!prompt?.launch_attempt_id || !ownership.launchAttemptId || prompt.launch_attempt_id === ownership.launchAttemptId);
  };
  const assertMutation = (options) => {
    if (markerFence !== undefined) assertCleanupMarker(ownership, markerFence, options);
    if (!currentOwnership()) {
      const error = new Error('unregistered launch cleanup superseded by a different exact attempt');
      error.code = 'POOL_OWNERSHIP_SUPERSEDED';
      throw error;
    }
  };
  if (!currentOwnership()) return { ok: false, retired: false, reason: 'ownership-superseded' };
  let pendingSlotRelease = null;

  const prompt = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(queueRowId));
  const connectionRecovery = recoveryMetadata(prompt).runnerConnectionRecovery;
  if (['retrying', 'launching'].includes(prompt?.status)
      && ['retrying', 'resuming'].includes(connectionRecovery?.state)
      && connectionRecovery.processDead === true
      && connectionRecovery.ownership?.runToken === ownership.runToken) {
    return { ok: false, retired: false, reason: 'broker-recovery-retains-original-lease' };
  }
  const ownedSlots = ownership.slotId == null
    ? []
    : db.prepare(`SELECT * FROM worktree_dependency_pool
        WHERE slug = ? AND owner_queue_row_id = ? ORDER BY slot_id`).all(lifecycle.slug, Number(queueRowId));
  slotFence = ownedSlots[0] || null;
  if (slotFence && (Number(slotFence.slot_id) !== Number(ownership.slotId)
      || slotFence.owner_run_token !== ownership.runToken
      || !samePhysicalPath(slotFence.worktree_path, ownership.worktreePath))) {
    return { ok: false, retired: false, reason: 'ownership-superseded' };
  }
  if (lifecycle.state === RUN_LIFECYCLE_STATES.CLEANED && !ownedSlots.length
      && !recoveryMetadata(prompt).worktreeRunOwnership) {
    const listing = await runGit(projectRoot, ['worktree', 'list', '--porcelain'], { retainFullOutput: true });
    if (!currentOwnership()) return { ok: false, retired: false, reason: 'ownership-superseded' };
    const markerRemains = [POOL_OWNER_MARKER, RUN_OWNER_MARKER].some(name => existsSync(join(ownership.worktreePath, name)));
    if (listing.ok && !listing.stdoutTruncated && !markerRemains
        && !String(listing.stdout).split(/\r?\n/).includes(`branch refs/heads/${ownership.runBranch}`)) {
      return { ok: true, retired: false, alreadyRetired: true };
    }
    // A cleaned row/available flag cannot certify an old checkout as released.
    // Reuse pre-claim lease recovery, including its exact marker and salvage.
    const recovered = await recoverStaleRunBranchAsync({ db, projectRoot, queueRowId, ownership,
      worktreeConfig, runGit, allowActive: true, verifyOwner, detectWorktreeProcesses, detectPersistentServices, log });
    if (!recovered.ok) return { ok: false, retired: false, cleanupPending: true, reason: recovered.reason };
    const after = await runGit(projectRoot, ['worktree', 'list', '--porcelain'], { retainFullOutput: true });
    const released = after.ok && !after.stdoutTruncated
      && !String(after.stdout).split(/\r?\n/).includes(`branch refs/heads/${ownership.runBranch}`)
      && ![POOL_OWNER_MARKER, RUN_OWNER_MARKER].some(name => existsSync(join(ownership.worktreePath, name)));
    return released ? { ok: true, retired: true } : { ok: false, retired: false, cleanupPending: true,
      error: 'Keeping the previous worktree and files: physical slot return has not finished.' };
  }
  let lifecycleOwnerIdentity = PROCESS_IDENTITY_RESULTS.UNKNOWN;
  let lifecycleOwnerProbeError = null;
  if (nullLifecycleOwnerIsDead(lifecycle, { now, graceMs: nullOwnerGraceMs })) {
    lifecycleOwnerIdentity = PROCESS_IDENTITY_RESULTS.DEAD;
  } else {
    try {
      lifecycleOwnerIdentity = await resolveOwnerIdentity({
        verifyOwner,
        ownerIsLive,
        pid: lifecycle.owner_pid,
        expectedStartedAt: lifecycle.owner_process_started_at,
        expectedRegistrationToken: ownership.runToken,
      });
    } catch (error) {
      lifecycleOwnerProbeError = error?.message || String(error);
      lifecycleOwnerIdentity = PROCESS_IDENTITY_RESULTS.UNKNOWN;
    }
  }
  if (!currentOwnership()) return { ok: false, retired: false, reason: 'ownership-superseded' };
  if (processIdentityRequiresPreservation(lifecycleOwnerIdentity)) {
    const liveOwner = lifecycleOwnerIdentity === PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS;
    const cleanupError = liveOwner
      ? 'unregistered launch cleanup deferred because the recorded owner process is still live'
      : `unregistered launch cleanup deferred because the recorded owner process identity is unknown${lifecycleOwnerProbeError ? ` (${lifecycleOwnerProbeError})` : ''}`;
    transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, {
      cleanupError,
      force: true,
    });
    return {
      ok: false,
      retired: false,
      cleanupPending: true,
      liveOwner,
      unknownOwner: lifecycleOwnerIdentity === PROCESS_IDENTITY_RESULTS.UNKNOWN,
      ownerIdentity: lifecycleOwnerIdentity,
      error: liveOwner
        ? 'recorded owner process is still live'
        : 'recorded owner process identity is unknown',
      ...(lifecycleOwnerProbeError ? { probeError: lifecycleOwnerProbeError } : {}),
    };
  }

  if (!currentOwnership()) return { ok: false, retired: false, reason: 'ownership-superseded' };
  if (ownedSlots.some(slot => slot.repair_token)) {
    return { ok: false, retired: false, cleanupPending: true, reason: 'slot-mutation-unsettled' };
  }

  // A claim is durably recorded before `git worktree add`.  When that add never
  // began, preservation is both impossible and misleading: there are no bytes
  // to snapshot.  Probe both authorities before touching the database; an
  // uncertain Git listing deliberately falls through to preservation-first.
  const registrationBeforeRetirement = await worktreeIsRegisteredAsync(projectRoot, ownership.worktreePath, runGit);
  const pathExistsBeforeRetirement = existsSync(ownership.worktreePath);
  if (registrationBeforeRetirement.known && !registrationBeforeRetirement.registered && !pathExistsBeforeRetirement) {
    const retiredAbsent = retireAbsentRunOwnershipTransaction(db, {
      queueRowId, ownership, lifecycle, retainLaunchAttempt: retainLaunchAttempt === true,
    });
    if (!retiredAbsent.ok) {
      return {
        ok: false,
        retired: false,
        cleanupPending: true,
        error: `unregistered absent ownership retirement fence failed: ${retiredAbsent.reason}`,
        ...(retiredAbsent.conflicts ? { conflicts: retiredAbsent.conflicts } : {}),
      };
    }

    // Git administrative metadata is outside SQLite's transaction. Its failure
    // is repairable and must never resurrect a phantom DB owner.
    const prune = await runGit(projectRoot, ['worktree', 'prune'], { timeout: 30_000 });
    if (!prune.ok) {
      const detail = boundedIsolationError(`git worktree prune failed after absent ownership retirement: ${prune.stderr || prune.stdout || 'unknown git failure'}`);
      emitTelemetrySafely(emitTelemetry, recordIsolationTelemetry(db, {
        slug: lifecycle.slug,
        queueRowId,
        eventType: 'stale-metadata-prune-failure',
        severity: 'warning',
        detail,
        metadata: { runToken: ownership.runToken, launchAttemptId: ownership.launchAttemptId || null, repairable: true },
      }));
      return { ok: true, retired: true, absentNoop: true, pruneFailed: true };
    }
    emitTelemetrySafely(emitTelemetry, recordIsolationTelemetry(db, {
      slug: lifecycle.slug,
      queueRowId,
      eventType: 'cleanup-success',
      severity: 'info',
      detail: 'Unregistered absent isolated launch ownership retired without recovery evidence.',
      metadata: { preRegistration: true, absentNoop: true },
    }));
    return { ok: true, retired: true, absentNoop: true };
  }

  if (!currentOwnership()) return { ok: false, retired: false, reason: 'ownership-superseded' };
  const markerCheck = await verifyCleanupMarker({ db, ownership, verifyOwner, ownerIsLive });
  if (!markerCheck.ok) return { ok: false, retired: false, cleanupPending: true,
    ...(markerCheck.ownLeftover ? { ownLeftover: true } : {}),
    error: `Keeping the worktree and files for q${queueRowId}: ${markerCheck.reason}.` };
  markerFence = markerCheck.marker;
  assertMutation();
  const snapshotGit = preservationRunGit || runGit;
  const recovery = await preserveBeforeCleanup({ db, projectRoot, queueRowId, lifecycle, runGit: snapshotGit, emitTelemetry });
  if (!recovery.ok) return { ...recovery, retired: false };
  assertMutation();

  const branchRef = `refs/heads/${ownership.runBranch}`;
  const branchProbe = await runGit(projectRoot, ['show-ref', '--verify', '--quiet', branchRef], { timeout: 10_000 });
  let branchDeleted = false;
  let branchSalvaged = null;
  if (branchProbe.ok) {
    const branchTipResult = await runGit(projectRoot, ['rev-parse', `${branchRef}^{commit}`], { timeout: 10_000 });
    const branchTip = String(branchTipResult.stdout || '').trim().toLowerCase();
    if (!branchTipResult.ok || !COMMIT_RE.test(branchTip)) {
      const error = `unregistered launch branch ${ownership.runBranch} is unreadable; preserving it for evidence`;
      transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, {
        cleanupError: error,
        force: true,
      });
      return {
        ok: false,
        retired: false,
        cleanupPending: true,
        branchPreserved: true,
        error,
      };
    }
  }

  if (ownership.slotId) {
    // The reservation must belong to the same slot and run token, not merely
    // the same queue row. A retry's newer reservation is never cleanup proof.
    const actualSlots = ownedSlots;
    if (actualSlots.length > 1) {
      const error = `unregistered launch q${queueRowId} owns multiple dependency-pool slots; preserving all for evidence`;
      transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, {
        cleanupError: error,
        force: true,
      });
      return { ok: false, retired: false, cleanupPending: true, error };
    }
    const actualSlot = actualSlots[0] || null;
    const slotOwnerIdentity = actualSlot
      ? ((!Number(actualSlot.owner_pid)
          && now - Date.parse(actualSlot.updated_at || actualSlot.created_at || 0) >= nullOwnerGraceMs)
        ? PROCESS_IDENTITY_RESULTS.DEAD
        : await resolveOwnerIdentity({
        verifyOwner,
        ownerIsLive,
        pid: actualSlot.owner_pid,
        expectedStartedAt: actualSlot.owner_process_started_at,
        expectedRegistrationToken: actualSlot.owner_run_token,
      }))
      : null;
    assertMutation();
    if (actualSlot && processIdentityRequiresPreservation(slotOwnerIdentity)) {
      const error = `dependency pool slot ${actualSlot.slot_id} still has a live owner process`;
      transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, {
        cleanupError: error,
        force: true,
      });
      return { ok: false, retired: false, cleanupPending: true, liveOwner: true, error };
    }
    if (actualSlot) {
      assertMutation();
      const processScan = await detectWorktreeProcesses({ worktreePath: actualSlot.worktree_path });
      assertMutation();
      if ((Array.isArray(processScan?.processes) && processScan.processes.length > 0)
          || (Array.isArray(processScan?.diagnostics) && processScan.diagnostics.length > 0)) {
        return quarantinePostClaimRootedProcess({
          db, lifecycle, slot: actualSlot, queueRowId, processScan, emitTelemetry,
        });
      }
      assertMutation();
      const branchState = await runBranchIntegrationState({ projectRoot, ownership, db, queueRowId, runGit });
      assertMutation();
      if (branchState.holdsUnintegrated) {
        recordUnintegratedRunBranchPreservation({ db, slot: actualSlot, queueRowId, branchState, emitTelemetry });
      }
      const persistentServiceBlock = await persistentServiceCleanupBlock({
        db, lifecycle, queueRowId, worktreePath: actualSlot.worktree_path, slot: actualSlot,
        detectPersistentServices, emitTelemetry, log,
      });
      if (persistentServiceBlock) return { ...persistentServiceBlock, retired: false, slotId: actualSlot.slot_id };
      assertMutation();
      transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, { force: true });
      try {
        await resetPoolSlotSourceAsync({
          projectRoot,
          worktreePath: actualSlot.worktree_path,
          baselineCommit: ownership.baselineCommit,
          runGit,
          db, slotId: actualSlot.slot_id, queueRowId, log, assertMutation,
          slotOwner: poolSlotHolder(ownership),
        });
        assertMutation({ allowAbsentMarker: true });
        rmSync(join(actualSlot.worktree_path, POOL_OWNER_MARKER), { force: true });
        markerFence = null;
        let fingerprint = null;
        try { fingerprint = await dependencyTreeFingerprintAsync(projectPathInWorktree(actualSlot.worktree_path, existsSync(projectRoot) ? projectRepositoryBoundary(projectRoot) : null), { execFileImpl }); } catch { /* rebuild below */ }
        const nativeEvidenceRequired = (worktreeConfig?.nativeModules?.length || 0) > 0;
        const healthy = fingerprint
          && fingerprint === actualSlot.dependency_fingerprint
          && (!nativeEvidenceRequired || actualSlot.native_verification_json);
        assertMutation();
        pendingSlotRelease = { slot: actualSlot, healthy };
      } catch (error) {
        if (!currentOwnership() || error?.code === 'POOL_OWNERSHIP_SUPERSEDED') return { ok: false, retired: false, reason: 'ownership-superseded' };
        const detail = String(error?.message || error);
        setPoolSlotState(db, lifecycle.slug, actualSlot.slot_id, 'cleanup-pending', { lastError: detail });
        transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, {
          cleanupError: detail,
          force: true,
        });
        return { ok: false, retired: false, cleanupPending: true, error: detail };
      }
    } else if (lifecycle.state !== RUN_LIFECYCLE_STATES.CLEANED) {
      transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANED, { force: true });
    }
  } else {
    const registration = await worktreeIsRegisteredAsync(projectRoot, ownership.worktreePath, runGit);
    const needsPhysicalCleanup = existsSync(ownership.worktreePath)
      || (registration.known && registration.registered);
    if (needsPhysicalCleanup) {
      transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, { force: true });
      const cleanup = await cleanupRunWorktree({
        db, projectRoot, queueRowId, worktreeConfig,
        // The exact lifecycle identity was already proven dead/reused above.
        // Preserve that authority across the cleanup-pending transition, whose
        // updated_at write must not manufacture a fresh NULL-owner grace window.
        verifyOwner,
        ownerIsLive: async () => false,
        runGit, execFileImpl,
        ...(schedule ? { schedule } : {}),
        emitTelemetry, detectPersistentServices, log,
      });
      if (!cleanup.ok) {
        return {
          ...cleanup,
          ok: false,
          retired: false,
        };
      }
      markerFence = null;
    } else if (lifecycle.state !== RUN_LIFECYCLE_STATES.CLEANED) {
      transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANED, { force: true });
    }
  }

  assertMutation();
  if (branchProbe.ok) {
    const recoveredBranch = await recoverStaleRunBranchAsync({
      db, projectRoot, queueRowId, ownership, worktreeConfig, runGit, now: new Date(now), allowActive: true,
    });
    if (!recoveredBranch.ok || recoveredBranch.action === 'untouched-active') {
      const error = recoveredBranch.reason || `could not safely recover run branch ${ownership.runBranch}`;
      transitionRunLifecycle(db, queueRowId, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, {
        cleanupError: error,
        force: true,
      });
      return {
        ok: false,
        retired: false,
        cleanupPending: true,
        branchPreserved: true,
        error,
      };
    }
    branchDeleted = recoveredBranch.action === 'deleted';
    branchSalvaged = recoveredBranch.action === 'salvaged' ? recoveredBranch.branch : null;
  }

  assertMutation();
  const metadataCleared = immediateTransaction(db, () => {
    assertMutation();
    if (pendingSlotRelease) {
      const { slot, healthy } = pendingSlotRelease;
      if (healthy) {
        const released = releaseDependencyPoolSlotToAvailable(db, {
          slug: lifecycle.slug, slotId: slot.slot_id, ownerQueueRowId: Number(queueRowId), ownerRunToken: slot.owner_run_token,
        });
        if (released !== 1) throw new Error('unregistered launch slot release fence changed');
      } else {
        setPoolSlotState(db, lifecycle.slug, slot.slot_id, 'rebuilding', {
          lastError: 'unregistered launch slot requires rebuild before reuse', clearOwner: true,
        });
      }
    }
    const prompt = db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(Number(queueRowId));
    let metadata = {};
    try { metadata = prompt?.metadata ? JSON.parse(prompt.metadata) || {} : {}; } catch { return false; }
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;
    const hadOwnership = Boolean(metadata.worktreeRunOwnership || metadata.worktreeRunIsolation);
    delete metadata.worktreeRunOwnership;
    delete metadata.worktreeRunIsolation;
    if (hadOwnership) {
      db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?')
        .run(JSON.stringify(metadata), Number(queueRowId));
    }
    db.prepare(`UPDATE worktree_run_lifecycle
      SET state = ?, cleanup_error = NULL, owner_pid = NULL,
          owner_process_started_at = NULL, updated_at = ?
      WHERE queue_row_id = ?`)
      .run(RUN_LIFECYCLE_STATES.CLEANED, new Date().toISOString(), Number(queueRowId));
    return hadOwnership;
  });

  if (pendingSlotRelease && !pendingSlotRelease.healthy) {
    schedulePoolRebuildAsync({ db, slot: pendingSlotRelease.slot, projectRoot,
      baselineCommit: ownership.baselineCommit, worktreeConfig, runGit, execFileImpl,
      schedule: schedule || (fn => { const timer = setTimeout(fn, 0); timer.unref?.(); }), emitTelemetry });
  }
  emitTelemetrySafely(emitTelemetry, recordIsolationTelemetry(db, {
    slug: lifecycle.slug,
    queueRowId,
    eventType: 'cleanup-success',
    severity: 'info',
    detail: 'Unregistered isolated launch ownership retired before retry.',
    metadata: { branchDeleted, branchSalvaged, metadataCleared, preRegistration: true },
  }));
  return {
    ok: true,
    retired: true,
    branchDeleted,
    branchSalvaged,
    metadataCleared,
  };
}

// Multiple poll generations can reach the same pre-registration unwind while
// one launch is still provisioning. Serialize by DB handle + durable row so
// both callers observe the same cleanup result and Git preservation runs once.
const unregisteredRetirementFlights = new WeakMap();

export function retireUnregisteredRunOwnership(options = {}) {
  const db = options?.db;
  const queueRowId = Number(options?.queueRowId);
  if (!db || (typeof db !== 'object' && typeof db !== 'function')
      || !Number.isSafeInteger(queueRowId) || queueRowId <= 0) {
    return retireUnregisteredRunOwnershipImpl(options);
  }
  let byRow = unregisteredRetirementFlights.get(db);
  if (!byRow) {
    byRow = new Map();
    unregisteredRetirementFlights.set(db, byRow);
  }
  const captured = options.expectedOwnership || getRunLifecycle(db, queueRowId)?.ownership;
  if (options.expectedOwnership && !sameRunOwnership(captured, getRunLifecycle(db, queueRowId)?.ownership)) {
    return Promise.resolve({ ok: false, retired: false, reason: 'ownership-superseded' });
  }
  const key = `${queueRowId}\0${captured?.runToken || ''}\0${options.retainLaunchAttempt === true ? 'continuing' : 'exit'}`;
  const existing = byRow.get(key);
  if (existing) return existing;
  const flight = retireUnregisteredRunOwnershipImpl({ ...options, expectedOwnership: captured });
  byRow.set(key, flight);
  const clear = () => {
    if (byRow.get(key) === flight) byRow.delete(key);
  };
  flight.then(clear, clear);
  return flight;
}

const TERMINAL_QUEUE_STATUSES = new Set([
  'completed', 'failed', 'partial', 'evidence_incomplete', 'evidence_conflict', 'cancelled', 'launch_failed', 'superseded', 'complete', 'complete_unknown', 'cleared_error',
]);
const ACTIVE_QUEUE_STATUSES = new Set(['launching', 'running', 'finalizing', 'awaiting_input', 'needs_input', 'cancel_requested', 'pending_confirmation']);

/**
 * Sweep (startup / hourly / manual). Authority = git worktree list --porcelain
 * + the lifecycle table + queue-row status + owner liveness. A worktree is
 * reaped only when its owning process is dead AND its queue row is terminal
 * (or gone) AND a minimum age has passed — acceptance test 10.
 */
export async function sweepRunWorktrees({
  db, projectRootsBySlug = {}, now = Date.now(), minAgeMs = 5 * 60 * 1000,
  verifyOwner = verifyProcessIdentity, ownerIsLive = null, runGit = defaultRunGitAsync, log = () => {}, emitTelemetry = () => {},
  worktreeConfigsBySlug = {},
} = {}) {
  ensureRunLifecycleSchema(db);
  const placeholders = SWEEP_CANDIDATE_STATES.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT l.queue_row_id, l.slug, l.state, l.ownership_json, l.owner_pid,
           l.owner_process_started_at, l.created_at, l.updated_at,
           CASE WHEN l.state = 'cleanup-pending'
                  AND l.cleanup_error LIKE 'RECOVERY_REQUIRED:%'
                THEN 1 ELSE 0 END AS recovery_required,
           p.status AS queue_status, p.claimed_by AS queue_claimed_by,
           p.owner_pid AS queue_owner_pid
      FROM worktree_run_lifecycle l
      LEFT JOIN prompts p ON p.id = l.queue_row_id
     WHERE l.state IN (${placeholders})
        OR (
          l.state = ?
          AND p.status IN ('pending', 'pending_approval', 'retrying', 'launching')
        )
  `).all(...SWEEP_CANDIDATE_STATES, RUN_LIFECYCLE_STATES.CLEANED);
  const reaped = [];
  const skippedLive = [];
  const deferred = [];
  const recoveryBlocked = [];
  const rowTimings = [];
  try {
    for (const row of rows) {
      const rowStartedAt = Date.now();
      try {
        let ownership = null;
        try { ownership = JSON.parse(row.ownership_json); } catch { /* orphaned below */ }
        // RECOVERY_REQUIRED means cleanup already proved it could not preserve
        // this dirty worktree. Retrying the same expensive Git pipeline each
        // hour cannot make that evidence safer; retain it for explicit review.
        if (row.recovery_required === 1) {
          recoveryBlocked.push(row.queue_row_id);
          deferred.push(row.queue_row_id);
          continue;
        }
        const projectRoot = projectRootsBySlug[row.slug];
        const age = now - Date.parse(row.updated_at || row.created_at || 0);
        const queueStatus = String(row.queue_status || '');
        const retainedLease = brokerResumeOwnership(db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.queue_row_id));
        if (queueStatus === 'retrying' && retainedLease && sameRunOwnership(ownership, retainedLease)) {
          // This exact lease is being adopted, not abandoned. Replace the
          // generic retryable-row retirement with that ownership handoff.
          deferred.push(row.queue_row_id);
          continue;
        }
        // prompts.owner_pid has no durable start-time companion. It is never
        // liveness authority by itself; lifecycle ownership below carries the
        // PID + start identity pair used for cleanup decisions.
        const registeredAgentLive = false;
        const launchClaimPid = Number(/^(\d+):/.exec(String(row.queue_claimed_by || '').trim())?.[1]);
        const staleUnregisteredLaunch = queueStatus === 'launching'
          && (!Number.isSafeInteger(launchClaimPid) || launchClaimPid !== process.pid);
        const staleProvisioningHold = row.state === RUN_LIFECYCLE_STATES.PROVISIONING
          && queueStatus === 'waiting'
          && age >= minAgeMs;
        const retryableWithoutAgent = (
          ['pending', 'pending_approval', 'retrying'].includes(queueStatus)
          && !registeredAgentLive
        )
          || staleUnregisteredLaunch
          || staleProvisioningHold;
        // Provisioning is performed by the Orbit server, so an interrupted launch
        // can leave the server PID duplicated in lifecycle/pool ownership after the
        // queue row has been safely returned to pending. The queue row's registered
        // agent PID is authoritative once it is retryable.
        const lifecycleOwnerIdentity = await resolveOwnerIdentity({
          verifyOwner,
          ownerIsLive,
          pid: row.owner_pid,
          expectedStartedAt: row.owner_process_started_at,
          expectedRegistrationToken: ownership?.runToken,
        });
        if (processIdentityRequiresPreservation(lifecycleOwnerIdentity) && !retryableWithoutAgent) {
          skippedLive.push(row.queue_row_id);
          continue;
        }
        // A retryable row with no live owner must be retired before it can claim
        // again. Applying the normal age grace here lets queue dispatch race ahead
        // of startup recovery and reserve a second slot for the same row.
        const youngButNotRetryable = age < minAgeMs && !retryableWithoutAgent;
        if (youngButNotRetryable || (ACTIVE_QUEUE_STATUSES.has(queueStatus) && !staleUnregisteredLaunch)) {
          deferred.push(row.queue_row_id);
          continue;
        }
        if (!projectRoot || !ownership?.worktreePath) {
          transitionRunLifecycle(db, row.queue_row_id, RUN_LIFECYCLE_STATES.ORPHANED, {
            cleanupError: !projectRoot ? 'project root unknown at sweep' : 'ownership record unreadable', force: true,
          });
          deferred.push(row.queue_row_id);
          continue;
        }
        // Dead owner + non-terminal queue row (crashed mid-run) → orphaned first,
        // then reap; terminal/missing rows reap directly.
        const queueTerminal = !row.queue_status || TERMINAL_QUEUE_STATUSES.has(queueStatus);
        if (!queueTerminal && !retryableWithoutAgent) { deferred.push(row.queue_row_id); continue; }
        if (retryableWithoutAgent) clearRunOwnerProcess(db, row.queue_row_id);
        const result = retryableWithoutAgent
          ? await retireUnregisteredRunOwnership({
            db,
            projectRoot,
            queueRowId: row.queue_row_id,
            worktreeConfig: worktreeConfigsBySlug[row.slug] || null,
            runGit,
            ownerIsLive,
            emitTelemetry,
            log,
          })
          : await cleanupRunWorktree({
            db, projectRoot, queueRowId: row.queue_row_id, terminalState: RUN_LIFECYCLE_STATES.CLEANED, runGit, ownerIsLive, emitTelemetry, log,
          });
        if (result.ok) {
          reaped.push(row.queue_row_id);
          log(`[worktree-isolation] swept run worktree q${row.queue_row_id} (${row.slug})`);
        } else {
          deferred.push(row.queue_row_id);
        }
      } finally {
        rowTimings.push({
          slug: row.slug,
          queueRowId: row.queue_row_id,
          elapsedMs: Date.now() - rowStartedAt,
        });
      }
    }
  } finally {
    const totalMs = rowTimings.reduce((sum, timing) => sum + timing.elapsedMs, 0);
    const slowest = rowTimings.reduce(
      (current, timing) => !current || timing.elapsedMs > current.elapsedMs ? timing : current,
      null,
    );
    log(`[worktree-isolation] sweep timing selected=${rows.length} total=${totalMs}ms max=${slowest?.elapsedMs || 0}ms slowest=${slowest ? `${slowest.slug}/q${slowest.queueRowId}` : 'none'}`);
  }
  return {
    reaped,
    skippedLive,
    deferred,
    recoveryBlocked,
    timing: {
      selectedCount: rows.length,
      totalMs: rowTimings.reduce((sum, timing) => sum + timing.elapsedMs, 0),
      maxMs: rowTimings.reduce((max, timing) => Math.max(max, timing.elapsedMs), 0),
      slowestSlug: rowTimings.reduce((slowest, timing) => !slowest || timing.elapsedMs > slowest.elapsedMs ? timing : slowest, null)?.slug || null,
      slowestQueueRowId: rowTimings.reduce((slowest, timing) => !slowest || timing.elapsedMs > slowest.elapsedMs ? timing : slowest, null)?.queueRowId || null,
    },
  };
}

// ── execution-root routing (pure — unit-tested cwd selection) ────────────────

/**
 * The single place that decides the spawn cwd for a run. Priority mirrors the
 * historical server.js expression, with the isolated run worktree slotted
 * ahead of the shared project root. Never returns a falsy value.
 */
export function chooseExecutionRoot({
  antigravityWorktree = null, sandboxWorktree = null, coordinatorOverride = null,
  isolatedRunWorktree = null, projectRoot, repositoryAuthority = null,
}) {
  const worktree = antigravityWorktree || sandboxWorktree || coordinatorOverride || isolatedRunWorktree;
  return worktree && repositoryAuthority?.projectRelativePath
    ? projectPathInWorktree(worktree, repositoryAuthority) : worktree || projectRoot;
}

/**
 * True when `candidate` is a run in this project's registered external or
 * retained legacy location for the given row (or any run-q worktree when rowId omitted). Used by the
 * finalization root resolver to point existing finalization at the run tree.
 */
export function isRunWorktreePath(registeredRoot, candidate, queueRowId = null) {
  if (managedWorktreeKind(registeredRoot, candidate) !== 'run') return false;
  const id = /run-q(\d+)$/.exec(normalizedTreeKey(candidate))?.[1];
  return queueRowId == null || Number(id) === Number(queueRowId);
}

export function isDependencyPoolSlotPath(registeredRoot, candidate) {
  if (managedWorktreeKind(registeredRoot, candidate) !== 'pool') return false;
  const slot = Number(/slot-(\d+)$/.exec(normalizedTreeKey(candidate))?.[1]);
  return slot >= 1 && slot <= DEPENDENCY_POOL_MAX_SLOTS;
}

// An isolated run executes in ONE OF TWO Orbit-managed trees: a per-row run
// worktree (`.worktrees/run-q<rowId>`) or a reusable dependency-pool slot
// (`.worktrees/dependency-pool/slot-N`). Anything that asks "is this cwd a tree
// Orbit provisioned for this run?" must accept both.
//
// Recognizing only the per-row shape is what broke finalization for every
// pooled run: `resolveFinalizationProjectRoot` rejected the slot path, so the
// git probe for the agent's reported commit ran nowhere and returned false. An
// honest commit was then adjudicated `reported-commit-not-found`, the row went
// terminal as `evidence_incomplete`, the leftover-shell reaper SIGKILLed the
// still-live session, and integration — which requires an unsignalled exit —
// could never run. The commit stayed stranded on its run branch and the row
// re-triaged every 5 minutes forever. Pool slots carry no row id in their path
// (ownership lives in POOL_OWNER_MARKER), so queueRowId only constrains the
// per-row shape.
export function isManagedRunTreePath(registeredRoot, candidate, queueRowId = null) {
  if (isRunWorktreePath(registeredRoot, candidate, queueRowId)
    || isDependencyPoolSlotPath(registeredRoot, candidate)) return true;
  try {
    const authority = projectRepositoryBoundary(registeredRoot);
    if (!authority?.projectRelativePath) return false;
    const parts = authority.projectRelativePath.split('/');
    let worktree = resolve(candidate);
    for (let i = 0; i < parts.length; i += 1) worktree = dirname(worktree);
    return normalizedTreeKey(projectPathInWorktree(worktree, authority)) === normalizedTreeKey(candidate)
      && (isRunWorktreePath(registeredRoot, worktree, queueRowId)
        || isDependencyPoolSlotPath(registeredRoot, worktree));
  } catch { return false; }
}

/**
 * Recognize a run tree by its DURABLE OWNERSHIP RECORD instead of its path
 * shape (#7577).
 *
 * `isManagedRunTreePath` knows two shapes because it was extended once per
 * shape: the per-row worktree, then the dependency-pool slot. The Antigravity
 * runner provisions a THIRD Orbit-managed tree — a sandbox worktree under
 * `~/.orbit/run-sandboxes/<slug>/q<row>-<token>` (`reserveAntigravityRunClaim`,
 * `provisionAntigravityWorktreeAsync`) — with no path relationship to the
 * project root at all, so both this predicate and the writer gate treated it as
 * unrelated to the project: on 2026-09-16 every Antigravity run's publication
 * was refused `authority_unavailable` for a tree Orbit itself had provisioned.
 *
 * A fourth shape would only move the next runner's failure one release later.
 * Provisioning already writes the authoritative record —
 * `runner_launch_claims.worktree_path` for the row's own claim — so recognize
 * the tree by that record. Shape predicates stay for rows whose claim is gone
 * (reaped, superseded, or pre-dating the claim table); this one answers for the
 * claim that still exists.
 */
export function isRecordedRunTreePath(db, { slug = null, candidate = null } = {}) {
  const candidatePath = String(candidate || '').trim();
  if (!db?.prepare || !candidatePath || !slug) return false;
  if (!hasTable(db, 'runner_launch_claims')) return false;
  const target = normalizedTreeKey(candidatePath);
  if (!target) return false;
  let records;
  try {
    records = db.prepare(`SELECT worktree_path FROM runner_launch_claims
      WHERE slug = ? AND worktree_path IS NOT NULL`).all(String(slug));
  } catch {
    return false;
  }
  return records.some(record => {
    const recorded = String(record?.worktree_path || '').trim();
    if (!recorded) return false;
    try { return normalizedTreeKey(recorded) === target; } catch { return false; }
  });
}

export { immediateTransaction as _immediateTransaction };
