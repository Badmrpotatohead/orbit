import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { markExactAgentCliProcessReaped } from '../src/startup-pid-registry-reconciliation.js';

const testDir = join(tmpdir(), `orbit-stalled-supersession-5865m-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true, maxRetries: 1, retryDelay: 10 }); } catch { /* best effort */ }
});

function insertRunning(attempt) {
  return Number(db.prepare(`
    INSERT INTO prompts
      (project, content, status, launch_state, prompt_number, owner_pid,
       owner_session_id, launch_attempt_id, verdict_write_seq)
    VALUES ('orbit', 'stalled supersession', 'running', 'registered_running', ?,
            4242, ?, ?, 0)
  `).run(attempt, `orbit--q${attempt}`, attempt).lastInsertRowid);
}

function insertAwaiting(attempt) {
  return Number(db.prepare(`
    INSERT INTO prompts
      (project, content, status, launch_state, prompt_number, owner_pid,
       owner_session_id, launch_attempt_id, verdict_write_seq)
    VALUES ('orbit', 'awaiting exact input', 'awaiting_input', 'awaiting_input', ?,
            4242, ?, ?, 0)
  `).run(attempt, `orbit--q${attempt}`, attempt).lastInsertRowid);
}

function insertProcess(id, attempt, {
  pid = 4242,
  startedAtMs = 20_000,
  osStartIdentity = '4242:current',
} = {}) {
  return Number(db.prepare(`
    INSERT INTO agent_cli_processes
      (queue_row_id, session_id, project, runner, pid, started_at_ms, os_start_identity)
    VALUES (?, ?, 'orbit', 'codex', ?, ?, ?)
  `).run(id, `orbit--q${attempt}`, pid, startedAtMs, osStartIdentity).lastInsertRowid);
}

test('exact-owner supersession writes one durable receipt and is idempotent', () => {
  const id = insertRunning('attempt-2');
  const processRowId = insertProcess(id, 'attempt-2');
  const ownerSessionId = 'orbit--qattempt-2';
  const receiptId = `stalled-run:${id}:attempt-2:process-${processRowId}:superseded:abc`;
  const request = {
    project: 'orbit',
    ownerPid: 4242,
    ownerSessionId,
    launchAttemptId: 'attempt-2',
    processRowId,
    processStartedAtMs: 20_000,
    osStartIdentity: '4242:current',
    receiptId,
    reason: 'Earlier attempt already shipped.',
    evidence: { commit: 'a'.repeat(40) },
  };
  const first = queue.settleStalledRunSupersededForExactOwner(id, request);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.action, 'persisted');

  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  const reason = JSON.parse(row.terminal_reason);
  assert.equal(row.status, 'superseded');
  assert.equal(row.verdict, null);
  assert.equal(row.verdict_source, 'inferred');
  assert.equal(Number(row.verdict_write_seq), 1);
  assert.equal(Number(row.owner_pid), 4242);
  assert.equal(row.owner_session_id, ownerSessionId);
  assert.equal(reason.evidence.settlementReceiptId, receiptId);
  assert.equal(reason.evidence.processRowId, processRowId);

  const history = db.prepare(`
    SELECT event_type, new_verdict, transition_key, write_seq
      FROM prompt_verdict_history
     WHERE queue_row_id = ?
  `).all(id);
  assert.equal(history.length, 1);
  assert.equal(history[0].event_type, 'terminal_verdict');
  assert.equal(history[0].new_verdict, null);
  assert.equal(Number(history[0].write_seq), 1);

  const duplicate = queue.settleStalledRunSupersededForExactOwner(id, request);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.action, 'duplicate');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM prompt_verdict_history WHERE queue_row_id = ?').get(id).count, 1);

  const receipt = {
    receiptId,
    project: 'orbit',
    launchAttemptId: 'attempt-2',
    ownerPid: 4242,
    ownerSessionId,
    processRowId,
    processStartedAtMs: 20_000,
    osStartIdentity: '4242:current',
    status: 'superseded',
    verdict: null,
    verdictSource: 'inferred',
    writeSeq: 1,
    eventType: 'terminal_verdict',
    transitionKey: history[0].transition_key,
  };
  assert.equal(queue.listStalledRunSettlementCleanupCandidates().some(candidate => candidate.id === id), true);
  const cleared = queue.clearStalledRunSettlementOwnershipForExactReceipt(id, receipt);
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  assert.equal(cleared.action, 'cleared');
  assert.equal(cleared.row.owner_pid, null);
  assert.equal(cleared.row.owner_session_id, null);
  assert.ok(cleared.processRow.reaped_at);
  assert.equal(cleared.processRow.reap_reason, `stalled-run-settlement:${receiptId}`);
  assert.equal(queue.listStalledRunSettlementCleanupCandidates().some(candidate => candidate.id === id), false);

  const replay = queue.clearStalledRunSettlementOwnershipForExactReceipt(id, receipt);
  assert.equal(replay.ok, true);
  assert.equal(replay.action, 'duplicate');

  db.prepare('UPDATE prompts SET owner_pid = 4242, owner_session_id = ? WHERE id = ?')
    .run(ownerSessionId, id);
  const wrongReceipt = queue.clearStalledRunSettlementOwnershipForExactReceipt(id, {
    ...receipt,
    receiptId: `${receiptId}:wrong`,
  });
  assert.equal(wrongReceipt.ok, false);
  assert.equal(wrongReceipt.code, 'SETTLEMENT_RECEIPT_MISMATCH');
  const preserved = db.prepare('SELECT owner_pid, owner_session_id FROM prompts WHERE id = ?').get(id);
  assert.equal(Number(preserved.owner_pid), 4242);
  assert.equal(preserved.owner_session_id, ownerSessionId);
});

test('supersession refuses an inexact launch owner without changing the row', () => {
  const id = insertRunning('attempt-3');
  const processRowId = insertProcess(id, 'attempt-3');
  const result = queue.settleStalledRunSupersededForExactOwner(id, {
    project: 'orbit',
    ownerPid: 4242,
    ownerSessionId: 'orbit--qattempt-3',
    launchAttemptId: 'earlier-attempt',
    processRowId,
    processStartedAtMs: 20_000,
    osStartIdentity: '4242:current',
    receiptId: 'wrong-owner',
    reason: 'must refuse',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'OWNER_IDENTITY_MISMATCH');
  const row = db.prepare('SELECT status, verdict_write_seq FROM prompts WHERE id = ?').get(id);
  assert.equal(row.status, 'running');
  assert.equal(Number(row.verdict_write_seq), 0);
});

test('supersession refuses an inexact process registry identity without changing the row', () => {
  const id = insertRunning('attempt-process-mismatch');
  const processRowId = insertProcess(id, 'attempt-process-mismatch', {
    startedAtMs: 30_000,
    osStartIdentity: '4242:actual',
  });
  const result = queue.settleStalledRunSupersededForExactOwner(id, {
    project: 'orbit',
    ownerPid: 4242,
    ownerSessionId: 'orbit--qattempt-process-mismatch',
    launchAttemptId: 'attempt-process-mismatch',
    processRowId,
    processStartedAtMs: 30_000,
    osStartIdentity: '4242:wrong',
    receiptId: 'wrong-process-identity',
    reason: 'must refuse',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'PROCESS_REGISTRY_IDENTITY_MISMATCH');
  const row = db.prepare('SELECT status, verdict_write_seq FROM prompts WHERE id = ?').get(id);
  assert.equal(row.status, 'running');
  assert.equal(Number(row.verdict_write_seq), 0);
});

test('supersession accepts an already-reaped matching process identity', () => {
  const id = insertRunning('attempt-pre-reaped');
  const processRowId = insertProcess(id, 'attempt-pre-reaped', {
    startedAtMs: 35_000,
    osStartIdentity: '4242:pre-reaped',
  });
  db.prepare(`
    UPDATE agent_cli_processes
       SET reaped_at = CURRENT_TIMESTAMP,
           reap_reason = 'runtime-ceiling'
     WHERE id = ?
  `).run(processRowId);
  const result = queue.settleStalledRunSupersededForExactOwner(id, {
    project: 'orbit',
    ownerPid: 4242,
    ownerSessionId: 'orbit--qattempt-pre-reaped',
    launchAttemptId: 'attempt-pre-reaped',
    processRowId,
    processStartedAtMs: 35_000,
    osStartIdentity: '4242:pre-reaped',
    receiptId: `stalled-run:${id}:attempt-pre-reaped:${processRowId}:superseded`,
    reason: 'Different exact attempt shipped.',
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.action, 'persisted');
  assert.equal(result.row.status, 'superseded');
});

test('exact stalled evidence publishes one receipt before owner cleanup', () => {
  const id = insertRunning('attempt-4');
  const processRowId = insertProcess(id, 'attempt-4', {
    startedAtMs: 40_000,
    osStartIdentity: '4242:attempt-4',
  });
  const ownerSessionId = 'orbit--qattempt-4';
  const receiptId = `stalled-run:${id}:attempt-4:${processRowId}:shipped:${'b'.repeat(40)}`;
  const request = {
    project: 'orbit',
    ownerPid: 4242,
    ownerSessionId,
    launchAttemptId: 'attempt-4',
    processRowId,
    processStartedAtMs: 40_000,
    osStartIdentity: '4242:attempt-4',
    receiptId,
    status: 'completed',
    verdict: 'shipped',
    verdictSource: 'inferred',
    terminalReason: {
      state: 'SHIPPED',
      headline: 'Exact commit evidence shipped.',
      evidence: { commit: 'b'.repeat(40) },
    },
  };

  const wrongProcess = queue.settleStalledRunEvidenceForExactOwner(id, {
    ...request,
    osStartIdentity: '4242:wrong',
  });
  assert.equal(wrongProcess.ok, false);
  assert.equal(wrongProcess.code, 'PROCESS_REGISTRY_IDENTITY_MISMATCH');
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(id).status, 'running');

  const first = queue.settleStalledRunEvidenceForExactOwner(id, request);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.action, 'persisted');
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  const reason = JSON.parse(row.terminal_reason);
  assert.equal(row.status, 'completed');
  assert.equal(row.verdict, 'shipped');
  assert.equal(row.verdict_source, 'inferred');
  assert.equal(Number(row.verdict_rank), 20);
  assert.equal(Number(row.verdict_write_seq), 1);
  assert.equal(Number(row.owner_pid), 4242);
  assert.equal(row.owner_session_id, ownerSessionId);
  assert.equal(reason.evidence.settlementReceiptId, receiptId);
  assert.equal(reason.evidence.processRowId, processRowId);

  const history = db.prepare(`
    SELECT event_type, new_verdict, transition_key, write_seq
      FROM prompt_verdict_history
     WHERE queue_row_id = ?
  `).all(id);
  assert.equal(history.length, 1);
  assert.equal(history[0].event_type, 'terminal_verdict');
  assert.equal(history[0].new_verdict, 'shipped');
  assert.equal(Number(history[0].write_seq), 1);

  const duplicate = queue.settleStalledRunEvidenceForExactOwner(id, request);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.action, 'duplicate');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM prompt_verdict_history WHERE queue_row_id = ?').get(id).count, 1);

  const cleared = queue.clearStalledRunSettlementOwnershipForExactReceipt(id, {
    receiptId,
    project: 'orbit',
    launchAttemptId: 'attempt-4',
    ownerPid: 4242,
    ownerSessionId,
    processRowId,
    processStartedAtMs: 40_000,
    osStartIdentity: '4242:attempt-4',
    status: 'completed',
    verdict: 'shipped',
    verdictSource: 'inferred',
    writeSeq: 1,
    eventType: 'terminal_verdict',
    transitionKey: history[0].transition_key,
  });
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  assert.equal(cleared.action, 'cleared');
  assert.equal(cleared.row.owner_pid, null);
  assert.equal(cleared.row.owner_session_id, null);
  assert.ok(cleared.processRow.reaped_at);
});

test('exact stalled evidence accepts an already-reaped matching process row', () => {
  const id = insertRunning('attempt-5');
  const processRowId = insertProcess(id, 'attempt-5', {
    startedAtMs: 50_000,
    osStartIdentity: '4242:attempt-5',
  });
  db.prepare(`
    UPDATE agent_cli_processes
       SET reaped_at = CURRENT_TIMESTAMP,
           reap_reason = 'runtime-ceiling'
     WHERE id = ?
  `).run(processRowId);
  const ownerSessionId = 'orbit--qattempt-5';
  const receiptId = `stalled-run:${id}:attempt-5:${processRowId}:failed:none`;
  const settled = queue.settleStalledRunEvidenceForExactOwner(id, {
    project: 'orbit',
    ownerPid: 4242,
    ownerSessionId,
    launchAttemptId: 'attempt-5',
    processRowId,
    processStartedAtMs: 50_000,
    osStartIdentity: '4242:attempt-5',
    receiptId,
    status: 'failed',
    verdict: 'failed',
    verdictSource: 'inferred',
    terminalReason: {
      state: 'FAILED',
      headline: 'Exact process ended without completion evidence.',
      evidence: {},
    },
    error: 'Exact process ended without completion evidence.',
  });
  assert.equal(settled.ok, true, JSON.stringify(settled));
  assert.equal(settled.action, 'persisted');
  const history = db.prepare(`
    SELECT transition_key
      FROM prompt_verdict_history
     WHERE queue_row_id = ? AND write_seq = 1
  `).get(id);
  const cleared = queue.clearStalledRunSettlementOwnershipForExactReceipt(id, {
    receiptId,
    project: 'orbit',
    launchAttemptId: 'attempt-5',
    ownerPid: 4242,
    ownerSessionId,
    processRowId,
    processStartedAtMs: 50_000,
    osStartIdentity: '4242:attempt-5',
    status: 'failed',
    verdict: 'failed',
    verdictSource: 'inferred',
    writeSeq: 1,
    eventType: 'terminal_verdict',
    transitionKey: history.transition_key,
  });
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  assert.equal(cleared.action, 'cleared');
  assert.equal(cleared.row.owner_pid, null);
  assert.equal(cleared.processRow.reap_reason, 'runtime-ceiling');
});

test('awaiting-input failure requires the exact pre-terminal owner and receipt', () => {
  const id = insertAwaiting('attempt-awaiting');
  const processRowId = insertProcess(id, 'attempt-awaiting', {
    startedAtMs: 60_000,
    osStartIdentity: '4242:awaiting',
  });
  const ownerSessionId = 'orbit--qattempt-awaiting';
  const receiptId = `stalled-run:${id}:attempt-awaiting:${processRowId}:failed:none`;
  const request = {
    project: 'orbit',
    ownerPid: 4242,
    ownerSessionId,
    launchAttemptId: 'attempt-awaiting',
    processRowId,
    processStartedAtMs: 60_000,
    osStartIdentity: '4242:awaiting',
    receiptId,
    expectedStatus: 'awaiting_input',
    status: 'failed',
    verdict: 'failed',
    verdictSource: 'inferred',
    terminalReason: {
      state: 'FAILED',
      headline: 'Exact awaiting-input process ended.',
      evidence: {},
    },
    error: 'Exact awaiting-input process ended.',
  };

  const wrongStatus = queue.settleStalledRunEvidenceForExactOwner(id, {
    ...request,
    expectedStatus: 'running',
  });
  assert.equal(wrongStatus.ok, false);
  assert.equal(wrongStatus.code, 'OWNER_IDENTITY_MISMATCH');
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(id).status, 'awaiting_input');

  const settled = queue.settleStalledRunEvidenceForExactOwner(id, request);
  assert.equal(settled.ok, true, JSON.stringify(settled));
  assert.equal(settled.action, 'persisted');
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  const reason = JSON.parse(row.terminal_reason);
  assert.equal(row.status, 'failed');
  assert.equal(row.verdict, 'failed');
  assert.equal(reason.evidence.preTerminalStatus, 'awaiting_input');

  const history = db.prepare(`
    SELECT transition_key
      FROM prompt_verdict_history
     WHERE queue_row_id = ? AND write_seq = 1
  `).get(id);
  const cleared = queue.clearStalledRunSettlementOwnershipForExactReceipt(id, {
    receiptId,
    project: 'orbit',
    launchAttemptId: 'attempt-awaiting',
    ownerPid: 4242,
    ownerSessionId,
    processRowId,
    processStartedAtMs: 60_000,
    osStartIdentity: '4242:awaiting',
    status: 'failed',
    verdict: 'failed',
    verdictSource: 'inferred',
    writeSeq: 1,
    eventType: 'terminal_verdict',
    transitionKey: history.transition_key,
  });
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  assert.equal(cleared.row.owner_pid, null);
  assert.equal(cleared.row.owner_session_id, null);
});

test('exact process reap refuses a row rebound in place during an await', () => {
  const originalOwnerId = insertRunning('attempt-reap-original');
  const processRowId = insertProcess(originalOwnerId, 'attempt-reap-original', {
    startedAtMs: 70_000,
    osStartIdentity: '4242:reap-original',
  });
  const staleProcessRow = db.prepare('SELECT * FROM agent_cli_processes WHERE id = ?').get(processRowId);
  const replacementOwnerId = insertRunning('attempt-reap-replacement');
  db.prepare(`
    UPDATE agent_cli_processes
       SET queue_row_id = ?,
           session_id = ?,
           started_at_ms = ?,
           os_start_identity = ?
     WHERE id = ?
  `).run(
    replacementOwnerId,
    'orbit--qattempt-reap-replacement',
    80_000,
    '4242:reap-replacement',
    processRowId,
  );

  const staleReap = markExactAgentCliProcessReaped(db, staleProcessRow, {
    reason: 'stale-reap-must-refuse',
  });
  assert.equal(staleReap.ok, false);
  assert.equal(staleReap.code, 'PROCESS_REAP_IDENTITY_CHANGED');
  const preserved = db.prepare('SELECT * FROM agent_cli_processes WHERE id = ?').get(processRowId);
  assert.equal(preserved.queue_row_id, replacementOwnerId);
  assert.equal(preserved.os_start_identity, '4242:reap-replacement');
  assert.equal(preserved.reaped_at, null);

  const exactReap = markExactAgentCliProcessReaped(db, preserved, {
    reason: 'exact-reap',
  });
  assert.equal(exactReap.ok, true, JSON.stringify(exactReap));
  const reaped = db.prepare('SELECT reaped_at, reap_reason FROM agent_cli_processes WHERE id = ?').get(processRowId);
  assert.ok(reaped.reaped_at);
  assert.equal(reaped.reap_reason, 'exact-reap');

  const overwrite = markExactAgentCliProcessReaped(db, preserved, {
    reason: 'must-not-overwrite',
  });
  assert.equal(overwrite.ok, false);
  assert.equal(overwrite.code, 'PROCESS_REAP_IDENTITY_CHANGED');
  assert.equal(
    db.prepare('SELECT reap_reason FROM agent_cli_processes WHERE id = ?').get(processRowId).reap_reason,
    'exact-reap',
  );

  const pidReuseOwnerId = insertRunning('attempt-reap-pid-reuse');
  const pidReuseProcessId = insertProcess(pidReuseOwnerId, 'attempt-reap-pid-reuse', {
    startedAtMs: 90_000,
    osStartIdentity: '4242:pid-reuse',
  });
  const incomplete = markExactAgentCliProcessReaped(db, { pid: 4242 }, {
    reason: 'pid-only-must-refuse',
  });
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.code, 'PROCESS_REAP_IDENTITY_INCOMPLETE');
  assert.equal(
    db.prepare('SELECT reaped_at FROM agent_cli_processes WHERE id = ?').get(pidReuseProcessId).reaped_at,
    null,
  );
});
