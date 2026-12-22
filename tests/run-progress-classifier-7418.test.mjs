import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import {
  RUN_PROGRESS_OPERATOR_COPY,
  RUN_PROGRESS_STATES,
  classifyOwnedProcessTreeProgress,
  sampleOwnedProcessTreeActivity,
} from '../src/run-progress-classifier.js';
import { planLiveMonitorTermination } from '../src/live-monitor-termination.js';

const counters = (pid, values = {}) => ({
  pid,
  startedAt: values.startedAt || `process-${pid}`,
  cpuSeconds: values.cpuSeconds ?? 10,
  ioReadOperations: values.ioReadOperations ?? 20,
  ioWriteOperations: values.ioWriteOperations ?? 30,
  ioOtherOperations: values.ioOtherOperations ?? 40,
  ioReadBytes: values.ioReadBytes ?? 50,
  ioWriteBytes: values.ioWriteBytes ?? 60,
  ioOtherBytes: values.ioOtherBytes ?? 70,
});

const quietObservation = (rows = [counters(10)]) => ({
  complete: true,
  before: { complete: true, memberPids: rows.map(row => row.pid), processes: rows },
  after: { complete: true, memberPids: rows.map(row => row.pid), processes: rows.map(row => ({ ...row })) },
});

test('deterministic no-input wait is detected where process-exists logic was not', () => {
  const processLiveness = { verdict: 'alive', signal: 'active-entry-child' };
  assert.equal(processLiveness.verdict === 'alive', true, 'legacy process-exists branch stopped here');
  const waitEvidence = { direct: true, source: 'needs-input-sentinel', question: 'Choose a target' };
  const result = classifyOwnedProcessTreeProgress({
    processLiveness,
    observation: quietObservation(),
    directWaitEvidence: waitEvidence,
    inputChannelAvailable: false,
  });
  assert.equal(result.state, RUN_PROGRESS_STATES.BLOCKED_DETERMINISTIC);
  assert.equal(result.reason, 'direct-input-wait-without-usable-channel');
  assert.deepEqual(result.waitEvidence, waitEvidence);
  assert.match(RUN_PROGRESS_OPERATOR_COPY.BLOCKED_DETERMINISTIC, /Existing commits and branch work were preserved\.$/);
});

test('idle parent with a busy owned child is progressing', () => {
  const parent = counters(10);
  const childBefore = counters(11);
  const childAfter = counters(11, { cpuSeconds: 12, ioReadBytes: 2050 });
  const result = classifyOwnedProcessTreeProgress({
    processLiveness: { verdict: 'alive' },
    observation: {
      complete: true,
      before: { complete: true, memberPids: [10, 11], processes: [parent, childBefore] },
      after: { complete: true, memberPids: [10, 11], processes: [{ ...parent }, childAfter] },
    },
    directWaitEvidence: { direct: true },
    inputChannelAvailable: false,
  });
  assert.equal(result.state, RUN_PROGRESS_STATES.PROGRESSING);
  assert.equal(result.activity.deltas.cpuSeconds, 2);
  assert.equal(result.activity.deltas.ioReadBytes, 2000);
});

test('network wait without direct input evidence remains indeterminate', () => {
  const result = classifyOwnedProcessTreeProgress({
    processLiveness: { verdict: 'alive' },
    observation: quietObservation(),
    directWaitEvidence: null,
    inputChannelAvailable: false,
  });
  assert.equal(result.state, RUN_PROGRESS_STATES.INDETERMINATE_IDLE);
  assert.notEqual(result.state, RUN_PROGRESS_STATES.BLOCKED_DETERMINISTIC);
  assert.equal(result.reason, 'no-progress-observed');
  assert.equal(
    RUN_PROGRESS_OPERATOR_COPY.INDETERMINATE_IDLE,
    'No progress observed. Orbit can still see the agent process, but its process tree showed no CPU or I/O activity during the latest check. This run has not been marked failed.',
  );
});

test('unreadable and rotated process observations fail closed as indeterminate', () => {
  const unreadable = classifyOwnedProcessTreeProgress({
    processLiveness: { verdict: 'alive' },
    observation: { complete: false, reason: 'owned-tree-counters-unreadable' },
    directWaitEvidence: { direct: true },
    inputChannelAvailable: false,
  });
  assert.equal(unreadable.state, RUN_PROGRESS_STATES.INDETERMINATE_IDLE);

  const before = counters(10, { startedAt: 'old' });
  const after = counters(10, { startedAt: 'new' });
  const rotated = classifyOwnedProcessTreeProgress({
    processLiveness: { verdict: 'alive' },
    observation: {
      complete: true,
      before: { complete: true, memberPids: [10], processes: [before] },
      after: { complete: true, memberPids: [10], processes: [after] },
    },
    directWaitEvidence: { direct: true },
    inputChannelAvailable: false,
  });
  assert.equal(rotated.state, RUN_PROGRESS_STATES.INDETERMINATE_IDLE);
  assert.equal(rotated.reason, 'owned-tree-process-identity-rotated');
});

test('a missing IO counter makes the sampled tree indeterminate', async () => {
  const row = counters(10);
  row.ioReadBytes = null;
  const observation = await sampleOwnedProcessTreeActivity({
    job: { owned: true, memberPids: () => [10] },
    readProcess: async () => row,
    yieldObservation: async () => {},
  });
  assert.equal(observation.complete, false);
  assert.equal(observation.reason, 'owned-tree-counters-incomplete');
  const result = classifyOwnedProcessTreeProgress({
    processLiveness: { verdict: 'alive' },
    observation,
    directWaitEvidence: { direct: true },
    inputChannelAvailable: false,
  });
  assert.equal(result.state, RUN_PROGRESS_STATES.INDETERMINATE_IDLE);
});

test('sampler reads only Job Object members and detects child creation', async () => {
  const memberSnapshots = [[10], [10, 11]];
  const reads = [];
  const observation = await sampleOwnedProcessTreeActivity({
    job: { owned: true, memberPids: () => memberSnapshots.shift() },
    readProcess: async pid => {
      reads.push(pid);
      return counters(pid);
    },
    yieldObservation: async () => {},
  });
  assert.deepEqual(reads, [10, 10, 11]);
  const result = classifyOwnedProcessTreeProgress({
    processLiveness: { verdict: 'alive' },
    observation,
  });
  assert.equal(result.state, RUN_PROGRESS_STATES.PROGRESSING);
  assert.deepEqual(result.activity.createdPids, [11]);

  const exited = classifyOwnedProcessTreeProgress({
    processLiveness: { verdict: 'alive' },
    observation: {
      complete: true,
      before: { complete: true, memberPids: [10, 11], processes: [counters(10), counters(11)] },
      after: { complete: true, memberPids: [10], processes: [counters(10)] },
    },
  });
  assert.equal(exited.state, RUN_PROGRESS_STATES.PROGRESSING);
  assert.deepEqual(exited.activity.exitedPids, [11]);
});

test('exact process death remains the gone recovery state', () => {
  const result = classifyOwnedProcessTreeProgress({
    processLiveness: { verdict: 'dead', reason: 'exact-owned-process-absent' },
  });
  assert.equal(result.state, RUN_PROGRESS_STATES.GONE);
  assert.equal(result.reason, 'exact-owned-process-absent');
});

test('blocked_deterministic termination requires the same exact live owner tuple', () => {
  const launchAttemptId = '11111111-1111-4111-8111-111111111111';
  const sessionId = 'orbit--q7418';
  const row = { id: 7418, project: 'orbit', status: 'running', owner_pid: 4242, owner_session_id: sessionId, launch_attempt_id: launchAttemptId };
  const entry = { slug: 'orbit', queueRowId: 7418, sessionId, launchAttemptId, pid: 4242, exitCode: null };
  const planned = planLiveMonitorTermination({
    row,
    entry,
    activeEntry: entry,
    sessionId,
    launchAttemptId,
    kind: 'blocked_deterministic',
    reason: RUN_PROGRESS_OPERATOR_COPY.BLOCKED_DETERMINISTIC,
  });
  assert.equal(planned.action, 'terminate');
  assert.equal(planned.request.kind, 'blocked_deterministic');
  assert.equal(planLiveMonitorTermination({
    row,
    entry,
    activeEntry: { ...entry },
    sessionId,
    launchAttemptId,
    kind: 'blocked_deterministic',
    reason: RUN_PROGRESS_OPERATOR_COPY.BLOCKED_DETERMINISTIC,
  }).action, 'refuse');
});

test('partial settlement preserves run commit, branch metadata, and exact operator copy', async () => {
  const configDir = join(tmpdir(), `orbit-progress-7418-${randomUUID()}`);
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ projectsRoot: configDir }));
  const previousConfigDir = process.env.ORBIT_CONFIG_DIR;
  process.env.ORBIT_CONFIG_DIR = configDir;
  process.on('exit', () => {
    try { rmSync(configDir, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  try {
    const queue = await import(`../src/queue.js?progress-7418=${randomUUID()}`);
    await queue.initQueue();
    const metadata = { worktreeRunIsolation: { runBranch: 'run/orbit-q7418' } };
    const inserted = queue.getDb().prepare(`
      INSERT INTO prompts (project, content, status, metadata, run_commit_hash)
      VALUES ('orbit', 'fixture', 'running', ?, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    `).run(JSON.stringify(metadata));
    assert.equal(queue.recoverStalledRunningPrompt(Number(inserted.lastInsertRowid), {
      terminalState: 'partial',
      terminalReasonState: 'AWAITING_INPUT_PROCESS_ENDED',
      note: RUN_PROGRESS_OPERATOR_COPY.BLOCKED_DETERMINISTIC,
      reason: 'waiting-for-unavailable-input',
      source: 'blocked-deterministic-process-tree-classifier',
    }), true);
    const settled = queue.getById(Number(inserted.lastInsertRowid));
    const settledMetadata = typeof settled.metadata === 'string' ? JSON.parse(settled.metadata) : settled.metadata;
    const settledReason = typeof settled.terminal_reason === 'string' ? JSON.parse(settled.terminal_reason) : settled.terminal_reason;
    assert.equal(settled.status, 'partial');
    assert.equal(settled.run_commit_hash, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(settledMetadata.worktreeRunIsolation.runBranch, 'run/orbit-q7418');
    assert.equal(settled.error, RUN_PROGRESS_OPERATOR_COPY.BLOCKED_DETERMINISTIC);
    assert.equal(settledReason.state, 'AWAITING_INPUT_PROCESS_ENDED');
    assert.doesNotMatch(settled.error, /retry|re-run/i);
  } finally {
    if (previousConfigDir == null) delete process.env.ORBIT_CONFIG_DIR;
    else process.env.ORBIT_CONFIG_DIR = previousConfigDir;
  }
});

test('production wiring retains dead recovery and does not equate a live PID with health', () => {
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const inspectorSource = readFileSync(new URL('../src/windows-process-inspector-helper.ps1', import.meta.url), 'utf8');
  assert.match(serverSource, /sampleOwnedProcessTreeActivity/);
  assert.match(serverSource, /progress\.state === RUN_PROGRESS_STATES\.BLOCKED_DETERMINISTIC/);
  assert.match(serverSource, /progress\.state !== RUN_PROGRESS_STATES\.GONE/);
  assert.match(serverSource, /terminalReasonState: 'AWAITING_INPUT_PROCESS_ENDED'/);
  assert.match(serverSource, /queueRecoverStalledRunningPrompt/);
  assert.match(spawnSource, /classification: 'awaiting-process-tree-observation'/);
  assert.doesNotMatch(spawnSource.slice(spawnSource.indexOf('const waitEvidence = {'), spawnSource.indexOf("broadcastDeployEvent({ type: 'queue-updated'", spawnSource.indexOf('const waitEvidence = {'))), /queueMarkNeedsInput|re-run if needed/);
  for (const field of ['ReadOperationCount', 'WriteOperationCount', 'OtherOperationCount', 'ReadTransferCount', 'WriteTransferCount', 'OtherTransferCount']) {
    assert.match(inspectorSource, new RegExp(field));
  }
});
