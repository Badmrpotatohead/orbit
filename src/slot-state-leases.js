// Persisted, restart-safe leases for pool states that previously had no bounded
// exit: cleanup-pending, provisioning, preparing, native_verifying, rebuilding.
// Expiry always probes owner identity, rooted processes, and unintegrated work
// before acting. Fix #1's safety rules are unchanged: a live owner, a rooted
// process, or unintegrated run-branch work never force-releases a slot.

import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PROCESS_IDENTITY_RESULTS, verifyProcessIdentity } from './process-identity-authority.js';
import { POOL_OWNER_MARKER, isCurrentProvisionerMarker } from './pool-owner-file-contract.js';
import { launchAttemptCleanupEvidence } from './launch-attempt-settlement.js';
import { samePhysicalPath } from './physical-path-identity.js';
import { detectLiveProcessesRootedInWorktree } from './live-worktree-processes.js';
import {
  inspectSlotOwnershipProtection,
  ensureSlotOwnershipReconcilerSchema,
  SLOT_OWNERSHIP_ESCALATION_OWNER,
} from './slot-ownership-reconciler.js';
import { RUN_LIFECYCLE_STATES } from './worktree-isolation-contracts.js';
import { ensureRunLifecycleSchema, isTerminalDependencyPoolOwner,
  resetPoolSlotSourceAsync, resolveCanonicalRefAsync, isDependencyPoolSlotPath } from './worktree-run-isolation.js';
import { getById } from './queue.js';
import { releaseDependencyPoolSlotToAvailable } from './dependency-pool-slot-release.js';

export const LEASED_POOL_STATES = Object.freeze([
  'cleanup-pending',
  'provisioning',
  'preparing',
  'native_verifying',
  'rebuilding',
]);

export const SLOT_STATE_LEASE_MS = Object.freeze({
  'cleanup-pending': 30 * 1000,
  'provisioning': 10 * 60 * 1000,
  'preparing': 10 * 60 * 1000,
  'native_verifying': 10 * 60 * 1000,
  'rebuilding': 15 * 60 * 1000,
});

// Phantom cleanup-pending slots older than this are force-probed and recycled
// so they cannot starve new queue launches. Safety probes (live owner, rooted
// process, unintegrated work) still refuse release.
export const CLEANUP_PENDING_STALE_MS = 30 * 1000;

export const SLOT_STATE_LEASE_RETRY_MS = 15 * 60 * 1000;

const LEASE_COLUMNS = ['lease_armed_at', 'lease_expires_at', 'lease_state'];

function nowIso(now) {
  return new Date(now).toISOString();
}

function tableExists(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  } catch {
    return false;
  }
}

function columnNames(db, table) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name);
  } catch {
    return [];
  }
}

export function isLeasedPoolState(state) {
  return LEASED_POOL_STATES.includes(String(state || ''));
}

export function leaseTtlMsForState(state) {
  return SLOT_STATE_LEASE_MS[String(state)] || SLOT_STATE_LEASE_MS['cleanup-pending'];
}

export function ensureSlotStateLeaseSchema(db) {
  ensureRunLifecycleSchema(db);
  if (!tableExists(db, 'worktree_dependency_pool')) return { ok: false, reason: 'no-pool-table' };
  const existing = new Set(columnNames(db, 'worktree_dependency_pool'));
  for (const column of LEASE_COLUMNS) {
    if (!existing.has(column)) {
      db.exec(`ALTER TABLE worktree_dependency_pool ADD COLUMN ${column} TEXT`);
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_worktree_dependency_pool_lease_expires
    ON worktree_dependency_pool(lease_expires_at)`);
  ensureSlotOwnershipReconcilerSchema(db);
  return { ok: true };
}

export function armSlotStateLease(db, {
  slug,
  slotId,
  state,
  now = Date.now(),
  ttlMs = null,
} = {}) {
  ensureSlotStateLeaseSchema(db);
  if (!isLeasedPoolState(state)) {
    return clearSlotStateLease(db, { slug, slotId, now });
  }
  const armedAt = nowIso(now);
  const explicitTtl = Number(ttlMs);
  const expiresAt = nowIso(now + (ttlMs == null || !Number.isFinite(explicitTtl) ? leaseTtlMsForState(state) : explicitTtl));
  const changed = db.prepare(`UPDATE worktree_dependency_pool
    SET lease_armed_at = ?, lease_expires_at = ?, lease_state = ?, updated_at = ?
    WHERE slug = ? AND slot_id = ?`)
    .run(armedAt, expiresAt, String(state), armedAt, String(slug), Number(slotId));
  return {
    ok: Number(changed.changes || 0) === 1,
    slug: String(slug),
    slotId: Number(slotId),
    state: String(state),
    leaseArmedAt: armedAt,
    leaseExpiresAt: expiresAt,
  };
}

export function clearSlotStateLease(db, { slug, slotId, now = Date.now() } = {}) {
  ensureSlotStateLeaseSchema(db);
  const changed = db.prepare(`UPDATE worktree_dependency_pool
    SET lease_armed_at = NULL, lease_expires_at = NULL, lease_state = NULL, updated_at = ?
    WHERE slug = ? AND slot_id = ?`)
    .run(nowIso(now), String(slug), Number(slotId));
  return { ok: Number(changed.changes || 0) === 1, cleared: true, slug: String(slug), slotId: Number(slotId) };
}

export function slotStateLeaseIsExpired(row, now = Date.now()) {
  if (!row || !isLeasedPoolState(row.state)) return false;
  if (!row.lease_expires_at) return true;
  const expiresMs = Date.parse(row.lease_expires_at);
  return !Number.isFinite(expiresMs) || expiresMs <= now;
}

export function listLeasedPoolSlots(db, { states = LEASED_POOL_STATES } = {}) {
  ensureSlotStateLeaseSchema(db);
  const placeholders = states.map(() => '?').join(',');
  return db.prepare(`SELECT * FROM worktree_dependency_pool WHERE state IN (${placeholders}) ORDER BY slug, slot_id`)
    .all(...states);
}

export function listExpiredSlotStateLeases(db, { now = Date.now() } = {}) {
  return listLeasedPoolSlots(db).filter(row => slotStateLeaseIsExpired(row, now));
}

export function cleanupPendingSlotIsStale(row, now = Date.now(), staleMs = CLEANUP_PENDING_STALE_MS) {
  if (String(row?.state || '') !== 'cleanup-pending') return false;
  const updated = Date.parse(row.updated_at || row.lease_armed_at || row.created_at || '');
  if (!Number.isFinite(updated)) return true;
  return (now - updated) >= staleMs;
}

export function listStaleCleanupPendingSlots(db, {
  now = Date.now(),
  staleMs = CLEANUP_PENDING_STALE_MS,
  slug = null,
} = {}) {
  const rows = listLeasedPoolSlots(db, { states: ['cleanup-pending'] });
  return rows.filter((row) => {
    if (slug && String(row.slug) !== String(slug)) return false;
    return cleanupPendingSlotIsStale(row, now, staleMs);
  });
}

export async function reclaimStaleCleanupPendingSlots(db, options = {}) {
  const now = options.now ?? Date.now();
  const stale = listStaleCleanupPendingSlots(db, {
    now,
    staleMs: options.staleMs ?? CLEANUP_PENDING_STALE_MS,
    slug: options.slug || null,
  });
  const outcomes = [];
  for (const slot of stale) {
    const projectRoot = options.projectRootsBySlug?.[slot.slug] || options.projectRoot || null;
    outcomes.push(await enforceExpiredSlotLease(db, slot, { ...options, now, projectRoot, force: true }));
  }
  return { now, expired: stale.length, outcomes };
}

function parseOwnership(lifecycle) {
  if (!lifecycle?.ownership_json) return lifecycle?.ownership || null;
  try {
    const parsed = JSON.parse(lifecycle.ownership_json);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function validPid(value) {
  const pid = Number(value);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

async function resolveOwnerLiveness({
  slot,
  lifecycle,
  verifyOwner,
  ownerIsLive,
}) {
  if (typeof ownerIsLive === 'boolean') {
    return ownerIsLive ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS : PROCESS_IDENTITY_RESULTS.DEAD;
  }
  const pid = validPid(lifecycle?.owner_pid) || validPid(slot?.owner_pid);
  if (!pid) return PROCESS_IDENTITY_RESULTS.DEAD;
  const expectedStartedAt = lifecycle?.owner_process_started_at || slot?.owner_process_started_at || null;
  const expectedRegistrationToken = parseOwnership(lifecycle)?.runToken || slot?.owner_run_token || null;
  if (typeof ownerIsLive === 'function') {
    return await ownerIsLive(pid, expectedStartedAt)
      ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS
      : PROCESS_IDENTITY_RESULTS.DEAD;
  }
  return verifyOwner({ pid, expectedStartedAt, expectedRegistrationToken });
}

/**
 * Close this slot's lease escalations that the current pass has refuted.
 *
 * #6817. worktree_slot_ownership_escalations drives Needs You (server.js feeds
 * it into buildNeedsYouInventoryAsync), and only the reconciler's repair path
 * ever resolved an entry. The lease path — which raises most of them — never
 * did, so 177 entries were still open on 2026-08-29, the oldest from 08-12,
 * including 39 rooted-service alarms whose named processes were verified dead.
 *
 * This is not a sweeper: it runs on the enforcement read that has just
 * re-derived the truth, and it closes only what that same derivation refutes.
 * `keepClass` is the one condition this pass found still true.
 */
function resolveRefutedLeaseEscalations(db, slot, { now, keepClass = null }) {
  ensureSlotOwnershipReconcilerSchema(db);
  const timestamp = nowIso(now);
  // No divergence class can equal this sentinel, so a null keepClass closes
  // every open lease escalation for the slot.
  const keep = keepClass ? String(keepClass) : '(none)';
  return db.prepare(`UPDATE worktree_slot_ownership_escalations
    SET status = 'resolved', resolved_at = ?, last_seen_at = ?
    WHERE status = 'open' AND slug = ? AND slot_id IS ?
      AND dedupe_key LIKE 'slot-lease:%'
      AND divergence_class <> ?`)
    .run(timestamp, timestamp, slot.slug, slot.slot_id, keep).changes;
}

function recordLeaseEscalation(db, {
  slot,
  queueRowId,
  divergenceClass,
  detail,
  action,
  now,
  retryMs = SLOT_STATE_LEASE_RETRY_MS,
}) {
  ensureSlotOwnershipReconcilerSchema(db);
  const observedAt = nowIso(now);
  const retryAfter = nowIso(now + retryMs);
  const key = ['slot-lease', slot.slug, slot.slot_id, queueRowId ?? 'ownerless', divergenceClass].join(':');
  db.prepare(`INSERT INTO worktree_slot_ownership_escalations
    (dedupe_key, slug, slot_id, queue_row_id, divergence_class, status,
     named_owner, action, detail, retry_after, first_seen_at, last_seen_at, resolved_at)
    VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(dedupe_key) DO UPDATE SET
      status = 'open',
      named_owner = excluded.named_owner,
      action = excluded.action,
      detail = excluded.detail,
      last_seen_at = excluded.last_seen_at,
      resolved_at = NULL`)
    .run(key, slot.slug, slot.slot_id, queueRowId ?? null, divergenceClass,
      SLOT_OWNERSHIP_ESCALATION_OWNER, action, String(detail), retryAfter, observedAt, observedAt);
  return db.prepare('SELECT * FROM worktree_slot_ownership_escalations WHERE dedupe_key = ?').get(key);
}

function releaseSlotToAvailable(db, slot, lifecycle, now, recovery = null) {
  const updatedAt = nowIso(now);
  const changed = releaseDependencyPoolSlotToAvailable(db, {
    slug: slot.slug, slotId: slot.slot_id, state: slot.state,
    ownerQueueRowId: slot.owner_queue_row_id, ownerRunToken: slot.owner_run_token,
    releasedFromQueueRowId: slot.released_from_queue_row_id,
    now: updatedAt,
  });
  if (changed !== 1) return false;
  if (lifecycle) {
    db.prepare(`UPDATE worktree_run_lifecycle
      SET state = ?, owner_pid = NULL, owner_process_started_at = NULL,
          cleanup_error = NULL, updated_at = ?, ownership_json = ?
      WHERE queue_row_id = ?`)
      .run(RUN_LIFECYCLE_STATES.CLEANED, updatedAt,
        recovery?.preserved ? JSON.stringify({ ...parseOwnership(lifecycle), recovery }) : lifecycle.ownership_json,
        Number(lifecycle.queue_row_id));
  }
  return true;
}

function quarantineSlot(db, slot, {
  lastError,
  now,
  clearOwner = true,
}) {
  const updatedAt = nowIso(now);
  const assignments = [
    "state = 'cleanup-pending'",
    'last_error = ?',
    'updated_at = ?',
    'lease_armed_at = ?',
    'lease_expires_at = ?',
    "lease_state = 'cleanup-pending'",
  ];
  const values = [
    String(lastError || 'slot lease expired; quarantined pending operator action'),
    updatedAt,
    updatedAt,
    nowIso(now + SLOT_STATE_LEASE_MS['cleanup-pending']),
  ];
  if (clearOwner) {
    assignments.push(
      'owner_queue_row_id = NULL',
      'owner_run_token = NULL',
      'owner_pid = NULL',
      'owner_process_started_at = NULL',
    );
  }
  values.push(slot.slug, slot.slot_id);
  db.prepare(`UPDATE worktree_dependency_pool SET ${assignments.join(', ')}
    WHERE slug = ? AND slot_id = ?`).run(...values);
}

/**
 * State what was OBSERVED, and state it where the operator reads it.
 *
 * Before #6817 every protection hold rendered the same sentence — "lease
 * expired with unintegrated work on the run branch" — whether the branch had
 * genuinely not landed, the worktree merely had uncommitted files, or (the
 * common case) Orbit had never asked git at all because quarantine had already
 * cleared the owner column the branch name was read from. Measured 2026-08-29:
 * nine slots carried that sentence and not one had unintegrated branch work.
 *
 * The hold itself is unchanged. What is reported is now the evidence behind it:
 * which branch, how it was identified, what it was measured against, and how
 * many paths are dirty — enough to act on without opening a shell.
 */
export function describeProtectionHold(slot, protection, branch) {
  const reasons = Array.isArray(protection?.holdReasons) && protection.holdReasons.length
    ? protection.holdReasons
    : ['unintegrated-run-branch'];
  const branchUnintegrated = reasons.includes('unintegrated-run-branch');
  const dirtyPaths = Number(protection?.dirtyPaths || 0);
  const evidence = {
    runBranch: protection?.runBranch || branch,
    runBranchSource: protection?.runBranchSource || null,
    runTip: protection?.runTip || null,
    integrationStatus: protection?.integrationStatus || 'unknown',
    integrationRef: protection?.integrationRef || protection?.canonicalRef || null,
    dirtyPaths,
    holdReasons: reasons,
  };
  const facts = [];
  if (branchUnintegrated) {
    facts.push(`${branch} (${evidence.runTip ? evidence.runTip.slice(0, 12) : 'tip unknown'}) is not reachable from and not patch-equivalent to ${evidence.integrationRef || 'the canonical ref'}`);
  } else if (evidence.integrationStatus === 'integrated' || evidence.integrationStatus === 'patch-equivalent-upstream') {
    facts.push(`${branch} is already ${evidence.integrationStatus === 'integrated' ? 'reachable from' : 'patch-equivalent to'} ${evidence.integrationRef || 'the canonical ref'}`);
  }
  if (dirtyPaths > 0) {
    facts.push(`${dirtyPaths} uncommitted path${dirtyPaths === 1 ? '' : 's'} in ${slot.worktree_path}`);
  }
  const headline = branchUnintegrated
    ? `${slot.slug} slot ${slot.slot_id} lease expired with unintegrated work on ${branch}.`
    : `${slot.slug} slot ${slot.slot_id} lease expired with an uncommitted working tree.`;
  const action = branchUnintegrated
    ? `Integrate or explicitly preserve ${branch}, then retry slot lease enforcement.`
    : `Commit, salvage, or discard the ${dirtyPaths} uncommitted path${dirtyPaths === 1 ? '' : 's'} in ${slot.worktree_path}, then retry slot lease enforcement. Slot reuse runs 'git clean -ffd' and preserves only tracked work, so untracked files are not recoverable after release.`;
  return {
    divergenceClass: branchUnintegrated ? 'unintegrated-run-branch' : 'dirty-working-tree',
    reason: branchUnintegrated ? 'unintegrated-work' : 'dirty-working-tree',
    detail: facts.length ? `${headline} Observed: ${facts.join('; ')}.` : headline,
    action,
    evidence,
  };
}

export async function enforceExpiredSlotLease(db, slot, {
  now = Date.now(),
  verifyOwner = verifyProcessIdentity,
  ownerIsLive = null,
  inspectProtection = inspectSlotOwnershipProtection,
  detectWorktreeProcesses = detectLiveProcessesRootedInWorktree,
  detectPersistentServices = null,
  runGit = async () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
  projectRoot = null,
  force = false,
  allowUnleasedOwnerless = false,
  failedClaimOwnership = null,
  log = console.info,
} = {}) {
  ensureSlotStateLeaseSchema(db);
  const endedAttempt = () => failedClaimOwnership && launchAttemptCleanupEvidence(db, failedClaimOwnership);
  // Failed claims roll the DB reservation back, but a prior checkout/marker
  // can survive. Reuse operator release only with this exact row's evidence.
  // Recheck the disk and DB fences before each destructive reset operation.
  const assertFailedClaimFence = ({ allowAbsentMarker = false } = {}) => {
    if (!failedClaimOwnership) return;
    const expected = failedClaimOwnership;
    let marker;
    try { marker = JSON.parse(readFileSync(join(slot.worktree_path, POOL_OWNER_MARKER), 'utf8')); }
    catch (error) { if (!allowAbsentMarker || error.code !== 'ENOENT') throw error; }
    if (marker !== undefined && (!marker || typeof marker !== 'object' || Array.isArray(marker))) {
      throw new Error('Failed-claim owner marker is invalid; preserving checkout.');
    }
    const current = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?').get(slot.slug, slot.slot_id);
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(expected.queueRowId));
    const prior = db.prepare('SELECT * FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(Number(expected.queueRowId));
    const priorOwnership = parseOwnership(prior);
    const attemptId = expected.launchAttemptId || priorOwnership?.launchAttemptId;
    if (!isDependencyPoolSlotPath(projectRoot, slot.worktree_path)
        || !samePhysicalPath(slot.worktree_path, expected.worktreePath)
        || (marker && (Number(marker.queueRowId) !== Number(expected.queueRowId)
          || !marker.runToken || marker.runToken !== expected.runToken
          || Number(marker.ownerPid) !== Number(expected.ownerPid)
          || marker.ownerProcessStartedAt !== expected.ownerProcessStartedAt
          || marker.launchAttemptId !== expected.launchAttemptId || marker.ownerRole !== expected.ownerRole))
        || !current || current.repair_token
        || current.owner_queue_row_id !== slot.owner_queue_row_id
        || current.owner_run_token !== slot.owner_run_token || current.owner_pid !== slot.owner_pid
        || current.owner_process_started_at !== slot.owner_process_started_at
        || current.state !== slot.state || current.worktree_path !== slot.worktree_path
        || (priorOwnership && priorOwnership.runToken !== expected.runToken)
        || (row?.launch_attempt_id && attemptId && row.launch_attempt_id !== attemptId)
        || (['running', 'finalizing'].includes(String(row?.status || '')) && !endedAttempt())
        || (row?.status === 'launching' && validPid(row.owner_pid))
        || (current.owner_queue_row_id != null && Number(current.owner_queue_row_id) !== Number(expected.queueRowId))) {
      throw new Error('Failed-claim slot ownership changed; preserving checkout.');
    }
  };
  if (failedClaimOwnership) {
    try {
      assertFailedClaimFence();
      const evidence = endedAttempt();
      const owners = [{ pid: failedClaimOwnership.ownerPid,
        expectedStartedAt: failedClaimOwnership.ownerProcessStartedAt,
        expectedRegistrationToken: failedClaimOwnership.runToken }];
      const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(failedClaimOwnership.queueRowId));
      if (row?.owner_pid) owners.push({ pid: row.owner_pid, agent: true });
      if (slot.owner_pid) owners.push({ pid: slot.owner_pid, expectedStartedAt: slot.owner_process_started_at,
        expectedRegistrationToken: slot.owner_run_token });
      const prior = db.prepare('SELECT * FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(Number(failedClaimOwnership.queueRowId));
      if (prior?.owner_pid) owners.push({ pid: prior.owner_pid, expectedStartedAt: prior.owner_process_started_at,
        expectedRegistrationToken: parseOwnership(prior)?.runToken });
      for (const owner of owners) {
        if (!owner.agent && evidence && isCurrentProvisionerMarker(failedClaimOwnership)
            && Number(owner.pid) === Number(failedClaimOwnership.ownerPid)
            && (owner === owners[0] || evidence.attempt.state === 'launch_released')) continue;
        if (!validPid(owner.pid) || ![PROCESS_IDENTITY_RESULTS.DEAD, PROCESS_IDENTITY_RESULTS.PID_REUSED].includes(await verifyOwner(owner))) {
          return { released: false, reason: 'failed-claim-owner-live-or-unknown' };
        }
      }
      const count = await runGit(projectRoot, ['rev-list', '--count', `${failedClaimOwnership.baselineCommit}..refs/heads/${failedClaimOwnership.runBranch}`]);
      const head = await runGit(slot.worktree_path, ['rev-parse', '--verify', 'HEAD']);
      if (!evidence && (!count.ok || String(count.stdout).trim() !== '0' || !head.ok
          || String(head.stdout).trim() !== failedClaimOwnership.baselineCommit)) {
        return { released: false, reason: 'failed-claim-commits-past-baseline' };
      }
      assertFailedClaimFence();
    } catch (error) {
      return { released: false, reason: 'failed-claim-evidence-unproven', detail: error.message };
    }
  }
  const hasOwner = validPid(slot?.owner_queue_row_id) != null;
  const ownerlessUnleasedRecovery = allowUnleasedOwnerless && !hasOwner;
  if (!slot || (!isLeasedPoolState(slot.state) && !ownerlessUnleasedRecovery && !failedClaimOwnership)) {
    return { action: 'ignored', reason: 'not-leased-state' };
  }
  const leaseExpiresAt = Date.parse(slot.lease_expires_at || '');
  if (allowUnleasedOwnerless && !hasOwner && Number.isFinite(leaseExpiresAt) && leaseExpiresAt > now) {
    return { action: 'ignored', reason: 'lease-not-expired', leaseExpiresAt: slot.lease_expires_at };
  }
  if (!force && !slotStateLeaseIsExpired(slot, now)) {
    return { action: 'ignored', reason: 'lease-not-expired', leaseExpiresAt: slot.lease_expires_at };
  }

  const queueRowId = Number(slot.owner_queue_row_id);
  const hasQueueRowId = Number.isSafeInteger(queueRowId) && queueRowId > 0;
  const lifecycle = hasQueueRowId
    ? db.prepare('SELECT * FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(queueRowId)
    : null;
  const ownership = parseOwnership(lifecycle);
  let identity = PROCESS_IDENTITY_RESULTS.UNKNOWN;
  try {
    identity = endedAttempt() && isCurrentProvisionerMarker(failedClaimOwnership)
      && (!slot.owner_pid || (Number(slot.owner_pid) === Number(failedClaimOwnership.ownerPid)
        && endedAttempt().attempt.state === 'launch_released'))
      ? PROCESS_IDENTITY_RESULTS.DEAD
      : await resolveOwnerLiveness({ slot, lifecycle, verifyOwner, ownerIsLive });
  } catch {
    identity = PROCESS_IDENTITY_RESULTS.UNKNOWN;
  }
  if (identity === PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS) {
    const extended = armSlotStateLease(db, { slug: slot.slug, slotId: slot.slot_id, state: slot.state, now });
    return {
      action: 'extended',
      reason: 'owner-alive',
      slug: slot.slug,
      slotId: Number(slot.slot_id),
      queueRowId: hasQueueRowId ? queueRowId : null,
      leaseExpiresAt: extended.leaseExpiresAt,
    };
  }
  if (identity === PROCESS_IDENTITY_RESULTS.UNKNOWN) {
    const deferred = armSlotStateLease(db, {
      slug: slot.slug,
      slotId: slot.slot_id,
      state: slot.state,
      now,
    });
    return {
      action: 'deferred',
      reason: 'owner-identity-unknown',
      ownerIdentity: identity,
      slug: slot.slug,
      slotId: Number(slot.slot_id),
      queueRowId: hasQueueRowId ? queueRowId : null,
      leaseExpiresAt: deferred.leaseExpiresAt,
    };
  }

  const candidate = {
    slug: slot.slug,
    slot,
    lifecycle,
    ownership,
    queueRowId: hasQueueRowId ? queueRowId : null,
    worktreePath: slot.worktree_path,
  };
  const ownerless = candidate.queueRowId == null;
  let protection;
  try {
    protection = await inspectProtection({
      candidate,
      projectRoot,
      detectWorktreeProcesses,
      detectPersistentServices,
      runGit,
    });
  } catch (error) {
    const diagnostic = error?.message || String(error);
    protection = {
      rootedService: false,
      unintegrated: false,
      diagnostics: [diagnostic],
      processDiagnostics: [diagnostic],
      gitDiagnostics: [],
      livenessProbe: 'inconclusive',
    };
  }

  if (failedClaimOwnership) {
    try { assertFailedClaimFence(); } catch (error) {
      return { released: false, reason: 'failed-claim-evidence-unproven', detail: error.message };
    }
    if (protection.rootedService || protection.livenessProbe === 'inconclusive'
        || protection.processDiagnostics?.length) {
      return { released: false, reason: protection.rootedService ? 'rooted-process' : 'inspection-uncertain' };
    }
  }

  if (protection.rootedService) {
    const rootedPids = [...(protection.processes || []), ...(protection.services || [])]
      .map(process => validPid(process?.pid))
      .filter(Boolean);
    const pidDetail = rootedPids.length ? ` (pid${rootedPids.length === 1 ? '' : 's'} ${[...new Set(rootedPids)].join(', ')})` : '';
    const detail = `${slot.slug} slot ${slot.slot_id} lease expired with a live process${pidDetail} rooted in ${slot.worktree_path}.`;
    const escalation = recordLeaseEscalation(db, {
      slot,
      queueRowId: candidate.queueRowId,
      divergenceClass: 'rooted-service',
      detail,
      action: `Stop or relocate the live process rooted in ${slot.worktree_path}, then retry slot lease enforcement.`,
      now,
    });
    resolveRefutedLeaseEscalations(db, slot, { now, keepClass: 'rooted-service' });
    quarantineSlot(db, slot, { lastError: detail, now, clearOwner: true });
    if (lifecycle) {
      db.prepare(`UPDATE worktree_run_lifecycle SET state = ?, cleanup_error = ?, updated_at = ?
        WHERE queue_row_id = ?`)
        .run(RUN_LIFECYCLE_STATES.CLEANUP_PENDING, detail, nowIso(now), Number(lifecycle.queue_row_id));
    }
    return {
      action: 'quarantined',
      reason: 'rooted-process',
      released: false,
      slug: slot.slug,
      slotId: Number(slot.slot_id),
      queueRowId: candidate.queueRowId,
      escalation,
      detail,
    };
  }

  const processDiagnostics = Array.isArray(protection.processDiagnostics)
    ? protection.processDiagnostics
    : (protection.livenessProbe === 'inconclusive' ? protection.diagnostics || [] : []);
  const livenessInconclusive = protection.livenessProbe === 'inconclusive' || processDiagnostics.length > 0;
  const otherDiagnostics = Array.isArray(protection.gitDiagnostics)
    ? protection.gitDiagnostics
    : (Array.isArray(protection.diagnostics) ? protection.diagnostics : []);
  // An ownerless slot cannot have run-branch ancestry evidence. That absence
  // must not become a permanent latch, but the OS process scan still has to be
  // a conclusive negative and dirty/unintegrated work remains protected.
  if (livenessInconclusive || (!ownerless && otherDiagnostics.length
      && !protection.rootedService && !protection.unintegrated)) {
    const refusalDiagnostics = livenessInconclusive ? processDiagnostics : otherDiagnostics;
    const detail = `${slot.slug} slot ${slot.slot_id} lease expired but inspection was inconclusive: ${refusalDiagnostics.join('; ')}.`;
    const escalation = recordLeaseEscalation(db, {
      slot,
      queueRowId: candidate.queueRowId,
      divergenceClass: 'worktree-inspection-uncertain',
      detail,
      action: `Inspect ${slot.slug} slot ${slot.slot_id} and retry slot lease enforcement.`,
      now,
    });
    resolveRefutedLeaseEscalations(db, slot, { now, keepClass: 'worktree-inspection-uncertain' });
    quarantineSlot(db, slot, { lastError: detail, now, clearOwner: true });
    if (lifecycle) {
      db.prepare(`UPDATE worktree_run_lifecycle SET state = ?, cleanup_error = ?, updated_at = ?
        WHERE queue_row_id = ?`)
        .run(RUN_LIFECYCLE_STATES.CLEANUP_PENDING, detail, nowIso(now), Number(lifecycle.queue_row_id));
    }
    return {
      action: 'quarantined',
      reason: 'inspection-uncertain',
      released: false,
      slug: slot.slug,
      slotId: Number(slot.slot_id),
      queueRowId: candidate.queueRowId,
      escalation,
      detail,
    };
  }

  let recovery = null;
  let lastLifecycle = lifecycle;
  if (projectRoot && (ownerless || failedClaimOwnership)) {
    const lastRowId = Number(failedClaimOwnership?.queueRowId || slot.released_from_queue_row_id || /^run\/q(\d+)$/.exec(protection.runBranch || '')?.[1]);
    const lastRow = Number.isSafeInteger(lastRowId) && lastRowId > 0
      ? getById(lastRowId, { db, decorateDispatch: false }) : null;
    if (lastRow && lastRow.project !== slot.slug) return { released: false, reason: 'previous-owner-project-mismatch', detail: 'Previous owner belongs to another project; inspect slot ownership before retrying.' };
    if (lastRow && !failedClaimOwnership && !isTerminalDependencyPoolOwner(db, lastRowId)) {
      return { released: false, reason: 'previous-owner-active', detail: `Previous owner q${lastRowId} is still active; finish or cancel that run first.` };
    }
    lastLifecycle = lastRow ? db.prepare('SELECT * FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(lastRowId) || null : null;
    const lastOwnership = parseOwnership(lastLifecycle) || {};
    const lastPid = validPid(lastLifecycle?.owner_pid);
    const provisional = endedAttempt()?.attempt.state === 'launch_released'
      && isCurrentProvisionerMarker(failedClaimOwnership) && lastPid === Number(failedClaimOwnership.ownerPid);
    const lastIdentity = lastPid && !provisional ? await verifyOwner({ pid: lastPid,
      expectedStartedAt: lastLifecycle.owner_process_started_at,
      expectedRegistrationToken: lastOwnership.runToken }) : PROCESS_IDENTITY_RESULTS.DEAD;
    if (![PROCESS_IDENTITY_RESULTS.DEAD, PROCESS_IDENTITY_RESULTS.PID_REUSED].includes(lastIdentity)) {
      return { released: false, reason: 'previous-owner-live-or-unknown', detail: `Verify or terminate previous owner q${lastRowId} before releasing this slot.` };
    }
    try {
      const canonicalRef = await resolveCanonicalRefAsync({ projectRoot, runGit });
      const baseline = await runGit(projectRoot, ['rev-parse', '--verify', `${canonicalRef}^{commit}`]);
      if (!baseline.ok) throw new Error('Canonical tip is unreadable; repair Git access and retry.');
      const assertMutation = (options) => {
        assertFailedClaimFence(options);
        const current = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?').get(slot.slug, slot.slot_id);
        if (!current || current.owner_queue_row_id !== slot.owner_queue_row_id
            || current.owner_run_token !== slot.owner_run_token || current.state !== slot.state
            || current.repair_token || current.worktree_path !== slot.worktree_path) {
          throw new Error('Slot ownership or repair changed; refresh the inspector before retrying.');
        }
      };
      assertMutation();
      const resetGit = !failedClaimOwnership ? runGit : async (cwd, args, options) => {
        if (['checkout', 'reset', 'clean'].includes(args[0])) {
          assertFailedClaimFence();
          const count = await runGit(projectRoot, ['rev-list', '--count', `${failedClaimOwnership.baselineCommit}..refs/heads/${failedClaimOwnership.runBranch}`]);
          if (!endedAttempt() && (!count.ok || String(count.stdout).trim() !== '0')) throw new Error('Failed-claim branch gained commits; preserving checkout.');
          const markerIdentity = await verifyOwner({ pid: failedClaimOwnership.ownerPid,
            expectedStartedAt: failedClaimOwnership.ownerProcessStartedAt,
            expectedRegistrationToken: failedClaimOwnership.runToken });
          if (!(endedAttempt() && isCurrentProvisionerMarker(failedClaimOwnership))
              && ![PROCESS_IDENTITY_RESULTS.DEAD, PROCESS_IDENTITY_RESULTS.PID_REUSED].includes(markerIdentity)) {
            throw new Error('Failed-claim owner is live or unknown; preserving checkout.');
          }
          assertFailedClaimFence();
        }
        return runGit(cwd, args, options);
      };
      const park = await resetPoolSlotSourceAsync({ db, projectRoot, worktreePath: slot.worktree_path,
        baselineCommit: String(baseline.stdout).trim(), runGit: resetGit, slotId: slot.slot_id,
        queueRowId: lastRow?.id || null, log, assertMutation });
      assertMutation({ allowAbsentMarker: true });
      // git clean intentionally retains ignored Orbit files. Retire the exact
      // provisional marker only after preservation and physical detach finish.
      if (failedClaimOwnership) rmSync(join(slot.worktree_path, POOL_OWNER_MARKER), { force: true });
      recovery = { ok: true, preserved: Boolean(park), recoveryRef: park?.ref, recoveryCommit: park?.commit };
    } catch (error) {
      const detail = `Slot release refused: ${error.message}`;
      const current = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?').get(slot.slug, slot.slot_id);
      if (!failedClaimOwnership && current?.owner_queue_row_id === slot.owner_queue_row_id && current?.owner_run_token === slot.owner_run_token
          && current?.state === slot.state && !current?.repair_token) {
        quarantineSlot(db, slot, { lastError: detail, now, clearOwner: true });
      }
      return { released: false, reason: 'pool-content-preservation-failed', detail };
    }
  }

  if (protection.unintegrated && !recovery?.ok) {
    const branch = protection.runBranch || ownership?.runBranch || (candidate.queueRowId ? `run/q${candidate.queueRowId}` : 'the run branch');
    const held = describeProtectionHold(slot, protection, branch);
    const escalation = recordLeaseEscalation(db, {
      slot,
      queueRowId: candidate.queueRowId,
      divergenceClass: held.divergenceClass,
      detail: held.detail,
      action: held.action,
      now,
    });
    resolveRefutedLeaseEscalations(db, slot, { now, keepClass: held.divergenceClass });
    const detail = held.detail;
    quarantineSlot(db, slot, { lastError: detail, now, clearOwner: true });
    if (lifecycle) {
      db.prepare(`UPDATE worktree_run_lifecycle SET state = ?, cleanup_error = ?, updated_at = ?
        WHERE queue_row_id = ?`)
        .run(RUN_LIFECYCLE_STATES.CLEANUP_PENDING, detail, nowIso(now), Number(lifecycle.queue_row_id));
    }
    return {
      action: 'quarantined',
      reason: held.reason,
      released: false,
      slug: slot.slug,
      slotId: Number(slot.slot_id),
      queueRowId: candidate.queueRowId,
      escalation,
      detail,
      evidence: held.evidence,
    };
  }

  // resetPoolSlotSource removes the marker as part of its preservation-first
  // reset. The release writer still fences the original database reservation.
  if (!releaseSlotToAvailable(db, slot, lastLifecycle, now, recovery)) {
    return { released: false, reason: 'slot-fence-changed', detail: 'Slot ownership or repair changed; refresh the inspector before retrying.' };
  }
  // The hold is gone, so every lease escalation that named it is refuted.
  resolveRefutedLeaseEscalations(db, slot, { now, keepClass: null });
  log(`[dependency-pool] released project=${slot.slug} slot=${slot.slot_id} state=available salvage=${recovery?.recoveryRef || 'none'}`);
  return {
    recovery,
    action: 'released',
    reason: 'owner-dead-clean',
    released: true,
    slug: slot.slug,
    slotId: Number(slot.slot_id),
    queueRowId: candidate.queueRowId,
  };
}

export async function enforceExpiredSlotStateLeases(db, options = {}) {
  const now = options.now ?? Date.now();
  const expired = listExpiredSlotStateLeases(db, { now });
  const seen = new Set(expired.map((slot) => `${slot.slug}:${slot.slot_id}`));
  for (const slot of listStaleCleanupPendingSlots(db, { now, slug: options.slug || null })) {
    const key = `${slot.slug}:${slot.slot_id}`;
    if (!seen.has(key)) {
      expired.push(slot);
      seen.add(key);
    }
  }
  const outcomes = [];
  for (const slot of expired) {
    const projectRoot = options.projectRootsBySlug?.[slot.slug] || options.projectRoot || null;
    const force = options.force === true || cleanupPendingSlotIsStale(slot, now);
    outcomes.push(await enforceExpiredSlotLease(db, slot, { ...options, now, projectRoot, force }));
  }
  return { now, expired: expired.length, outcomes };
}

export async function resolveSelfBlockingSlotLease(db, queueRowId, options = {}) {
  ensureSlotStateLeaseSchema(db);
  const slot = db.prepare(`SELECT * FROM worktree_dependency_pool WHERE owner_queue_row_id = ? ORDER BY slot_id`)
    .get(Number(queueRowId));
  if (!slot) return { action: 'ignored', reason: 'no-owned-slot', retainAdmission: false };
  if (!isLeasedPoolState(slot.state) && slot.state !== 'owned') {
    return { action: 'ignored', reason: `state-${slot.state}`, retainAdmission: false };
  }
  // A row blocked by its own cleanup-pending/warm-up record must resolve now.
  // That is the worldgen #14 cycle: claim deferred by the same row's debris.
  return enforceExpiredSlotLease(db, slot, { ...options, force: true });
}

export function listExpiredLaunchStageDeadlines(db, {
  now = Date.now(),
  stage = 'worktree_preparation',
} = {}) {
  if (!tableExists(db, 'prompts')) return [];
  const columns = new Set(columnNames(db, 'prompts'));
  if (!columns.has('launch_stage_deadline_at')) return [];
  return db.prepare(`SELECT id, project, status, launch_stage, launch_stage_deadline_at,
      launch_attempt_id, owner_pid
    FROM prompts
    WHERE launch_stage = ?
      AND launch_stage_deadline_at IS NOT NULL
      AND launch_stage_deadline_at <= ?
    ORDER BY id`).all(String(stage), nowIso(now));
}

export async function enforceExpiredLaunchStageDeadlines(db, options = {}) {
  const now = options.now ?? Date.now();
  const rows = listExpiredLaunchStageDeadlines(db, { now, stage: options.stage || 'worktree_preparation' });
  const outcomes = [];
  for (const row of rows) {
    const slot = db.prepare('SELECT * FROM worktree_dependency_pool WHERE owner_queue_row_id = ?')
      .get(Number(row.id));
    let leaseOutcome = null;
    if (slot && isLeasedPoolState(slot.state)) {
      leaseOutcome = await enforceExpiredSlotLease(db, slot, {
        ...options,
        now,
        projectRoot: options.projectRootsBySlug?.[slot.slug] || options.projectRoot || null,
      });
    } else if (slot) {
      leaseOutcome = await resolveSelfBlockingSlotLease(db, row.id, {
        ...options,
        now,
        projectRoot: options.projectRootsBySlug?.[slot.slug] || options.projectRoot || null,
      });
    }

    if (leaseOutcome?.action === 'extended') {
      const nextDeadline = nowIso(now + leaseTtlMsForState(slot?.state || 'provisioning'));
      db.prepare(`UPDATE prompts SET launch_stage_deadline_at = ?, launch_stage_reason = ?
        WHERE id = ?`).run(nextDeadline, 'launch-stage-deadline-extended-live-owner', Number(row.id));
      outcomes.push({
        action: 'extended',
        queueRowId: Number(row.id),
        acted: true,
        leaseOutcome,
      });
      continue;
    }

    db.prepare(`UPDATE prompts
      SET launch_stage_reason = ?,
          launch_stage = CASE WHEN status = 'launching' THEN launch_stage ELSE NULL END
      WHERE id = ?`)
      .run(`expired ${row.launch_stage} deadline enforced`, Number(row.id));

    if (String(row.status || '') === 'launching' && leaseOutcome?.action !== 'extended') {
      const pid = validPid(row.owner_pid);
      const live = leaseOutcome?.action === 'extended';
      if (!live && !pid) {
        db.prepare(`UPDATE prompts
          SET status = 'pending',
              launch_stage = NULL,
              launch_stage_started_at = NULL,
              launch_stage_deadline_at = NULL,
              launch_stage_reason = ?
          WHERE id = ? AND status = 'launching'`)
          .run('expired worktree_preparation deadline: slot lease enforced, row returned to pending', Number(row.id));
      }
    }

    outcomes.push({
      action: leaseOutcome?.action || 'acted',
      queueRowId: Number(row.id),
      acted: true,
      leaseOutcome,
    });
  }
  return { now, expired: rows.length, outcomes };
}

export function staleOwnershipDeferralReleasesAdmission(result) {
  if (!result || result.ok) return false;
  return result.retainAdmission !== true;
}
