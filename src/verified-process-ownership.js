// src/verified-process-ownership.js
// Verified Process Ownership Authority — Prompt #6475
//
// The single source of truth for process ownership and verified termination.
// Before sending any signal, Orbit must prove:
//   - Stable queue-row identity
//   - Project identity
//   - Run token
//   - Launch-attempt identity
//   - Session identity
//   - Recorded runner identity
//   - PID
//   - OS process-start identity
//   - Durable evidence that Orbit created the run
//   - Exact agreement between stored identity and currently observed process
//
// PID agreement alone is INSUFFICIENT because Windows can reuse PIDs.
// Missing, malformed, unavailable, stale, or contradictory ownership = cannot prove ownership.
// Must refuse the signal, preserve the evidence, and surface an ownership incident.

import { verifyProcessIdentity, PROCESS_IDENTITY_RESULTS } from './process-identity-authority.js';
import { observeJobLifecycleEvent, jobLifecycleIdempotencyKey, currentShadowServerInstanceId } from './job-lifecycle-ledger.js';
import { calculateVerifiedRuntimeBudget } from './process-lease-authority.js';
import { randomUUID } from 'node:crypto';
import { spawn } from './managed-child-process.js';
import { auditKill } from './pid-utils.js';
import {
  canonicalOwnershipGrant,
  describeOwnershipTupleMismatch,
  ownershipTupleMismatches,
  registeredOwnershipProcessProof,
} from './ownership-grant-comparator.js';
import { brokerGrantFingerprint } from './broker-control-ledger.js';

export const OWNERSHIP_STATES = Object.freeze({
  INTENT: 'intent',
  REGISTERED: 'registered',
  VERIFIED: 'verified',
  TERMINATED: 'terminated',
  RELEASED: 'released',
  REFUSED: 'refused',
  INCIDENT: 'incident',
});

// ─── Schema ──────────────────────────────────────────────────────────

/**
 * Creates the sole durable authority for billable-runner process ownership.
 * The older agent_cli_processes and active-pids.json stores are compatibility
 * indexes only and can never authorize a signal.
 */
export function ensureProcessOwnershipSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runner_process_ownership (
      queue_row_id INTEGER PRIMARY KEY,
      project TEXT,
      pid INTEGER,
      run_token TEXT,
      intent_token TEXT,
      launch_attempt_id TEXT,
      session_id TEXT,
      runner_type TEXT,
      process_start_identity TEXT,
      server_instance_id TEXT,
      lease_deadline TEXT,
      max_attempt_deadline TEXT,
      configured_budget_ms INTEGER,
      cumulative_consumed_ms INTEGER NOT NULL DEFAULT 0,
      verified_consumed_ms INTEGER,
      active_interval_started_at TEXT,
      cumulative_parked_ms INTEGER NOT NULL DEFAULT 0,
      runtime_paused_at TEXT,
      runtime_budget_migrated_at TEXT,
      runtime_budget_migration_source TEXT,
      runtime_budget_repaired_at TEXT,
      runtime_budget_repair_source TEXT,
      ownership_state TEXT,
      ownership_grant_fingerprint TEXT,
      ownership_grant_version INTEGER,
      ownership_grant_issued_at TEXT,
      registration_evidence_json TEXT,
      last_verified_at TEXT,
      termination_reason TEXT,
      termination_evidence_json TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_runner_process_ownership_state
      ON runner_process_ownership(ownership_state, server_instance_id);
  `);

  // CREATE TABLE IF NOT EXISTS does not extend installations created before
  // cumulative accounting. Keep this additive migration idempotent and bounded.
  const columns = new Set(db.prepare(`PRAGMA table_info(runner_process_ownership)`).all().map(column => column.name));
  const additions = [
    ['configured_budget_ms', 'INTEGER'],
    ['cumulative_consumed_ms', 'INTEGER NOT NULL DEFAULT 0'],
    ['verified_consumed_ms', 'INTEGER'],
    ['active_interval_started_at', 'TEXT'],
    ['cumulative_parked_ms', 'INTEGER NOT NULL DEFAULT 0'],
    ['runtime_paused_at', 'TEXT'],
    ['runtime_budget_migrated_at', 'TEXT'],
    ['runtime_budget_migration_source', 'TEXT'],
    ['runtime_budget_repaired_at', 'TEXT'],
    ['runtime_budget_repair_source', 'TEXT'],
    ['ownership_grant_fingerprint', 'TEXT'],
    ['ownership_grant_version', 'INTEGER'],
    ['ownership_grant_issued_at', 'TEXT'],
  ];
  for (const [name, declaration] of additions) {
    if (!columns.has(name)) db.exec(`ALTER TABLE runner_process_ownership ADD COLUMN ${name} ${declaration}`);
  }

  // Establish a second, evidence-backed authority for consumed runtime. A
  // nullable value means an older row could not be classified safely and its
  // existing cumulative value must be preserved. Zero is safe to backfill
  // universally; positive values require durable ownership evidence.
  db.prepare(`
    UPDATE runner_process_ownership
    SET verified_consumed_ms = 0
    WHERE verified_consumed_ms IS NULL AND COALESCE(cumulative_consumed_ms, 0) = 0
  `).run();

  const migratedColumns = new Set(db.prepare(`PRAGMA table_info(runner_process_ownership)`).all().map(column => column.name));
  const ownershipEvidenceColumns = [
    'pid', 'process_start_identity', 'registration_evidence_json', 'last_verified_at',
  ];
  if (ownershipEvidenceColumns.every(name => migratedColumns.has(name))) {
    db.prepare(`
      UPDATE runner_process_ownership
      SET verified_consumed_ms = MIN(configured_budget_ms, MAX(0, cumulative_consumed_ms))
      WHERE verified_consumed_ms IS NULL
        AND cumulative_consumed_ms > 0
        AND (
          (pid > 0 AND process_start_identity IS NOT NULL AND registration_evidence_json IS NOT NULL)
          OR last_verified_at IS NOT NULL
        )
    `).run();
  }

  const lifecycleTable = db.prepare(`
    SELECT 1 AS present FROM sqlite_master
    WHERE type = 'table' AND name = 'job_lifecycle_events'
  `).get();
  if (lifecycleTable && migratedColumns.has('termination_reason')) {
    // The append-only process_registered receipt is positive proof that an
    // older row had a real agent interval, even if a later retry cleared the
    // current-attempt tuple. Preserve those rows conservatively.
    db.prepare(`
      UPDATE runner_process_ownership
      SET verified_consumed_ms = MIN(configured_budget_ms, MAX(0, cumulative_consumed_ms))
      WHERE verified_consumed_ms IS NULL
        AND cumulative_consumed_ms > 0
        AND EXISTS (
          SELECT 1 FROM job_lifecycle_events events
          WHERE events.queue_row_id = runner_process_ownership.queue_row_id
            AND events.event_type = 'process_registered'
        )
    `).run();

    // Absence alone is not proof because the lifecycle ledger is observational.
    // Repair only explicit pre-registration/launch-failure rows that also lack
    // every ownership receipt and every process_registered event.
    db.prepare(`
      UPDATE runner_process_ownership
      SET cumulative_consumed_ms = 0,
          verified_consumed_ms = 0,
          active_interval_started_at = NULL,
          runtime_budget_repaired_at = CURRENT_TIMESTAMP,
          runtime_budget_repair_source = 'verified-consumption-authority'
      WHERE verified_consumed_ms IS NULL
        AND cumulative_consumed_ms > 0
        AND pid IS NULL
        AND process_start_identity IS NULL
        AND registration_evidence_json IS NULL
        AND last_verified_at IS NULL
        AND (
          termination_reason LIKE 'pre-registration-exit:%'
          OR termination_reason LIKE '%launch%fail%'
          OR termination_reason = 'registration-never-completed'
        )
        AND NOT EXISTS (
          SELECT 1 FROM job_lifecycle_events events
          WHERE events.queue_row_id = runner_process_ownership.queue_row_id
            AND events.event_type = 'process_registered'
        )
    `).run();
  }
}

function positiveBudgetMs(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : null;
}

function clockMs(now = Date.now()) {
  const numeric = typeof now === 'number' ? now : Date.parse(now);
  return Number.isFinite(numeric) ? numeric : Date.now();
}

function parseDurableTimestamp(value) {
  const text = String(value || '').trim();
  if (!text) return NaN;
  // SQLite CURRENT_TIMESTAMP is UTC but omits both `T` and `Z`. Date.parse
  // otherwise treats it as local time and can erase several hours of budget.
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text)
    ? `${text.replace(' ', 'T')}Z`
    : text;
  return Date.parse(normalized);
}

function nonNegativeRuntimeMs(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : null;
}

function registrationEvidenceMatches(row) {
  try {
    const evidence = JSON.parse(row?.registration_evidence_json || 'null');
    return Boolean(evidence?.intentToken && evidence.intentToken === row?.intent_token);
  } catch {
    return false;
  }
}

/**
 * A row registered on handle proof is not yet stamped with an OS start
 * identity. Its registration evidence records that explicitly, so a
 * registered-but-unstamped row is still distinguishable from a corrupt one.
 */
function registrationEvidenceHasHandleProof(row) {
  try {
    return JSON.parse(row?.registration_evidence_json || 'null')?.processHandleProof === true;
  } catch {
    return false;
  }
}

function hasVerifiedOwnerTuple(row) {
  return [OWNERSHIP_STATES.REGISTERED, OWNERSHIP_STATES.VERIFIED].includes(row?.ownership_state)
    && Number(row?.pid) > 0
    // Handle proof is ownership evidence too: it is what authorized the
    // registration. Without this, an unstamped row's live interval would be
    // discarded and its runtime budget would never be consumed.
    && (Boolean(row?.process_start_identity) || registrationEvidenceHasHandleProof(row))
    && registrationEvidenceMatches(row);
}

function durableVerifiedConsumedMs(row) {
  return nonNegativeRuntimeMs(row?.verified_consumed_ms)
    ?? nonNegativeRuntimeMs(row?.cumulative_consumed_ms)
    ?? 0;
}

function runtimeBudgetFromRow(row, now = Date.now()) {
  const runtimeBudget = calculateVerifiedRuntimeBudget({
    configuredBudgetMs: row?.configured_budget_ms,
    cumulativeConsumedMs: durableVerifiedConsumedMs(row),
    // A timestamp by itself is not ownership evidence. Corrupt/stale intent
    // rows must never turn ownerless wall clock into verified agent runtime.
    activeIntervalStartedAt: hasVerifiedOwnerTuple(row) ? row?.active_interval_started_at : null,
    now,
  });
  if (!runtimeBudget.ok) return runtimeBudget;

  const nowMs = clockMs(now);
  const parkedStartedMs = Date.parse(row?.runtime_paused_at || '');
  const hasActivePark = hasVerifiedOwnerTuple(row) && Number.isFinite(parkedStartedMs);
  const parkedIntervalMs = hasActivePark ? Math.max(0, nowMs - parkedStartedMs) : 0;
  const previouslyParkedMs = nonNegativeRuntimeMs(row?.cumulative_parked_ms) ?? 0;

  return {
    ...runtimeBudget,
    cumulativeParkedRuntimeMs: previouslyParkedMs + parkedIntervalMs,
    parkedIntervalMs,
    runtimePausedAt: hasActivePark ? new Date(parkedStartedMs).toISOString() : null,
    paused: hasActivePark,
  };
}

function legacyConfiguredBudgetMs(row) {
  const createdMs = parseDurableTimestamp(row?.created_at);
  const deadlineMs = parseDurableTimestamp(row?.max_attempt_deadline || row?.lease_deadline);
  return Number.isFinite(createdMs) && Number.isFinite(deadlineMs) && deadlineMs > createdMs
    ? Math.floor(deadlineMs - createdMs)
    : null;
}

function closeActiveRuntimeInterval(db, row, now = Date.now()) {
  const budget = runtimeBudgetFromRow(row, now);
  if (!budget.ok) return budget;
  return {
    ...budget,
    persist() {
      db.prepare(`
        UPDATE runner_process_ownership SET
          cumulative_consumed_ms = ?, verified_consumed_ms = ?, active_interval_started_at = NULL,
          updated_at = CURRENT_TIMESTAMP
        WHERE queue_row_id = ? AND active_interval_started_at IS ?
      `).run(
        budget.cumulativeConsumedRuntimeMs,
        budget.cumulativeConsumedRuntimeMs,
        row.queue_row_id,
        row.active_interval_started_at,
      );
    },
  };
}

// ─── Launch intent ───────────────────────────────────────────────────

/**
 * Persists launch intent BEFORE process creation. This is a launch blocker —
 * if it fails, the billable runner must not start.
 */
/**
 * Is the process named by an ownership record still running?
 *
 * Signal 0 tests for existence without delivering anything. EPERM means the
 * process exists but belongs to another user — still alive, so still an owner.
 * A pid that is absent, zero, or unparseable is not a live owner: an ownership
 * record cannot be trusted to outlive the process it names.
 */
const defaultIsProcessLive = (pid) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
};

export function ownershipProcessIsLive(pid, isProcessLive = defaultIsProcessLive) {
  const numeric = Number(pid);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) return false;
  try { return isProcessLive(numeric) === true; }
  catch { return false; }
}

export function establishLaunchIntent(db, {
  queueRowId, project, runToken, launchAttemptId, sessionId,
  runnerType, serverInstanceId, leaseDeadline, maxAttemptDeadline, maxDurationMs,
  now = Date.now(),
  isProcessLive = defaultIsProcessLive,
}) {
  const intentToken = randomUUID();

  try {
    const nowMs = clockMs(now);
    const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(queueRowId);
    if (row && [OWNERSHIP_STATES.REGISTERED, OWNERSHIP_STATES.VERIFIED].includes(row.ownership_state)) {
      // q11147: this refusal used to be unconditional, so an ownership record
      // left behind by an aborted launch blocked its own row FOREVER. Live
      // specimen (parity round 4): a 180s provisioning deadline abandoned the
      // launch, and the retry then refused against a REGISTERED record naming
      // pid 54656 — already dead. The row exhausted 3/3 attempts and published a
      // canonical FAILED verdict for work that never ran once.
      //
      // Section 1.4: record observations, derive conclusions — the process table
      // knows what is alive. A record naming a process that no longer exists is
      // a leftover, not an owner. A record whose process IS alive still refuses,
      // which is the whole purpose of this guard: never double-spawn a billable
      // runner.
      if (ownershipProcessIsLive(row.pid, isProcessLive)) {
        return { ok: false, reason: 'active-ownership-record-exists' };
      }
    }

    const requestedDeadlineMs = Date.parse(maxAttemptDeadline || leaseDeadline || '');
    const requestedBudgetMs = positiveBudgetMs(maxDurationMs)
      || (Number.isFinite(requestedDeadlineMs) ? positiveBudgetMs(requestedDeadlineMs - nowMs) : null);
    const existingBudgetMs = positiveBudgetMs(row?.configured_budget_ms);
    const configuredBudgetMs = existingBudgetMs || requestedBudgetMs;
    if (!configuredBudgetMs) return { ok: false, reason: 'valid-configured-runtime-budget-required' };

    // A legacy inactive failed/paused row has no trustworthy live interval.
    // Backfill once from the configured request and explicitly ignore its stale
    // wall-clock deadline. Persisting configured_budget_ms makes this bounded:
    // every later retry reuses the same ceiling and can never mint it again.
    const cumulativeConsumedMs = existingBudgetMs
      ? Math.min(configuredBudgetMs, durableVerifiedConsumedMs(row))
      : 0;
    const recordedConsumedMs = Math.min(configuredBudgetMs, Math.max(0, Number(row?.cumulative_consumed_ms) || 0));
    const repairedOwnerlessConsumption = Boolean(
      row
      && nonNegativeRuntimeMs(row.verified_consumed_ms) != null
      && recordedConsumedMs !== cumulativeConsumedMs,
    );
    const remainingRuntimeMs = Math.max(0, configuredBudgetMs - cumulativeConsumedMs);
    if (remainingRuntimeMs <= 0) return { ok: false, reason: 'runtime-budget-exhausted-no-retry' };
    const effectiveDeadlineMs = nowMs + remainingRuntimeMs;
    const effectiveDeadline = new Date(effectiveDeadlineMs).toISOString();

    if (row) {
      db.prepare(`
        UPDATE runner_process_ownership SET
          pid = NULL, process_start_identity = NULL, registration_evidence_json = NULL,
          termination_reason = NULL, termination_evidence_json = NULL, last_verified_at = NULL,
          ownership_grant_fingerprint = NULL, ownership_grant_version = NULL,
          ownership_grant_issued_at = NULL,
          run_token = ?, intent_token = ?, launch_attempt_id = ?, session_id = ?, runner_type = ?,
          server_instance_id = ?, lease_deadline = ?, max_attempt_deadline = ?,
          configured_budget_ms = ?, cumulative_consumed_ms = ?, verified_consumed_ms = ?,
          active_interval_started_at = NULL, runtime_paused_at = NULL,
          runtime_budget_migrated_at = COALESCE(runtime_budget_migrated_at, CURRENT_TIMESTAMP),
          runtime_budget_migration_source = COALESCE(runtime_budget_migration_source, ?),
          runtime_budget_repaired_at = CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE runtime_budget_repaired_at END,
          runtime_budget_repair_source = CASE WHEN ? THEN 'verified-consumption-authority' ELSE runtime_budget_repair_source END,
          ownership_state = ?, updated_at = CURRENT_TIMESTAMP,
          project = COALESCE(project, ?)
        WHERE queue_row_id = ?
      `).run(
        runToken, intentToken, launchAttemptId, sessionId, runnerType,
        serverInstanceId, effectiveDeadline, effectiveDeadline,
        configuredBudgetMs, cumulativeConsumedMs, cumulativeConsumedMs,
        existingBudgetMs ? 'native-cumulative' : 'legacy-inactive-explicit-retry',
        repairedOwnerlessConsumption ? 1 : 0, repairedOwnerlessConsumption ? 1 : 0,
        OWNERSHIP_STATES.INTENT, project, queueRowId,
      );
    } else {
      db.prepare(`
        INSERT INTO runner_process_ownership (
          queue_row_id, project, run_token, intent_token, launch_attempt_id, session_id,
          runner_type, server_instance_id, lease_deadline, max_attempt_deadline,
          configured_budget_ms, cumulative_consumed_ms, verified_consumed_ms, active_interval_started_at,
          runtime_budget_migrated_at, runtime_budget_migration_source,
          ownership_state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, CURRENT_TIMESTAMP, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `).run(
        queueRowId, project, runToken, intentToken, launchAttemptId, sessionId,
        runnerType, serverInstanceId, effectiveDeadline, effectiveDeadline,
        configuredBudgetMs, 'native-cumulative', OWNERSHIP_STATES.INTENT,
      );
    }

    return {
      ok: true,
      intentToken,
      leaseDeadline: effectiveDeadline,
      maxAttemptDeadline: effectiveDeadline,
      configuredBudgetMs,
      cumulativeConsumedRuntimeMs: cumulativeConsumedMs,
      remainingRuntimeMs,
    };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

// ─── Immutable ownership grant ───────────────────────────────────────

/**
 * Mint the ONE authoritative ownership grant for this launch attempt and
 * persist its fingerprint BEFORE the broker is asked to install it.
 *
 * #7222 -- the grant used to exist only in memory. `establishPtyGrantAuthority`
 * handed the broker a tuple built from the launch-intent deadlines, and then
 * `attachProcessIdentity` recomputed `lease_deadline`/`max_attempt_deadline`
 * from `Date.now()` at registration. The two therefore disagreed by exactly the
 * spawn-to-registration latency -- 541ms on q909, 440ms on q901 -- and every
 * later termination request carried the recomputed tuple the broker had never
 * accepted. Both SIGTERM and SIGKILL came back `termination-grant-mismatched`,
 * so a finished session could not be stopped at all.
 *
 * The fix is structural, not tolerant: the grant is frozen here, its
 * fingerprint is written to the durable row, and registration may only proceed
 * against that exact fingerprint. Re-minting the identical grant is idempotent
 * (a retried install must not be refused); minting a DIFFERENT grant over an
 * issued one is refused outright, which is the replay fence.
 *
 * Runtime accounting -- consumed/parked milliseconds, the active interval, the
 * review checkpoint -- stays mutable and lives in other columns entirely. Only
 * process identity is frozen.
 */
export function mintProcessOwnershipGrant(db, { queueRowId, intentToken, grant, now = Date.now() } = {}) {
  const authoritative = canonicalOwnershipGrant(grant);
  if (!authoritative) return { ok: false, reason: 'authoritative-ownership-grant-required' };
  if (!intentToken) return { ok: false, reason: 'launch-intent-token-required' };
  try {
    const row = db.prepare(`
      SELECT * FROM runner_process_ownership
      WHERE queue_row_id = ? AND intent_token = ?
    `).get(Number(queueRowId), intentToken);
    if (!row) return { ok: false, reason: 'launch-intent-not-found-or-invalid-state' };
    if (row.ownership_state !== OWNERSHIP_STATES.INTENT) {
      return { ok: false, reason: 'launch-intent-not-found-or-invalid-state' };
    }
    // The grant must describe the row it is minted from. Everything except the
    // pid and the OS start identity already exists durably at intent time, so a
    // disagreement here means the caller assembled a tuple from somewhere else.
    // pid and processStartIdentity come from the spawn, not the row, so they
    // carry over from the grant unchanged and are fenced at registration.
    const durable = {
      ...authoritative,
      queueRowId: Number(row.queue_row_id),
      project: String(row.project || ''),
      runToken: String(row.run_token || ''),
      intentToken: String(row.intent_token || ''),
      launchAttemptId: String(row.launch_attempt_id || ''),
      sessionId: String(row.session_id || ''),
      runnerType: String(row.runner_type || ''),
      serverInstanceId: String(row.server_instance_id || ''),
      leaseDeadline: String(row.lease_deadline || ''),
      maxAttemptDeadline: String(row.max_attempt_deadline || ''),
    };
    const divergence = describeOwnershipTupleMismatch(authoritative, durable);
    if (divergence) {
      return {
        ok: false,
        reason: 'authoritative-ownership-grant-mismatch',
        mismatches: divergence.fields,
        detail: divergence.detail,
      };
    }
    const fingerprint = brokerGrantFingerprint(authoritative);
    const issued = String(row.ownership_grant_fingerprint || '');
    if (issued && issued !== fingerprint) {
      return { ok: false, reason: 'ownership-grant-already-issued', grantFingerprint: issued };
    }
    if (issued === fingerprint) {
      return {
        ok: true,
        replayed: true,
        grant: authoritative,
        grantFingerprint: fingerprint,
        grantVersion: Number(row.ownership_grant_version) || 1,
      };
    }
    const issuedAt = new Date(clockMs(now)).toISOString();
    const result = db.prepare(`
      UPDATE runner_process_ownership SET
        ownership_grant_fingerprint = ?, ownership_grant_version = 1,
        ownership_grant_issued_at = ?, updated_at = CURRENT_TIMESTAMP
      WHERE queue_row_id = ? AND intent_token = ? AND ownership_state = ?
        AND ownership_grant_fingerprint IS NULL
    `).run(fingerprint, issuedAt, Number(queueRowId), intentToken, OWNERSHIP_STATES.INTENT);
    if (result.changes === 0) return { ok: false, reason: 'ownership-grant-not-issuable' };
    return { ok: true, replayed: false, grant: authoritative, grantFingerprint: fingerprint, grantVersion: 1, issuedAt };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

// ─── Process identity attachment ─────────────────────────────────────

/**
 * Called after spawn, before prompt delivery. Updates the ownership row to
 * 'registered' with PID and OS process-start identity.
 * If this fails, the caller must terminate the newly created process
 * (whose identity is still locally known) and never send the prompt.
 */
export function attachProcessIdentity(db, {
  queueRowId, intentToken, pid, processStartIdentity, registrationEvidence,
  authoritativeGrant = null,
  now = Date.now(),
}) {
  if (!intentToken) return { ok: false, reason: 'launch-intent-token-required' };
  try {
    const row = db.prepare(`
      SELECT * FROM runner_process_ownership
      WHERE queue_row_id = ? AND intent_token = ? AND ownership_state = ?
    `).get(queueRowId, intentToken, OWNERSHIP_STATES.INTENT);
    if (!row) return { ok: false, reason: 'launch-intent-not-found-or-invalid-state' };

    // #7222 -- IDENTITY IS FROZEN HERE, NOT RECOMPUTED.
    //
    // These two columns are grant fields: the broker matched them byte for byte
    // when it accepted the grant, and every later termination request repeats
    // them. Registration used to overwrite both with `Date.now() + remaining`,
    // which silently minted a second, different grant a few hundred
    // milliseconds after the broker had already accepted the first. Keep the
    // durable values exactly as minted and let the mutable runtime accounting
    // below carry the moving parts.
    const issuedFingerprint = String(row.ownership_grant_fingerprint || '');
    const supplied = authoritativeGrant ? canonicalOwnershipGrant(authoritativeGrant) : null;
    if (issuedFingerprint && !supplied) {
      return { ok: false, reason: 'authoritative-ownership-grant-required' };
    }
    if (supplied) {
      if (Number(supplied.pid) !== Number(pid)) {
        return { ok: false, reason: 'authoritative-ownership-grant-mismatch', mismatches: ['pid'] };
      }
      if (issuedFingerprint && brokerGrantFingerprint(supplied) !== issuedFingerprint) {
        // The row cannot hold a pid or a start identity before this write, so
        // compare against what it does hold and let the grant supply the rest.
        const divergence = describeOwnershipTupleMismatch(supplied, {
          ...row,
          pid: supplied.pid,
          process_start_identity: supplied.processStartIdentity,
        });
        return {
          ok: false,
          reason: 'authoritative-ownership-grant-mismatch',
          mismatches: divergence?.fields || ['grantFingerprint'],
          detail: divergence?.detail || 'issued grant fingerprint does not match the supplied grant',
        };
      }
      if (supplied.leaseDeadline !== String(row.lease_deadline || '')
        || supplied.maxAttemptDeadline !== String(row.max_attempt_deadline || '')) {
        return {
          ok: false,
          reason: 'authoritative-ownership-grant-mismatch',
          mismatches: ['leaseDeadline', 'maxAttemptDeadline'],
        };
      }
    }

    const nowMs = clockMs(now);
    const budget = runtimeBudgetFromRow(row, nowMs);
    if (!budget.ok) return budget;
    if (budget.exhausted) return { ok: false, reason: 'runtime-budget-exhausted-before-registration' };
    const activeIntervalStartedAt = new Date(nowMs).toISOString();
    // Mutable accounting only. It schedules nothing durable and is never an
    // identity field, so it deliberately does NOT touch lease_deadline.
    const activeDeadline = new Date(nowMs + budget.remainingRuntimeMs).toISOString();
    const result = db.prepare(`
      UPDATE runner_process_ownership SET
        pid = ?, process_start_identity = ?, registration_evidence_json = ?,
        active_interval_started_at = ?,
        ownership_state = ?, updated_at = CURRENT_TIMESTAMP
      WHERE queue_row_id = ? AND intent_token = ? AND ownership_state = ?
        AND lease_deadline IS ? AND max_attempt_deadline IS ?
        AND ownership_grant_fingerprint IS ?
    `).run(
      pid, processStartIdentity, JSON.stringify({ ...(registrationEvidence || {}), intentToken }),
      activeIntervalStartedAt,
      OWNERSHIP_STATES.REGISTERED, queueRowId, intentToken, OWNERSHIP_STATES.INTENT,
      row.lease_deadline, row.max_attempt_deadline, row.ownership_grant_fingerprint,
    );

    if (result.changes === 0) {
      return { ok: false, reason: 'launch-intent-not-found-or-invalid-state' };
    }
    return {
      ok: true,
      leaseDeadline: row.lease_deadline,
      maxAttemptDeadline: row.max_attempt_deadline,
      grantFingerprint: issuedFingerprint || null,
      runtimeBudget: {
        ...budget,
        activeIntervalStartedAt,
        activeIntervalMs: 0,
        activeDeadline,
      },
    };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

/**
 * The lazy half of registration: write the OS start identity onto a row that
 * was registered on live-handle proof. Guarded so it can only ever fill a hole
 * -- it cannot overwrite an existing identity, move a pid, or revive a closed
 * row -- and it is called exactly once, with no retry behind it.
 */
export function attachProcessStartIdentity(db, {
  queueRowId, intentToken, pid, processStartIdentity,
}) {
  if (!intentToken || !processStartIdentity) return { ok: false, reason: 'launch-intent-token-required' };
  try {
    const result = db.prepare(`
      UPDATE runner_process_ownership SET
        process_start_identity = ?, updated_at = CURRENT_TIMESTAMP
      WHERE queue_row_id = ? AND intent_token = ? AND pid = ?
        AND process_start_identity IS NULL
        AND ownership_state IN (?, ?)
    `).run(
      processStartIdentity, queueRowId, intentToken, pid,
      OWNERSHIP_STATES.REGISTERED, OWNERSHIP_STATES.VERIFIED,
    );
    return result.changes > 0
      ? { ok: true, processStartIdentity }
      : { ok: false, reason: 'process-start-identity-not-stampable' };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

export function releaseProcessOwnership(db, {
  queueRowId, pid = null, runToken, intentToken, launchAttemptId, sessionId,
  processStartIdentity = null, serverInstanceId, reason = 'process-exited', now = Date.now(),
}) {
  try {
    // An ownership grant issued on handle proof has no start identity, and the
    // row may have been stamped lazily since. Match on what the grant actually
    // holds; run token, launch attempt, session and server instance below still
    // fence the row exactly.
    const identityText = String(processStartIdentity || '');
    const identitySql = pid == null
      ? `pid IS NULL AND intent_token = ?`
      : identityText
        ? `pid = ? AND process_start_identity = ? AND intent_token = ?`
        : `pid = ? AND intent_token = ?`;
    const identityArgs = pid == null
      ? [intentToken]
      : identityText
        ? [pid, identityText, intentToken]
        : [pid, intentToken];
    const row = db.prepare(`
      SELECT * FROM runner_process_ownership
      WHERE queue_row_id = ? AND ${identitySql}
        AND run_token = ? AND launch_attempt_id = ? AND session_id = ? AND server_instance_id = ?
        AND ownership_state IN (?, ?, ?)
    `).get(
      queueRowId, ...identityArgs,
      runToken, launchAttemptId, sessionId, serverInstanceId,
      OWNERSHIP_STATES.INTENT, OWNERSHIP_STATES.REGISTERED, OWNERSHIP_STATES.VERIFIED,
    );
    if (!row) return { ok: false, reason: 'active-ownership-record-not-found' };
    const budget = runtimeBudgetFromRow(row, now);
    const consumed = budget.ok ? budget.cumulativeConsumedRuntimeMs : Math.max(0, Number(row.cumulative_consumed_ms) || 0);
    const parked = budget.ok ? budget.cumulativeParkedRuntimeMs : Math.max(0, Number(row.cumulative_parked_ms) || 0);
    const result = db.prepare(`
      UPDATE runner_process_ownership SET
        ownership_state = ?, termination_reason = COALESCE(termination_reason, ?),
        cumulative_consumed_ms = ?, verified_consumed_ms = ?, active_interval_started_at = NULL,
        cumulative_parked_ms = ?, runtime_paused_at = NULL,
        updated_at = CURRENT_TIMESTAMP
      WHERE queue_row_id = ?
        AND ${identitySql}
        AND run_token = ? AND launch_attempt_id = ? AND session_id = ? AND server_instance_id = ?
        AND ownership_state IN (?, ?, ?)
    `).run(
      OWNERSHIP_STATES.RELEASED, reason, consumed, consumed, parked, queueRowId,
      ...identityArgs,
      runToken, launchAttemptId, sessionId, serverInstanceId,
      OWNERSHIP_STATES.INTENT, OWNERSHIP_STATES.REGISTERED, OWNERSHIP_STATES.VERIFIED,
    );
    return result.changes > 0
      ? { ok: true, runtimeBudget: budget.ok ? { ...budget, activeIntervalClosedAt: new Date(clockMs(now)).toISOString() } : null }
      : { ok: false, reason: 'active-ownership-record-not-found' };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

/**
 * Stop the billable interval for a live runner that has explicitly asked the
 * operator a question. The process remains owned and monitored; only verified
 * work time stops accruing. This is an accounting transition, not a watcher.
 */
export function pauseProcessRuntimeBudget(db, { queueRowId, now = Date.now() } = {}) {
  try {
    const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(queueRowId);
    if (!row) return { ok: false, reason: 'missing-ownership-record' };
    if (![OWNERSHIP_STATES.REGISTERED, OWNERSHIP_STATES.VERIFIED].includes(row.ownership_state)) {
      return { ok: false, reason: 'ownership-not-active' };
    }
    if (row.runtime_paused_at) return { ok: true, changed: false, runtimeBudget: runtimeBudgetFromRow(row, now) };
    if (!row.active_interval_started_at) return { ok: false, reason: 'runtime-interval-not-active' };

    const budget = runtimeBudgetFromRow(row, now);
    if (!budget.ok) return budget;
    const pausedAt = new Date(clockMs(now)).toISOString();
    const result = db.prepare(`
      UPDATE runner_process_ownership SET
        cumulative_consumed_ms = ?, verified_consumed_ms = ?, active_interval_started_at = NULL,
        runtime_paused_at = ?, updated_at = CURRENT_TIMESTAMP
      WHERE queue_row_id = ? AND ownership_state IN (?, ?)
        AND active_interval_started_at IS ? AND runtime_paused_at IS NULL
    `).run(
      budget.cumulativeConsumedRuntimeMs,
      budget.cumulativeConsumedRuntimeMs,
      pausedAt,
      queueRowId,
      OWNERSHIP_STATES.REGISTERED,
      OWNERSHIP_STATES.VERIFIED,
      row.active_interval_started_at,
    );
    if (result.changes !== 1) return { ok: false, reason: 'runtime-pause-compare-and-set-mismatch' };
    return {
      ok: true,
      changed: true,
      runtimeBudget: {
        ...budget,
        activeIntervalStartedAt: null,
        activeIntervalMs: 0,
        activeDeadline: null,
        runtimePausedAt: pausedAt,
        paused: true,
      },
    };
  } catch (error) {
    return { ok: false, reason: 'runtime-pause-database-error', error: error.message };
  }
}

/**
 * Resume a previously paused billable interval after the operator supplies the
 * requested input. Parked time is durable audit information, never billable.
 */
export function resumeProcessRuntimeBudget(db, { queueRowId, now = Date.now() } = {}) {
  try {
    const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(queueRowId);
    if (!row) return { ok: false, reason: 'missing-ownership-record' };
    if (![OWNERSHIP_STATES.REGISTERED, OWNERSHIP_STATES.VERIFIED].includes(row.ownership_state)) {
      return { ok: false, reason: 'ownership-not-active' };
    }
    if (!row.runtime_paused_at) return { ok: false, reason: 'runtime-not-paused' };

    const budget = runtimeBudgetFromRow(row, now);
    if (!budget.ok) return budget;
    const resumedAt = new Date(clockMs(now)).toISOString();
    const activeDeadline = new Date(clockMs(now) + budget.remainingRuntimeMs).toISOString();
    const result = db.prepare(`
      UPDATE runner_process_ownership SET
        cumulative_parked_ms = ?, runtime_paused_at = NULL,
        active_interval_started_at = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE queue_row_id = ? AND ownership_state IN (?, ?)
        AND runtime_paused_at IS ? AND active_interval_started_at IS NULL
    `).run(
      budget.cumulativeParkedRuntimeMs,
      resumedAt,
      queueRowId,
      OWNERSHIP_STATES.REGISTERED,
      OWNERSHIP_STATES.VERIFIED,
      row.runtime_paused_at,
    );
    if (result.changes !== 1) return { ok: false, reason: 'runtime-resume-compare-and-set-mismatch' };
    return {
      ok: true,
      changed: true,
      runtimeBudget: {
        ...budget,
        activeIntervalStartedAt: resumedAt,
        activeIntervalMs: 0,
        activeDeadline,
        parkedIntervalMs: 0,
        runtimePausedAt: null,
        paused: false,
      },
    };
  } catch (error) {
    return { ok: false, reason: 'runtime-resume-database-error', error: error.message };
  }
}

/**
 * One-time lazy migration for a legacy row whose exact process identity has
 * just been proven live. updated_at is the closest durable legacy fact to the
 * registration transition; using it avoids charging time from an earlier
 * failed intent while preserving the currently active process interval.
 */
export function migrateVerifiedActiveRuntimeBudget(db, row, { now = Date.now() } = {}) {
  if (!row) return { ok: false, reason: 'ownership-record-required' };
  if (positiveBudgetMs(row.configured_budget_ms)) {
    return { ok: true, row, runtimeBudget: runtimeBudgetFromRow(row, now), migrated: false };
  }
  const configuredBudgetMs = legacyConfiguredBudgetMs(row);
  if (!configuredBudgetMs) return { ok: false, reason: 'legacy-runtime-budget-indeterminate' };
  const nowMs = clockMs(now);
  const transitionMs = parseDurableTimestamp(row.updated_at);
  const activeStartedMs = Number.isFinite(transitionMs) ? Math.min(nowMs, transitionMs) : nowMs;
  const activeIntervalStartedAt = new Date(activeStartedMs).toISOString();
  const budget = calculateVerifiedRuntimeBudget({
    configuredBudgetMs,
    cumulativeConsumedMs: 0,
    activeIntervalStartedAt,
    now: nowMs,
  });
  if (!budget.ok) return budget;
  const activeDeadline = budget.activeDeadline;
  const result = db.prepare(`
    UPDATE runner_process_ownership SET
      configured_budget_ms = ?, cumulative_consumed_ms = 0, verified_consumed_ms = 0,
      active_interval_started_at = ?, lease_deadline = ?, max_attempt_deadline = ?,
      runtime_budget_migrated_at = CURRENT_TIMESTAMP,
      runtime_budget_migration_source = 'legacy-verified-active',
      updated_at = CURRENT_TIMESTAMP
    WHERE queue_row_id = ? AND configured_budget_ms IS NULL
  `).run(
    configuredBudgetMs, activeIntervalStartedAt, activeDeadline, activeDeadline,
    row.queue_row_id,
  );
  const migratedRow = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(row.queue_row_id);
  return {
    ok: true,
    row: migratedRow,
    runtimeBudget: runtimeBudgetFromRow(migratedRow, nowMs),
    migrated: result.changes > 0,
  };
}

/**
 * Durable authorization input for Phase 1.7. The budget is usable only when
 * the complete in-memory ownership grant still exactly matches the active DB
 * tuple; a stale entry can therefore never authorize termination.
 */
export function readProcessRuntimeBudget(db, {
  queueRowId, pid, expectedOwnership, now = Date.now(),
} = {}) {
  try {
    const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(queueRowId);
    if (!row) return { ok: false, reason: 'missing-ownership-record' };
    if (![OWNERSHIP_STATES.REGISTERED, OWNERSHIP_STATES.VERIFIED].includes(row.ownership_state)) {
      return { ok: false, reason: 'ownership-not-active' };
    }
    if (Number(row.pid) !== Number(pid)) return { ok: false, reason: 'pid-mismatch' };
    const mismatches = expectedOwnership
      ? ownershipTupleMismatches(row, expectedOwnership)
      : [];
    if (mismatches.length) return { ok: false, reason: 'ownership-tuple-mismatch', mismatches };
    const runtimeBudget = runtimeBudgetFromRow(row, now);
    if (!runtimeBudget.ok) return runtimeBudget;
    return {
      ok: true,
      ...runtimeBudget,
      ownershipState: row.ownership_state,
      queueRowId: row.queue_row_id,
      pid: row.pid,
      migrationSource: row.runtime_budget_migration_source || null,
    };
  } catch (error) {
    return { ok: false, reason: 'runtime-budget-database-error', error: error.message };
  }
}

export function readActiveProcessOwnershipGrant(db, {
  queueRowId, pid, serverInstanceId, allowReleased = false,
} = {}) {
  try {
    const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(queueRowId);
    if (!row) return { ok: false, reason: 'missing-ownership-record' };
    if (![OWNERSHIP_STATES.REGISTERED, OWNERSHIP_STATES.VERIFIED,
      ...(allowReleased ? [OWNERSHIP_STATES.RELEASED] : [])].includes(row.ownership_state)) {
      return { ok: false, reason: 'ownership-not-active' };
    }
    if (Number(row.pid) !== Number(pid)) return { ok: false, reason: 'pid-mismatch' };
    if (serverInstanceId && String(row.server_instance_id || '') !== String(serverInstanceId)) {
      return { ok: false, reason: 'server-instance-mismatch' };
    }
    const required = [
      'project', 'run_token', 'intent_token', 'launch_attempt_id', 'session_id',
      'runner_type', 'server_instance_id', 'lease_deadline',
      'max_attempt_deadline',
    ];
    const missing = required.filter(field => !row[field]);
    if (!row.process_start_identity && !registeredOwnershipProcessProof(row)) missing.push('process_start_identity');
    if (missing.length) return { ok: false, reason: `incomplete-ownership-record:${missing.join(',')}` };
    return {
      ok: true,
      ownership: Object.freeze({
        queueRowId: Number(row.queue_row_id),
        project: row.project,
        runToken: row.run_token,
        intentToken: row.intent_token,
        launchAttemptId: row.launch_attempt_id,
        sessionId: row.session_id,
        runnerType: row.runner_type,
        pid: Number(row.pid),
        processStartIdentity: row.process_start_identity,
        serverInstanceId: row.server_instance_id,
        leaseDeadline: row.lease_deadline,
        maxAttemptDeadline: row.max_attempt_deadline,
        configuredBudgetMs: positiveBudgetMs(row.configured_budget_ms),
        cumulativeConsumedRuntimeMs: Math.max(0, Number(row.cumulative_consumed_ms) || 0),
        activeIntervalStartedAt: row.active_interval_started_at || null,
        cumulativeParkedRuntimeMs: Math.max(0, Number(row.cumulative_parked_ms) || 0),
        runtimePausedAt: row.runtime_paused_at || null,
      }),
    };
  } catch (error) {
    return { ok: false, reason: 'ownership-grant-database-error', error: error.message };
  }
}

// ─── Ownership verification ──────────────────────────────────────────

/**
 * Loads the durable tuple, validates all fields agree, compares exact PID and
 * OS process-start identity. Uses verifyProcessIdentity for the OS-level check.
 *
 * Returns { verified: true, tuple, evidence } or { verified: false, reason, evidence }.
 */
export async function verifyOwnership(db, { queueRowId, pid, verifyImpl, revalidate = null }) {
  const verify = verifyImpl || verifyProcessIdentity;

  try {
    const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(queueRowId);

    if (!row) {
      return { verified: false, reason: 'missing-ownership-record', evidence: { queueRowId, pid } };
    }

    const evidence = {
      queueRowId, pid,
      storedPid: row.pid,
      storedState: row.ownership_state,
      storedIdentity: row.process_start_identity,
    };

    // State gates
    if (![OWNERSHIP_STATES.REGISTERED, OWNERSHIP_STATES.VERIFIED].includes(row.ownership_state)) {
      return { verified: false, reason: 'ownership-state-invalid', evidence };
    }

    // Required identity fields
    if (!row.pid) return { verified: false, reason: 'missing-pid', evidence };
    if (!row.project) return { verified: false, reason: 'missing-project', evidence };
    if (!row.run_token) return { verified: false, reason: 'missing-run-token', evidence };
    if (!row.intent_token) return { verified: false, reason: 'missing-intent-token', evidence };
    if (!row.session_id) return { verified: false, reason: 'missing-session-id', evidence };
    if (!row.launch_attempt_id) return { verified: false, reason: 'missing-launch-attempt-id', evidence };
    if (!row.runner_type) return { verified: false, reason: 'missing-runner-type', evidence };
    if (!row.server_instance_id) return { verified: false, reason: 'missing-server-instance-id', evidence };
    if (!Number.isFinite(Date.parse(row.lease_deadline || ''))) return { verified: false, reason: 'missing-or-invalid-lease-deadline', evidence };
    if (!Number.isFinite(Date.parse(row.max_attempt_deadline || ''))) return { verified: false, reason: 'missing-or-invalid-attempt-deadline', evidence };
    let registrationEvidence = null;
    try { registrationEvidence = JSON.parse(row.registration_evidence_json || 'null'); } catch { /* invalid below */ }
    if (registrationEvidence?.intentToken !== row.intent_token) {
      return { verified: false, reason: 'registration-evidence-mismatch', evidence };
    }

    // PID agreement
    if (Number(row.pid) !== Number(pid)) return { verified: false, reason: 'pid-mismatch', evidence };

    // OS-level identity check (async).
    //
    // #6802 -- the run token was already sitting in this row and was never
    // handed to the authority, so tier 1 (the live child handle Orbit itself
    // holds) could not match and EVERY termination fell through to signal-zero
    // plus a WMI probe. That is why the log filled with
    // `[process-kill] ... INSPECTOR_REQUEST_TIMEOUT`. Passing it can only ADD a
    // fast path: tier 1 requires BOTH a token match and a live handle, and any
    // mismatch falls through to exactly the previous behaviour.
    const identityResult = await verify({
      pid: Number(pid),
      expectedStartedAt: row.process_start_identity || null,
      expectedRegistrationToken: row.run_token,
    });
    if (revalidate && !revalidate()) return { verified: false, reason: 'stale-maintenance-candidate', evidence };

    // A row registered on handle proof is not stamped yet. It is verifiable
    // ONLY through tier 1. This does not weaken fail-closed (#6475b): with no
    // stored identity the authority's tier 2 can never return
    // LIVE_SAME_PROCESS, so an unproven row still refuses -- fail-closed is
    // being SATISFIED by better evidence, not relaxed.
    if (!row.process_start_identity
      && identityResult !== PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS
      && identityResult !== PROCESS_IDENTITY_RESULTS.DEAD) {
      return { verified: false, reason: 'missing-process-start-identity', evidence };
    }

    if (identityResult === PROCESS_IDENTITY_RESULTS.PID_REUSED) {
      return { verified: false, reason: 'process-identity-mismatch', evidence };
    }
    if (identityResult === PROCESS_IDENTITY_RESULTS.UNKNOWN) {
      return { verified: false, reason: 'process-identity-unknown', evidence };
    }
    if (identityResult === PROCESS_IDENTITY_RESULTS.DEAD) {
      return { verified: false, reason: 'process-gone', evidence };
    }

    // Exact agreement verified — update timestamp (fail-safe).
    try {
      db.prepare(`UPDATE runner_process_ownership SET last_verified_at = CURRENT_TIMESTAMP, ownership_state = ? WHERE queue_row_id = ?`)
        .run(OWNERSHIP_STATES.VERIFIED, queueRowId);
    } catch (_ignored) { /* fail-safe: timestamp update failure must not block verification */ }

    return { verified: true, tuple: row, evidence };
  } catch (error) {
    return { verified: false, reason: 'database-error', evidence: { error: error.message } };
  }
}

// ─── Verified termination ────────────────────────────────────────────

const defaultKillImpl = (pid, signal) => {
  try { process.kill(pid, signal); return true; } catch { return false; }
};

// Windows has no POSIX signals — `process.kill(pid, 'SIGKILL')` against a
// pwsh/cmd wrapper process does not touch its child tree, and can throw
// outright against the wrapper itself. `taskkill /F /T` force-kills the
// process AND every descendant it owns. Exit code 0 means it killed
// something; 128 means "not found", i.e. the process is already gone —
// both are an acceptable outcome for the escalation rung. Any other exit
// code (permissions, etc.) is treated as refused, same as a thrown signal.
const defaultForceKillImpl = (pid) => new Promise(resolve => {
  let child;
  auditKill('verified-ownership-taskkill', pid);
  try {
    child = spawn('taskkill', ['/PID', String(pid), '/F', '/T'], { stdio: 'ignore' });
  } catch {
    resolve(false);
    return;
  }
  child.on('error', () => resolve(false));
  child.on('exit', (code) => resolve(code === 0 || code === 128));
});

/**
 * The single production termination authority for billable runners.
 *
 * Steps:
 * 1. Load + verify durable ownership tuple
 * 2. If missing/contradictory → refuse, record incident, return failure
 * 3. Record Phase 0 graceful_stop_requested event
 * 4. SIGTERM / typed cancellation — a refusal here (e.g. Windows throwing
 *    against a PTY wrapper) is recorded as an incident but does NOT abort;
 *    escalation below exists precisely for this case
 * 5. Wait graceMs (default 5000)
 * 6. Reverify exact identity — if PID now different process → do NOT escalate
 * 7. Escalate only if same owned process remains (POSIX process-group SIGKILL,
 *    or on Windows taskkill /PID <pid> /F /T for a real tree kill)
 * 8. Record final outcome
 * 9. Update runner_process_ownership row
 */
export async function terminateVerifiedOrbitProcess(db, {
  queueRowId, pid, reason, policy,
  expectedOwnership,
  killImpl = defaultKillImpl,
  forceKillImpl,
  verifyImpl,
  graceMs = 5000,
  platform = process.platform,
  log = console.log,
  revalidate = null,
}) {
  const verify = verifyImpl || verifyProcessIdentity;
  const verification = await verifyOwnership(db, { queueRowId, pid, verifyImpl: verify, revalidate });
  // A maintenance finding may have been adopted/resumed during OS inspection.
  // Refuse before any authority write, including the process-gone outcome.
  if (revalidate && !revalidate()) return { ok: false, reason: 'stale-maintenance-candidate' };

  if (!verification.verified) {
    if (verification.reason === 'process-gone') {
      try {
        const goneRow = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ? AND pid = ?`).get(queueRowId, Number(pid));
        const closedBudget = goneRow ? closeActiveRuntimeInterval(db, goneRow) : null;
        closedBudget?.persist?.();
        db.prepare(`UPDATE runner_process_ownership SET ownership_state = ?, termination_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE queue_row_id = ? AND pid = ?`)
          .run(OWNERSHIP_STATES.RELEASED, 'observed_gone_without_signal_evidence', queueRowId, Number(pid));
      } catch { /* fail-safe */ }
      _emitOwnershipEvent(queueRowId, 'process_absent_observed', reason, {
        ...verification.evidence,
        signalEvidence: false,
      });
      return {
        ok: true,
        terminated: false,
        alreadyGone: true,
        signalEvidence: false,
        evidence: verification.evidence,
      };
    }
    if ([OWNERSHIP_STATES.RELEASED, OWNERSHIP_STATES.TERMINATED].includes(verification.evidence?.storedState)) {
      return { ok: false, reason: 'ownership-not-active', evidence: verification.evidence };
    }
    // #6535 — an incident is a PROOF that the record is contradicted. These two
    // reasons prove nothing: they say the inspector could not answer THIS TIME.
    // 'process-identity-unknown' is returned when the Windows process inspector
    // times out (INSPECTOR_REQUEST_TIMEOUT under event-loop pressure), and
    // 'database-error' is the catch-all around the lookup itself. Quarantining on
    // them made a transient timeout PERMANENT: incident is a sink — the state gate
    // above refuses every later attempt, releaseProcessOwnership omits it so even a
    // natural exit cannot clear it, and reconcilePriorInstanceProcesses cannot see
    // it. Orbit could then not kill its own child; the runner never exited, so
    // handleProcessExit never ran, so integration never ran, and the work stranded
    // on its run branch. Measured 2026-08-20: q10812 and q10810, one hour of refusals
    // each, and a shutdown that reported survivors:3 complete:false and restarted.
    // The signal is STILL refused here — nothing is killed on unproven identity, so
    // the protection this guard exists for is unchanged. The record simply stays
    // verifiable so the next attempt re-probes instead of reading a frozen verdict.
    const UNPROVEN_REFUSALS = new Set(['process-identity-unknown', 'database-error']);
    if (UNPROVEN_REFUSALS.has(verification.reason)) {
      _emitOwnershipEvent(queueRowId, 'ownership_refused', reason, verification.evidence);
      return { ok: false, reason: verification.reason, evidence: verification.evidence };
    }
    recordOwnershipIncident(db, { queueRowId, pid, reason: verification.reason, evidence: verification.evidence });
    _emitOwnershipEvent(queueRowId, 'ownership_refused', reason, verification.evidence);
    return { ok: false, reason: verification.reason, evidence: verification.evidence };
  }

  const { tuple } = verification;
  if (expectedOwnership) {
    const mismatches = ownershipTupleMismatches(tuple, expectedOwnership);
    if (mismatches.length) {
      const evidence = { pid, mismatches, expectedOwnership };
      recordOwnershipIncident(db, { queueRowId, pid, reason: 'ownership-tuple-mismatch', evidence });
      _emitOwnershipEvent(queueRowId, 'ownership_refused', reason, evidence);
      return { ok: false, reason: 'ownership-tuple-mismatch', evidence };
    }
  }

  const runtimeBudget = runtimeBudgetFromRow(tuple);
  const runtimeBudgetEvidence = runtimeBudget.ok ? {
    configuredBudgetMs: runtimeBudget.configuredBudgetMs,
    cumulativeConsumedRuntimeMs: runtimeBudget.cumulativeConsumedRuntimeMs,
    activeInterval: {
      startedAt: runtimeBudget.activeIntervalStartedAt,
      elapsedMs: runtimeBudget.activeIntervalMs,
    },
    remainingRuntimeMs: runtimeBudget.remainingRuntimeMs,
    exhausted: runtimeBudget.exhausted,
    terminationAuthorizedReason: reason,
  } : {
    configuredBudgetMs: null,
    cumulativeConsumedRuntimeMs: null,
    activeInterval: null,
    remainingRuntimeMs: null,
    exhausted: null,
    terminationAuthorizedReason: reason,
    accountingReason: runtimeBudget.reason,
  };

  // Record graceful stop intent as Phase 0 evidence.
  _emitOwnershipEvent(queueRowId, 'graceful_stop_requested', reason, { policy, pid });

  // 1. Request graceful shutdown.
  const gracefulAccepted = await killImpl(pid, 'SIGTERM');
  if (revalidate && !revalidate()) return { ok: false, reason: 'stale-maintenance-candidate' };
  const gracefulSignalAccepted = gracefulAccepted === true;
  if (!gracefulSignalAccepted) {
    // A refused SIGTERM is exactly the case the escalation ladder exists for
    // (this is the Windows case: process.kill(pid, 'SIGTERM') throws against
    // the pwsh PTY wrapper). Record the incident as evidence of the refusal,
    // but do NOT return here — fall through to the bounded grace wait, the
    // exact-identity re-verify, and the forced-kill escalation below. The
    // evidence written at the end of this function reflects the refusal
    // honestly (signalAccepted: false) rather than claiming acceptance.
    // q11143 — this refusal is recorded as EVIDENCE, not as a quarantine.
    // Windows refuses the graceful signal on essentially every termination, so
    // flipping the record to `incident` here quarantined it on the normal path
    // and only got superseded if the rest of the procedure happened to reach the
    // TERMINATED write. Any early return below (an unanswered post-signal probe)
    // left it in `incident`, which no later state gate re-admits. Quarantining a
    // record and then force-killing the process it describes three lines later
    // was incoherent regardless.
    const evidence = { pid, policy, signal: 'SIGTERM' };
    recordTerminationRefusalEvidence(db, { queueRowId, reason: 'graceful-signal-not-accepted', evidence });
    _emitOwnershipEvent(queueRowId, 'ownership_refused', reason, evidence);
  } else {
    // Persist accepted signal evidence before the grace wait and second OS
    // identity probe. If the supervising server disappears during that bounded
    // interval, startup reconciliation can still distinguish an accepted Orbit
    // termination request from an unexplained process disappearance.
    const gracefulSignalEvidence = {
      signalAccepted: true,
      signal: 'SIGTERM',
      policy,
      originalReason: reason,
      recordedBeforePostSignalVerification: true,
      runtimeBudget: runtimeBudgetEvidence,
    };
    try {
      db.prepare(`
        UPDATE runner_process_ownership SET
          termination_reason = ?, termination_evidence_json = ?, updated_at = CURRENT_TIMESTAMP
        WHERE queue_row_id = ? AND pid = ?
      `).run(reason, JSON.stringify(gracefulSignalEvidence), queueRowId, Number(pid));
    } catch (e) {
      log?.('[verified-ownership] failed to checkpoint accepted graceful signal:', e?.message);
    }
    _emitOwnershipEvent(queueRowId, 'graceful_stop_accepted', reason, gracefulSignalEvidence);
  }

  // 2. Wait bounded interval.
  await new Promise(resolve => setTimeout(resolve, graceMs));

  // 3. Reverify exact identity before escalation.
  const finalResult = await verify({
    pid: Number(pid),
    expectedStartedAt: tuple.process_start_identity || null,
    expectedRegistrationToken: tuple.run_token,
  });
  if (revalidate && !revalidate()) return { ok: false, reason: 'stale-maintenance-candidate' };
  let terminated = finalResult === PROCESS_IDENTITY_RESULTS.DEAD
    || finalResult === PROCESS_IDENTITY_RESULTS.PID_REUSED;
  let forceKilled = false;

  if (finalResult === PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS) {
    // Same owned process still running — escalate. On Windows, SIGKILL via
    // process.kill is not a tree kill and can throw against a PTY wrapper the
    // same way SIGTERM does; taskkill /F /T force-kills the wrapper AND its
    // children. On POSIX, the wrapper is the session leader, so a negative pid
    // addresses its process group and kills the wrapper plus its agent child.
    const escalate = platform === 'win32'
      ? (forceKillImpl || defaultForceKillImpl)
      : (targetPid) => killImpl(-Math.abs(Number(targetPid)), 'SIGKILL');
    const forceAccepted = await escalate(pid);
    if (revalidate && !revalidate()) return { ok: false, reason: 'stale-maintenance-candidate' };
    if (forceAccepted !== true) {
      // A refused force-kill proves Orbit could not kill the process THIS TIME
      // (permissions, a wrapper that rejects the signal) — not that the record
      // describes a different process. Same door, one rung up the ladder.
      const evidence = { pid, policy, signal: 'SIGKILL', finalIdentityResult: finalResult };
      recordTerminationRefusalEvidence(db, { queueRowId, reason: 'force-signal-not-accepted', evidence });
      _emitOwnershipEvent(queueRowId, 'ownership_refused', reason, evidence);
      return { ok: false, reason: 'force-signal-not-accepted', evidence };
    }
    forceKilled = true;
    terminated = true;
    _emitOwnershipEvent(queueRowId, 'forced_stop_requested', reason, { policy, pid, escalation: true });
  }
  // DEAD or PID_REUSED → our process is gone. UNKNOWN must fail closed.
  if (finalResult === PROCESS_IDENTITY_RESULTS.UNKNOWN) {
    // q11143 — the same distinction #6535 drew at the PRE-signal gate, applied
    // to the post-signal reverify, which that sweep missed. UNKNOWN here means
    // the inspector could not answer THIS TIME (the Windows probe's fixed 5s
    // budget expiring under load is the measured cause), not that the record is
    // contradicted. Quarantining on it made a transient timeout permanent:
    // `incident` is a sink the state gate above never re-admits, so Orbit could
    // never kill this child again — 37 minutes of once-a-minute refusals, and
    // the row only closed when the process was killed by hand.
    // Escalation is STILL refused: nothing is force-killed on unproven identity,
    // so the protection this guard exists for is unchanged. The record simply
    // stays verifiable so the next attempt re-probes.
    const evidence = { pid, policy, finalIdentityResult: finalResult };
    _emitOwnershipEvent(queueRowId, 'ownership_refused', reason, evidence);
    return { ok: false, reason: 'post-signal-identity-unknown', evidence };
  }

  const terminationEvidence = {
    signalAccepted: gracefulSignalAccepted,
    signal: 'SIGTERM',
    forceKilled,
    finalIdentityResult: finalResult,
    originalReason: reason,
    runtimeBudget: runtimeBudgetEvidence,
  };

  // Record final state in runner_process_ownership.
  try {
    const closedBudget = closeActiveRuntimeInterval(db, tuple);
    db.prepare(`
      UPDATE runner_process_ownership SET
        ownership_state = ?, termination_reason = ?,
        termination_evidence_json = ?, cumulative_consumed_ms = ?, verified_consumed_ms = ?,
        active_interval_started_at = NULL, runtime_paused_at = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE queue_row_id = ?
    `).run(
      OWNERSHIP_STATES.TERMINATED,
      reason,
      JSON.stringify(terminationEvidence),
      closedBudget.ok ? closedBudget.cumulativeConsumedRuntimeMs : Math.max(0, Number(tuple.cumulative_consumed_ms) || 0),
      closedBudget.ok ? closedBudget.cumulativeConsumedRuntimeMs : durableVerifiedConsumedMs(tuple),
      queueRowId,
    );
  } catch (e) {
    log('[verified-ownership] failed to record termination in db:', e?.message);
  }

  return { ok: true, terminated, evidence: terminationEvidence };
}

/**
 * Checkpoint the exact runner rows owned by a server generation immediately
 * before its supervisor force-kills that server. This feeds the existing
 * VERIFIED_SHUTDOWN_INTERRUPTION consumer; it does not create a second recovery
 * state. The snapshot and each compare-and-set bind generation + row + pid +
 * current state, so a later launch/retry cannot inherit this evidence.
 */
export function recordSupervisorOwnedRunnerInterruptions(db, {
  serverInstanceId,
  serverPid,
  reason = 'supervisor-force-killed-unresponsive-server',
} = {}) {
  const generation = String(serverInstanceId || '').trim();
  const numericServerPid = Number(serverPid);
  if (!generation) return { ok: false, reason: 'server-generation-required', recorded: [] };
  if (!Number.isSafeInteger(numericServerPid) || numericServerPid <= 0) {
    return { ok: false, reason: 'valid-server-pid-required', recorded: [] };
  }

  try {
    const candidates = db.prepare(`
      SELECT *
        FROM runner_process_ownership
       WHERE server_instance_id = ?
         AND pid IS NOT NULL AND pid > 0
         AND ownership_state IN (?, ?, ?)
       ORDER BY queue_row_id
    `).all(
      generation,
      OWNERSHIP_STATES.INTENT,
      OWNERSHIP_STATES.REGISTERED,
      OWNERSHIP_STATES.VERIFIED,
    );
    const recorded = [];
    const checkpoint = db.transaction(() => {
      for (const row of candidates) {
        const queueRowId = Number(row.queue_row_id);
        const runnerPid = Number(row.pid);
        const terminationEvidence = {
          signalAccepted: true,
          signal: 'SUPERVISOR_SERVER_FORCE_KILL',
          forceKilled: true,
          finalIdentityResult: 'supervisor-server-interruption',
          originalReason: reason,
          serverInstanceId: generation,
          serverPid: numericServerPid,
          queueRowId,
          runnerPid,
          launchAttemptId: row.launch_attempt_id || null,
          sessionId: row.session_id || null,
          processStartIdentity: row.process_start_identity || null,
        };
        const closedBudget = closeActiveRuntimeInterval(db, row);
        const changed = db.prepare(`
          UPDATE runner_process_ownership SET
            ownership_state = ?, termination_reason = ?, termination_evidence_json = ?,
            cumulative_consumed_ms = ?, verified_consumed_ms = ?,
            active_interval_started_at = NULL, runtime_paused_at = NULL,
            updated_at = CURRENT_TIMESTAMP
          WHERE queue_row_id = ? AND pid = ? AND server_instance_id = ? AND ownership_state = ?
            AND run_token IS ? AND launch_attempt_id IS ? AND session_id IS ? AND process_start_identity IS ?
        `).run(
          OWNERSHIP_STATES.TERMINATED,
          reason,
          JSON.stringify(terminationEvidence),
          closedBudget.ok ? closedBudget.cumulativeConsumedRuntimeMs : Math.max(0, Number(row.cumulative_consumed_ms) || 0),
          closedBudget.ok ? closedBudget.cumulativeConsumedRuntimeMs : durableVerifiedConsumedMs(row),
          queueRowId,
          runnerPid,
          generation,
          row.ownership_state,
          row.run_token,
          row.launch_attempt_id,
          row.session_id,
          row.process_start_identity,
        );
        if (changed.changes === 1) recorded.push({ queueRowId, pid: runnerPid, evidence: terminationEvidence });
      }
    });
    checkpoint();
    return { ok: true, serverInstanceId: generation, serverPid: numericServerPid, recorded };
  } catch (error) {
    return { ok: false, reason: `ownership-checkpoint-failed:${error.message}`, recorded: [] };
  }
}

// ─── Prior-instance reconciliation ───────────────────────────────────

/**
 * Startup reconciliation. Queries for rows from prior server instances.
 * For each:
 * - Process gone → record, update state
 * - PID reused → NEVER signal, record incident
 * - Ownership incomplete → NEVER signal, record incident
 * - Verified owned + review threshold reached → restore review and adopt
 * - Verified owned + before review threshold → adopt (update server_instance_id)
 */
export async function reconcilePriorInstanceProcesses(db, {
  serverInstanceId,
  verifyImpl,
  killImpl = defaultKillImpl,
  forceKillImpl = defaultForceKillImpl,
  graceMs = 5000,
  maxReconcileMs = 30000,
  log = console.log,
  // Reaching this predicate already proves everything adoption requires: the
  // ownership record is complete, identity verification returned
  // LIVE_SAME_PROCESS (not DEAD, not PID_REUSED, not UNKNOWN). Runtime review
  // state is restored independently and never blocks adoption. Defaulting it to
  // false made the replacement server SIGTERM its predecessor's live runs with
  // `reconciliation_unmonitorable` — on 2026-08-17 that destroyed q10726/#6503
  // and q10730/#6507 after both had committed real work. Unverifiable processes
  // never reach here; they are terminated or quarantined above.
  canAdopt = () => true,
  preserveRegistrationOwner = () => false,
  deferToExitDelivery = () => false,
  onAdopt = async () => {},
  onRuntimeReviewRequired = async () => ({ ok: true }),
}) {
  const verify = verifyImpl || verifyProcessIdentity;
  let reconciled = 0, terminated = 0, adopted = 0, incidents = 0;
  const deadline = Date.now() + maxReconcileMs;

  let rows;
  try {
    rows = db.prepare(`
      SELECT * FROM runner_process_ownership
      WHERE server_instance_id != ? AND ownership_state IN (?, ?, ?)
    `).all(serverInstanceId, OWNERSHIP_STATES.INTENT, OWNERSHIP_STATES.REGISTERED, OWNERSHIP_STATES.VERIFIED);
  } catch (e) {
    log('[verified-ownership] failed to query prior-instance processes:', e?.message);
    return { reconciled, terminated, adopted, incidents };
  }

  for (let row of rows) {
    if (deferToExitDelivery(row)) continue;
    if (Date.now() > deadline) {
      log(`[verified-ownership] reconciliation deadline reached after ${maxReconcileMs}ms; ${rows.length - reconciled - terminated - adopted - incidents} rows skipped`);
      break;
    }

    // Incomplete ownership records → never signal.
    const brokerHandleProof = preserveRegistrationOwner(row) && registeredOwnershipProcessProof(row);
    if (!row.pid || !row.project || (!row.process_start_identity && !brokerHandleProof) || !row.run_token || !row.intent_token
        || !row.launch_attempt_id || !row.session_id || !row.runner_type || !row.server_instance_id
        || !Number.isFinite(Date.parse(row.lease_deadline || ''))
        || !Number.isFinite(Date.parse(row.max_attempt_deadline || ''))) {
      recordOwnershipIncident(db, { queueRowId: row.queue_row_id, pid: row.pid, reason: 'ownership_indeterminate', evidence: { columns_present: { pid: !!row.pid, start_identity: !!row.process_start_identity, run_token: !!row.run_token, launch_attempt_id: !!row.launch_attempt_id } } });
      _emitOwnershipEvent(row.queue_row_id, 'ownership_indeterminate', 'incomplete-prior-instance-record', { pid: row.pid });
      incidents++;
      continue;
    }

    const identityResult = await verify({ pid: Number(row.pid), expectedStartedAt: row.process_start_identity });

    if (identityResult === PROCESS_IDENTITY_RESULTS.DEAD) {
      try {
        const closedBudget = positiveBudgetMs(row.configured_budget_ms)
          ? closeActiveRuntimeInterval(db, row)
          : null;
        closedBudget?.persist?.();
        db.prepare(`UPDATE runner_process_ownership SET ownership_state = ?, termination_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE queue_row_id = ?`)
          .run(OWNERSHIP_STATES.RELEASED, 'observed_gone_without_signal_evidence', row.queue_row_id);
      } catch (_ignored) { /* fail-safe */ }
      _emitOwnershipEvent(row.queue_row_id, 'process_absent_observed', 'prior-instance-process-absent', {
        pid: row.pid,
        signalEvidence: false,
      });
      reconciled++;
    } else if (identityResult === PROCESS_IDENTITY_RESULTS.UNKNOWN) {
      // q11143 sibling sweep. UNKNOWN and PID_REUSED were collapsed into one
      // `exact_identity_mismatch` incident, but only PID_REUSED is proof. An
      // UNKNOWN here is an inspector that could not answer — and startup is
      // precisely when it cannot: a cold inspector host, every prior-instance
      // row probed at once. Quarantining on it locks a LIVE runner's record into
      // `incident`, which no later state gate re-admits, so the process can
      // never be terminated or released for the rest of its life.
      // The record is still neither adopted nor signalled; it stays verifiable
      // so the next pass re-probes instead of reading a frozen verdict.
      _emitOwnershipEvent(row.queue_row_id, 'ownership_identity_indeterminate', identityResult, { pid: row.pid });
      incidents++;
    } else if (identityResult === PROCESS_IDENTITY_RESULTS.PID_REUSED) {
      // PID reused → proof the record is contradicted. NEVER signal, quarantine.
      recordOwnershipIncident(db, { queueRowId: row.queue_row_id, pid: row.pid, reason: 'exact_identity_mismatch', evidence: { identityResult } });
      _emitOwnershipEvent(row.queue_row_id, 'exact_identity_mismatch', identityResult, { pid: row.pid });
      incidents++;
    } else if (identityResult === PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS) {
      // Exact live identity is the migration gate: inactive legacy rows never
      // reach this branch, and a stale historical deadline cannot authorize a
      // signal. The active interval survives adoption unchanged, so restart
      // neither loses it nor counts it twice.
      const migrated = migrateVerifiedActiveRuntimeBudget(db, row);
      if (!migrated.ok) {
        recordOwnershipIncident(db, {
          queueRowId: row.queue_row_id,
          pid: row.pid,
          reason: migrated.reason,
          evidence: { migration: 'verified-active-runtime-budget' },
        });
        incidents++;
        continue;
      }
      row = migrated.row;
      const runtimeBudget = migrated.runtimeBudget;
      const isExpired = runtimeBudget.exhausted;

      if (isExpired) {
        // Elapsed runtime is a durable review checkpoint, never a signal grant.
        // Restore it before adoption; failure to surface a modal is fail-safe and
        // leaves the exact owned process alive.
        try {
          const review = await onRuntimeReviewRequired(row, runtimeBudget);
          _emitOwnershipEvent(row.queue_row_id, 'runtime_review_required', review?.reason || 'cumulative-runtime-review-checkpoint', {
            pid: row.pid,
            configuredBudgetMs: runtimeBudget.configuredBudgetMs,
            cumulativeConsumedRuntimeMs: runtimeBudget.cumulativeConsumedRuntimeMs,
            activeIntervalMs: runtimeBudget.activeIntervalMs,
            remainingRuntimeMs: runtimeBudget.remainingRuntimeMs,
            reviewRecorded: review?.ok === true,
            signalEvidence: false,
          });
        } catch (error) {
          log(`[verified-ownership] runtime review restore failed for process ${row.pid}; process remains alive:`, error?.message);
        }
      }
      {
        const adoptable = await canAdopt(row);
        if (!adoptable) {
          const result = await terminateVerifiedOrbitProcess(db, {
            queueRowId: row.queue_row_id,
            pid: Number(row.pid),
            reason: 'reconciliation_unmonitorable',
            policy: 'reconcile',
            killImpl,
            forceKillImpl,
            verifyImpl: verify,
            graceMs,
            log,
            expectedOwnership: {
              queueRowId: row.queue_row_id,
              project: row.project,
              runToken: row.run_token,
              intentToken: row.intent_token,
              launchAttemptId: row.launch_attempt_id,
              sessionId: row.session_id,
              runnerType: row.runner_type,
              processStartIdentity: row.process_start_identity,
              serverInstanceId: row.server_instance_id,
              leaseDeadline: row.lease_deadline,
              maxAttemptDeadline: row.max_attempt_deadline,
            },
          });
          if (result.ok) {
            _emitOwnershipEvent(row.queue_row_id, 'prior_instance_terminated', 'unmonitorable-reconciliation', { pid: row.pid });
            terminated++;
          } else incidents++;
          continue;
        }
        // A runner's installed grant keeps its registration identity across front desks.
        try {
          const adoptedServerInstanceId = preserveRegistrationOwner(row) ? row.server_instance_id : serverInstanceId;
          db.prepare(`
            UPDATE runner_process_ownership SET
              server_instance_id = ?, ownership_state = ?, updated_at = CURRENT_TIMESTAMP
            WHERE queue_row_id = ?
          `).run(adoptedServerInstanceId, OWNERSHIP_STATES.VERIFIED, row.queue_row_id);
          _emitOwnershipEvent(row.queue_row_id, 'prior_instance_adopted', 'active-verified-adopted', {
            pid: row.pid, newServerInstanceId: serverInstanceId, registrationServerInstanceId: adoptedServerInstanceId,
          });
          adopted++;
          try { await onAdopt(row); }
          catch (error) { log(`[verified-ownership] adopted-process callback failed for ${row.pid}:`, error?.message); }
        } catch (e) {
          log(`[verified-ownership] failed to adopt process ${row.pid}:`, e?.message);
        }
      }
    }
  }

  return { reconciled, terminated, adopted, incidents };
}

// ─── Ownership incident recording ────────────────────────────────────

/**
 * Records a termination refusal as EVIDENCE ONLY — reason and detail, no state
 * change, no runtime-interval close.
 *
 * The rule these two functions divide (q11143, generalising #6535):
 *   `incident` means the ownership record is CONTRADICTED by observation —
 *   a reused pid, a tuple mismatch, a structurally unusable row. It is a sink
 *   by design: verifyOwnership's state gate, releaseProcessOwnership's UPDATE,
 *   and reconcilePriorInstanceProcesses' query all exclude it, so nothing ever
 *   touches that process again.
 *
 *   A refused signal and an unanswered identity probe are neither of those.
 *   They say "not right now". Writing them into a sink turned every one of them
 *   into a permanent loss of control over a live, billable runner. They belong
 *   here: the refusal is durable and visible, and the record stays verifiable so
 *   the next attempt re-probes instead of reading a frozen verdict.
 *
 * Never throws.
 */
export function recordTerminationRefusalEvidence(db, { queueRowId, reason, evidence }) {
  try {
    db.prepare(`
      UPDATE runner_process_ownership SET
        termination_reason = ?, termination_evidence_json = ?, updated_at = CURRENT_TIMESTAMP
      WHERE queue_row_id = ?
    `).run(reason, JSON.stringify(evidence || {}), queueRowId);
  } catch (_ignored) {
    // Fail-safe — evidence recording failure must never prevent operation.
  }
}

/**
 * Records an ownership incident. Updates runner_process_ownership and emits
 * Phase 0 evidence. Never throws.
 *
 * Call this ONLY for a PROVEN contradiction — see the rule above.
 */
export function recordOwnershipIncident(db, { queueRowId, pid, reason, evidence }) {
  try {
    const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(queueRowId);
    const budget = row ? runtimeBudgetFromRow(row) : null;
    const consumed = budget?.ok
      ? budget.cumulativeConsumedRuntimeMs
      : Math.max(0, Number(row?.cumulative_consumed_ms) || 0);
    const incidentEvidence = budget?.ok ? {
      ...(evidence || {}),
      runtimeBudgetSuspended: {
        configuredBudgetMs: budget.configuredBudgetMs,
        cumulativeConsumedRuntimeMs: budget.cumulativeConsumedRuntimeMs,
        activeIntervalStartedAt: budget.activeIntervalStartedAt,
        activeIntervalMs: budget.activeIntervalMs,
        remainingRuntimeMs: budget.remainingRuntimeMs,
        reason: 'exact-verified-ownership-lost',
      },
    } : (evidence || {});
    db.prepare(`
      UPDATE runner_process_ownership SET
        ownership_state = ?, termination_reason = ?,
        termination_evidence_json = ?, cumulative_consumed_ms = ?, verified_consumed_ms = ?,
        active_interval_started_at = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE queue_row_id = ?
    `).run(OWNERSHIP_STATES.INCIDENT, reason, JSON.stringify(incidentEvidence), consumed, consumed, queueRowId);
  } catch (_ignored) {
    // Fail-safe — evidence recording failure must never prevent operation.
  }
}

// ─── Internal helpers ────────────────────────────────────────────────

/**
 * Emits a Phase 0 lifecycle event. Failures are swallowed — the ledger is
 * observational and must never become a decision gate.
 */
function _emitOwnershipEvent(queueRowId, eventType, reason, evidence) {
  try {
    observeJobLifecycleEvent({
      queueRowId,
      eventType,
      idempotencyKey: jobLifecycleIdempotencyKey(queueRowId, eventType, reason, Date.now()),
      sourceSubsystem: 'verified-process-ownership',
      reason: typeof reason === 'string' ? reason : undefined,
      evidence: evidence || undefined,
      occurredAt: new Date().toISOString(),
    });
  } catch (_ignored) { /* Phase 0 is fail-open */ }
}
