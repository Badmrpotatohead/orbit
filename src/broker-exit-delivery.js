import { observeExit } from './exit-shadow.js';
import { createReadStream } from 'node:fs';
import { brokerControlOutcomeResult, brokerControlPayloadHash, readBrokerControlOutcome } from './broker-control-ledger.js';
import { isQueueTerminalStatus } from './queue-terminal-status.js';
import { verifyProcessIdentity, PROCESS_IDENTITY_RESULTS } from './process-identity-authority.js';

// This is a receipt in the existing launch/settlement ledger, replacing the
// client's volatile, immediate exit acknowledgement. It owns no verdict.
export const BROKER_EXIT_CONTRACT = 'durable-exit-v1';

// Both launch and hydration retain the child across settlement: the coordinator
// deliberately clears entry._child when it records the process exit.
export function settleObservedProcessExit({ settle, closeJob, child }) {
  // One release chain per retained child, replacing the duplicate callback's
  // early close while the owning coordinator is still finalizing.
  if (child._brokerReleasePromise) return child._brokerReleasePromise;
  child._brokerReleasePromise = Promise.resolve().then(settle)
    .then(async settlement => {
      if (child._brokerExitEvent?.() && settlement?.brokerExitSettled !== true) {
        return child._completeBrokerExit?.({ reason: 'settlement-incomplete' });
      }
      const result = await closeJob('run-end-observed-close');
      return child._completeBrokerExit?.(result);
    }).catch(() => false); // cleanup cannot change the run's verdict
  return child._brokerReleasePromise;
}

export function runnerAdoptionReceipt(adoption, reconciliation) {
  const legacy = reconciliation.adopted.filter(owner => !adoption.sessions.some(session =>
    Number(session.queueRowId) === Number(owner.queueRowId)
    && Number(session.pid) === Number(owner.pid) && session.serverSessionId === owner.sessionId));
  return `[runner-adopt] receipt brokerSessions=${adoption.sessions.length} legacyAdopted=${legacy.length} protected=${reconciliation.protected.length} legacyDead=${reconciliation.dead.length} unavailableGenerations=${adoption.failures.length}`;
}
const ready = new WeakSet();
const canonical = value => {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
};
const encode = value => JSON.stringify(canonical(value));
const object = value => {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value || '{}') || {}; } catch { return {}; }
};

export function ensureBrokerExitSchema(db) {
  if (ready.has(db)) return;
  const columns = new Set(db.prepare('PRAGMA table_info(prompt_launch_attempts)').all().map(row => row.name));
  if (!columns.size) throw new Error('launch-attempt-ledger-unavailable');
  for (const [name, type] of [['exit_delivery_contract', 'TEXT'], ['broker_exit_json', 'TEXT'], ['broker_exit_settled', 'INTEGER NOT NULL DEFAULT 0'], ['broker_exit_settlement_confirmed', 'INTEGER NOT NULL DEFAULT 0'], ['broker_exit_generation_death_json', 'TEXT']]) {
    if (!columns.has(name)) db.exec(`ALTER TABLE prompt_launch_attempts ADD COLUMN ${name} ${type}`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_launch_attempt_exit_pending ON prompt_launch_attempts(broker_exit_settled, id) WHERE broker_exit_json IS NOT NULL`);
  ready.add(db);
}

// #8482 — the orphan reaper records this only after it proved, for this exact
// attempt and broker generation, that the generation is gone, the runner is
// gone, the lease expired and no exit was ever delivered. The marker ends the
// shield for that attempt alone; a relaunch carries a new attempt id.
export function brokerOrphanReapRecorded(row) {
  const metadata = object(row?.metadata);
  const owner = metadata.brokerProcessOwner;
  const reap = metadata.brokerOrphanReap;
  return !!(reap && owner && reap.reason === 'broker-generation-dead'
    && reap.launchAttemptId && reap.launchAttemptId === owner.grant?.launchAttemptId
    && reap.launchAttemptId === row?.launch_attempt_id
    && Number(reap.deadBrokerGeneration) === Number(owner.brokerGeneration));
}

export function brokerOwnsAttempt(row) {
  const owner = object(row?.metadata).brokerProcessOwner;
  if (brokerOrphanReapRecorded(row)) return false;
  return !!(owner?.contract === BROKER_EXIT_CONTRACT && owner.processOwner === 'broker'
    && owner.grant?.launchAttemptId === row?.launch_attempt_id
    && Number(owner.grant.queueRowId) === Number(row?.id)
    && owner.grant.project === row?.project
    && owner.grant.sessionId && Number.isSafeInteger(owner.grant.pid) && owner.grant.pid > 0
    && (!row.owner_session_id || owner.grant.sessionId === row.owner_session_id)
    && (!row.owner_pid || Number(owner.grant.pid) === Number(row.owner_pid))
    && owner.brokerSessionId && Number.isSafeInteger(owner.brokerGeneration) && owner.brokerGeneration > 0);
}

export function recordBrokerProcessOwner(db, { grant, brokerSessionId, brokerGeneration, contract }) {
  if (contract !== BROKER_EXIT_CONTRACT) return false;
  ensureBrokerExitSchema(db);
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(grant.queueRowId);
    const attempt = db.prepare('SELECT * FROM prompt_launch_attempts WHERE queue_row_id = ? AND launch_attempt_id = ?').get(grant.queueRowId, grant.launchAttemptId);
    if (!row || row.project !== grant.project || row.launch_attempt_id !== grant.launchAttemptId || !attempt
        || attempt.broker_session_id !== brokerSessionId || Number(attempt.broker_generation) !== brokerGeneration
        || Number(attempt.runner_pid) !== grant.pid) throw new Error('broker-exit-owner-identity-mismatch');
    const metadata = object(row.metadata);
    metadata.brokerProcessOwner = { processOwner: 'broker', contract, brokerSessionId, brokerGeneration, grant };
    db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), row.id);
    db.prepare('UPDATE prompt_launch_attempts SET exit_delivery_contract = ? WHERE id = ?').run(contract, attempt.id);
    return true;
  })();
}

export function brokerExitAccepted(db, event) {
  if (!event?.eventId || !event?.grant) return false;
  const row = db.prepare('SELECT broker_exit_json FROM prompt_launch_attempts WHERE queue_row_id = ? AND launch_attempt_id = ?')
    .get(event.grant.queueRowId, event.grant.launchAttemptId);
  return row?.broker_exit_json === encode(event);
}

export function acceptBrokerExit(db, event) {
  ensureBrokerExitSchema(db);
  const result = db.transaction(() => {
    // Replay must remain acknowledgeable after settlement/replacement. The
    // immutable receipt, rather than the current prompt owner, proves that.
    if (brokerExitAccepted(db, event)) return { accepted: true, replay: true, eventId: event.eventId };
    const grant = event?.grant;
    if (!grant || event.contract !== BROKER_EXIT_CONTRACT) return { accepted: false, reason: 'unsupported-exit-contract' };
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(grant.queueRowId);
    const owner = object(row?.metadata).brokerProcessOwner;
    if (!brokerOwnsAttempt(row) || row.launch_attempt_id !== grant.launchAttemptId
        || encode(owner.grant) !== encode(grant)
        || owner.brokerSessionId !== event.sessionId || owner.brokerGeneration !== event.brokerGeneration
        || owner.contract !== event.contract) return { accepted: false, reason: 'broker-exit-owner-mismatch' };
    const write = db.prepare(`UPDATE prompt_launch_attempts SET broker_exit_json = ?
      WHERE queue_row_id = ? AND launch_attempt_id = ? AND broker_session_id = ? AND broker_generation = ?
        AND exit_delivery_contract = ? AND broker_exit_json IS NULL`)
      .run(encode(event), grant.queueRowId, grant.launchAttemptId, event.sessionId, event.brokerGeneration, event.contract);
    return { accepted: write.changes === 1, eventId: event.eventId, reason: write.changes ? 'durably-accepted' : 'exit-conflict' };
  })();
  if (result.accepted) observeExit(db.name, event, 'receipt');
  return result;
}

// #8482 — a dead broker generation can never deliver its exit, so the orphan
// reaper writes the receipt that generation owed, in the same durable-exit-v1
// ledger columns, fenced on the exact attempt/generation and on no delivered
// exit. The generation-death evidence is the same shape
// releaseBrokerExitByGenerationDeath records, so brokerExitReleaseReceipt and
// completeBrokerExit settle it through the ordinary path once the row is
// terminal. Returns the event, or null when another writer got there first.
export function synthesizeBrokerExitForDeadGeneration(db, row, evidence) {
  ensureBrokerExitSchema(db);
  const owner = object(row?.metadata).brokerProcessOwner;
  if (!owner?.grant || owner.contract !== BROKER_EXIT_CONTRACT) return null;
  const event = {
    eventId: `broker-generation-dead:${owner.grant.launchAttemptId}`,
    contract: BROKER_EXIT_CONTRACT,
    synthesized: true,
    reason: 'broker-generation-dead',
    sessionId: owner.brokerSessionId,
    brokerGeneration: owner.brokerGeneration,
    grant: owner.grant,
    observedInstance: evidence.observedInstance || null,
    deadServerInstance: evidence.deadServerInstance || null,
    deadBrokerGeneration: owner.brokerGeneration,
    deadRunnerPid: evidence.deadRunnerPid ?? null,
    decidedAt: evidence.decidedAt,
  };
  const death = {
    eventId: event.eventId, brokerGeneration: event.brokerGeneration,
    brokerPid: evidence.brokerPid ?? null, brokerProof: evidence.brokerProof || null,
    brokerStatus: PROCESS_IDENTITY_RESULTS.DEAD,
    holderStatus: evidence.runnerStatus, runnerPid: evidence.deadRunnerPid ?? null,
    checkedAt: evidence.decidedAt, synthesized: true,
  };
  return db.transaction(() => {
    const written = db.prepare(`UPDATE prompt_launch_attempts SET broker_exit_json = ?, broker_exit_generation_death_json = ?,
        exit_delivery_contract = COALESCE(exit_delivery_contract, ?),
        authority_state = 'TERMINAL_FAILED', authority_revision = authority_revision + 1,
        authority_reason_code = 'broker-generation-dead', authority_updated_at = ?
      WHERE queue_row_id = ? AND launch_attempt_id = ? AND broker_exit_json IS NULL
        AND (broker_generation IS NULL OR broker_generation = ?)`)
      .run(encode(event), JSON.stringify(death), BROKER_EXIT_CONTRACT, evidence.decidedAt,
        Number(row.id), owner.grant.launchAttemptId, owner.brokerGeneration);
    return written.changes === 1 ? event : null;
  })();
}

// Undo a synthesized receipt whose row could not be terminalized, so startup
// replay never treats an unsettled synthetic exit as a broker delivery.
export function withdrawSynthesizedBrokerExit(db, event, priorAuthorityState) {
  if (!event?.synthesized) return false;
  return db.prepare(`UPDATE prompt_launch_attempts SET broker_exit_json = NULL, broker_exit_generation_death_json = NULL,
      authority_state = ?, authority_revision = authority_revision + 1, authority_reason_code = 'broker-generation-dead-withdrawn'
    WHERE queue_row_id = ? AND launch_attempt_id = ? AND broker_exit_json = ? AND broker_exit_settled = 0`)
    .run(priorAuthorityState || 'RUNNING_REGISTERED', Number(event.grant.queueRowId), event.grant.launchAttemptId, encode(event)).changes === 1;
}

function brokerExitSettlementEvidence(db, event) {
  if (!event?.grant || !brokerExitAccepted(db, event)) return false;
  const attempt = db.prepare('SELECT broker_exit_settlement_confirmed FROM prompt_launch_attempts WHERE queue_row_id = ? AND launch_attempt_id = ?')
    .get(event.grant.queueRowId, event.grant.launchAttemptId);
  if (attempt?.broker_exit_settlement_confirmed === 1) return true;
  const row = db.prepare('SELECT status, launch_attempt_id FROM prompts WHERE id = ?').get(event.grant.queueRowId);
  return row && row.launch_attempt_id === event.grant.launchAttemptId && isQueueTerminalStatus(row.status)
    ? row.status : false;
}

export function brokerExitSettlementReady(db, event) {
  return Boolean(brokerExitSettlementEvidence(db, event));
}

export function recordBrokerExitSettlement(db, event) {
  const evidence = brokerExitSettlementEvidence(db, event);
  if (!evidence) return false;
  db.prepare('UPDATE prompt_launch_attempts SET broker_exit_settlement_confirmed = 1 WHERE queue_row_id = ? AND launch_attempt_id = ? AND broker_exit_json = ?')
    .run(event.grant.queueRowId, event.grant.launchAttemptId, encode(event));
  if (typeof evidence === 'string') observeExit(db.name, event, 'settle', evidence);
  return true;
}

export const brokerExitReleaseRequestId = event => `release:${event.eventId}`;
export const brokerExitReleasePayload = event => ({ grant: event.grant, event });
export function brokerExitReleaseReceipt(db, event) {
  const death = object(db.prepare('SELECT broker_exit_generation_death_json FROM prompt_launch_attempts WHERE queue_row_id = ? AND launch_attempt_id = ?')
    .get(event.grant.queueRowId, event.grant.launchAttemptId)?.broker_exit_generation_death_json);
  if (death.eventId === event.eventId && death.brokerGeneration === event.brokerGeneration
      && death.holderPid === event.description?.processTree?.holderPid && death.checkedAt
      && death.brokerStatus === PROCESS_IDENTITY_RESULTS.DEAD
      && [PROCESS_IDENTITY_RESULTS.DEAD, PROCESS_IDENTITY_RESULTS.PID_REUSED].includes(death.holderStatus)) {
    return { accepted: true, released: true, eventId: event.eventId, reason: 'broker-generation-dead', evidence: death };
  }
  const outcome = readBrokerControlOutcome(db, brokerExitReleaseRequestId(event));
  const hash = brokerControlPayloadHash('release-exit', event.sessionId, event.brokerGeneration, brokerExitReleasePayload(event));
  if (outcome?.canonical_payload_hash !== hash || outcome?.terminal_state !== 'COMPLETED') return null;
  const result = brokerControlOutcomeResult(outcome);
  return result?.accepted === true && result.released === true && result.eventId === event.eventId ? result : null;
}

// Disconnect is not death. Missing identities and failed probes preserve the
// obligation; signal zero/start-time inspection never kills a holder.
export async function releaseBrokerExitByGenerationDeath(db, event, record, verify = verifyProcessIdentity) {
  const holder = event.description?.processTree;
  if (record?.generation !== event.brokerGeneration || !Number.isSafeInteger(record.helperPid) || record.helperPid <= 0
      || !Number.isSafeInteger(holder?.holderPid) || holder.holderPid <= 0
      || !recordBrokerExitSettlement(db, event)) return null;
  const gone = status => [PROCESS_IDENTITY_RESULTS.DEAD, PROCESS_IDENTITY_RESULTS.PID_REUSED].includes(status);
  // Require positive absence for the broker. Legacy registry records lack an
  // OS birth stamp; a live/reused PID must never be inferred to be a dead broker.
  const brokerStatus = await verify({ pid: record.helperPid });
  if (brokerStatus !== PROCESS_IDENTITY_RESULTS.DEAD) return null;
  const holderStatus = await verify({ pid: holder.holderPid, expectedStartedAt: holder.holderIdentity });
  if (!gone(holderStatus)) return { accepted: false, reason: 'broker-generation-dead-holder-pending',
    holderPid: holder.holderPid, holderStatus };
  const evidence = { eventId: event.eventId, brokerGeneration: event.brokerGeneration,
    brokerPid: record.helperPid, holderPid: holder.holderPid, brokerStatus, holderStatus,
    checkedAt: new Date().toISOString() };
  db.prepare(`UPDATE prompt_launch_attempts SET broker_exit_generation_death_json = ?
    WHERE queue_row_id = ? AND launch_attempt_id = ? AND broker_exit_json = ? AND broker_exit_settled = 0`)
    .run(JSON.stringify(evidence), event.grant.queueRowId, event.grant.launchAttemptId, encode(event));
  return brokerExitReleaseReceipt(db, event);
}

// A restart can replay an exit that the old broker already delivered before
// the server crashed. In that case there is nothing to synthesize and no live
// broker left to answer release-exit. The orphan classifier has already proved
// the exact generation and its exact process-tree holder are gone; persist that
// proof in the same receipt shape used above so the existing completion path
// can settle the accepted event.
export function recordDeliveredBrokerExitGenerationDeath(db, event, evidence = {}) {
  const holder = event?.description?.processTree;
  const gone = status => [PROCESS_IDENTITY_RESULTS.DEAD, PROCESS_IDENTITY_RESULTS.PID_REUSED].includes(status);
  if (!event?.grant || !Number.isSafeInteger(holder?.holderPid) || holder.holderPid <= 0
      || evidence.brokerStatus !== PROCESS_IDENTITY_RESULTS.DEAD
      || !gone(evidence.holderStatus)
      || !recordBrokerExitSettlement(db, event)) return null;
  const death = {
    eventId: event.eventId,
    brokerGeneration: event.brokerGeneration,
    brokerPid: evidence.brokerPid ?? null,
    brokerProof: evidence.brokerProof || null,
    holderPid: holder.holderPid,
    brokerStatus: evidence.brokerStatus,
    holderStatus: evidence.holderStatus,
    checkedAt: evidence.checkedAt || new Date().toISOString(),
    replayedDeliveredExit: true,
  };
  db.prepare(`UPDATE prompt_launch_attempts SET broker_exit_generation_death_json = ?
    WHERE queue_row_id = ? AND launch_attempt_id = ? AND broker_exit_json = ? AND broker_exit_settled = 0`)
    .run(JSON.stringify(death), event.grant.queueRowId, event.grant.launchAttemptId, encode(event));
  return brokerExitReleaseReceipt(db, event);
}

// Executed only in the recorded broker generation. A reused runKey is never
// authority: compare the holder/job identity captured by this exact exit.
export async function releaseBrokerExitJob(db, event, generation, authority, originalJob) {
  if (event?.brokerGeneration !== generation || !recordBrokerExitSettlement(db, event)) return { accepted: false, reason: 'exit-settlement-pending' };
  const expected = event.description?.processTree;
  if (expected) {
    const job = authority.get(expected.runKey);
    if (!job || job !== originalJob || ['jobId', 'holderPid', 'sessionId', 'queueRowId'].some(key => job[key] !== expected[key])) {
      return { accepted: false, reason: 'exact-exit-job-unavailable' };
    }
    const result = await job.releaseEmpty();
    if (!result?.closed) return { accepted: false, reason: result?.code || 'job-release-unconfirmed', ...result };
  }
  return { accepted: true, released: true, eventId: event.eventId, reason: 'exact-exit-resources-released' };
}

export function completeBrokerExit(db, event, result) {
  if (result?.accepted !== true || result?.released !== true || result.eventId !== event?.eventId
      || !brokerExitSettlementReady(db, event) || !brokerExitReleaseReceipt(db, event)) return false;
  const completed = db.prepare('UPDATE prompt_launch_attempts SET broker_exit_settled = 1 WHERE queue_row_id = ? AND launch_attempt_id = ? AND broker_exit_json = ? AND broker_exit_settled = 0')
    .run(event.grant.queueRowId, event.grant.launchAttemptId, encode(event)).changes === 1;
  if (completed) observeExit(db.name, event, 'released');
  return completed;
}

export function completeBrokerExitResources(db, event, result, log = () => {}) {
  if (brokerExitAccepted(db, event) && db.prepare('SELECT broker_exit_settled FROM prompt_launch_attempts WHERE queue_row_id = ? AND launch_attempt_id = ?')
    .get(event.grant.queueRowId, event.grant.launchAttemptId)?.broker_exit_settled === 1) return true;
  if (!completeBrokerExit(db, event, result)) {
    log(`[runner-exit] pending cleanup event=${event.eventId} q${event.grant.queueRowId} reason=${result?.reason || result?.code || 'release-unconfirmed'}${result?.holderPid ? ` holder=${result.holderPid} holderStatus=${result.holderStatus}` : ''}`);
    return false;
  }
  log(`[runner-exit] resources released event=${event.eventId} q${event.grant.queueRowId}`);
  return true;
}

export function pendingBrokerExits(db) {
  ensureBrokerExitSchema(db);
  return db.prepare('SELECT broker_exit_json FROM prompt_launch_attempts WHERE broker_exit_settled = 0 AND broker_exit_json IS NOT NULL ORDER BY id')
    .all().map(row => JSON.parse(row.broker_exit_json));
}

// Used only by startup adoption when the broker has already forgotten an
// accepted exit. Stream the same durable transcript into the same PTY wrapper.
export function acceptedExitReplay(event, { closeJob, onComplete, log = () => {} } = {}) {
  const data = new Set(); const exits = new Set(); let attached = false;
  let release;
  const releaseOnce = () => release ||= Promise.resolve().then(closeJob).then(result => { onComplete?.(result); return result; });
  const proxy = {
    pid: event.grant.pid, _brokerSessionId: event.sessionId, _brokerGeneration: event.brokerGeneration,
    _brokerExitContract: event.contract, _brokerExitEvent: () => event,
    closeProcessTreeJob: releaseOnce,
    onData(fn) { data.add(fn); return { dispose: () => data.delete(fn) }; },
    onExit(fn) { exits.add(fn); return { dispose: () => exits.delete(fn) }; },
  };
  return { ...event.description, sessionId: event.sessionId, brokerGeneration: event.brokerGeneration,
    grant: event.grant, exitResult: event, proxy,
    acknowledgeExit: releaseOnce,
    async attach() {
      if (attached) return; attached = true;
      try {
        for await (const chunk of createReadStream(event.description.transcriptPath, { encoding: 'utf8' })) {
          for (const fn of data) fn(chunk);
        }
      } catch (error) { log(`[runner-exit] transcript unavailable event=${event.eventId}: ${error.message}`); }
      for (const fn of exits) fn(event);
    } };
}
