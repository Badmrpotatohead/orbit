import { planStalledRunDetectorOwnership } from './stalled-run-detector-ownership.js';
import { registeredOwnershipProcessProof } from './ownership-grant-comparator.js';
import { brokerOwnsAttempt } from './broker-exit-delivery.js';

const ACTIVE_QUEUE_STATUSES = new Set(['running', 'awaiting_input']);
const TERMINAL_QUEUE_STATUSES = new Set([
  'completed',
  'partial',
  'failed',
  'evidence_incomplete',
  'evidence_conflict',
  'cancelled',
  'superseded',
  'replaced',
  'timeout',
  'launch_failed',
]);

function positiveInteger(value) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function normalizedText(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

function exactRegistryEntryMatches(current, expected) {
  return Number(current?.pid) === Number(expected?.pid)
    && Number(current?.queueId || 0) === Number(expected?.queueId || 0)
    && normalizedText(current?.slug) === normalizedText(expected?.slug)
    && Number(current?.startedAt) === Number(expected?.startedAt);
}

export function removeStartupPidRegistryEntryIfExact({
  sessionId,
  expectedEntry,
  readRegistry,
  writeRegistry,
} = {}) {
  const exactSessionId = normalizedText(sessionId);
  if (!exactSessionId || typeof readRegistry !== 'function' || typeof writeRegistry !== 'function') {
    return { removed: false, reason: 'registry-cas-input-incomplete' };
  }
  const currentRegistry = readRegistry() || {};
  const currentEntry = currentRegistry[exactSessionId];
  if (!currentEntry || !exactRegistryEntryMatches(currentEntry, expectedEntry)) {
    return { removed: false, reason: currentEntry ? 'registry-entry-changed' : 'registry-entry-missing' };
  }
  delete currentRegistry[exactSessionId];
  writeRegistry(currentRegistry);
  return { removed: true, registry: currentRegistry };
}

export function markExactAgentCliProcessReaped(db, processRow, {
  reason,
  note = null,
} = {}) {
  const processRowId = positiveInteger(processRow?.id);
  const queueRowId = positiveInteger(processRow?.queue_row_id);
  const pid = positiveInteger(processRow?.pid);
  const project = normalizedText(processRow?.project);
  const sessionId = normalizedText(processRow?.session_id);
  const startedAtMs = Number(processRow?.started_at_ms);
  const osStartIdentity = normalizedText(processRow?.os_start_identity);
  if (!db?.prepare || !processRowId || !queueRowId || !pid || !project || !sessionId
      || !Number.isFinite(startedAtMs)) {
    return { ok: false, code: 'PROCESS_REAP_IDENTITY_INCOMPLETE' };
  }
  if (!osStartIdentity && !processRow.exited_at && processRow.exit_code == null && !processRow.exit_signal) {
    const owner = db.prepare('SELECT * FROM runner_process_ownership WHERE queue_row_id = ?').get(queueRowId);
    const proof = registeredOwnershipProcessProof(owner);
    const row = db.prepare('SELECT launch_attempt_id FROM prompts WHERE id = ?').get(queueRowId);
    if (!proof?.handleRegistrationToken || proof.grant.pid !== pid || proof.grant.project !== project
        || proof.grant.sessionId !== sessionId || proof.grant.launchAttemptId !== row?.launch_attempt_id) return { ok: false, code: 'PROCESS_REAP_IDENTITY_INCOMPLETE' };
  }
  const write = db.prepare(`
    UPDATE agent_cli_processes
       SET reaped_at = strftime('%Y-%m-%d %H:%M:%f', 'now'),
           reap_reason = ?,
           note = ?,
           last_seen_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
     WHERE id = ?
       AND queue_row_id = ?
       AND project = ?
       AND session_id = ?
       AND pid = ?
       AND started_at_ms = ?
       AND os_start_identity IS ?
       AND reaped_at IS NULL
  `).run(
    reason || 'reaped',
    note,
    processRowId,
    queueRowId,
    project,
    sessionId,
    pid,
    startedAtMs,
    osStartIdentity,
  );
  return write.changes === 1
    ? { ok: true, action: 'reaped' }
    : { ok: false, code: 'PROCESS_REAP_IDENTITY_CHANGED' };
}

export function planStartupPidRegistryReconciliation({
  sessionId,
  registryEntry,
  queueRow = null,
  processRows = [],
  registeredOwner = null,
  processComparison = null,
} = {}) {
  const pid = positiveInteger(registryEntry?.pid);
  const queueRowId = positiveInteger(registryEntry?.queueId);
  const startedAtMs = Number(registryEntry?.startedAt);
  const exactSessionId = normalizedText(sessionId);
  if (brokerOwnsAttempt(queueRow)) return { action: 'retain', reason: 'broker-exit-authority' };
  if (!pid || !exactSessionId || !Number.isFinite(startedAtMs)) {
    return { action: 'retain', reason: 'registry-identity-incomplete' };
  }

  const rowStatus = normalizedText(queueRow?.status)?.toLowerCase();
  if (!queueRowId || !queueRow || positiveInteger(queueRow.id) !== queueRowId) {
    return { action: 'retain', reason: 'queue-row-unbound' };
  }
  const activeQueueOwner = ACTIVE_QUEUE_STATUSES.has(rowStatus);
  if (!activeQueueOwner && !TERMINAL_QUEUE_STATUSES.has(rowStatus)) {
    return { action: 'retain', reason: 'queue-row-not-terminal' };
  }

  const project = normalizedText(queueRow.project)?.toLowerCase();
  const proof = registeredOwnershipProcessProof(registeredOwner);
  let metadata;
  try { metadata = typeof queueRow.metadata === 'string' ? JSON.parse(queueRow.metadata) : queueRow.metadata; }
  catch { metadata = null; }
  const token = queueRow.run_token || metadata?.canonicalRunIdentity?.runToken;
  const handleProof = proof?.handleRegistrationToken
    && proof.grant.queueRowId === queueRowId && proof.grant.project.toLowerCase() === project
    && proof.grant.pid === pid && proof.grant.sessionId === exactSessionId
    && proof.grant.launchAttemptId === queueRow.launch_attempt_id
    && (!token || proof.grant.runToken === token);
  const matches = (Array.isArray(processRows) ? processRows : []).filter(processRow => (
    positiveInteger(processRow?.queue_row_id) === queueRowId
    && normalizedText(processRow?.session_id) === exactSessionId
    && normalizedText(processRow?.project)?.toLowerCase() === project
    && positiveInteger(processRow?.pid) === pid
    && positiveInteger(processRow?.id)
    && Number(processRow?.started_at_ms) === startedAtMs
    && (normalizedText(processRow?.os_start_identity) || processRow.exited_at
      || processRow.exit_code != null || processRow.exit_signal || handleProof)
  ));
  if (matches.length !== 1) {
    return {
      action: 'retain',
      reason: matches.length ? 'process-registry-ambiguous' : 'process-registry-unbound',
    };
  }

  const processRow = matches[0];
  if (processRow.exited_at || processRow.exit_code != null || processRow.exit_signal || processRow.reaped_at) {
    return activeQueueOwner
      ? { action: 'dead', reason: 'durable-process-terminal', processRow }
      : { action: 'remove', reason: 'durable-process-terminal', processRow };
  }
  if (!processComparison) {
    return { action: 'probe', reason: 'exact-process-probe-required', processRow,
      handleRegistrationToken: handleProof ? proof.handleRegistrationToken : null };
  }
  if (processComparison.verdict === 'ended') {
    return activeQueueOwner
      ? { action: 'dead', reason: processComparison.reason || 'exact-process-ended', processRow }
      : { action: 'remove', reason: processComparison.reason || 'exact-process-ended', processRow };
  }
  if (processComparison.verdict === 'alive') {
    return activeQueueOwner
      ? { action: 'adopt', reason: 'active-row-exact-process-alive', processRow }
      : { action: 'terminate', reason: 'terminal-row-exact-process-alive', processRow };
  }
  return {
    action: 'retain',
    reason: processComparison.reason || 'exact-process-identity-unproven',
    processRow,
  };
}

/**
 * #7232 — `active-pids.json` is an index, not the ownership record. A run whose
 * session never reached that file (or whose entry was dropped by an unclean
 * shutdown) still has the full durable owner tuple on its queue row and in
 * `agent_cli_processes`: the broker-granted owner pid, the launch attempt id,
 * the owner session id and the OS process start identity. That is the exact
 * evidence the zombie sweep uses seconds later to retain the same PIDs, and
 * boot must consult it BEFORE any row's activity clock is back-dated.
 *
 * This planner only ever produces an adoption. Every unproven shape returns
 * `skip`, which leaves the row on the existing reset path unchanged: a pid that
 * exists but fails the exact identity check (recycled pid, wrong start time,
 * wrong session, wrong launch attempt) is not an owner and is never adopted.
 */
export function planStartupRunningRowAdoption({
  row,
  processRows = [],
  registeredOwner = null,
  processComparison = null,
} = {}) {
  const status = normalizedText(row?.status)?.toLowerCase();
  if (brokerOwnsAttempt(row)) return { action: 'retain', reason: 'broker-exit-authority' };
  if (!ACTIVE_QUEUE_STATUSES.has(status)) return { action: 'skip', reason: 'row-not-active' };
  const ownership = planStalledRunDetectorOwnership({
    row,
    entry: null,
    activeEntry: null,
    processRows,
    registeredOwner,
    sessionId: null,
    expectedStatus: status,
  });
  if (!ownership.ok) return { action: 'skip', reason: ownership.reason || 'ownership-unproven' };
  const processRow = ownership.processRow;
  if (processRow?.exited_at || processRow?.exit_code != null || processRow?.exit_signal || processRow?.reaped_at) {
    return { action: 'skip', reason: 'durable-process-terminal', processRow, ownership };
  }
  if (!processComparison) {
    return { action: 'probe', reason: 'exact-process-probe-required', processRow, ownership };
  }
  if (processComparison.verdict === 'alive') {
    return { action: 'adopt', reason: 'running-row-exact-process-alive', processRow, ownership };
  }
  return {
    action: 'skip',
    processVerdict: processComparison.verdict,
    reason: processComparison.verdict === 'ended'
      ? (processComparison.reason || 'exact-process-ended')
      : (processComparison.reason || 'exact-process-identity-unproven'),
    processRow,
    ownership,
  };
}

/**
 * Resolve the startup PID file against the durable process registry before any
 * queue reset is allowed to mutate a running row. The resulting snapshot is
 * intentionally reusable by every later startup pass so they cannot disagree
 * about ownership merely because they ran in a different order.
 */
export async function reconcileStartupPidRegistry({
  db,
  registry = {},
  compareProcess,
  runningRows = null,
  maxRunningRows = 200,
} = {}) {
  if (!db?.prepare || typeof compareProcess !== 'function') {
    return { adopted: [], protected: [], dead: [], decisions: [] };
  }

  const adopted = [];
  const protectedRows = [];
  const dead = [];
  const decisions = [];
  const readOwner = id => {
    try { return db.prepare('SELECT * FROM runner_process_ownership WHERE queue_row_id = ?').get(id); }
    catch { return null; }
  };
  for (const [sessionId, registryEntry] of Object.entries(registry || {})) {
    const queueRowId = positiveInteger(registryEntry?.queueId);
    const pid = positiveInteger(registryEntry?.pid);
    let queueRow = null;
    let processRows = [];
    try {
      queueRow = queueRowId
        ? db.prepare('SELECT * FROM prompts WHERE id = ?').get(queueRowId) || null
        : null;
    } catch {
      queueRow = null;
    }
    try {
      processRows = queueRowId && pid
        ? db.prepare(`
            SELECT *
              FROM agent_cli_processes
             WHERE queue_row_id = ? AND session_id = ? AND pid = ?
             ORDER BY started_at_ms DESC, id DESC
          `).all(queueRowId, sessionId, pid)
        : [];
    } catch {
      processRows = [];
    }

    let plan = planStartupPidRegistryReconciliation({
      sessionId,
      registryEntry,
      queueRow,
      processRows,
      registeredOwner: readOwner(queueRowId),
    });
    if (plan.action === 'probe') {
      let processComparison = null;
      try {
        processComparison = await compareProcess(
          plan.processRow.pid,
          plan.processRow.os_start_identity,
          { expectedRegistrationToken: plan.handleRegistrationToken },
        );
      } catch (error) {
        processComparison = { verdict: 'unknown', reason: error?.message || 'exact-process-probe-failed' };
      }
      plan = planStartupPidRegistryReconciliation({
        sessionId,
        registryEntry,
        queueRow,
        processRows,
        processComparison,
        registeredOwner: readOwner(queueRowId),
      });
    }

    const decision = {
      ...plan,
      sessionId,
      queueRowId,
      pid,
      project: normalizedText(queueRow?.project) || normalizedText(registryEntry?.slug),
      registryEntry,
    };
    decisions.push(decision);
    const rowIsActive = ACTIVE_QUEUE_STATUSES.has(normalizedText(queueRow?.status)?.toLowerCase());
    if (plan.action === 'adopt') adopted.push(decision);
    if (rowIsActive && plan.action !== 'dead') protectedRows.push(decision);
    if (rowIsActive && plan.action === 'dead') dead.push(decision);
  }

  // #7232 — second pass over the active queue rows themselves. The loop above
  // can only see runs that still have an `active-pids.json` entry; a crash
  // restart routinely leaves live runners with no entry there at all, and those
  // are exactly the rows that were being back-dated and then failed with
  // `startup-reset-stuck` while their agent was still working. Rows already
  // decided above keep that decision; this pass only ever ADDS an adoption, so
  // no row that resets today stops resetting because of it.
  //
  // A row the registry pass already adopted needs nothing more, and one it
  // proved dead must stay on the reset path — re-adopting it here would let a
  // weaker inference overturn exact death evidence. Every other registry
  // outcome (`retain`, or no entry at all) is unproven, so the durable row
  // evidence below is allowed to speak for those rows.
  const settledRowIds = new Set([...adopted, ...dead]
    .map((item) => Number(item.queueRowId))
    .filter(Boolean));
  let activeRows = Array.isArray(runningRows) ? runningRows : null;
  if (!activeRows) {
    try {
      activeRows = db.prepare(`
        SELECT *
          FROM prompts
         WHERE status IN ('running', 'awaiting_input')
           AND COALESCE(entry_type, 'prompt') != 'build'
         ORDER BY id ASC
         LIMIT ?
      `).all(Math.max(1, Number(maxRunningRows) || 200));
    } catch {
      activeRows = [];
    }
  }
  for (const queueRow of activeRows) {
    const queueRowId = positiveInteger(queueRow?.id);
    if (!queueRowId || settledRowIds.has(queueRowId)) continue;
    let processRows = [];
    try {
      processRows = db.prepare(`
        SELECT *
          FROM agent_cli_processes
         WHERE queue_row_id = ?
         ORDER BY started_at_ms DESC, id DESC
      `).all(queueRowId);
    } catch {
      processRows = [];
    }
    let plan = planStartupRunningRowAdoption({ row: queueRow, processRows, registeredOwner: readOwner(queueRowId) });
    if (plan.action === 'probe') {
      let processComparison = null;
      try {
        processComparison = await compareProcess(
          plan.ownership.request.ownerPid,
          plan.ownership.request.osStartIdentity,
          { expectedRegistrationToken: plan.ownership.handleRegistrationToken },
        );
      } catch (error) {
        processComparison = { verdict: 'unknown', reason: error?.message || 'exact-process-probe-failed' };
      }
      plan = planStartupRunningRowAdoption({ row: queueRow, processRows, processComparison, registeredOwner: readOwner(queueRowId) });
    }
    const decision = {
      action: plan.action,
      reason: plan.reason,
      source: 'running-row-durable-ownership',
      queueRowId,
      pid: plan.ownership?.request?.ownerPid ?? positiveInteger(queueRow?.owner_pid),
      project: normalizedText(queueRow?.project),
      sessionId: plan.ownership?.request?.sessionId ?? normalizedText(queueRow?.owner_session_id),
      launchAttemptId: plan.ownership?.request?.launchAttemptId ?? normalizedText(queueRow?.launch_attempt_id),
      processRow: plan.processRow || null,
      handleRegistrationToken: plan.ownership?.handleRegistrationToken || null,
    };
    decisions.push(decision);
    settledRowIds.add(queueRowId);
    if (plan.action !== 'adopt') {
      if (plan.reason === 'broker-exit-authority') protectedRows.push(decision);
      if (plan.ownership?.ok && plan.processVerdict === 'ended') dead.push(decision);
      else if (plan.ownership?.ok) protectedRows.push(decision);
      continue;
    }
    adopted.push(decision);
    protectedRows.push(decision);
  }

  return { adopted, protected: protectedRows, dead, decisions };
}

/**
 * Polls runners whose PTY belonged to a prior server generation. A PID verdict
 * never finalizes directly: onExit must re-read durable ownership and route the
 * row through the normal report/Git/session-evidence finalizer.
 */
export function createAdoptedRunnerExitPoller({
  adoptions = [],
  compareProcess,
  onExit,
  intervalMs = 5_000,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  const pending = new Map((Array.isArray(adoptions) ? adoptions : [])
    .filter((item) => positiveInteger(item?.queueRowId) && positiveInteger(item?.pid)
      && (item?.processRow?.os_start_identity || item?.handleRegistrationToken))
    .map((item) => [positiveInteger(item.queueRowId), item]));
  let inFlight = null;
  let timer = null;

  async function pollOnce() {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const finalized = [];
      for (const [queueRowId, adoption] of pending) {
        let comparison;
        try {
          comparison = await compareProcess(adoption.pid, adoption.processRow.os_start_identity,
            { expectedRegistrationToken: adoption.handleRegistrationToken });
        } catch {
          comparison = { verdict: 'unknown', reason: 'exact-process-probe-failed' };
        }
        if (comparison?.verdict !== 'ended') continue;
        const handled = await onExit(adoption, comparison);
        if (handled === true) {
          pending.delete(queueRowId);
          finalized.push(queueRowId);
        }
      }
      return { finalized, remaining: pending.size };
    })().finally(() => { inFlight = null; });
    return inFlight;
  }

  function start() {
    if (timer || pending.size === 0) return false;
    timer = setIntervalFn(() => { void pollOnce(); }, Math.max(250, Number(intervalMs) || 5_000));
    timer?.unref?.();
    return true;
  }

  function stop() {
    if (!timer) return false;
    clearIntervalFn(timer);
    timer = null;
    return true;
  }

  return { start, stop, pollOnce, pendingCount: () => pending.size };
}
