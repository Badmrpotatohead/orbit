import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  executeLatchedProvenDeadAwaitingInputHandoff,
  matchProvenDeadAwaitingInputAtExit,
  planProvenDeadAwaitingInputHandoff,
  planProvenDeadAwaitingInputPostSettlement,
  PROVEN_DEAD_AWAITING_INPUT_REASON,
  provenDeadAwaitingInputTerminalError,
  revalidateProvenDeadAwaitingInputHandoff,
  shouldPreserveProvenDeadAwaitingInputFailure,
} from '../src/proven-dead-awaiting-input.js';
import { buildResult } from '../src/run-result.js';

const testDir = join(tmpdir(), `orbit-proven-dead-awaiting-5865k2-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
writeFileSync(
  join(testDir, 'config.json'),
  JSON.stringify({ projectsRoot: join(testDir, 'projects'), projects: {}, settings: {} }),
  'utf8',
);
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
const { readProvenDeadAwaitingInputResultEvidence } = await import('../src/server.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

function exactFixture() {
  const sessionId = `session-${randomUUID()}`;
  const launchAttemptId = randomUUID();
  const child = { pid: 424242, _ptyMode: true };
  const entry = {
    slug: 'orbit-test',
    queueRowId: 77,
    sessionId,
    launchAttemptId,
    pid: child.pid,
    exitCode: null,
    _ptyMode: true,
    _awaitingInput: true,
    _deadProbes: 2,
    _deadObservedAt: 100,
    _child: child,
    _handoffProvenDeadAwaitingInput() {},
  };
  const row = {
    id: entry.queueRowId,
    project: entry.slug,
    status: 'awaiting_input',
    launch_attempt_id: launchAttemptId,
    owner_pid: child.pid,
    owner_session_id: sessionId,
    needs_input_question: 'Choose a deployment target',
    needs_input_raw: '{"orbit":"needs_input","question":"Choose a deployment target"}',
    cancelled_by_user: 0,
  };
  return { row, entry, activeEntry: entry, child, sessionId, launchAttemptId };
}

function planExact(fixture = exactFixture()) {
  return planProvenDeadAwaitingInputHandoff({
    ...fixture,
    confirmedDead: true,
    exitHandled: false,
    requestedAt: '2026-01-01T00:00:00.000Z',
  });
}

test('exact repeatedly proven-dead PTY awaiting-input owner plans one coordinator handoff', () => {
  const fixture = exactFixture();
  const planned = planExact(fixture);
  assert.equal(planned.action, 'handoff');
  assert.equal(planned.request.reason, PROVEN_DEAD_AWAITING_INPUT_REASON);
  assert.equal(planned.request.originalPid, fixture.child.pid);
  assert.equal(planned.request.question, fixture.row.needs_input_question);
  assert.equal(planned.request.raw, fixture.row.needs_input_raw);

  fixture.entry._provenDeadAwaitingInput = planned.request;
  const duplicate = planExact(fixture);
  assert.equal(duplicate.action, 'duplicate');
  assert.equal(duplicate.request, planned.request);
});

test('plan refuses weak proof, replacement identity, cancellation, and other terminal owners', () => {
  const weak = exactFixture();
  weak.entry._deadProbes = 1;
  assert.equal(planExact(weak).reason, 'dead-proof-incomplete');

  const replacement = exactFixture();
  assert.equal(planProvenDeadAwaitingInputHandoff({
    ...replacement,
    activeEntry: { ...replacement.entry },
    confirmedDead: true,
  }).reason, 'active-entry-mismatch');

  const cancelled = exactFixture();
  cancelled.row.cancelled_by_user = 1;
  assert.equal(planExact(cancelled).reason, 'operator-cancellation-won');

  for (const mutate of [
    (f) => { f.entry._operatorCancellationRequest = {}; },
    (f) => { f.entry._liveMonitorTermination = {}; },
    (f) => { f.completionReportTeardown = true; },
    (f) => { f.parkedDetectorTeardown = true; },
  ]) {
    const fixture = exactFixture();
    mutate(fixture);
    assert.equal(planProvenDeadAwaitingInputHandoff({
      ...fixture,
      confirmedDead: true,
      completionReportTeardown: fixture.completionReportTeardown,
      parkedDetectorTeardown: fixture.parkedDetectorTeardown,
    }).reason, 'terminal-request-already-owns-attempt');
  }
});

test('revalidation is exact and fails closed when durable question or liveness changes', () => {
  const fixture = exactFixture();
  const planned = planExact(fixture);
  fixture.entry._provenDeadAwaitingInput = planned.request;
  const base = {
    request: planned.request,
    ...fixture,
    confirmedDead: true,
    exitHandled: false,
  };
  assert.equal(revalidateProvenDeadAwaitingInputHandoff(base).ok, true);
  assert.equal(revalidateProvenDeadAwaitingInputHandoff({
    ...base,
    confirmedDead: false,
  }).reason, 'dead-proof-no-longer-current');
  assert.equal(revalidateProvenDeadAwaitingInputHandoff({
    ...base,
    row: { ...fixture.row, needs_input_question: 'Replacement question' },
  }).reason, 'awaiting-input-payload-changed');
  assert.equal(revalidateProvenDeadAwaitingInputHandoff({
    ...base,
    exitHandled: true,
  }).reason, 'exit-already-observed');
});

test('latched execution invokes the canonical handoff once and duplicate calls are inert', async () => {
  const fixture = exactFixture();
  const planned = planExact(fixture);
  fixture.entry._provenDeadAwaitingInput = planned.request;
  let handoffs = 0;
  const args = {
    entry: fixture.entry,
    request: planned.request,
    revalidate: () => ({ ok: true }),
    handoff: async () => { handoffs += 1; },
  };
  assert.deepEqual(
    await executeLatchedProvenDeadAwaitingInputHandoff(args),
    { ok: true, duplicate: false, request: planned.request },
  );
  assert.equal((await executeLatchedProvenDeadAwaitingInputHandoff(args)).duplicate, true);
  assert.equal(handoffs, 1);
});

test('exit matching gives cancellation, monitor, and completion teardown precedence', () => {
  const fixture = exactFixture();
  const planned = planExact(fixture);
  fixture.entry._provenDeadAwaitingInput = planned.request;
  const base = {
    row: fixture.row,
    entry: fixture.entry,
    activeEntry: fixture.entry,
    child: fixture.child,
    sessionId: fixture.sessionId,
    launchAttemptId: fixture.launchAttemptId,
    exitedPid: fixture.child.pid,
  };
  assert.equal(matchProvenDeadAwaitingInputAtExit(base).ok, true);
  assert.equal(matchProvenDeadAwaitingInputAtExit({
    ...base,
    operatorCancellationObserved: true,
  }).reason, 'higher-priority-terminal-request');
  assert.equal(matchProvenDeadAwaitingInputAtExit({
    ...base,
    liveMonitorTerminationObserved: true,
  }).reason, 'higher-priority-terminal-request');
  assert.equal(matchProvenDeadAwaitingInputAtExit({
    ...base,
    completionReportTeardown: true,
  }).reason, 'higher-priority-terminal-request');
});

test('post-settlement plan requires exact terminal row, launch attempt, and payload', () => {
  const fixture = exactFixture();
  const request = planExact(fixture).request;
  const settledRow = { ...fixture.row, status: 'failed' };
  assert.deepEqual(
    planProvenDeadAwaitingInputPostSettlement({ row: settledRow, request }),
    { action: 'settle', request, status: 'failed' },
  );
  assert.equal(planProvenDeadAwaitingInputPostSettlement({
    row: { ...settledRow, launch_attempt_id: randomUUID() },
    request,
  }).reason, 'launch-attempt-mismatch');
  assert.equal(planProvenDeadAwaitingInputPostSettlement({
    row: { ...settledRow, needs_input_raw: 'replacement' },
    request,
  }).reason, 'awaiting-input-payload-changed');
  assert.equal(planProvenDeadAwaitingInputPostSettlement({
    row: { ...settledRow, status: 'cancelled', cancelled_by_user: 1 },
    request,
  }).reason, 'operator-cancellation-won');
});

test('terminal payload cleanup is a compare-and-set and never changes verdict or failure reason', () => {
  const attempt = randomUUID();
  const question = 'Which environment?';
  const raw = '{"orbit":"needs_input","question":"Which environment?"}';
  const info = db.prepare(`
    INSERT INTO prompts (
      project, content, status, launch_attempt_id,
      needs_input_question, needs_input_raw, error
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run('orbit-test', '[Orbit] Prompt #5865k2 — cleanup CAS', 'failed', attempt, question, raw, PROVEN_DEAD_AWAITING_INPUT_REASON);
  const id = Number(info.lastInsertRowid);

  const mismatch = queue.clearAwaitingInputAfterTerminalSettlement(id, {
    project: 'orbit-test',
    launchAttemptId: randomUUID(),
    status: 'failed',
    question,
    raw,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(queue.getById(id).needs_input_question, question);

  const cleared = queue.clearAwaitingInputAfterTerminalSettlement(id, {
    project: 'orbit-test',
    launchAttemptId: attempt,
    status: 'failed',
    question,
    raw,
  });
  assert.equal(cleared.ok, true);
  const row = queue.getById(id);
  assert.equal(row.status, 'failed');
  assert.equal(row.error, PROVEN_DEAD_AWAITING_INPUT_REASON);
  assert.equal(row.needs_input_question, null);
  assert.equal(row.needs_input_raw, null);
  assert.equal(queue.clearAwaitingInputAfterTerminalSettlement(id, {
    project: 'orbit-test',
    launchAttemptId: attempt,
    status: 'failed',
    question,
    raw,
  }).ok, false);
});

test('run result carries dead-awaiting evidence without activating monitor semantics', () => {
  const result = buildResult({
    queueRowId: 77,
    exitCode: 1,
    killedByMonitor: false,
    monitorTermination: null,
    observedDeadAwaitingInput: {
      reason: PROVEN_DEAD_AWAITING_INPUT_REASON,
      originalPid: 424242,
    },
  });
  assert.equal(result.killedByMonitor, false);
  assert.equal(result.monitorTermination, null);
  assert.equal(result.observedDeadAwaitingInput.originalPid, 424242);
});

test('result-file evidence requires exact dead-awaiting run identity', () => {
  const projectRoot = join(testDir, 'exact-result-project');
  const runsDir = join(projectRoot, '.orbit', 'runs');
  const launchAttemptId = randomUUID();
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(join(runsDir, '77.result.json'), JSON.stringify(buildResult({
    queueRowId: 77,
    project: 'orbit-test',
    runId: launchAttemptId,
    exitCode: 1,
    killedByMonitor: false,
    needsInput: { pending: false, question: null },
    observedDeadAwaitingInput: {
      reason: PROVEN_DEAD_AWAITING_INPUT_REASON,
      originalPid: 424242,
      launchAttemptId,
    },
  })), 'utf8');

  const exact = readProvenDeadAwaitingInputResultEvidence({
    projectRoot,
    queueRowId: 77,
    project: 'orbit-test',
    launchAttemptId,
  });
  assert.equal(exact?.queueRowId, 77);
  assert.equal(exact?.launchAttemptId, launchAttemptId);
  assert.equal(exact?.originalPid, 424242);

  assert.equal(readProvenDeadAwaitingInputResultEvidence({
    projectRoot,
    queueRowId: 77,
    project: 'another-project',
    launchAttemptId,
  }), null);
  assert.equal(readProvenDeadAwaitingInputResultEvidence({
    projectRoot,
    queueRowId: 77,
    project: 'orbit-test',
    launchAttemptId: randomUUID(),
  }), null);
});

test('result-file evidence rejects monitor kills, pending input, and clean exits', () => {
  const base = {
    queueRowId: 78,
    project: 'orbit-test',
    runId: randomUUID(),
    exitCode: 1,
    killedByMonitor: false,
    needsInput: { pending: false, question: null },
  };
  const cases = [
    { ...base, killedByMonitor: true },
    { ...base, needsInput: { pending: true, question: 'still alive?' } },
    { ...base, exitCode: 0 },
  ];
  for (const [index, result] of cases.entries()) {
    const projectRoot = join(testDir, `rejected-result-project-${index}`);
    const runsDir = join(projectRoot, '.orbit', 'runs');
    mkdirSync(runsDir, { recursive: true });
    result.observedDeadAwaitingInput = {
      reason: PROVEN_DEAD_AWAITING_INPUT_REASON,
      originalPid: 424242,
      launchAttemptId: result.runId,
    };
    writeFileSync(join(runsDir, '78.result.json'), JSON.stringify(result), 'utf8');
    assert.equal(readProvenDeadAwaitingInputResultEvidence({
      projectRoot,
      queueRowId: 78,
      project: 'orbit-test',
      launchAttemptId: result.runId,
    }), null);
  }
});

test('failed completion-log placeholders cannot downgrade exact process-death evidence', () => {
  const evidence = { queueRowId: 77, launchAttemptId: randomUUID() };
  assert.equal(shouldPreserveProvenDeadAwaitingInputFailure({
    evidence,
    completionState: 'FAILED',
    completionCommit: 'none',
    storedAttributedCommit: null,
  }), true);
  assert.equal(shouldPreserveProvenDeadAwaitingInputFailure({
    evidence,
    completionState: 'FAILED',
    completionCommit: 'abcdef1234567890',
    storedAttributedCommit: null,
  }), false);
  assert.equal(shouldPreserveProvenDeadAwaitingInputFailure({
    evidence,
    completionState: 'WORK_NOT_COMMITTED',
    completionCommit: 'none',
    storedAttributedCommit: null,
  }), false);
});

test('canonical dead-awaiting failure retains the exact human-readable error', () => {
  assert.equal(provenDeadAwaitingInputTerminalError({
    state: 'FAILED',
    evidence: {
      source: 'proven-dead-awaiting-input',
      observedDeadAwaitingInput: { reason: PROVEN_DEAD_AWAITING_INPUT_REASON },
    },
  }), PROVEN_DEAD_AWAITING_INPUT_REASON);
  assert.equal(provenDeadAwaitingInputTerminalError({
    state: 'FAILED',
    evidence: { source: 'completion_log' },
  }), null);
});

test('server dead-awaiting sweep contains only a typed coordinator handoff', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('// #5865k2: a repeatedly proven-dead PTY');
  const end = source.indexOf("// #833: don't reset a row to", start);
  assert.ok(start > 0 && end > start, 'dead-awaiting branch source slice found');
  const branch = source.slice(start, end);
  assert.match(branch, /planProvenDeadAwaitingInputHandoff/);
  assert.match(branch, /_handoffProvenDeadAwaitingInput/);
  assert.doesNotMatch(
    branch,
    /queueUpdateStatus|writeTerminalFailureCompletionEntry|releaseLock|_tombstoneActiveCodeProcess|_scheduleActiveCodeProcessDeletion|broadcastDeployEvent/,
  );
  assert.doesNotMatch(source, /function writeTerminalFailureCompletionEntry\(/);
  assert.match(source, /shouldPreserveProvenDeadAwaitingInputFailure/);

  const authorityStart = source.indexOf('if (completionAuthority?.authoritative)');
  const evidenceRead = source.indexOf('readProvenDeadAwaitingInputResultEvidence({', authorityStart);
  assert.ok(authorityStart > 0 && evidenceRead > authorityStart, 'result evidence read is deferred to authority');

  const settlementStart = source.indexOf('function _settleProvenDeadAwaitingInputAfterCanonicalExit');
  const settlementEnd = source.indexOf('function isAgentStartupFailure', settlementStart);
  const settlement = source.slice(settlementStart, settlementEnd);
  const cleanupCall = settlement.indexOf('queueClearAwaitingInputAfterTerminalSettlement');
  const cleanupRefusal = settlement.indexOf('if (!cleared?.ok)');
  const settledLatch = settlement.indexOf('request.postSettlementDone = true', cleanupRefusal);
  assert.ok(cleanupCall > 0 && cleanupRefusal > cleanupCall && settledLatch > cleanupRefusal);
  assert.match(settlement, /catch \(error\)[\s\S]+_scheduleProvenDeadAwaitingInputSettlementRetry/);
});
