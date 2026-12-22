// #8482 — rows orphaned by a server crash.
//
// A broker-owned attempt (durable-exit-v1) is shielded from every reaper by
// brokerOwnsAttempt: its broker generation owes the server an exit receipt and
// the server waits for it. When the server crashes and takes that generation
// with it, the receipt never arrives, and the row reads `running` forever while
// it holds a parallel session slot (q13175/q13179, 2026-11-09).
//
// This module is the single authority that ends the shield. An attempt is
// ORPHANED only when all four hold, each proven rather than inferred:
//   1. its broker generation is not the current server's (different server
//      instance, generation not adopted live) AND is gone — the registry
//      helper PID is positively absent, or the generation released its
//      registry record (a broker only does that on exit);
//   2. its runner PID is dead by PID + OS start-identity verification;
//   3. its runner_process_ownership lease deadline has passed;
//   4. the generation's exit is recoverable: either none was delivered, or an
//      accepted delivered exit names an exact process-tree holder that is gone.
//
// The reaper then settles the exit receipt through the existing ledger. An
// integrated run goes through the normal ended-run completion authority;
// otherwise recoverStalledRunningPrompt marks it failed and preserves its run
// worktree and pool slot. It adds no timer or second reaper: it runs once at
// startup and inside the existing stall sweep.

import { observeExit } from './exit-shadow.js';
import { PROCESS_IDENTITY_RESULTS, verifyProcessIdentity } from './process-identity-authority.js';
import {
  brokerOwnsAttempt,
  completeBrokerExit,
  recordDeliveredBrokerExitGenerationDeath,
  recordBrokerExitSettlement,
  synthesizeBrokerExitForDeadGeneration,
  withdrawSynthesizedBrokerExit,
} from './broker-exit-delivery.js';
import { integratedLiveRunEvidence } from './live-run-settlement.js';
import { latestRecordedMs, recordPredatesBoot, systemBootTimeMs } from './process-recycle-evidence.js';
import {
  POOL_SLOT_PRESERVED_AFTER_CRASH,
  PRESERVED_AFTER_CRASH_CLEANUP_PREFIX,
  isPreservedAfterCrashCleanupError,
} from './worktree-isolation-contracts.js';

export const BROKER_ORPHAN_FAILURE_REASON = 'orphaned-by-server-crash';
export const BROKER_ORPHAN_TERMINAL_STATE = 'ORPHANED_BY_SERVER_CRASH';
export { POOL_SLOT_PRESERVED_AFTER_CRASH, PRESERVED_AFTER_CRASH_CLEANUP_PREFIX, isPreservedAfterCrashCleanupError };

const ORPHAN_CONDITIONS = Object.freeze(['brokerGenerationDead', 'runnerDead', 'leaseExpired', 'exitRecoverable']);
const GONE = new Set([PROCESS_IDENTITY_RESULTS.DEAD, PROCESS_IDENTITY_RESULTS.PID_REUSED]);
const shieldLogState = new Map();
const lastClassification = new Map();

const object = value => {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value || '{}') || {}; } catch { return {}; }
};
const hasTable = (db, name) => {
  try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)); }
  catch { return false; }
};
const positivePid = value => (Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null);

function readOwnership(db, queueRowId) {
  if (!hasTable(db, 'runner_process_ownership')) return null;
  return db.prepare('SELECT * FROM runner_process_ownership WHERE queue_row_id = ?').get(Number(queueRowId)) || null;
}

function readAttempt(db, row) {
  if (!hasTable(db, 'prompt_launch_attempts') || !row?.launch_attempt_id) return null;
  return db.prepare('SELECT * FROM prompt_launch_attempts WHERE queue_row_id = ? AND launch_attempt_id = ?')
    .get(Number(row.id), String(row.launch_attempt_id)) || null;
}

function readProcessIdentity(db, queueRowId, pid) {
  if (!hasTable(db, 'agent_cli_processes')) return null;
  try {
    return db.prepare(`SELECT os_start_identity FROM agent_cli_processes
      WHERE queue_row_id = ? AND pid = ? AND os_start_identity IS NOT NULL ORDER BY id DESC LIMIT 1`)
      .get(Number(queueRowId), Number(pid))?.os_start_identity || null;
  } catch { return null; }
}

/**
 * Decide whether one broker-shielded attempt is orphaned. Never mutates.
 * Each condition carries its evidence so a shielded row can always say which
 * condition kept it shielded.
 */
export async function classifyBrokerAttemptOrphan(db, row, {
  currentServerInstanceId,
  liveBrokerGenerations = [],
  readGenerations = () => [],
  verify = verifyProcessIdentity,
  nowMs = Date.now(),
  bootMs = systemBootTimeMs({ nowMs }),
} = {}) {
  const base = { queueRowId: Number(row?.id), promptNumber: row?.prompt_number ?? null, project: row?.project ?? null };
  if (!row || !brokerOwnsAttempt(row)) {
    return { ...base, shielded: false, orphaned: false, failed: ['not-broker-shielded'], conditions: {} };
  }
  const owner = object(row.metadata).brokerProcessOwner;
  const ownership = readOwnership(db, row.id);
  const attempt = readAttempt(db, row);
  const conditions = {};

  // 1 — the broker generation is foreign to this server and gone.
  const generation = Number(owner.brokerGeneration);
  const deadServerInstance = String(ownership?.server_instance_id || owner.grant?.serverInstanceId || '').trim() || null;
  const live = new Set([...(liveBrokerGenerations || [])].map(Number));
  let broker = { ok: false, generation, deadServerInstance };
  if (!currentServerInstanceId) broker.detail = 'current-server-instance-unknown';
  else if (!deadServerInstance) broker.detail = 'owner-server-instance-unrecorded';
  else if (deadServerInstance === currentServerInstanceId) broker.detail = 'owner-is-current-server-instance';
  else if (live.has(generation)) broker.detail = 'generation-adopted-live';
  else {
    let record = null;
    try { record = (readGenerations() || []).find(candidate => Number(candidate?.generation) === generation) || null; }
    catch (error) { broker.detail = `generation-registry-unreadable:${error?.message || error}`; }
    if (!broker.detail) {
      const helperPid = positivePid(record?.helperPid);
      if (!record) {
        broker = { ...broker, ok: true, proof: 'registry-record-released', detail: 'generation released its registry record' };
      } else if (!helperPid) {
        broker.detail = 'generation-record-has-no-helper-pid';
      } else {
        // Registry records carry no OS birth stamp, so only positive absence
        // proves death here (the same rule releaseBrokerExitByGenerationDeath
        // applies): a live or reused PID is never inferred to be a dead broker.
        const status = await verify({ pid: helperPid });
        broker = { ...broker, brokerPid: helperPid, brokerStatus: status,
          ok: status === PROCESS_IDENTITY_RESULTS.DEAD,
          proof: status === PROCESS_IDENTITY_RESULTS.DEAD ? 'helper-pid-absent' : null,
          detail: status === PROCESS_IDENTITY_RESULTS.DEAD ? 'broker helper pid absent' : `broker-helper-${status}` };
      }
    }
  }
  conditions.brokerGenerationDead = broker;

  // 2 — the runner is dead by PID + start identity.
  const runnerPid = positivePid(ownership?.pid) || positivePid(owner.grant?.pid);
  const runnerIdentity = String(ownership?.process_start_identity || readProcessIdentity(db, row.id, runnerPid)
    || owner.grant?.processStartIdentity || '').trim() || null;
  // #8635 — when the durable record naming this runner pid was granted. Only
  // grant-time fields count: updated_at / last_verified_at are bumped by sweeps
  // after a restart and would make a pre-boot record look current.
  const recordedAtMs = latestRecordedMs(ownership?.created_at, ownership?.active_interval_started_at,
    ownership?.ownership_grant_issued_at);
  if (!runnerPid) conditions.runnerDead = { ok: false, detail: 'runner-pid-unrecorded' };
  else {
    const status = await verify({ pid: runnerPid, expectedStartedAt: runnerIdentity || undefined,
      recordedAt: recordedAtMs ?? undefined });
    conditions.runnerDead = { ok: GONE.has(status), pid: runnerPid, identity: runnerIdentity, status,
      detail: GONE.has(status) ? `runner ${status}` : `runner-${status}` };
  }

  // 3 — the ownership lease expired.
  const leaseDeadline = ownership?.lease_deadline || owner.grant?.leaseDeadline || null;
  const leaseMs = Date.parse(leaseDeadline || '');
  // #8635 — a lease last written before the current boot is expired by
  // definition: nothing renews it after a restart of the machine, so waiting for
  // its nominal deadline only keeps a dead run on the board.
  if (recordPredatesBoot(recordedAtMs, { bootMs })) {
    conditions.leaseExpired = { ok: true, leaseDeadline, detail: 'lease predates system boot', predatesBoot: true };
  } else {
    conditions.leaseExpired = Number.isFinite(leaseMs)
      ? { ok: leaseMs < nowMs, leaseDeadline, detail: leaseMs < nowMs ? 'lease expired' : 'lease-not-expired' }
      : { ok: false, leaseDeadline, detail: 'lease-deadline-unrecorded' };
  }

  // 4 — no exit was delivered, or the already accepted event's exact holder
  // is gone. A malformed/mismatched delivered event remains shielded.
  let exitEvent = null;
  let exitMode = null;
  if (!attempt) {
    conditions.exitRecoverable = { ok: false, detail: 'launch-attempt-row-missing' };
  } else if (!attempt.broker_exit_json) {
    exitMode = 'synthesize';
    conditions.exitRecoverable = { ok: true, detail: 'no broker_exit_json', authorityState: attempt.authority_state || null };
  } else {
    exitEvent = object(attempt.broker_exit_json);
    const holder = exitEvent.description?.processTree;
    const exact = exitEvent.eventId && exitEvent.contract === owner.contract
      && exitEvent.sessionId === owner.brokerSessionId
      && Number(exitEvent.brokerGeneration) === generation
      && Number(exitEvent.grant?.queueRowId) === Number(row.id)
      && exitEvent.grant?.project === row.project
      && exitEvent.grant?.launchAttemptId === row.launch_attempt_id
      && Number(holder?.queueRowId) === Number(row.id)
      && holder?.sessionId === (row.owner_session_id || owner.grant?.sessionId)
      && positivePid(holder?.holderPid);
    if (!exact) {
      conditions.exitRecoverable = { ok: false, detail: 'broker-exit-identity-mismatch' };
    } else if (attempt.broker_exit_settled === 1) {
      conditions.exitRecoverable = { ok: false, detail: 'broker-exit-already-settled' };
    } else {
      const holderStatus = await verify({ pid: Number(holder.holderPid), expectedStartedAt: holder.holderIdentity || undefined });
      conditions.exitRecoverable = { ok: GONE.has(holderStatus), detail: `delivered-exit-holder-${holderStatus}`,
      holderPid: Number(holder.holderPid), holderIdentity: holder.holderIdentity || null, holderStatus };
      if (GONE.has(holderStatus)) exitMode = 'delivered';
    }
  }

  const failed = ORPHAN_CONDITIONS.filter(name => !conditions[name]?.ok);
  const result = { ...base, shielded: true, orphaned: failed.length === 0 && row.status === 'running', failed,
    conditions, generation, deadServerInstance, runnerPid,
    launchAttemptId: row.launch_attempt_id, attemptAuthorityState: attempt?.authority_state || null,
    exitEvent, exitMode };
  if (failed.length === 0 && row.status !== 'running') result.failed = [`status-${row.status}`];
  lastClassification.set(Number(row.id), result);
  return result;
}

export function describeShield(classification) {
  if (!classification) return 'no orphan classification yet';
  return classification.failed.map(name => `${name}=${classification.conditions?.[name]?.detail || 'unproven'}`).join(' ');
}

/**
 * One line per row and distinct shield reason, so a shielded row is
 * never skipped silently and a 60s sweep does not repeat an unchanged reason.
 * A dead runner is operationally actionable and therefore logs at info.
 */
export function logBrokerShield({ row, source, log = () => {}, classification = lastClassification.get(Number(row?.id)) }) {
  if (!row) return false;
  const reason = describeShield(classification);
  const key = `${Number(row.id)}|${source}`;
  if (shieldLogState.get(key) === reason) return false;
  shieldLogState.set(key, reason);
  const level = classification?.conditions?.runnerDead?.ok === true ? 'info' : 'debug';
  log(`[broker-orphan] level=${level} q${row.id} #${row.prompt_number ?? '?'} shielded by broker exit authority (${source}): ${reason}`);
  return true;
}

export function lastBrokerOrphanClassification(queueRowId) {
  return lastClassification.get(Number(queueRowId)) || null;
}

function preserveRunResources(db, row, { decidedAt, log }) {
  const preserved = { worktreePath: null, poolSlot: null, lifecycleState: null };
  if (hasTable(db, 'worktree_run_lifecycle')) {
    const lifecycle = db.prepare('SELECT * FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(Number(row.id));
    if (lifecycle && lifecycle.state !== 'cleaned') {
      const ownership = object(lifecycle.ownership_json);
      preserved.worktreePath = ownership.worktreePath || null;
      const detail = `${PRESERVED_AFTER_CRASH_CLEANUP_PREFIX}: q${row.id} was orphaned by a server crash; its worktree is kept for recovery${preserved.worktreePath ? ` at ${preserved.worktreePath}` : ''}.`;
      const recovery = { preservedAfterCrash: true, reason: BROKER_ORPHAN_FAILURE_REASON, decidedAt,
        worktreePath: preserved.worktreePath, slotId: ownership.slotId ?? null };
      db.prepare(`UPDATE worktree_run_lifecycle SET state = 'cleanup-pending', cleanup_error = ?, ownership_json = ?, updated_at = ?
        WHERE queue_row_id = ?`).run(detail, JSON.stringify({ ...ownership, recovery }), decidedAt, Number(row.id));
      preserved.lifecycleState = 'cleanup-pending';
    }
  }
  if (hasTable(db, 'worktree_dependency_pool')) {
    const slots = db.prepare('SELECT * FROM worktree_dependency_pool WHERE owner_queue_row_id = ?').all(Number(row.id));
    for (const slot of slots) {
      db.prepare(`UPDATE worktree_dependency_pool SET state = ?, last_error = ?, lease_armed_at = NULL,
          lease_expires_at = NULL, lease_state = NULL, updated_at = ?
        WHERE slug = ? AND slot_id = ? AND owner_queue_row_id = ?`)
        .run(POOL_SLOT_PRESERVED_AFTER_CRASH,
          `Preserved after crash: q${row.id} was orphaned by a server crash; contents kept until the author clears this slot.`,
          decidedAt, slot.slug, Number(slot.slot_id), Number(row.id));
      preserved.poolSlot = { slug: slot.slug, slotId: Number(slot.slot_id), worktreePath: slot.worktree_path };
      preserved.worktreePath ||= slot.worktree_path;
      log(`[broker-orphan] q${row.id}: dependency-pool slot ${slot.slug}#${slot.slot_id} marked ${POOL_SLOT_PRESERVED_AFTER_CRASH}; contents kept`);
    }
  }
  return preserved;
}

/**
 * Reap one classified orphan. Order matters: the shield marker is written first
 * so the ordinary queue terminal writer accepts the row; it is withdrawn if the
 * terminal write is refused, so a refused reap leaves the row exactly as found.
 */
export async function reapBrokerOrphan(db, row, classification, {
  source = 'broker-orphan-reaper',
  currentServerInstanceId = null,
  terminalize,
  settleIntegrated,
  releaseSessionLock = () => {},
  log = () => {},
  now = () => new Date(),
} = {}) {
  if (!classification?.orphaned || typeof terminalize !== 'function') return { reaped: false, reason: 'not-orphaned' };
  const decidedAt = now().toISOString();
  const current = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(row.id));
  if (!current || current.status !== 'running' || current.launch_attempt_id !== classification.launchAttemptId
      || !brokerOwnsAttempt(current)) return { reaped: false, reason: 'row-changed-before-reap' };
  const owner = object(current.metadata).brokerProcessOwner;
  const integrated = integratedLiveRunEvidence(current);
  const reap = {
    reason: 'broker-generation-dead',
    ...(integrated ? {} : { failureReason: BROKER_ORPHAN_FAILURE_REASON }),
    launchAttemptId: current.launch_attempt_id,
    observedInstance: currentServerInstanceId,
    deadServerInstance: classification.deadServerInstance,
    deadBrokerGeneration: Number(owner.brokerGeneration),
    deadRunnerPid: classification.runnerPid,
    conditions: classification.conditions,
    source,
    decidedAt,
  };
  const metadata = object(current.metadata);
  const writeMetadata = value => db.prepare('UPDATE prompts SET metadata = ? WHERE id = ? AND status = ?')
    .run(JSON.stringify(value), Number(current.id), 'running').changes === 1;
  const markedMetadata = { ...metadata, brokerOrphanReap: reap };
  if (integrated) delete markedMetadata.failureReason;
  else markedMetadata.failureReason = BROKER_ORPHAN_FAILURE_REASON;
  if (!writeMetadata(markedMetadata)) {
    return { reaped: false, reason: 'row-changed-before-reap' };
  }
  const priorAuthority = classification.attemptAuthorityState;
  const event = classification.exitMode === 'delivered' ? classification.exitEvent
    : synthesizeBrokerExitForDeadGeneration(db, current, {
      observedInstance: currentServerInstanceId,
      deadServerInstance: classification.deadServerInstance,
      deadRunnerPid: classification.runnerPid,
      runnerStatus: classification.conditions.runnerDead.status,
      brokerPid: classification.conditions.brokerGenerationDead.brokerPid ?? null,
      brokerProof: classification.conditions.brokerGenerationDead.proof,
      decidedAt,
    });
  if (!event) {
    writeMetadata(metadata);
    return { reaped: false, reason: 'broker-exit-delivered-concurrently' };
  }
  if (integrated && typeof settleIntegrated !== 'function') {
    if (classification.exitMode !== 'delivered') withdrawSynthesizedBrokerExit(db, event, priorAuthority);
    writeMetadata(metadata);
    return { reaped: false, reason: 'integrated-settlement-authority-unavailable' };
  }
  reap.interruptedByRestart = classification.conditions?.leaseExpired?.predatesBoot === true;
  const note = reap.interruptedByRestart
    ? `Interrupted by restart: the computer restarted while this run was active, so its agent (PID ${reap.deadRunnerPid}) is gone and that PID no longer belongs to the run. The worktree and uncommitted files are preserved for recovery; use Retry.`
    : `Orphaned by a server crash: broker generation ${reap.deadBrokerGeneration} and runner PID ${reap.deadRunnerPid} were gone, the lease had expired and no integrated work was found. The worktree is preserved for recovery.`;
  let terminal = false;
  try {
    if (integrated && typeof settleIntegrated === 'function') {
      const settled = await settleIntegrated(current.id, {
        row: current,
        landing: { implementationCommit: integrated.attributedCommit, integrationCommit: integrated.integratedCommit },
        source,
      });
      terminal = settled?.rejected !== true;
    } else {
      terminal = await terminalize(current.id, {
        terminalState: 'failed',
        terminalReasonState: BROKER_ORPHAN_TERMINAL_STATE,
        reason: BROKER_ORPHAN_FAILURE_REASON,
        source,
        note,
        sessionId: current.owner_session_id || owner.grant?.sessionId || null,
        ownership: { brokerOrphanReap: reap },
      });
    }
  } catch (error) {
    log(`[broker-orphan] q${current.id}: terminal write failed: ${error?.message || error}`);
    terminal = false;
  }
  const after = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(current.id));
  if (!terminal || !after || after.status === 'running') {
    if (classification.exitMode !== 'delivered') withdrawSynthesizedBrokerExit(db, event, priorAuthority);
    if (after?.status === 'running') writeMetadata(metadata);
    log(`[broker-orphan] q${current.id}: reap refused by the terminal writer; row left as found`);
    return { reaped: false, reason: 'terminal-write-refused' };
  }
  if (event.synthesized) observeExit(db.name, event, 'synthetic');
  // The generation's owed receipt now settles through the ordinary ledger path.
  const release = classification.exitMode === 'delivered'
    ? recordDeliveredBrokerExitGenerationDeath(db, event, {
      brokerPid: classification.conditions.brokerGenerationDead.brokerPid ?? null,
      brokerProof: classification.conditions.brokerGenerationDead.proof,
      brokerStatus: PROCESS_IDENTITY_RESULTS.DEAD,
      holderStatus: classification.conditions.exitRecoverable.holderStatus,
      checkedAt: decidedAt,
    })
    : (recordBrokerExitSettlement(db, event), { accepted: true, released: true, eventId: event.eventId });
  const settled = completeBrokerExit(db, event, release);
  const preserved = integrated ? { worktreePath: null, poolSlot: null, lifecycleState: null }
    : preserveRunResources(db, after, { decidedAt, log });
  const afterMetadata = object(db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(Number(current.id))?.metadata);
  afterMetadata.brokerOrphanReap = { ...reap, exitEventId: event.eventId, exitSettled: settled,
    preservedWorktreePath: preserved.worktreePath, preservedPoolSlot: preserved.poolSlot };
  if (integrated) delete afterMetadata.failureReason;
  else afterMetadata.failureReason = BROKER_ORPHAN_FAILURE_REASON;
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(afterMetadata), Number(current.id));
  try { releaseSessionLock(current.owner_session_id || owner.grant?.sessionId || `${current.project}--q${current.id}`); } catch { /* best effort */ }
  log(`[broker-orphan] reaped q${current.id} #${current.prompt_number ?? '?'} status=${after.status} verdict=${after.verdict || 'none'} integrated=${integrated?.integratedCommit || 'none'} deadGeneration=${reap.deadBrokerGeneration} deadPid=${reap.deadRunnerPid} deadInstance=${reap.deadServerInstance} preserved=${preserved.worktreePath || 'none'} source=${source}`);
  return { reaped: true, status: after.status, event, settled, preserved };
}

/**
 * Classify every running broker-shielded row and reap the orphans. Shielded
 * rows that are not orphaned get one debug line naming the failed conditions.
 */
export async function reapBrokerOrphans(db, options = {}) {
  const { log = () => {}, source = 'broker-orphan-reaper', rowIds = null } = options;
  if (!hasTable(db, 'prompts')) return { reaped: [], shielded: [] };
  const rows = (rowIds
    ? rowIds.map(id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(id))).filter(Boolean)
    : db.prepare("SELECT * FROM prompts WHERE status = 'running' ORDER BY id").all())
    .filter(row => row.status === 'running' && brokerOwnsAttempt(row));
  const reaped = [];
  const shielded = [];
  for (const row of rows) {
    let classification;
    try {
      classification = await classifyBrokerAttemptOrphan(db, row, options);
    } catch (error) {
      log(`[broker-orphan] level=debug q${row.id}: classification failed: ${error?.message || error}`);
      continue;
    }
    if (!classification.orphaned) {
      shielded.push(classification);
      logBrokerShield({ row, source, log, classification });
      continue;
    }
    const outcome = await reapBrokerOrphan(db, row, classification, options);
    if (outcome.reaped) reaped.push({ queueRowId: Number(row.id), ...outcome });
    else {
      shielded.push({ ...classification, reapRefused: outcome.reason });
      log(`[broker-orphan] q${row.id} #${row.prompt_number ?? '?'} orphaned but not reaped: ${outcome.reason}`);
    }
  }
  return { reaped, shielded };
}

export function _resetBrokerOrphanStateForTests() {
  shieldLogState.clear();
  lastClassification.clear();
}
