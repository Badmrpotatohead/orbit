// Atomic dependency-pool ownership reconciliation.
//
// This is deliberately shared queue tooling, not project-specific policy. A
// pool slot is capacity owned by one queue attempt. When the pool, lifecycle,
// queue, process, and Git authorities disagree, this module either proves the
// work process-free and releases both database authorities atomically, or it
// retains ownership and records one bounded, named escalation.

import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { detectLiveProcessesRootedInWorktree } from './live-worktree-processes.js';
import { PROCESS_IDENTITY_RESULTS, verifyProcessIdentity } from './process-identity-authority.js';
import {
  POOL_OWNER_MARKER,
  blockTerminalDependencyPoolSlot,
  commitTerminalDependencyPoolSlotRelease,
  defaultRunGitAsync,
  ensureRunLifecycleSchema,
  isReclaimedPoolSlot,
  prepareTerminalDependencyPoolSlotRelease,
  previousPoolOwner,
  resolveCanonicalRefAsync,
  recordIsolationTelemetry,
  resetPoolSlotSourceAsync,
} from './worktree-run-isolation.js';
import { isOrbitWorktreeScaffoldPath } from './worktree-scaffold-paths.js';
import { withoutLineEndingOnlyChanges } from './line-ending-only-changes.js';
import { RUN_LIFECYCLE_STATES } from './worktree-isolation-contracts.js';
import { releaseDependencyPoolSlotToAvailable } from './dependency-pool-slot-release.js';
import { getById } from './queue.js';

export const SLOT_OWNERSHIP_RECONCILE_INTERVAL_MS = 90_000;
export const SLOT_OWNERSHIP_GRACE_MS = SLOT_OWNERSHIP_RECONCILE_INTERVAL_MS * 2;
export const SLOT_OWNERSHIP_ESCALATION_OWNER = 'Orbit queue operations';

export const SLOT_OWNERSHIP_DIVERGENCE_CLASSES = Object.freeze([
  'available-with-owner-metadata',
  'ownerless-slot',
  'missing-lifecycle',
  'invalid-ownership-json',
  'slug-mismatch',
  'slot-id-mismatch',
  'queue-row-id-mismatch',
  'token-mismatch',
  'missing-queue-owner',
  'terminal-queue-owner',
  'null-owner-pid',
  'dead-owner-pid',
  'cleaned-lifecycle-owned-slot',
  'orphaned-lifecycle-owned-slot',
  'missing-slot',
  'duplicate-slot-owner',
  'live-owner-divergence',
  'rooted-service',
  'unintegrated-run-branch',
  // #6817 — a slot held because its worktree has uncommitted work is a
  // different fact from a run branch that never landed, and reporting both as
  // 'unintegrated-run-branch' hid nine slots' real condition for two weeks.
  'dirty-working-tree',
  'process-identity-uncertain',
  'worktree-inspection-uncertain',
  'full-pool-zero-live-owners',
]);

export const SLOT_RECONCILER_FAILURE_POINTS = Object.freeze([
  'after-snapshot',
  'after-identity-proof',
  'after-protection-check',
  'before-repair-transaction',
  'after-slot-release',
  'after-lifecycle-clean',
  'after-repair-transaction',
]);

const TERMINAL_QUEUE_STATUSES = new Set([
  'completed', 'complete', 'failed', 'partial', 'evidence_incomplete',
  'evidence_conflict', 'cancelled', 'launch_failed', 'superseded',
  'complete_unknown', 'cleared_error', 'finalizing_blocked',
]);

function nowIso(now) {
  return new Date(now).toISOString();
}

function parseOwnership(row) {
  if (!row) return { ownership: null, invalid: false };
  try {
    const ownership = JSON.parse(row.ownership_json);
    return { ownership: ownership && typeof ownership === 'object' ? ownership : null, invalid: !ownership };
  } catch {
    return { ownership: null, invalid: true };
  }
}

function numericOwner(row) {
  const value = Number(row?.owner_queue_row_id);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function repairQueueOwner(row) {
  return numericOwner(row) || (() => {
    const value = Number(row?.released_from_queue_row_id);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  })();
}

function validPid(value) {
  const pid = Number(value);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function persistedAtMs(slot, lifecycle, ownership) {
  const values = [
    slot?.updated_at,
    slot?.created_at,
    lifecycle?.updated_at,
    lifecycle?.created_at,
    ownership?.claimedAt,
  ].map(value => Date.parse(value || '')).filter(Number.isFinite);
  return values.length ? Math.max(...values) : null;
}

function terminalQueueRow(row) {
  return !row || TERMINAL_QUEUE_STATUSES.has(String(row.status || '').trim().toLowerCase());
}

function incrementCount(counts, divergenceClass) {
  counts[divergenceClass] = Number(counts[divergenceClass] || 0) + 1;
}

function emitSafely(emitTelemetry, telemetry) {
  try { emitTelemetry(telemetry); } catch { /* telemetry never changes repair authority */ }
}

function invokeFailure(failureInjector, point, candidate) {
  if (typeof failureInjector !== 'function') return;
  try {
    failureInjector(point, candidate);
  } catch (error) {
    error.slotReconcilerFailureInjection = true;
    throw error;
  }
}

export function ensureSlotOwnershipReconcilerSchema(db) {
  ensureRunLifecycleSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS worktree_slot_ownership_escalations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key TEXT NOT NULL UNIQUE,
      slug TEXT NOT NULL,
      slot_id INTEGER,
      queue_row_id INTEGER,
      divergence_class TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      named_owner TEXT NOT NULL,
      action TEXT NOT NULL,
      detail TEXT NOT NULL,
      retry_after TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      resolved_at TEXT,
      resolution_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_slot_ownership_escalations_open
      ON worktree_slot_ownership_escalations(status, retry_after, slug);
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(worktree_slot_ownership_escalations)').all()
    .map(column => column.name));
  if (!columns.has('resolution_reason')) {
    db.exec('ALTER TABLE worktree_slot_ownership_escalations ADD COLUMN resolution_reason TEXT');
  }
}

export function listSlotOwnershipEscalations(db, { slug = null } = {}) {
  const hasEscalations = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'worktree_slot_ownership_escalations'").get();
  if (!hasEscalations) return [];
  const rows = slug
    ? db.prepare(`SELECT * FROM worktree_slot_ownership_escalations
        WHERE status = 'open' AND slug = ? ORDER BY id`).all(String(slug))
    : db.prepare(`SELECT * FROM worktree_slot_ownership_escalations
        WHERE status = 'open' ORDER BY id`).all();
  return rows.map(row => ({
    id: Number(row.id),
    project: row.slug,
    slotId: row.slot_id == null ? null : Number(row.slot_id),
    queueRowId: row.queue_row_id == null ? null : Number(row.queue_row_id),
    divergenceClass: row.divergence_class,
    namedOwner: row.named_owner,
    action: row.action,
    detail: row.detail,
    retryAfter: row.retry_after,
    createdAt: row.first_seen_at,
    lastObservedAt: row.last_seen_at,
  }));
}

function escalationKey(candidate, divergenceClass) {
  return [candidate.slug, candidate.slot?.slot_id ?? 'missing', candidate.queueRowId ?? 'ownerless', divergenceClass].join(':');
}

function escalationAction(candidate, divergenceClass, protection = {}) {
  if (divergenceClass === 'rooted-service') {
    return `Stop or relocate the live service rooted in ${candidate.worktreePath}, then retry slot reconciliation.`;
  }
  if (divergenceClass === 'unintegrated-run-branch') {
    const branch = protection.runBranch || candidate.ownership?.runBranch
      || (candidate.queueRowId ? `run/q${candidate.queueRowId}` : null);
    return branch
      ? `Integrate or explicitly preserve ${branch}, then retry slot reconciliation.`
      : `Preserve or clean the unintegrated work in ${candidate.worktreePath}, then retry slot reconciliation.`;
  }
  if (divergenceClass === 'dirty-working-tree') {
    const paths = Array.isArray(protection.dirtyFilePaths) ? protection.dirtyFilePaths : [];
    return `Commit, salvage, or discard the uncommitted agent paths in ${candidate.worktreePath}${paths.length ? ` (${paths.join(', ')})` : ''}, then retry slot reconciliation.`;
  }
  return `Inspect ${candidate.slug} slot ${candidate.slot?.slot_id ?? 'missing'} ownership and process evidence, then retry slot reconciliation.`;
}

function recordEscalation(db, { candidate, divergenceClass, detail, protection, now, retryMs, emitTelemetry }) {
  const observedAt = nowIso(now);
  const retryAfter = nowIso(now + retryMs);
  const key = escalationKey(candidate, divergenceClass);
  const action = escalationAction(candidate, divergenceClass, protection);
  db.prepare(`INSERT INTO worktree_slot_ownership_escalations
    (dedupe_key, slug, slot_id, queue_row_id, divergence_class, status,
     named_owner, action, detail, retry_after, first_seen_at, last_seen_at, resolved_at)
    VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(dedupe_key) DO UPDATE SET
      status = 'open', named_owner = excluded.named_owner, action = excluded.action,
      detail = excluded.detail,
      retry_after = CASE
        WHEN worktree_slot_ownership_escalations.retry_after <= excluded.last_seen_at
          THEN excluded.retry_after
        ELSE worktree_slot_ownership_escalations.retry_after
      END,
      last_seen_at = excluded.last_seen_at, resolved_at = NULL, resolution_reason = NULL`)
    .run(key, candidate.slug, candidate.slot?.slot_id ?? null, candidate.queueRowId,
      divergenceClass, SLOT_OWNERSHIP_ESCALATION_OWNER, action, String(detail),
      retryAfter, observedAt, observedAt);
  const row = db.prepare('SELECT * FROM worktree_slot_ownership_escalations WHERE dedupe_key = ?').get(key);
  if (String(row.first_seen_at) === observedAt) {
    emitSafely(emitTelemetry, recordIsolationTelemetry(db, {
      slug: candidate.slug,
      queueRowId: candidate.queueRowId,
      eventType: 'slot-ownership-escalated',
      severity: 'error',
      detail: String(detail),
      metadata: {
        slotId: candidate.slot?.slot_id ?? null,
        divergenceClass,
        namedOwner: SLOT_OWNERSHIP_ESCALATION_OWNER,
        action,
        retryAfter: row.retry_after,
      },
    }));
  }
  return row;
}

// HARD INVARIANT: a non-available slot whose recorded owner is finished and
// process-free is dead capacity. It trips per slot when the sweep retained that
// slot without naming any other escalation (#8417/#8420 held slots 1 and 2 for
// five days while the pool grew around them), and for every slot when the whole
// pool is full with zero live owners. The first sweep only observes.
function reconcileDeadOwnerHoldInvariant(db, {
  allPoolRows,
  ownerEvidenceBySlot,
  silentTerminalHolds,
  now,
  retryMs,
  emitTelemetry,
  log,
}) {
  const observedAt = nowIso(now);
  const retryAfter = nowIso(now + retryMs);
  const rowsBySlug = new Map();
  for (const row of allPoolRows) {
    if (!rowsBySlug.has(row.slug)) rowsBySlug.set(row.slug, []);
    rowsBySlug.get(row.slug).push(row);
  }
  const opened = [];
  for (const [slug, registeredSlots] of rowsBySlug) {
    const slots = registeredSlots.filter(slot => !isReclaimedPoolSlot(slot));
    const full = slots.length > 0 && slots.every(slot => String(slot.state) !== 'available');
    const zeroLive = full && slots.every(slot => {
      if (slot.owner_queue_row_id == null && slot.owner_pid == null) return true;
      return ownerEvidenceBySlot.get(`${slot.slug}:${slot.slot_id}`) === 'dead';
    });
    const held = slots.filter(slot => zeroLive || silentTerminalHolds.has(`${slug}:${slot.slot_id}`));
    const keyFor = slot => `${slug}:${slot.slot_id}:${repairQueueOwner(slot) ?? 'ownerless'}:full-pool-zero-live-owners`;
    db.prepare(`UPDATE worktree_slot_ownership_escalations
      SET status = 'resolved', resolved_at = ?, last_seen_at = ?,
          resolution_reason = 'condition-cleared: slot is no longer held by a finished owner'
      WHERE slug = ? AND divergence_class = 'full-pool-zero-live-owners' AND status <> 'resolved'
        AND dedupe_key NOT IN (SELECT value FROM json_each(?))`)
      .run(observedAt, observedAt, slug, JSON.stringify(held.map(keyFor)));
    const slotTable = slots.map(slot => `slot ${slot.slot_id}=q${slot.owner_queue_row_id ?? 'none'} state=${slot.state} pid=${slot.owner_pid ?? 'NULL'}`).join('; ');
    const slugOpened = [];
    for (const slot of held) {
      const queueRowId = repairQueueOwner(slot);
      const key = keyFor(slot);
      const prior = db.prepare('SELECT * FROM worktree_slot_ownership_escalations WHERE dedupe_key = ?').get(key);
      const status = prior && prior.status !== 'resolved' ? 'open' : 'observing';
      const retainedBecause = silentTerminalHolds.get(`${slug}:${slot.slot_id}`);
      const detail = retainedBecause
        ? `HARD INVARIANT: ${slug} slot ${slot.slot_id} (state=${slot.state}) is held by finished q${queueRowId} with no live owner for more than one sweep; reconciler retained it: ${retainedBecause}.`
        : `HARD INVARIANT: dependency pool is full with zero live owners for more than one sweep. Slots: ${slotTable}.`;
      const action = queueRowId == null
        ? `Inspect and release ${slug} slot ${slot.slot_id}; no queue owner is recorded.`
        : `Release ${slug} slot ${slot.slot_id} from terminal q${queueRowId}; preserve the run branch and recovery ref.`;
      db.prepare(`INSERT INTO worktree_slot_ownership_escalations
        (dedupe_key, slug, slot_id, queue_row_id, divergence_class, status,
         named_owner, action, detail, retry_after, first_seen_at, last_seen_at, resolved_at)
        VALUES (?, ?, ?, ?, 'full-pool-zero-live-owners', ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(dedupe_key) DO UPDATE SET
          status = CASE
            WHEN worktree_slot_ownership_escalations.status = 'resolved' THEN 'observing'
            ELSE 'open'
          END,
          named_owner = excluded.named_owner, action = excluded.action,
          detail = excluded.detail, retry_after = excluded.retry_after,
          first_seen_at = CASE
            WHEN worktree_slot_ownership_escalations.status = 'resolved' THEN excluded.first_seen_at
            ELSE worktree_slot_ownership_escalations.first_seen_at
          END,
          last_seen_at = excluded.last_seen_at, resolved_at = NULL,
          resolution_reason = NULL`)
        .run(key, slug, slot.slot_id, queueRowId, status,
          SLOT_OWNERSHIP_ESCALATION_OWNER, action, detail, retryAfter, observedAt, observedAt);
      const current = db.prepare('SELECT * FROM worktree_slot_ownership_escalations WHERE dedupe_key = ?').get(key);
      if (current.status === 'open') slugOpened.push(current);
    }
    opened.push(...slugOpened);
    if (slugOpened.length) {
      const reasons = slugOpened.filter(row => silentTerminalHolds.has(`${slug}:${row.slot_id}`))
        .map(row => `slot ${row.slot_id}=q${row.queue_row_id} held by finished owner, retained: ${silentTerminalHolds.get(`${slug}:${row.slot_id}`)}`);
      const detail = `HARD FAILURE — ${slug} ${zeroLive
        ? `dependency pool is full with zero live owners after consecutive sweeps. ${slotTable}`
        : 'dependency-pool slots are held by finished owners after consecutive sweeps.'}${reasons.length ? ` ${reasons.join('; ')}` : ''}`;
      log(`[slot-ownership-reconciler][ERROR] ${detail}`);
      emitSafely(emitTelemetry, recordIsolationTelemetry(db, {
        slug,
        eventType: 'slot-ownership-escalated',
        severity: 'error',
        detail,
        metadata: {
          divergenceClass: 'full-pool-zero-live-owners',
          slots: held.map(slot => ({
            slotId: Number(slot.slot_id),
            state: slot.state,
            queueRowId: numericOwner(slot),
            ownerPid: validPid(slot.owner_pid),
          })),
        },
      }));
    }
  }
  return opened;
}

function resolveCandidateEscalations(db, candidate, now, reason = 'condition-cleared: current slot ownership no longer asserts the escalation') {
  db.prepare(`UPDATE worktree_slot_ownership_escalations
    SET status = 'resolved', resolved_at = ?, last_seen_at = ?, resolution_reason = ?
    WHERE status = 'open' AND slug = ?
      AND slot_id IS ? AND queue_row_id IS ?`)
    .run(nowIso(now), nowIso(now), reason, candidate.slug,
      candidate.slot?.slot_id ?? null, candidate.queueRowId);
}

function escalationCandidateKey({ slug, slotId, queueRowId }) {
  return `${slug}:${slotId ?? 'missing'}:${queueRowId ?? 'ownerless'}`;
}

function currentEscalationResolutionReason(db, escalation) {
  if (escalation.slot_id != null) {
    const slot = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
      .get(escalation.slug, escalation.slot_id);
    if (!slot || (slot.state === 'available' && slot.owner_queue_row_id == null
      && slot.released_from_queue_row_id == null && slot.owner_run_token == null
      && slot.owner_pid == null && slot.owner_process_started_at == null)) {
      return 'slot-rebuilt: current slot no longer carries the asserted ownership';
    }
    const currentOwner = repairQueueOwner(slot);
    if (!sameValue(currentOwner, escalation.queue_row_id)) {
      return 'superseded: slot ownership now names a different queue owner';
    }
  }
  return 'condition-cleared: current reconciliation evidence no longer asserts the divergence';
}

// Escalations outlive the tuple that originally raised them. In particular,
// ownerless rows use NULL queue_row_id and terminal queue rows often disappear
// from the live candidate set after their slot is rebuilt. Re-evaluate those
// historical assertions from the sweep snapshot instead of treating a missing
// live candidate as permanent evidence.
function reevaluateOpenEscalations(db, { candidates, now }) {
  const open = db.prepare(`SELECT * FROM worktree_slot_ownership_escalations
    WHERE status = 'open' ORDER BY id`).all();
  const candidatesByKey = new Map(candidates.map(candidate => [escalationCandidateKey({
    slug: candidate.slug,
    slotId: candidate.slot?.slot_id ?? null,
    queueRowId: candidate.queueRowId,
  }), candidate]));
  const resolved = [];
  const observedAt = nowIso(now);
  for (const escalation of open) {
    if (escalation.divergence_class === 'full-pool-zero-live-owners') continue;
    const candidate = candidatesByKey.get(escalationCandidateKey({
      slug: escalation.slug,
      slotId: escalation.slot_id == null ? null : Number(escalation.slot_id),
      queueRowId: escalation.queue_row_id == null ? null : Number(escalation.queue_row_id),
    }));
    if (candidate?.classes.has(escalation.divergence_class)) {
      // The original assertion is still independently observable. Updating
      // last_seen_at makes the continuing escalation auditable without moving
      // its retry deadline or touching the slot.
      db.prepare(`UPDATE worktree_slot_ownership_escalations
        SET last_seen_at = ? WHERE id = ? AND status = 'open'`).run(observedAt, escalation.id);
      continue;
    }
    const reason = currentEscalationResolutionReason(db, escalation);
    const changed = db.prepare(`UPDATE worktree_slot_ownership_escalations
      SET status = 'resolved', resolved_at = ?, last_seen_at = ?, resolution_reason = ?
      WHERE id = ? AND status = 'open'`)
      .run(observedAt, observedAt, reason, escalation.id);
    if (Number(changed.changes || 0) === 1) {
      resolved.push({
        id: Number(escalation.id),
        slug: escalation.slug,
        slotId: escalation.slot_id == null ? null : Number(escalation.slot_id),
        queueRowId: escalation.queue_row_id == null ? null : Number(escalation.queue_row_id),
        divergenceClass: escalation.divergence_class,
        reason,
      });
    }
  }
  return resolved;
}

function openEscalationCountsByClass(db) {
  const rows = db.prepare(`SELECT divergence_class, COUNT(*) AS count
    FROM worktree_slot_ownership_escalations WHERE status = 'open'
    GROUP BY divergence_class ORDER BY divergence_class`).all();
  return Object.fromEntries(rows.map(row => [row.divergence_class, Number(row.count)]));
}

// #6532/#7397 — Orbit stamps each slot's own absolute path into its generated
// instruction files and writes ownership markers into the worktree. Those paths
// are dirty by construction, not agent work. RECOVERY_SCAFFOLDING_PATHS is
// derived from the declarations consumed by those writers, so a new generated
// rule file automatically follows the dirtiness policy. Harness roots also
// cover their state descendants; docs/AGENTS.md remains genuine work and must
// still protect the slot.
function porcelainStatusPath(line) {
  const body = String(line).slice(2).trim();
  const arrow = body.lastIndexOf(' -> ');
  const path = arrow >= 0 ? body.slice(arrow + 4) : body;
  return path.replace(/^"|"$/g, '').replace(/\\/g, '/');
}

/**
 * Name the run branch by OBSERVATION, in falling order of directness.
 *
 * The stored owner columns are the LEAST durable source here, and not by a
 * little: the first quarantine calls quarantineSlot({ clearOwner: true }) and
 * nulls owner_queue_row_id, which orphans ownership_json too. Before #6817 that
 * made the hold permanent — no later inspection could name the branch, so the
 * integration proof returned "run branch unavailable" forever and `unintegrated`
 * silently degraded to "is the tree dirty". Measured 2026-08-29: all nine held
 * slots were ownerless for exactly this reason, and all four of their run
 * branches were already integrated.
 *
 * The worktree is standing right there on the branch, and the pool-owner marker
 * on disk names the queue row. Both are observations. Ask them.
 */
async function resolveRunBranchByObservation({ candidate, worktreePath, runGit }) {
  if (candidate.ownership?.runBranch) {
    return { runBranch: candidate.ownership.runBranch, source: 'ownership' };
  }
  if (candidate.queueRowId) {
    return { runBranch: `run/q${candidate.queueRowId}`, source: 'queue-row' };
  }
  if (worktreePath && existsSync(worktreePath)) {
    const head = await runGit(worktreePath, ['symbolic-ref', '--short', '-q', 'HEAD'], { timeout: 10_000 });
    const branch = head.ok ? String(head.stdout || '').trim() : '';
    if (branch) return { runBranch: branch, source: 'worktree-head' };
    const marker = previousPoolOwner(worktreePath);
    if (marker) return { runBranch: `run/q${marker.queueRowId}`, source: 'pool-owner-marker' };
  }
  return { runBranch: null, source: null };
}

/**
 * Canonical refs an integration proof may be measured against, most
 * authoritative first. Constitution §1.6: for a repository with a configured
 * remote, ancestry on the REMOTE canonical ref IS integration truth, and a
 * stale local checkout must never fail verified work. Two of the nine slots
 * held on 2026-08-29 were ancestors of origin/master while local master was
 * behind; asking only the local ref condemned work that had genuinely landed.
 */
export function canonicalRefCandidates(canonicalRef) {
  const refs = [];
  const local = String(canonicalRef || '');
  const branch = local.startsWith('refs/heads/') ? local.slice('refs/heads/'.length) : null;
  if (branch) refs.push(`refs/remotes/origin/${branch}`);
  if (local) refs.push(local);
  return refs;
}

async function gitProtectionEvidence({ candidate, projectRoot, canonicalRef: configuredCanonicalRef, runGit }) {
  const worktreePath = candidate.worktreePath;
  const evidence = {
    dirty: false,
    dirtyPaths: 0,
    dirtyFilePaths: [],
    runBranch: null,
    runBranchSource: null,
    unintegrated: false,
    integrationStatus: 'unknown',
    integrationRef: null,
    holdReasons: [],
    diagnostics: [],
  };
  if (existsSync(worktreePath)) {
    const status = await runGit(worktreePath, ['status', '--porcelain', '--untracked-files=all'], {
      timeout: 15_000,
      retainFullOutput: true,
    });
    if (!status.ok) evidence.diagnostics.push(`git status failed: ${status.stderr || status.stdout || 'unknown error'}`);
    else {
      const entries = String(status.stdout || '').split(/\r?\n/)
        .filter(line => line.trim())
        .map(line => ({ code: line.slice(0, 2), path: porcelainStatusPath(line.trim()) }))
        .filter(entry => !isOrbitWorktreeScaffoldPath(entry.path));
      const materialChanges = await withoutLineEndingOnlyChanges({ worktreePath, entries, runGit });
      evidence.dirtyPaths = materialChanges.length;
      evidence.dirtyFilePaths = [...new Set(materialChanges)].sort();
      evidence.dirty = materialChanges.length > 0;
    }
  }
  const observed = await resolveRunBranchByObservation({ candidate, worktreePath, runGit });
  evidence.runBranch = observed.runBranch;
  evidence.runBranchSource = observed.source;
  if (!evidence.runBranch) {
    evidence.diagnostics.push('run branch unavailable for integration proof');
    return finalizeGitEvidence(evidence);
  }
  if (!projectRoot) {
    evidence.diagnostics.push('project root unavailable for run-branch integration proof');
    return finalizeGitEvidence(evidence);
  }
  const branchRef = `refs/heads/${evidence.runBranch}`;
  const branchExists = await runGit(projectRoot, ['show-ref', '--verify', '--quiet', branchRef], { timeout: 10_000 });
  if (!branchExists.ok) {
    evidence.diagnostics.push(`run branch ${evidence.runBranch} could not be verified`);
    return finalizeGitEvidence(evidence);
  }
  const runTipResult = await runGit(projectRoot, ['rev-parse', '--verify', `${branchRef}^{commit}`], { timeout: 10_000 });
  if (!runTipResult.ok) {
    evidence.diagnostics.push(`run branch ${evidence.runBranch} is unreadable`);
    return finalizeGitEvidence(evidence);
  }
  evidence.runTip = String(runTipResult.stdout || '').trim().toLowerCase();
  if (candidate.ownership?.baselineCommit === evidence.runTip) {
    evidence.integrationStatus = 'integrated';
    return finalizeGitEvidence(evidence);
  }
  // The lease-expiry caller (slot-state-leases.js) has never passed a canonical
  // ref, and an ownerless slot has no ownership record to carry one — so before
  // #6817 the proof stopped here for exactly the slots that needed it most. The
  // repository knows its own canonical branch; ask it rather than give up.
  let canonicalRef = candidate.ownership?.canonicalRef || configuredCanonicalRef || null;
  if (!canonicalRef) {
    try {
      canonicalRef = await resolveCanonicalRefAsync({ projectRoot, runGit });
    } catch (error) {
      evidence.diagnostics.push(`canonical ref could not be resolved for run-branch integration proof: ${error?.message || error}`);
      return finalizeGitEvidence(evidence);
    }
  }
  if (!canonicalRef) {
    evidence.diagnostics.push('canonical ref unavailable for run-branch integration proof');
    return finalizeGitEvidence(evidence);
  }
  evidence.canonicalRef = canonicalRef;
  const inconclusive = [];
  let sawReadableRef = false;
  for (const ref of canonicalRefCandidates(canonicalRef)) {
    const canonicalTip = await runGit(projectRoot, ['rev-parse', '--verify', `${ref}^{commit}`], { timeout: 10_000 });
    // A repository with no remote simply has no refs/remotes/origin/<branch>.
    // That is an absent authority, not a failed proof; the local ref answers.
    if (!canonicalTip.ok) continue;
    sawReadableRef = true;
    const tip = String(canonicalTip.stdout).trim();
    const ancestor = await runGit(projectRoot, ['merge-base', '--is-ancestor', evidence.runTip, tip], { timeout: 15_000 });
    if (ancestor.status === 0) {
      evidence.integrationStatus = 'integrated';
      evidence.integrationRef = ref;
      return finalizeGitEvidence(evidence);
    }
    if (ancestor.status !== 1) {
      // `merge-base --is-ancestor` is a predicate: status 1 is a clean "no",
      // not an executor error. Keep that fact distinct from an unreadable repo.
      inconclusive.push(`could not determine run-branch integration against ${ref}: ${ancestor.stderr || ancestor.stdout || ancestor.error?.message || `exit ${ancestor.status}`}`);
      continue;
    }
    // Ancestry says no. That is not the same question as "did this work land".
    // An agent that landed its own work by cherry-pick, rebase, or a recovery
    // commit produces a DIFFERENT sha for the same patch, and ancestry condemns
    // it. `git cherry` answers patch-equivalence in one call; measured
    // 2026-08-29, orbit/slot-1 was held for a commit whose patch was already on
    // origin/master under another sha. Every line prefixed "-" means every
    // commit past the merge base is upstream already.
    const cherry = await runGit(projectRoot, ['cherry', ref, evidence.runBranch], { timeout: 20_000, retainFullOutput: true });
    if (!cherry.ok) {
      inconclusive.push(`could not determine patch equivalence against ${ref}: ${cherry.stderr || cherry.stdout || `exit ${cherry.status}`}`);
      continue;
    }
    const lines = String(cherry.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines.length && lines.every(line => line.startsWith('-'))) {
      evidence.integrationStatus = 'patch-equivalent-upstream';
      evidence.integrationRef = ref;
      return finalizeGitEvidence(evidence);
    }
  }
  if (!sawReadableRef) {
    evidence.diagnostics.push(`canonical ref ${canonicalRef} is unreadable`);
    return finalizeGitEvidence(evidence);
  }
  if (inconclusive.length) {
    evidence.diagnostics.push(...inconclusive);
    return finalizeGitEvidence(evidence);
  }
  evidence.integrationStatus = 'not-integrated';
  evidence.unintegrated = true;
  return finalizeGitEvidence(evidence);
}

/**
 * Dirty and unintegrated are two different facts and used to be reported as
 * one. Nonterminal and unintegrated owners retain their holds. Terminal,
 * process-free material work may release only after durable preservation.
 */
function finalizeGitEvidence(evidence) {
  if (evidence.unintegrated) evidence.holdReasons.push('unintegrated-run-branch');
  if (evidence.dirty) evidence.holdReasons.push('dirty-working-tree');
  return evidence;
}

export async function inspectSlotOwnershipProtection({
  candidate,
  projectRoot,
  canonicalRef = null,
  detectWorktreeProcesses = detectLiveProcessesRootedInWorktree,
  detectPersistentServices = null,
  runGit = defaultRunGitAsync,
} = {}) {
  // Git inspection itself runs children with this worktree as cwd. Finish it
  // before scanning holders, or lsof can report our own `git status` as a live
  // workload and quarantine an otherwise idle slot (foundation q1602).
  const gitEvidence = await gitProtectionEvidence({ candidate, projectRoot, canonicalRef, runGit });
  const [processScan, serviceScan] = await Promise.all([
    detectWorktreeProcesses({ worktreePath: candidate.worktreePath }),
    typeof detectPersistentServices === 'function'
      ? detectPersistentServices({ worktreePath: candidate.worktreePath })
      : Promise.resolve({ services: [], diagnostics: [] }),
  ]);
  const processes = Array.isArray(processScan?.processes) ? processScan.processes : [];
  const services = Array.isArray(serviceScan?.services) ? serviceScan.services : [];
  const processDiagnostics = [
    ...(Array.isArray(processScan?.diagnostics) ? processScan.diagnostics.map(item => item.error || String(item)) : []),
    ...(Array.isArray(serviceScan?.diagnostics) ? serviceScan.diagnostics.map(item => item.error || String(item)) : []),
  ];
  const gitDiagnostics = [...gitEvidence.diagnostics];
  const diagnostics = [
    ...processDiagnostics,
    ...gitDiagnostics,
  ];
  return {
    rootedService: processes.length > 0 || services.length > 0,
    processes,
    services,
    processDiagnostics,
    gitDiagnostics,
    livenessProbe: processDiagnostics.length
      ? 'inconclusive'
      : (processes.length > 0 || services.length > 0 ? 'confirmed-live' : 'confirmed-clear'),
    // Unknown integration remains protected by its diagnostic below; keep it
    // separate from a confirmed negative ancestry answer for escalation and
    // operator diagnosis.
    //
    // Keep the combined hold flag for existing callers. Terminal release uses
    // the separate dirty fact and hold reasons to require preservation without
    // relaxing run-branch, liveness, or inspection protection.
    unintegrated: gitEvidence.dirty || gitEvidence.unintegrated,
    dirty: gitEvidence.dirty,
    dirtyPaths: gitEvidence.dirtyPaths,
    dirtyFilePaths: gitEvidence.dirtyFilePaths,
    holdReasons: gitEvidence.holdReasons,
    runBranch: gitEvidence.runBranch,
    runBranchSource: gitEvidence.runBranchSource,
    runTip: gitEvidence.runTip || null,
    canonicalRef: gitEvidence.canonicalRef || null,
    integrationStatus: gitEvidence.integrationStatus,
    integrationRef: gitEvidence.integrationRef || null,
    diagnostics,
  };
}

function candidateDetail(candidate, classes) {
  return `${candidate.slug} slot ${candidate.slot?.slot_id ?? 'missing'} queue owner ${candidate.queueRowId ?? 'NULL'} violates: ${[...classes].join(', ')}`;
}

function sameValue(left, right) {
  return String(left ?? '') === String(right ?? '');
}

function withImmediateTransaction(db, operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve original failure */ }
    throw error;
  }
}

function repairCandidate(db, { candidate, now, failureInjector }) {
  if (candidate.classes.has('terminal-queue-owner')
      && candidate.slot && candidate.lifecycle && candidate.ownership
      && numericOwner(candidate.slot) === candidate.queueRowId) {
    const released = commitTerminalDependencyPoolSlotRelease({
      db,
      slot: candidate.slot,
      lifecycle: candidate.lifecycle,
      queueRowId: candidate.queueRowId,
      now,
      onStep: point => invokeFailure(failureInjector, point, candidate),
      recovery: candidate.releasePreparation?.preserved,
    });
    if (released.ok) resolveCandidateEscalations(db, candidate, now,
      'slot-rebuilt: terminal ownership was retired through the preserving release path');
    return { repaired: released.ok, reason: released.reason || null };
  }
  return withImmediateTransaction(db, () => {
    const promptColumns = new Set(db.prepare('PRAGMA table_info(prompts)').all().map(column => column.name));
    const resetLaunchingRow = String(candidate.queue?.status || '').toLowerCase() === 'launching';
    if (resetLaunchingRow) {
      const currentQueue = db.prepare(`SELECT status${promptColumns.has('owner_pid') ? ', owner_pid' : ''}
        FROM prompts WHERE id = ?`).get(candidate.queueRowId);
      if (!currentQueue || String(currentQueue.status || '').toLowerCase() !== 'launching'
          || (promptColumns.has('owner_pid') && validPid(currentQueue.owner_pid))) {
        return { repaired: false, reason: 'queue-launch-fence-changed' };
      }
    }
    if (candidate.slot) {
      const current = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?')
        .get(candidate.slot.slug, candidate.slot.slot_id);
      if (!current
          || !sameValue(current.state, candidate.slot.state)
          || !sameValue(current.owner_queue_row_id, candidate.slot.owner_queue_row_id)
          || !sameValue(current.released_from_queue_row_id, candidate.slot.released_from_queue_row_id)
          || !sameValue(current.owner_run_token, candidate.slot.owner_run_token)
          || !sameValue(current.owner_pid, candidate.slot.owner_pid)
          || !sameValue(current.owner_process_started_at, candidate.slot.owner_process_started_at)) {
        return { repaired: false, reason: 'slot-fence-changed' };
      }
      const changed = releaseDependencyPoolSlotToAvailable(db, {
        slug: candidate.slot.slug,
        slotId: candidate.slot.slot_id,
        ownerQueueRowId: candidate.slot.owner_queue_row_id ?? null,
        releasedFromQueueRowId: candidate.slot.released_from_queue_row_id ?? null,
        ownerRunToken: candidate.slot.owner_run_token ?? null,
        state: candidate.slot.state,
        now,
      });
      if (changed !== 1) throw new Error('slot release changed no rows');
      invokeFailure(failureInjector, 'after-slot-release', candidate);
    }
    if (candidate.lifecycle) {
      const current = db.prepare('SELECT * FROM worktree_run_lifecycle WHERE queue_row_id = ?')
        .get(candidate.lifecycle.queue_row_id);
      if (!current
          || !sameValue(current.state, candidate.lifecycle.state)
          || !sameValue(current.ownership_json, candidate.lifecycle.ownership_json)
          || !sameValue(current.owner_pid, candidate.lifecycle.owner_pid)
          || !sameValue(current.owner_process_started_at, candidate.lifecycle.owner_process_started_at)) {
        throw new Error('lifecycle fence changed before atomic repair');
      }
      db.prepare(`UPDATE worktree_run_lifecycle
        SET state = ?, owner_pid = NULL, owner_process_started_at = NULL,
            cleanup_error = ?, updated_at = ? WHERE queue_row_id = ?`)
        .run(RUN_LIFECYCLE_STATES.CLEANED,
          'slot ownership invariant reconciler proved the record process-free',
          nowIso(now), candidate.lifecycle.queue_row_id);
      invokeFailure(failureInjector, 'after-lifecycle-clean', candidate);
    } else if (candidate.queueRowId != null) {
      const reconciledOwnership = {
        slug: candidate.slug,
        queueRowId: candidate.queueRowId,
        runToken: candidate.slot?.owner_run_token || null,
        slotId: candidate.slot?.slot_id || null,
        worktreePath: candidate.worktreePath,
        reconciledMissingLifecycle: true,
      };
      db.prepare(`INSERT INTO worktree_run_lifecycle
        (queue_row_id, slug, state, ownership_json, owner_pid,
         owner_process_started_at, cleanup_error, created_at, updated_at)
        VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?)`)
        .run(candidate.queueRowId, candidate.slug, RUN_LIFECYCLE_STATES.CLEANED,
          JSON.stringify(reconciledOwnership),
          'slot ownership invariant reconciler restored missing lifecycle as cleaned',
          nowIso(now), nowIso(now));
      invokeFailure(failureInjector, 'after-lifecycle-clean', candidate);
    }
    if (resetLaunchingRow) {
      const assignments = ["status = 'pending'"];
      for (const column of ['claimed_by', 'lease_started_at', 'owner_pid', 'owner_process_started_at',
        'launch_stage', 'launch_stage_started_at', 'launch_stage_deadline_at']) {
        if (promptColumns.has(column)) assignments.push(`${column} = NULL`);
      }
      if (promptColumns.has('error')) assignments.push("error = 'Recovered stale launching row after exact owner-death proof.'");
      const queueChange = db.prepare(`UPDATE prompts SET ${assignments.join(', ')}
        WHERE id = ? AND status = 'launching'${promptColumns.has('owner_pid') ? ' AND owner_pid IS NULL' : ''}`)
        .run(candidate.queueRowId);
      if (Number(queueChange.changes || 0) !== 1) throw new Error('queue launch fence changed before atomic repair');
    }
    resolveCandidateEscalations(db, candidate, now,
      'slot-rebuilt: reconciliation proved the slot process-free and restored availability');
    return { repaired: true, rowReset: resetLaunchingRow };
  });
}

async function prepareSlotForRelease({ candidate, projectRoot, runGit, db }) {
  if (!candidate.slot || !existsSync(candidate.worktreePath)) return;
  if (candidate.slot.state === 'available') {
    try { rmSync(join(candidate.worktreePath, POOL_OWNER_MARKER), { force: true }); } catch { /* stale marker is advisory */ }
    return;
  }
  if (!projectRoot) throw new Error('project root unavailable for dependency-pool reset');
  if (candidate.classes.has('terminal-queue-owner') && candidate.ownership) {
    const prepared = await prepareTerminalDependencyPoolSlotRelease({
      db,
      projectRoot,
      queueRowId: candidate.queueRowId,
      ownership: candidate.ownership,
      worktreePath: candidate.worktreePath,
      runGit,
      slot: candidate.slot,
    });
    if (!prepared.ok) throw new Error(prepared.error || prepared.reason || 'terminal slot release preparation failed');
    candidate.releasePreparation = prepared;
    return;
  }
  let baselineCommit = candidate.ownership?.baselineCommit || null;
  if (!baselineCommit) {
    const head = await runGit(projectRoot, ['rev-parse', '--verify', 'HEAD^{commit}'], { timeout: 10_000 });
    if (!head.ok) throw new Error('canonical baseline unavailable for dependency-pool reset');
    baselineCommit = String(head.stdout || '').trim().toLowerCase();
  }
  await resetPoolSlotSourceAsync({
    projectRoot,
    worktreePath: candidate.worktreePath,
    baselineCommit,
    runGit,
    // #7620 — a slot released after its owner's process died is exactly the case
    // whose material work used to be cleaned with no ref naming it.
    db,
    slotId: candidate.slot?.slot_id ?? null,
    queueRowId: candidate.queueRowId ?? null,
  });
  try { rmSync(join(candidate.worktreePath, POOL_OWNER_MARKER), { force: true }); } catch { /* git clean may remove it */ }
}

function buildPoolCandidate({ slot, lifecycleByQueue, promptByQueue, poolByQueue }) {
  const activeQueueRowId = numericOwner(slot);
  const queueRowId = repairQueueOwner(slot);
  const lifecycle = queueRowId == null ? null : lifecycleByQueue.get(queueRowId) || null;
  const parsed = parseOwnership(lifecycle);
  const queue = queueRowId == null ? null : promptByQueue.get(queueRowId) || null;
  const classes = new Set();
  if (slot.state === 'available') {
    if (queueRowId != null || slot.owner_run_token || slot.owner_pid || slot.owner_process_started_at) {
      classes.add('available-with-owner-metadata');
    }
  } else if (activeQueueRowId == null) {
    classes.add('ownerless-slot');
  }
  if (queueRowId != null && !lifecycle) classes.add('missing-lifecycle');
  if (lifecycle && parsed.invalid) classes.add('invalid-ownership-json');
  if (lifecycle && parsed.ownership) {
    if (String(lifecycle.slug) !== String(slot.slug) || String(parsed.ownership.slug || '') !== String(slot.slug)) classes.add('slug-mismatch');
    if (Number(parsed.ownership.slotId) !== Number(slot.slot_id)) classes.add('slot-id-mismatch');
    if (Number(parsed.ownership.queueRowId) !== queueRowId) classes.add('queue-row-id-mismatch');
    if (String(parsed.ownership.runToken || '') !== String(slot.owner_run_token || '')) classes.add('token-mismatch');
    if (lifecycle.state === RUN_LIFECYCLE_STATES.CLEANED) classes.add('cleaned-lifecycle-owned-slot');
    if (lifecycle.state === RUN_LIFECYCLE_STATES.ORPHANED) classes.add('orphaned-lifecycle-owned-slot');
  }
  if (queueRowId != null && !queue) classes.add('missing-queue-owner');
  if (queueRowId != null && terminalQueueRow(queue)) classes.add('terminal-queue-owner');
  if (queueRowId != null && (poolByQueue.get(queueRowId)?.length || 0) > 1) classes.add('duplicate-slot-owner');
  return {
    slug: slot.slug,
    slot,
    lifecycle,
    ownership: parsed.ownership,
    queue,
    queueRowId,
    worktreePath: slot.worktree_path,
    classes,
  };
}

function buildLifecycleCandidate({ lifecycle, poolByKey, promptByQueue }) {
  const parsed = parseOwnership(lifecycle);
  if (!parsed.ownership?.slotId || lifecycle.state === RUN_LIFECYCLE_STATES.CLEANED) return null;
  const expectedKey = `${lifecycle.slug}:${Number(parsed.ownership.slotId)}`;
  const slot = poolByKey.get(expectedKey) || null;
  const queueRowId = Number(lifecycle.queue_row_id);
  const classes = new Set();
  if (!slot) classes.add('missing-slot');
  else {
    if (numericOwner(slot) !== queueRowId) classes.add('queue-row-id-mismatch');
    if (String(slot.owner_run_token || '') !== String(parsed.ownership.runToken || '')) classes.add('token-mismatch');
    if (slot.state === 'available') classes.add('missing-slot');
  }
  if (!classes.size) return null;
  const queue = promptByQueue.get(queueRowId) || null;
  if (!queue) classes.add('missing-queue-owner');
  if (terminalQueueRow(queue)) classes.add('terminal-queue-owner');
  return {
    slug: lifecycle.slug,
    slot,
    lifecycle,
    ownership: parsed.ownership,
    queue,
    queueRowId,
    worktreePath: slot?.worktree_path || parsed.ownership.worktreePath,
    classes,
  };
}

export async function reconcileSlotOwnershipInvariant({
  db,
  projectRootsBySlug = {},
  canonicalRefsBySlug = {},
  now = Date.now(),
  graceMs = SLOT_OWNERSHIP_GRACE_MS,
  retryMs = SLOT_OWNERSHIP_RECONCILE_INTERVAL_MS,
  verifyOwner = verifyProcessIdentity,
  inspectProtection = inspectSlotOwnershipProtection,
  prepareRelease = prepareSlotForRelease,
  detectWorktreeProcesses = detectLiveProcessesRootedInWorktree,
  detectPersistentServices = null,
  retirePostClaimOwnership = null,
  runGit = defaultRunGitAsync,
  emitTelemetry = () => {},
  log = () => {},
  failureInjector = null,
} = {}) {
  ensureSlotOwnershipReconcilerSchema(db);
  const escalationCountsBefore = openEscalationCountsByClass(db);
  // A recurring reconciler must not scale with corrupt table debt. The normal
  // contract is three rows per project; retain a generous hard ceiling so the
  // sweep can still observe and repair legacy out-of-range slot evidence.
  const allPoolRows = db.prepare(`SELECT * FROM worktree_dependency_pool
    ORDER BY slug, slot_id LIMIT 10000`).all();
  const poolRows = allPoolRows.filter(row => !isReclaimedPoolSlot(row)).filter(row => row.state !== 'available'
    || row.owner_queue_row_id != null || row.released_from_queue_row_id != null || row.owner_run_token != null
    || row.owner_pid != null || row.owner_process_started_at != null);
  const lifecycleRows = db.prepare(`SELECT * FROM worktree_run_lifecycle
    WHERE state <> 'cleaned'
       OR queue_row_id IN (
         SELECT owner_queue_row_id FROM worktree_dependency_pool
         WHERE owner_queue_row_id IS NOT NULL
         UNION
         SELECT released_from_queue_row_id FROM worktree_dependency_pool
         WHERE released_from_queue_row_id IS NOT NULL
       )
    ORDER BY slug, queue_row_id`).all();
  const ownerIds = new Set([...poolRows.map(repairQueueOwner), ...lifecycleRows.map(row => row.queue_row_id)].filter(id => id != null));
  const promptRows = [...ownerIds].map(id => getById(Number(id), { db, decorateDispatch: false })).filter(Boolean);
  const lifecycleByQueue = new Map(lifecycleRows.map(row => [Number(row.queue_row_id), row]));
  const promptByQueue = new Map(promptRows.map(row => [Number(row.id), row]));
  const poolByKey = new Map(poolRows.map(row => [`${row.slug}:${Number(row.slot_id)}`, row]));
  const poolByQueue = new Map();
  for (const row of poolRows) {
    const owner = repairQueueOwner(row);
    if (owner == null) continue;
    if (!poolByQueue.has(owner)) poolByQueue.set(owner, []);
    poolByQueue.get(owner).push(row);
  }
  const candidates = poolRows.map(slot => buildPoolCandidate({ slot, lifecycleByQueue, promptByQueue, poolByQueue }));
  const poolCandidateKeys = new Set(candidates.map(candidate => `${candidate.slug}:${candidate.slot?.slot_id ?? 'missing'}:${candidate.queueRowId ?? 'ownerless'}`));
  for (const lifecycle of lifecycleRows) {
    const candidate = buildLifecycleCandidate({ lifecycle, poolByKey, promptByQueue });
    if (!candidate) continue;
    const key = `${candidate.slug}:${candidate.slot?.slot_id ?? 'missing'}:${candidate.queueRowId ?? 'ownerless'}`;
    if (!poolCandidateKeys.has(key)) candidates.push(candidate);
  }
  invokeFailure(failureInjector, 'after-snapshot', { candidates });

  const divergenceCounts = {};
  const repaired = [];
  const retained = [];
  const graceLeases = [];
  const escalated = [];
  const ownerEvidenceBySlot = new Map();
  // Terminal owners this sweep kept without naming any escalation. Their
  // reasons used to be dropped here; the dead-owner invariant now reports them.
  const silentTerminalHolds = new Map();
  const retainTerminal = (candidate, reason) => {
    retained.push({ candidate, reason });
    if (candidate.slot && candidate.classes.has('terminal-queue-owner')) {
      silentTerminalHolds.set(`${candidate.slug}:${candidate.slot.slot_id}`, String(reason));
    }
  };
  for (const candidate of candidates) {
    for (const divergenceClass of candidate.classes) incrementCount(divergenceCounts, divergenceClass);
    const identityPid = validPid(candidate.lifecycle?.owner_pid) || validPid(candidate.slot?.owner_pid);
    const identityStartedAt = candidate.lifecycle?.owner_process_started_at || candidate.slot?.owner_process_started_at || null;
    const identityToken = candidate.ownership?.runToken || candidate.slot?.owner_run_token || null;
    const persistedAt = persistedAtMs(candidate.slot, candidate.lifecycle, candidate.ownership);
    const withinGrace = !identityPid && Number.isFinite(persistedAt) && now - persistedAt < graceMs
      && !terminalQueueRow(candidate.queue);
    let identity = null;
    if (identityPid && identityStartedAt) {
      identity = await verifyOwner({
        pid: identityPid,
        expectedStartedAt: identityStartedAt,
        expectedRegistrationToken: identityToken,
      });
    } else if (identityPid) {
      identity = PROCESS_IDENTITY_RESULTS.UNKNOWN;
    }
    if (!identityPid) {
      candidate.classes.add('null-owner-pid');
      incrementCount(divergenceCounts, 'null-owner-pid');
    } else if (identity === PROCESS_IDENTITY_RESULTS.DEAD || identity === PROCESS_IDENTITY_RESULTS.PID_REUSED) {
      candidate.classes.add('dead-owner-pid');
      incrementCount(divergenceCounts, 'dead-owner-pid');
    }
    if (candidate.slot) {
      const key = `${candidate.slot.slug}:${candidate.slot.slot_id}`;
      ownerEvidenceBySlot.set(key,
        !identityPid && terminalQueueRow(candidate.queue)
          ? 'dead'
          : identity === PROCESS_IDENTITY_RESULTS.DEAD || identity === PROCESS_IDENTITY_RESULTS.PID_REUSED
            ? 'dead'
            : identity === PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS
              ? 'live'
              : 'uncertain');
    }
    invokeFailure(failureInjector, 'after-identity-proof', candidate);

    if (!candidate.classes.size && identity === PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS) continue;

    if (withinGrace) {
      graceLeases.push({ slug: candidate.slug, slotId: candidate.slot?.slot_id ?? null, queueRowId: candidate.queueRowId, expiresAt: nowIso(persistedAt + graceMs) });
      retained.push({ candidate, reason: 'persisted-grace' });
      continue;
    }
    if (identity === PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS) {
      candidate.classes.add('live-owner-divergence');
      incrementCount(divergenceCounts, 'live-owner-divergence');
      const detail = `${candidateDetail(candidate, candidate.classes)}; recorded owner process is live.`;
      const escalation = recordEscalation(db, { candidate, divergenceClass: 'live-owner-divergence', detail, now, retryMs, emitTelemetry });
      escalated.push(escalation);
      retained.push({ candidate, reason: 'live-owner' });
      continue;
    }
    if (identityPid && identity !== PROCESS_IDENTITY_RESULTS.DEAD && identity !== PROCESS_IDENTITY_RESULTS.PID_REUSED) {
      candidate.classes.add('process-identity-uncertain');
      incrementCount(divergenceCounts, 'process-identity-uncertain');
      const detail = `${candidateDetail(candidate, candidate.classes)}; process identity could not be proven dead.`;
      const escalation = recordEscalation(db, { candidate, divergenceClass: 'process-identity-uncertain', detail, now, retryMs, emitTelemetry });
      escalated.push(escalation);
      retained.push({ candidate, reason: 'identity-uncertain' });
      continue;
    }

    let protection;
    try {
      protection = await inspectProtection({
        candidate,
        projectRoot: projectRootsBySlug[candidate.slug] || null,
        canonicalRef: canonicalRefsBySlug[candidate.slug] || null,
        detectWorktreeProcesses,
        detectPersistentServices,
        runGit,
      });
    } catch (error) {
      protection = { diagnostics: [error?.message || String(error)] };
    }
    invokeFailure(failureInjector, 'after-protection-check', candidate);
    let protectionClass = null;
    const terminalOwner = candidate.classes.has('terminal-queue-owner');
    const abandonedParkedOwner = numericOwner(candidate.slot) == null
      && repairQueueOwner(candidate.slot) === candidate.queueRowId
      && candidate.lifecycle?.state === RUN_LIFECYCLE_STATES.ORPHANED;
    // Terminal material work goes through the same durable preparation as the
    // operator release. Process and inspection fences still take precedence.
    const terminalUnintegratedRelease = terminalOwner && protection.unintegrated && !protection.dirty;
    if (protection.rootedService) protectionClass = 'rooted-service';
    else if (terminalOwner && protection.dirty && protection.holdReasons?.includes('unintegrated-run-branch')) protectionClass = 'unintegrated-run-branch';
    else if (!terminalOwner && !abandonedParkedOwner && protection.unintegrated) protectionClass = 'unintegrated-run-branch';
    else if (Array.isArray(protection.diagnostics) && protection.diagnostics.length) protectionClass = 'worktree-inspection-uncertain';
    if (protectionClass) {
      candidate.classes.add(protectionClass);
      incrementCount(divergenceCounts, protectionClass);
      const detail = `${candidateDetail(candidate, candidate.classes)}; ${protectionClass === 'rooted-service'
        ? 'a live service or process remains rooted in the worktree'
        : protectionClass === 'unintegrated-run-branch'
          ? 'the run branch or worktree contains unintegrated work'
          : `inspection was inconclusive: ${protection.diagnostics.join('; ')}`}.`;
      const escalation = recordEscalation(db, { candidate, divergenceClass: protectionClass, detail, protection, now, retryMs, emitTelemetry });
      escalated.push(escalation);
      retained.push({ candidate, reason: protectionClass });
      continue;
    }

    if (terminalOwner && !protection.dirty && !terminalUnintegratedRelease
        && candidate.lifecycle && candidate.ownership
        && typeof retirePostClaimOwnership === 'function') {
      const result = await retirePostClaimOwnership({ candidate, protection });
      if (result?.ok) {
        resolveCandidateEscalations(db, candidate, now,
          'superseded: post-claim retirement replaced the original ownership assertion');
        repaired.push({ slug: candidate.slug, slotId: candidate.slot?.slot_id ?? null, queueRowId: candidate.queueRowId, classes: [...candidate.classes] });
        log(`[slot-ownership-reconciler] retired terminal owner through post-claim primitive slug=${candidate.slug} slot=${candidate.slot?.slot_id ?? 'missing'} queue=${candidate.queueRowId ?? 'NULL'}`);
      } else {
        retainTerminal(candidate, result?.reason || result?.error || 'post-claim-retirement-deferred');
      }
      continue;
    }

    invokeFailure(failureInjector, 'before-repair-transaction', candidate);
    let repairCommitted = false;
    try {
      await prepareRelease({ candidate, projectRoot: projectRootsBySlug[candidate.slug] || null, runGit, db });
      const result = repairCandidate(db, { candidate, now, failureInjector });
      if (result.repaired) {
        repairCommitted = true;
        repaired.push({ slug: candidate.slug, slotId: candidate.slot?.slot_id ?? null, queueRowId: candidate.queueRowId, classes: [...candidate.classes] });
        log(`[slot-ownership-reconciler] repaired slug=${candidate.slug} slot=${candidate.slot?.slot_id ?? 'missing'} queue=${candidate.queueRowId ?? 'NULL'} classes=${[...candidate.classes].join(',')}`);
      } else {
        retainTerminal(candidate, result.reason || 'repair-fence-changed');
      }
    } catch (error) {
      if (error?.slotReconcilerFailureInjection) throw error;
      const dirtyFailure = terminalOwner && protection.dirty;
      if (dirtyFailure) candidate.classes.add('dirty-working-tree');
      const blocked = dirtyFailure && candidate.slot
        ? blockTerminalDependencyPoolSlot({ db, slot: candidate.slot, queueRowId: candidate.queueRowId, changedPaths: protection.dirtyFilePaths, now }) : null;
      const detail = blocked?.error || `${candidateDetail(candidate, candidate.classes)}; safe release preparation failed: ${error?.message || error}.`;
      const escalation = recordEscalation(db, { candidate, divergenceClass: dirtyFailure ? 'dirty-working-tree' : 'worktree-inspection-uncertain', detail, protection, now, retryMs, emitTelemetry });
      escalated.push(escalation);
      retained.push({ candidate, reason: dirtyFailure ? 'dirty-working-tree' : 'repair-failed', error: error?.message || String(error) });
    }
    if (repairCommitted) invokeFailure(failureInjector, 'after-repair-transaction', candidate);
  }

  const poolInvariantEscalations = reconcileDeadOwnerHoldInvariant(db, {
    allPoolRows,
    ownerEvidenceBySlot,
    silentTerminalHolds,
    now,
    retryMs,
    emitTelemetry,
    log,
  });
  if (poolInvariantEscalations.length) {
    incrementCount(divergenceCounts, 'full-pool-zero-live-owners');
    escalated.push(...poolInvariantEscalations);
  }

  const resolvedEscalations = reevaluateOpenEscalations(db, { candidates, now });
  const escalationCountsAfter = openEscalationCountsByClass(db);

  const slugs = new Set([...allPoolRows.map(row => row.slug), ...lifecycleRows.map(row => row.slug)]);
  for (const slug of slugs) {
    const slugCounts = {};
    for (const candidate of candidates.filter(item => item.slug === slug)) {
      for (const divergenceClass of candidate.classes) incrementCount(slugCounts, divergenceClass);
    }
    emitSafely(emitTelemetry, recordIsolationTelemetry(db, {
      slug,
      eventType: 'slot-ownership-invariant-sweep',
      severity: Object.keys(slugCounts).length ? 'warning' : 'info',
      detail: `Slot ownership invariant sweep found ${Object.values(slugCounts).reduce((sum, count) => sum + count, 0)} divergence observations.`,
      metadata: {
        intervalMs: retryMs,
        divergenceCounts: slugCounts,
        repaired: repaired.filter(item => item.slug === slug).length,
        escalated: escalated.filter(item => item.slug === slug).length,
        resolvedEscalations: resolvedEscalations.filter(item => item.slug === slug).length,
        escalationCountsBefore,
        escalationCountsAfter,
      },
    }));
  }
  log(`[slot-ownership-reconciler] sweep divergences=${JSON.stringify(divergenceCounts)} repaired=${repaired.length} escalated=${escalated.length} grace=${graceLeases.length}`);
  return {
    divergenceCounts,
    repaired,
    retained,
    graceLeases,
    escalated,
    resolvedEscalations,
    escalationCountsBefore,
    escalationCountsAfter,
  };
}
