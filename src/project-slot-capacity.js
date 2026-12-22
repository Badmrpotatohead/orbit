// Observational dependency-slot capacity projection (#6507).
//
// The project header and Slot Inspector read this module. Capacity is never
// inferred from visible Running / In Flight pipeline cards. Every configured
// slot is emitted, including ownerless cleanup-pending, blocked, provisioning,
// and stale rows.

import { createHash } from 'node:crypto';
import {
  DEPENDENCY_POOL_SIZE,
  dependencyPoolSlotObtainability,
  isReclaimedPoolSlot,
  listDependencyPoolSlots,
  maxRunWorktreesFor,
} from './worktree-run-isolation.js';
import { brokerResumeOwnership } from './opencode-broker-recovery.js';
import { POOL_SLOT_PRESERVED_AFTER_CRASH, RUN_LIFECYCLE_STATES } from './worktree-isolation-contracts.js';
import { verifyProcessIdentity, PROCESS_IDENTITY_RESULTS } from './process-identity-authority.js';
import { detectLiveProcessesRootedInWorktrees } from './live-worktree-processes.js';

export const SLOT_DISPLAY_STATES = Object.freeze([
  'available',
  'reclaimed',
  'provisioning',
  'preparing',
  'rebuilding',
  'native_verifying',
  'unavailable',
  'running',
  'held-for-retry',
  'finalizing',
  'cleanup-pending',
  'blocked',
  'stale',
]);

const SLOT_STATUS_VOCABULARY = Object.freeze({
  available: Object.freeze({ label: 'available', inProgress: false, needsAttention: false }),
  reclaimed: Object.freeze({ label: 'Not needed yet', inProgress: false, needsAttention: false }),
  running: Object.freeze({ label: 'running', inProgress: false, needsAttention: false }),
  'held-for-retry': Object.freeze({ label: 'held for retry', inProgress: true, needsAttention: false }),
  provisioning: Object.freeze({ label: 'preparing', inProgress: true, needsAttention: false }),
  preparing: Object.freeze({ label: 'preparing', inProgress: true, needsAttention: false }),
  rebuilding: Object.freeze({ label: 'rebuilding', inProgress: true, needsAttention: false }),
  native_verifying: Object.freeze({ label: 'native verify', inProgress: true, needsAttention: false }),
  'native-verified': Object.freeze({ label: 'native verify', inProgress: true, needsAttention: false }),
  finalizing: Object.freeze({ label: 'finalizing', inProgress: true, needsAttention: false }),
  'cleanup-pending': Object.freeze({ label: 'cleaning up', inProgress: true, needsAttention: false }),
  unavailable: Object.freeze({ label: 'unavailable', inProgress: false, needsAttention: true }),
  blocked: Object.freeze({ label: 'BLOCKED', inProgress: false, needsAttention: true }),
  stale: Object.freeze({ label: 'unavailable', inProgress: false, needsAttention: true }),
});

export function slotStatusDescriptor(slot) {
  const state = lower(slot?.displayState);
  const base = SLOT_STATUS_VOCABULARY[state] || SLOT_STATUS_VOCABULARY.unavailable;
  const needsAttention = base.needsAttention && slot?.repairClaimed !== true;
  return Object.freeze({
    key: needsAttention ? 'unavailable' : (state || 'unavailable'),
    label: base.label,
    inProgress: base.inProgress,
    needsAttention,
  });
}

const DISPLAY_STATE_SET = new Set(SLOT_DISPLAY_STATES);
const PROVISIONING_STAGES = new Set([
  'claimed',
  'provision',
  'provisioning',
  'worktree-provision',
  'run-provision',
  'dependency-pool',
  'pool-provision',
  'pool-claim',
  'install',
  'fingerprint',
  'native-verify',
  'launching',
]);
const TERMINAL_QUEUE_STATUSES = new Set([
  'completed', 'complete', 'failed', 'partial', 'cancelled', 'canceled',
  'superseded', 'launch_failed', 'failed_setup', 'guard_dead',
  'evidence_incomplete', 'evidence_conflict', 'orphaned',
]);

function clean(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text || null;
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function lower(value) {
  return String(value || '').trim().toLowerCase();
}

function parseJson(value, fallback = null) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

export function projectUsesDependencyPool(projectEntry) {
  return lower(projectEntry?.settings?.worktree?.dependencyMode) === 'pool';
}

export const WAITING_FOR_SLOT_REASON = 'waiting_for_slot';
export const WAITING_FOR_SLOT_MESSAGE = 'Waiting for a free working copy';

function parsedMetadata(row) {
  if (row?.metadata && typeof row.metadata === 'object') return row.metadata;
  try { return row?.metadata ? JSON.parse(row.metadata) || {} : {}; } catch { return {}; }
}

/**
 * #8368 — dispatch-time slot gate. The queue runner counted running sessions
 * against max_parallel, not usable dependency-pool slots: with slots leaked it
 * claimed a row, which then spent its automatic retries failing at
 * dependency-recovery. A pool-mode row is only launched when a compatible slot
 * is obtainable (see dependencyPoolSlotObtainability); otherwise the dispatcher
 * declines with `waiting_for_slot` and leaves the row exactly as it was: no
 * claim, no launch attempt, no deferral, no retry budget spent.
 *
 * Rows that never take a pool slot (sandbox, coordinator cwd, builds, a broker
 * resume adopting its retained worktree) are never held by this gate.
 */
export function poolSlotDispatchGate({ db, slug, projectEntry, row } = {}) {
  if (!db?.prepare || !projectUsesDependencyPool(projectEntry)) return { allowed: true, reason: null };
  if (row && (row.sandbox_session_id || row.coordinator_id || row.cwd_override
      || String(row.entry_type || '') === 'build' || brokerResumeOwnership({ ...row, metadata: parsedMetadata(row) }))) {
    return { allowed: true, reason: null };
  }
  let slotLimit;
  try { slotLimit = maxRunWorktreesFor(projectEntry); } catch { return { allowed: true, reason: null }; }
  const obtainability = dependencyPoolSlotObtainability(db, slug, {
    slotLimit,
    queueRowId: positiveInt(row?.id),
  });
  return obtainability.obtainable
    ? { allowed: true, reason: null, obtainability }
    : { allowed: false, reason: WAITING_FOR_SLOT_REASON, message: WAITING_FOR_SLOT_MESSAGE, obtainability };
}

export function resolveConfiguredSlotCount(projectEntry, poolRows = []) {
  const existing = (Array.isArray(poolRows) ? poolRows : [])
    .map((row) => positiveInt(row?.slot_id ?? row?.slotId))
    .filter(Boolean);
  const maxExisting = existing.length ? Math.max(...existing) : 0;
  if (!projectUsesDependencyPool(projectEntry) && maxExisting === 0) return 0;
  let configured = DEPENDENCY_POOL_SIZE;
  try {
    configured = maxRunWorktreesFor(projectEntry || { settings: { worktree: { dependencyMode: 'pool' } } });
  } catch {
    configured = DEPENDENCY_POOL_SIZE;
  }
  if (!projectUsesDependencyPool(projectEntry)) configured = maxExisting;
  return Math.max(configured, maxExisting);
}

function queueLooksTerminal(row) {
  return TERMINAL_QUEUE_STATUSES.has(lower(row?.status));
}

function launchStageOf(row, attempt) {
  return clean(row?.launch_stage ?? row?.launchStage ?? attempt?.failure_stage ?? attempt?.state);
}

function titleState(state) {
  if (state === 'cleanup-pending') return 'Cleanup-pending';
  if (!state) return 'Unknown';
  return String(state).replace(/^\w/, (ch) => ch.toUpperCase());
}

function ownerLabel(row) {
  const promptNumber = clean(row?.prompt_number ?? row?.promptNumber);
  const queueRowId = positiveInt(row?.id ?? row?.queue_row_id ?? row?.queueRowId);
  if (promptNumber) return { promptNumber, queueRowId, text: `#${String(promptNumber).replace(/^#/, '')}` };
  if (queueRowId) return { promptNumber: null, queueRowId, text: `q${queueRowId}` };
  return { promptNumber: null, queueRowId: null, text: null };
}

function processAliveFromInspection(result) {
  if (result === PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS || result === true || result === 'alive') return true;
  if (result === PROCESS_IDENTITY_RESULTS.DEAD || result === PROCESS_IDENTITY_RESULTS.PID_REUSED || result === false || result === 'dead') return false;
  return null;
}

function currentSlotIdForOwner(ownerId, facts) {
  const owned = facts.filter((fact) => fact.ownerQueueRowId === ownerId);
  if (owned.length <= 1) return owned[0]?.slotId || null;
  const lifecycleSlot = owned.find((fact) => positiveInt(fact.lifecycleOwnership?.slotId) === fact.slotId);
  if (lifecycleSlot) return lifecycleSlot.slotId;
  const live = owned.find((fact) => fact.processAlive === true);
  if (live) return live.slotId;
  return owned.slice().sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0]?.slotId || null;
}

function deriveDisplayState(fact, currentSlotId) {
  const poolState = lower(fact.poolState);
  const lifecycleState = lower(fact.lifecycleState);
  const queueStatus = lower(fact.queueStatus);
  const stage = lower(fact.launchStage);
  const ownerId = fact.ownerQueueRowId;
  const prevOwnerId = fact.previousQueueRowId;
  const lastError = clean(fact.lastError) || clean(fact.cleanupError);

  if (!fact.poolRow) {
    return {
      displayState: 'reclaimed',
      blockingReason: null,
      launchStage: null,
    };
  }

  if (poolState === 'reclaimed' && isReclaimedPoolSlot(fact.poolRow)) {
    return { displayState: 'reclaimed', blockingReason: null, launchStage: null };
  }

  if (['preparing', 'rebuilding', 'native_verifying'].includes(poolState)) {
    return {
      displayState: poolState,
      blockingReason: null,
      launchStage: fact.launchStage,
    };
  }

  if (poolState === 'unavailable') {
    return {
      displayState: 'unavailable',
      blockingReason: lastError || 'Slot unavailable',
      launchStage: fact.launchStage,
    };
  }

  // #8482 — a slot preserved after a crash shows as blocked with its
  // recovery reason until its author clears it.
  if (poolState === 'blocked' || poolState === POOL_SLOT_PRESERVED_AFTER_CRASH) {
    return {
      displayState: 'blocked',
      blockingReason: lastError || (poolState === 'blocked' ? 'Slot blocked' : 'Slot preserved after a crash'),
      launchStage: fact.launchStage,
    };
  }

  if (ownerId && currentSlotId === fact.slotId && queueStatus === 'retrying'
    && (lower(fact.launchState) === 'retry_scheduled' || stage === 'spawn_retry_backoff')) {
    const retryReason = clean(fact.queueRow?.launch_stage_reason)
      || clean(fact.queueRow?.error)
      || 'previous launch failed; retry backoff is active';
    return {
      displayState: 'held-for-retry',
      blockingReason: `Previous launch failed: ${retryReason}`,
      launchStage: fact.launchStage || 'spawn_retry_backoff',
    };
  }

  // A live current owner is more authoritative than a stale cleanup marker on
  // its pool/lifecycle record. Cleanup-pending remains meaningful when there
  // is no current owner, but it must never describe the attempt now running in
  // this slot.
  if (ownerId && currentSlotId === fact.slotId && queueStatus === 'running' && fact.processAlive === true) {
    return {
      displayState: 'running',
      blockingReason: null,
      launchStage: fact.launchStage || 'running',
    };
  }

  if (poolState === 'cleanup-pending' || lifecycleState === 'cleanup-pending') {
    return {
      displayState: 'cleanup-pending',
      blockingReason: ownerId
        ? null
        : (lastError || (prevOwnerId ? `cleanup-pending after q${prevOwnerId}` : 'Cleanup pending with no current queue-row owner')),
      launchStage: fact.launchStage,
    };
  }

  if (poolState === 'available' && !ownerId) {
    return { displayState: 'available', blockingReason: null, launchStage: null };
  }

  if (ownerId && currentSlotId && currentSlotId !== fact.slotId) {
    return {
      displayState: 'stale',
      blockingReason: `stale q${ownerId} attempt`,
      launchStage: fact.launchStage,
    };
  }

  if (!ownerId && poolState !== 'available') {
    if (poolState === 'unavailable' || poolState === 'blocked') {
      return {
        displayState: 'blocked',
        blockingReason: lastError || (prevOwnerId ? `stale q${prevOwnerId} attempt` : 'Slot unavailable'),
        launchStage: fact.launchStage,
      };
    }
    return {
      displayState: 'stale',
      blockingReason: prevOwnerId ? `stale q${prevOwnerId} attempt` : (lastError || 'Ownerless non-available slot'),
      launchStage: fact.launchStage,
    };
  }

  if (ownerId && fact.processAlive === false && (queueStatus === 'running' || queueStatus === 'launching')) {
    return {
      displayState: 'stale',
      blockingReason: `terminated process${fact.ownerPid ? ` pid ${fact.ownerPid}` : ''}; queue card still ${queueStatus}`,
      launchStage: fact.launchStage,
    };
  }

  const reservedBeforeProcess = poolState === 'owned'
    && fact.processAlive !== true
    && !fact.ownerPid
    && (
      lifecycleState === RUN_LIFECYCLE_STATES.PROVISIONING
      || lifecycleState === RUN_LIFECYCLE_STATES.READY
      || queueStatus === 'launching'
      || PROVISIONING_STAGES.has(stage)
    );
  if (reservedBeforeProcess || lifecycleState === RUN_LIFECYCLE_STATES.PROVISIONING) {
    return {
      displayState: 'provisioning',
      blockingReason: null,
      launchStage: fact.launchStage || 'provisioning',
    };
  }

  if (lifecycleState === RUN_LIFECYCLE_STATES.FINALIZING || queueStatus === 'finalizing') {
    return {
      displayState: 'finalizing',
      blockingReason: null,
      launchStage: fact.launchStage || 'finalizing',
    };
  }

  if (poolState === 'unavailable') {
    return {
      displayState: 'blocked',
      blockingReason: lastError || 'Slot unavailable',
      launchStage: fact.launchStage,
    };
  }

  if (fact.processAlive === true || lifecycleState === RUN_LIFECYCLE_STATES.RUNNING || queueStatus === 'running') {
    return {
      displayState: 'running',
      blockingReason: null,
      launchStage: fact.launchStage || 'running',
    };
  }

  if (queueStatus === 'launching' || PROVISIONING_STAGES.has(stage) || lifecycleState === RUN_LIFECYCLE_STATES.READY) {
    return {
      displayState: 'provisioning',
      blockingReason: null,
      launchStage: fact.launchStage || stage || 'provisioning',
    };
  }

  if (ownerId && queueLooksTerminal(fact.queueRow) && poolState !== 'available') {
    return {
      displayState: 'stale',
      blockingReason: `stale q${ownerId} attempt`,
      launchStage: fact.launchStage,
    };
  }

  if (poolState === 'owned') {
    return {
      displayState: 'running',
      blockingReason: null,
      launchStage: fact.launchStage || 'owned',
    };
  }

  return {
    displayState: DISPLAY_STATE_SET.has(poolState) ? poolState : 'blocked',
    blockingReason: lastError || `pool state ${poolState || 'unknown'}`,
    launchStage: fact.launchStage,
  };
}

export function formatSlotStripSegment(slot) {
  const label = `S${slot.slotId}`;
  const status = slotStatusDescriptor(slot);
  const owner = slot.currentOwner?.text;
  if (status.key === 'available') return `${label} ${status.label}`;
  if (status.key === 'running') return owner ? `${label} ${status.label} - ${owner}` : `${label} ${status.label}`;
  if (status.inProgress) return owner ? `${label} ${status.label} - ${owner}` : `${label} ${status.label}`;
  const reason = slot.blockingReason || (slot.previousOwner?.text ? `after ${slot.previousOwner.text}` : null);
  return reason ? `${label} ${status.label} - ${reason}` : `${label} ${status.label}`;
}

export function truthfulLaunchStageLabel(slot) {
  if (!slot) return null;
  const status = slotStatusDescriptor(slot);
  if (status.inProgress || status.key === 'unavailable') return status.label;
  if (slot.displayState === 'running') return clean(slot.launchStage) && lower(slot.launchStage) !== 'running'
    ? titleState(String(slot.launchStage).replace(/[_-]+/g, ' '))
    : 'Running';
  return null;
}

export function cardMustNotSayAgentRunning(slot) {
  return Boolean(slot && ['provisioning', 'preparing', 'rebuilding', 'native_verifying', 'held-for-retry', 'unavailable', 'cleanup-pending', 'stale', 'blocked', 'available'].includes(slot.displayState));
}

function buildSlotRecord(fact, derived, currentSlotId, now) {
  const reclaimed = fact.poolState === 'reclaimed' && isReclaimedPoolSlot(fact.poolRow);
  const occupiesSlot = Boolean(fact.poolRow && !['available', 'reclaimed'].includes(fact.poolState) && !reclaimed)
    || Boolean(fact.ownerQueueRowId);
  const currentOwner = fact.ownerQueueRowId ? ownerLabel({
    id: fact.ownerQueueRowId,
    prompt_number: fact.queueRow?.prompt_number ?? fact.queueRow?.promptNumber,
  }) : { promptNumber: null, queueRowId: null, text: null };
  const previousOwner = fact.previousQueueRowId ? ownerLabel({
    id: fact.previousQueueRowId,
    prompt_number: fact.previousQueueRow?.prompt_number ?? fact.previousQueueRow?.promptNumber,
  }) : { promptNumber: null, queueRowId: null, text: null };
  const hasLiveLease = fact.leaseExpiresAt
    && Number.isFinite(Date.parse(fact.leaseExpiresAt))
    && Date.parse(fact.leaseExpiresAt) > now;
  const forceReleaseAvailable = Boolean(fact.poolRow) && !reclaimed && fact.poolState !== 'available'
    && !fact.ownerQueueRowId
    && fact.holderProcessStatus === 'clear'
    && !fact.holderProcesses.length
    && !hasLiveLease;
  const forceReleaseReason = forceReleaseAvailable ? null
    : reclaimed ? 'This copy was removed to save disk space.'
    : fact.ownerQueueRowId ? 'A registered owner still holds this slot.'
      : fact.holderProcessStatus === 'unknown' ? 'Worktree process scan is inconclusive.'
        : fact.holderProcesses.length ? 'Terminate or stop the listed holder processes first.'
          : hasLiveLease ? 'The slot lease is still active.'
            : fact.poolState === 'available' ? 'This slot is already available.'
              : 'This slot is not eligible for guarded recovery.';
  const slot = {
    slotId: fact.slotId,
    displayState: derived.displayState,
    poolState: fact.poolState || 'missing',
    lifecycleState: fact.lifecycleState || null,
    currentOwner,
    previousOwner,
    launchAttemptId: clean(fact.launchAttemptId),
    launchAttemptState: clean(fact.launchAttemptState),
    launchState: clean(fact.launchState),
    launchStage: derived.launchStage || fact.launchStage,
    nextRetryAt: clean(fact.nextRetryAt),
    repairClaimed: Boolean(fact.repairToken),
    model: clean(fact.queueRow?.model),
    provider: clean(fact.queueRow?.resolvedProvider ?? fact.queueRow?.resolvedRunner),
    agentProcess: {
      pid: fact.ownerPid,
      startedAt: clean(fact.ownerProcessStartedAt),
      identity: clean(fact.ownerProcessStartedAt),
      alive: fact.processAlive,
    },
    holderProcesses: fact.holderProcesses,
    holderProcessStatus: fact.holderProcessStatus,
    worktreePath: clean(fact.worktreePath),
    runBranch: clean(fact.lifecycleOwnership?.runBranch) || (fact.ownerQueueRowId ? `run/q${fact.ownerQueueRowId}` : null),
    lastActivity: clean(fact.updatedAt) || clean(fact.lifecycleUpdatedAt),
    lease: {
      state: clean(fact.leaseState),
      armedAt: clean(fact.leaseArmedAt),
      expiresAt: clean(fact.leaseExpiresAt),
    },
    cleanupError: clean(fact.cleanupError),
    provisioningError: clean(fact.lastError),
    blockingReason: derived.blockingReason,
    occupiesSlot,
    preventsLaunch: occupiesSlot,
    links: {
      pipelineQueueRowId: currentOwner.queueRowId || previousOwner.queueRowId,
      runLog: {
        project: fact.slug,
        promptNumber: currentOwner.promptNumber || previousOwner.promptNumber,
        queueRowId: currentOwner.queueRowId || previousOwner.queueRowId,
      },
    },
    safeLinks: {
      operatorResources: true,
    },
    readOnly: true,
    forceReleaseAvailable,
    forceReleaseReason,
    currentForOwner: Boolean(fact.ownerQueueRowId && currentSlotId === fact.slotId),
    recentlyReleasedQueueRowId: fact.previousQueueRowId,
  };
  const status = slotStatusDescriptor(slot);
  slot.statusKey = status.key;
  slot.statusLabel = status.label;
  slot.statusInProgress = status.inProgress;
  slot.statusNeedsAttention = status.needsAttention;
  slot.stripSegment = formatSlotStripSegment(slot);
  slot.tooltip = slot.displayState === 'reclaimed'
    ? fact.poolRow
      ? 'This copy was removed to save disk space. Orbit rebuilds it automatically when a second run needs it.'
      : 'This slot has not been built yet. Orbit builds it automatically when a run needs it.'
    : slot.stripSegment;
  slot.truthfulLaunchStageLabel = truthfulLaunchStageLabel(slot);
  slot.cardMustNotSayAgentRunning = cardMustNotSayAgentRunning(slot);
  slot.cardBadge = fact.ownerQueueRowId && currentSlotId === fact.slotId
    ? { slotLabel: `S${fact.slotId}`, launchStage: slot.truthfulLaunchStageLabel, ownership: 'current' }
    : fact.previousQueueRowId
      ? { slotLabel: `S${fact.slotId}`, launchStage: 'Released', ownership: 'released' }
      : null;
  return Object.freeze(slot);
}

export function buildProjectSlotCapacity({
  projectSlug,
  projectEntry = null,
  poolRows = [],
  lifecycleRows = [],
  queueRowsById = {},
  launchAttemptsByQueueRowId = {},
  processLivenessByPid = {},
  worktreeProcessesBySlotId = {},
  now = new Date(),
} = {}) {
  const slug = clean(projectSlug) || 'unknown';
  const configuredSlotCount = resolveConfiguredSlotCount(projectEntry, poolRows);
  const poolById = new Map((poolRows || []).map((row) => [positiveInt(row.slot_id ?? row.slotId), row]));
  const lifecycleByQueueRow = new Map();
  for (const row of lifecycleRows || []) {
    const id = positiveInt(row.queue_row_id ?? row.queueRowId);
    if (id) lifecycleByQueueRow.set(id, row);
  }

  const facts = [];
  const slotCount = Math.max(configuredSlotCount, poolById.size ? Math.max(...poolById.keys()) : 0);
  for (let slotId = 1; slotId <= slotCount; slotId += 1) {
    const pool = poolById.get(slotId) || null;
    const ownerQueueRowId = positiveInt(pool?.owner_queue_row_id ?? pool?.ownerQueueRowId);
    const previousQueueRowId = positiveInt(pool?.released_from_queue_row_id ?? pool?.releasedFromQueueRowId);
    const queueRow = ownerQueueRowId ? (queueRowsById[ownerQueueRowId] || null) : null;
    const previousQueueRow = previousQueueRowId ? (queueRowsById[previousQueueRowId] || null) : null;
    const lifecycle = (ownerQueueRowId && lifecycleByQueueRow.get(ownerQueueRowId))
      || (previousQueueRowId && lifecycleByQueueRow.get(previousQueueRowId))
      || null;
    const ownership = parseJson(lifecycle?.ownership ?? lifecycle?.ownership_json, null);
    const attempt = ownerQueueRowId ? (launchAttemptsByQueueRowId[ownerQueueRowId] || null) : null;
    const ownerPid = positiveInt(pool?.owner_pid ?? pool?.ownerPid ?? lifecycle?.owner_pid);
    const ownerProcessStartedAt = clean(pool?.owner_process_started_at ?? pool?.ownerProcessStartedAt ?? lifecycle?.owner_process_started_at);
    const processAlive = ownerPid
      ? processAliveFromInspection(processLivenessByPid[ownerPid] ?? processLivenessByPid[String(ownerPid)])
      : null;
    const holderInspection = worktreeProcessesBySlotId[slotId] || { status: 'unknown', processes: [] };
    facts.push({
      slug,
      slotId,
      poolRow: pool,
      poolState: clean(pool?.state),
      worktreePath: clean(pool?.worktree_path ?? pool?.worktreePath),
      ownerQueueRowId,
      previousQueueRowId,
      ownerPid,
      ownerProcessStartedAt,
      lastError: clean(pool?.last_error ?? pool?.lastError),
      leaseState: clean(pool?.lease_state ?? pool?.leaseState),
      leaseArmedAt: clean(pool?.lease_armed_at ?? pool?.leaseArmedAt),
      leaseExpiresAt: clean(pool?.lease_expires_at ?? pool?.leaseExpiresAt),
      repairToken: clean(pool?.repair_token ?? pool?.repairToken),
      updatedAt: clean(pool?.updated_at ?? pool?.updatedAt),
      queueRow,
      previousQueueRow,
      queueStatus: clean(queueRow?.status),
      launchState: clean(queueRow?.launch_state ?? queueRow?.launchState),
      launchStage: launchStageOf(queueRow, attempt),
      nextRetryAt: clean(queueRow?.next_recheck_at ?? queueRow?.nextRecheckAt),
      launchAttemptId: clean(queueRow?.launch_attempt_id ?? queueRow?.launchAttemptId ?? attempt?.launch_attempt_id ?? attempt?.launchAttemptId),
      launchAttemptState: clean(attempt?.state),
      lifecycleState: clean(lifecycle?.state),
      lifecycleUpdatedAt: clean(lifecycle?.updated_at ?? lifecycle?.updatedAt),
      lifecycleOwnership: ownership,
      cleanupError: clean(lifecycle?.cleanup_error ?? lifecycle?.cleanupError),
      processAlive,
      holderProcesses: Array.isArray(holderInspection.processes) ? holderInspection.processes : [],
      holderProcessStatus: holderInspection.status || 'unknown',
    });
  }

  const currentByOwner = new Map();
  for (const fact of facts) {
    if (!fact.ownerQueueRowId) continue;
    if (!currentByOwner.has(fact.ownerQueueRowId)) {
      currentByOwner.set(fact.ownerQueueRowId, currentSlotIdForOwner(fact.ownerQueueRowId, facts));
    }
  }

  const slots = facts.map((fact) => {
    const currentSlotId = fact.ownerQueueRowId ? currentByOwner.get(fact.ownerQueueRowId) : null;
    return buildSlotRecord(fact, deriveDisplayState(fact, currentSlotId), currentSlotId, now instanceof Date ? now.getTime() : Date.parse(now));
  });

  const occupied = slots.filter((slot) => slot.occupiesSlot);
  const available = slots.filter((slot) => slot.displayState === 'available');
  const runningCardsWouldCount = Object.values(queueRowsById || {}).filter((row) => lower(row?.status) === 'running').length;
  const dependencyMode = clean(projectEntry?.settings?.worktree?.dependencyMode) || 'none';
  const strip = Object.freeze({
    label: 'Slots',
    text: slots.length ? `Slots: ${slots.map((slot) => slot.stripSegment).join(' | ')}` : '',
    slots: slots.map((slot) => Object.freeze({
      slotId: slot.slotId,
      displayState: slot.displayState,
      summary: slot.stripSegment,
      ownerText: slot.currentOwner.text,
      blockingReason: slot.blockingReason,
    })),
  });
  const occupancy = Object.freeze({
    configured: configuredSlotCount,
    occupied: occupied.length,
    available: available.length,
    runningQueueCards: runningCardsWouldCount,
    runningCardsAreNotCapacity: occupied.length !== runningCardsWouldCount || occupied.some((slot) => slot.displayState !== 'running'),
  });
  // This revision is a semantic UI revision, not a freshness timestamp. Keeping
  // generatedAt outside the digest means observing the same slot facts again is
  // a no-op for the renderer while an inspector-visible fact still invalidates
  // the projection.
  const revisionSource = {
    ok: true,
    project: slug,
    visible: slots.length > 0,
    dependencyMode,
    configuredSlotCount,
    slots,
    strip,
    occupancy,
    readOnly: true,
    forceReleaseAvailable: false,
  };
  const revision = createHash('sha1').update(JSON.stringify(revisionSource)).digest('hex').slice(0, 16);

  return Object.freeze({
    ...revisionSource,
    generatedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
    revision,
  });
}

function tableExists(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  } catch {
    return false;
  }
}

function selectLifecycleRows(db, slug) {
  if (!tableExists(db, 'worktree_run_lifecycle')) return [];
  return db.prepare(`
    SELECT queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at,
           cleanup_error, cleanup_observation_json, created_at, updated_at
      FROM worktree_run_lifecycle
     WHERE slug = ?
     ORDER BY updated_at DESC
  `).all(String(slug));
}

function selectQueueRows(db, ids) {
  if (!ids.length || !tableExists(db, 'prompts')) return {};
  const placeholders = ids.map(() => '?').join(',');
  const promptColumns = new Set(db.prepare('PRAGMA table_info(prompts)').all().map(row => String(row.name)));
  const launchStateColumn = promptColumns.has('launch_state') ? 'launch_state' : 'NULL AS launch_state';
  const nextRetryColumn = promptColumns.has('next_recheck_at') ? 'next_recheck_at' : 'NULL AS next_recheck_at';
  // model_override, provider and runner were selected here until 2026-08-18 and
  // do NOT exist on the prompts table. SQLite rejects the whole statement with
  // "no such column: model_override", so EVERY call to
  // /api/projects/:slug/slot-capacity returned 500 and the dashboard SLOTS panel
  // rendered the raw SQL error instead of capacity. Runner and provider live in
  // the metadata JSON (resolvedRunner/resolvedProvider), already selected below.
  const rows = db.prepare(`
    SELECT id, project, status, prompt_number, model,
           ${launchStateColumn}, ${nextRetryColumn},
           launch_attempt_id, launch_stage, launch_stage_started_at, launch_stage_deadline_at,
           launch_stage_reason, owner_pid, metadata, updated_at
      FROM prompts
     WHERE id IN (${placeholders})
  `).all(...ids);
  return Object.fromEntries(rows.map((row) => [Number(row.id), row]));
}

function selectLaunchAttempts(db, ids) {
  if (!ids.length || !tableExists(db, 'prompt_launch_attempts')) return {};
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT queue_row_id, launch_attempt_id, state, failure_stage, failure_reason,
           owner_pid, last_transition_at, claimed_at
      FROM prompt_launch_attempts
     WHERE queue_row_id IN (${placeholders})
     ORDER BY last_transition_at DESC
  `).all(...ids);
  const byId = {};
  for (const row of rows) {
    const id = Number(row.queue_row_id);
    if (!byId[id]) byId[id] = row;
  }
  return byId;
}

export async function inspectSlotProcessLiveness(poolRows, {
  inspectProcess = null,
} = {}) {
  const liveness = {};
  for (const row of poolRows || []) {
    const pid = positiveInt(row.owner_pid ?? row.ownerPid);
    if (!pid || liveness[pid] != null) continue;
    const identity = clean(row.owner_process_started_at ?? row.ownerProcessStartedAt);
    if (typeof inspectProcess === 'function') {
      liveness[pid] = await inspectProcess(pid, identity);
      continue;
    }
    try {
      liveness[pid] = await verifyProcessIdentity({
        pid,
        expectedStartedAt: identity,
      });
    } catch {
      liveness[pid] = PROCESS_IDENTITY_RESULTS.UNKNOWN;
    }
  }
  return liveness;
}

async function inspectSlotWorktreeProcesses(poolRows, {
  inspectWorktreeProcesses = detectLiveProcessesRootedInWorktrees,
} = {}) {
  const rows = (poolRows || []).filter(row => clean(row?.worktree_path ?? row?.worktreePath));
  const paths = rows.map(row => clean(row.worktree_path ?? row.worktreePath));
  if (!paths.length) return {};
  try {
    const result = await inspectWorktreeProcesses({ worktreePaths: paths });
    const diagnostics = Array.isArray(result?.diagnostics) ? result.diagnostics : [{ error: 'invalid inspection result' }];
    return Object.fromEntries(rows.map(row => {
      const path = clean(row.worktree_path ?? row.worktreePath);
      const processes = result?.processesByWorktree?.[path] || [];
      return [positiveInt(row.slot_id ?? row.slotId), {
        status: diagnostics.length ? 'unknown' : (processes.length ? 'holders' : 'clear'),
        processes,
      }];
    }));
  } catch {
    return Object.fromEntries(rows.map(row => [positiveInt(row.slot_id ?? row.slotId), { status: 'unknown', processes: [] }]));
  }
}

export async function loadProjectSlotCapacity(db, {
  slug,
  projectEntry = null,
  inspectProcess = null,
  inspectWorktreeProcesses = null,
  now = new Date(),
} = {}) {
  const poolRows = db && tableExists(db, 'worktree_dependency_pool')
    ? listDependencyPoolSlots(db, slug)
    : [];
  const lifecycleRows = db ? selectLifecycleRows(db, slug) : [];
  const ids = [...new Set([
    ...poolRows.map((row) => positiveInt(row.owner_queue_row_id)).filter(Boolean),
    ...poolRows.map((row) => positiveInt(row.released_from_queue_row_id)).filter(Boolean),
    ...lifecycleRows.map((row) => positiveInt(row.queue_row_id)).filter(Boolean),
  ])];
  const queueRowsById = db ? selectQueueRows(db, ids) : {};
  const launchAttemptsByQueueRowId = db ? selectLaunchAttempts(db, ids) : {};
  const processLivenessByPid = await inspectSlotProcessLiveness(poolRows, { inspectProcess });
  const worktreeProcessesBySlotId = await inspectSlotWorktreeProcesses(poolRows, { inspectWorktreeProcesses: inspectWorktreeProcesses || undefined });
  return buildProjectSlotCapacity({
    projectSlug: slug,
    projectEntry,
    poolRows,
    lifecycleRows,
    queueRowsById,
    launchAttemptsByQueueRowId,
    processLivenessByPid,
    worktreeProcessesBySlotId,
    now,
  });
}

export function slotOwnershipIndex(projection) {
  const current = {};
  const released = {};
  for (const slot of projection?.slots || []) {
    if (slot.currentOwner?.queueRowId && slot.currentForOwner) {
      current[slot.currentOwner.queueRowId] = slot;
    }
    if (slot.recentlyReleasedQueueRowId && !current[slot.recentlyReleasedQueueRowId]) {
      released[slot.recentlyReleasedQueueRowId] = slot;
    }
  }
  return { current, released };
}
