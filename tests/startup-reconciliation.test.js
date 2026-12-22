import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-startup-reconciliation-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;
// The sandbox projects-root guard refuses to default to the real projects dir
// when running against a temp data dir — point it at a sandbox-only path.
writeFileSync(join(testDir, 'config.json'), JSON.stringify({ projectsRoot: join(testDir, 'projects') }));

const queue = await import('../src/queue.js');
const qa = await import('../src/qa.js');
const ownership = await import('../src/verified-process-ownership.js');

await queue.initQueue();
qa.initQaDb();

const queueDb = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function bootReconcile(warnings) {
  return {
    decomposing: queue.failDecomposingCoordinatorsOnStartup({ warn: msg => warnings.push(msg) }),
    running: queue.resetAllRunningOnStartup({ warn: msg => warnings.push(msg) }),
    qa: qa.recoverStartupQaSentinels({ warn: msg => warnings.push(msg) }),
  };
}

test('startup reconciliation recovers every non-terminal restart sentinel', () => {
  const warnings = [];
  const project = `proj-${randomUUID()}`;

  const coordinatorId = queueDb.prepare(`
    INSERT INTO coordinators (project, title, status, base_commit)
    VALUES (?, 'Interrupted decomposition', 'decomposing', 'abc123')
  `).run(project).lastInsertRowid;

  const validationPromptId = queue.enqueue(project, '[Orbit] Prompt #7001 — Validation orphan\ncomplexity: low', null, 'completed');
  queueDb.prepare(`UPDATE prompts SET prompt_number = '7001' WHERE id = ?`).run(validationPromptId);

  qa.claimValidationSlot(project, validationPromptId, '7001');
  qa.createQaRun({
    project,
    prompt_number: '7001',
    triggered_by: 'test',
    scripts_run: ['stress'],
    coordinator_id: null,
  });

  const buildId = queueDb.prepare(`
    INSERT INTO prompts (project, content, status, retries, entry_type, build_number, started_at)
    VALUES (?, 'Build row', 'running', 0, 'build', 42, CURRENT_TIMESTAMP)
  `).run(project).lastInsertRowid;

  // Stale timestamps: this row exercises the recover path. (A FRESH-looking
  // prior-session row is covered by the phantom-expiry test below.)
  const normalId = queueDb.prepare(`
    INSERT INTO prompts (project, content, status, retries, entry_type, started_at, updated_at, last_stream_activity_at)
    VALUES (?, 'Normal prompt row', 'running', 0, 'prompt', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z')
  `).run(project).lastInsertRowid;

  const result = bootReconcile(warnings);

  assert.deepEqual(result.decomposing, { failed: 1, failures: 0 });
  assert.equal(result.running.recovered, 1);
  assert.equal(result.running.buildsFailed, 1);
  assert.equal(result.qa.validationsReset, 1);
  assert.equal(result.qa.qaRunsCompleted, 1);

  const coord = queueDb.prepare(`SELECT status, decompose_error FROM coordinators WHERE id = ?`).get(coordinatorId);
  assert.equal(coord.status, 'decompose_failed');
  assert.match(JSON.parse(coord.decompose_error).message, /interrupted by restart/i);

  const validation = qa.getValidations(project).find(row => row.prompt_number === '7001');
  assert.equal(validation.validated, 0);
  assert.equal(validation.validation_started_at, null);

  const qaRun = qa.getQaHistory(project).find(row => row.prompt_number === '7001');
  assert.ok(qaRun.completed_at);
  assert.equal(qaRun.fail_count, 1);

  const build = queueDb.prepare(`SELECT status, error FROM prompts WHERE id = ?`).get(buildId);
  // #5563: verdict writes settle through the finalization coordinator, so the
  // row may sit in 'finalizing' until the deadline expires it — both mean the
  // build was pulled out of 'running'.
  assert.ok(['failed', 'finalizing'].includes(build.status), `build status=${build.status}`);
  if (build.status === 'failed') {
    assert.match(build.error, /verify store upload/i);
    assert.match(build.error, /build number 42/i);
  }

  const normal = queueDb.prepare(`SELECT status, retries FROM prompts WHERE id = ?`).get(normalId);
  // #5563: the recovery verdict settles through 'finalizing' before the retry
  // re-queue lands; both prove the orphan left 'running'.
  assert.ok(['pending', 'finalizing', 'failed'].includes(normal.status), `normal status=${normal.status}`);

  assert.ok(warnings.some(msg => msg.includes(`coordinator #${coordinatorId}`) && msg.includes(project)));
  assert.ok(warnings.some(msg => msg.includes('build #42') && msg.includes(project)));
  assert.ok(warnings.some(msg => msg.includes('validation') && msg.includes('7001')));
  assert.ok(warnings.some(msg => msg.includes('QA run') && msg.includes(project)));

  // Broadcast wiring check on its own row — normalId may be settling in
  // 'finalizing' (#5563), where a direct status flip is legitimately refused.
  const broadcastId = queueDb.prepare(`
    INSERT INTO prompts (project, content, status, retries, entry_type, started_at)
    VALUES (?, 'Broadcast row', 'running', 0, 'prompt', CURRENT_TIMESTAMP)
  `).run(project).lastInsertRowid;
  const events = [];
  queue.setQueueBroadcaster(event => events.push(event));
  queue.updateStatus(broadcastId, 'completed');
  assert.ok(events.some(event => event?.type === 'queue:changed' && event?.id === broadcastId));
});

test('startup expires phantom-fresh running rows instead of sparing them for another stall window', () => {
  const project = `proj-${randomUUID()}`;
  // A runner that died seconds before the restart leaves fresh stream activity,
  // but no prior-session process can be alive at boot (q10063 zombie shape).
  const id = queueDb.prepare(`
    INSERT INTO prompts (project, content, status, retries, entry_type, started_at, last_stream_activity_at)
    VALUES (?, 'Phantom fresh row', 'running', 0, 'prompt', CURRENT_TIMESTAMP, ?)
  `).run(project, new Date().toISOString()).lastInsertRowid;

  const result = queue.resetAllRunningOnStartup({ warn: () => {} });
  assert.equal(result.skippedFresh, 1);

  const row = queueDb.prepare(`SELECT status, last_stream_activity_at, updated_at, started_at, created_at FROM prompts WHERE id = ?`).get(id);
  // Not blanket-failed — a commit may have landed; the evidence-aware sweep owns resolution.
  assert.equal(row.status, 'running');
  // But its freshness must be expired so the boot sweep resolves it on the FIRST
  // pass, not after another 5-minute stall window.
  const activityMs = queue._runningRowActivityMs(row);
  assert.ok(
    Date.now() - activityMs >= queue.RUNNING_ROW_STALL_TIMEOUT_MS,
    `activity clock must read stale at boot (staleMs=${Date.now() - activityMs})`,
  );
});

test('startup adopts a live registered child, re-arms activity, and preserves running ownership', () => {
  const project = `proj-${randomUUID()}`;
  const id = Number(queueDb.prepare(`
    INSERT INTO prompts (project, content, status, retries, entry_type, started_at, last_stream_activity_at)
    VALUES (?, 'Live prior-generation runner', 'running', 0, 'prompt', CURRENT_TIMESTAMP, '2000-01-01T00:00:00.000Z')
  `).run(project).lastInsertRowid);
  const warnings = [];
  const adoption = {
    queueRowId: id,
    pid: 42425,
    sessionId: `${project}--q${id}`,
    processRow: { os_start_identity: '42425:owned-start' },
  };

  const result = queue.resetAllRunningOnStartup({
    warn: message => warnings.push(message),
    startupRunnerReconciliation: {
      adopted: [adoption],
      protected: [adoption],
    },
  });

  assert.equal(result.adopted, 1);
  const row = queueDb.prepare('SELECT status, last_stream_activity_at FROM prompts WHERE id = ?').get(id);
  assert.equal(row.status, 'running');
  assert.ok(Date.now() - queue._runningRowActivityMs(row) < 10_000);
  assert.ok(warnings.includes(`[startup] adopted live runner q${id} pid=42425`));

  queue.resetStuck({ startupRunnerReconciliation: { adopted: [adoption], protected: [adoption] } });
  assert.equal(queueDb.prepare('SELECT status FROM prompts WHERE id = ?').get(id).status, 'running');
});

test('startup never back-dates or terminalizes a row retained by indeterminate PID ownership', () => {
  const project = `proj-${randomUUID()}`;
  const activityAt = '2000-01-01T00:00:00.000Z';
  const id = Number(queueDb.prepare(`
    INSERT INTO prompts (project, content, status, retries, entry_type, started_at, last_stream_activity_at)
    VALUES (?, 'Indeterminate prior-generation runner', 'running', 0, 'prompt', CURRENT_TIMESTAMP, ?)
  `).run(project, activityAt).lastInsertRowid);
  const retained = {
    queueRowId: id,
    pid: 42426,
    sessionId: `${project}--q${id}`,
    reason: 'process-registry-unbound',
  };
  const snapshot = { adopted: [], protected: [retained] };

  const result = queue.resetAllRunningOnStartup({
    warn: () => {},
    startupRunnerReconciliation: snapshot,
  });
  assert.equal(result.retainedUncertain, 1);
  const row = queueDb.prepare('SELECT status, last_stream_activity_at FROM prompts WHERE id = ?').get(id);
  assert.equal(row.status, 'running');
  assert.equal(row.last_stream_activity_at, activityAt);

  queue.resetStuck({ startupRunnerReconciliation: snapshot });
  assert.equal(queueDb.prepare('SELECT status FROM prompts WHERE id = ?').get(id).status, 'running');
});

test('startup uses verified shutdown ownership instead of inventing a generic stalled failure', () => {
  ownership.ensureProcessOwnershipSchema(queueDb);
  const project = `proj-${randomUUID()}`;
  const id = Number(queueDb.prepare(`
    INSERT INTO prompts (project, content, status, retries, entry_type, started_at, last_stream_activity_at)
    VALUES (?, 'Verified shutdown row', 'running', 0, 'prompt', CURRENT_TIMESTAMP, ?)
  `).run(project, new Date().toISOString()).lastInsertRowid);
  queueDb.prepare(`
    INSERT INTO runner_process_ownership (
      queue_row_id, project, pid, run_token, intent_token, launch_attempt_id,
      session_id, runner_type, process_start_identity, server_instance_id,
      lease_deadline, max_attempt_deadline, ownership_state,
      termination_reason, termination_evidence_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, project, 42424, 'run-token', 'intent-token', 'attempt-id',
    `${project}--q${id}`, 'codex', '42424:owned-start', 'old-server',
    '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z',
    ownership.OWNERSHIP_STATES.TERMINATED, 'electron-shutdown: test',
    JSON.stringify({ signalAccepted: true, signal: 'SIGTERM', finalIdentityResult: 'dead' }),
  );

  const result = queue.resetAllRunningOnStartup({ warn: () => {} });
  assert.ok(result.recovered >= 1);
  const row = queueDb.prepare('SELECT status, verdict, error, terminal_reason FROM prompts WHERE id = ?').get(id);
  assert.equal(row.verdict, 'partial');
  assert.match(row.error || '', /verified termination/i);
  const reason = JSON.parse(row.terminal_reason);
  assert.equal(reason.state, 'VERIFIED_SHUTDOWN_INTERRUPTION');
  assert.equal(reason.evidence.ownership.signalAccepted, true);
  assert.equal(reason.evidence.ownership.pid, 42424);
});

test('supervisor interruption evidence is generation- and runner-bound and preserves durable work guidance', () => {
  ownership.ensureProcessOwnershipSchema(queueDb);
  const project = `proj-${randomUUID()}`;
  const killedGeneration = `server-${randomUUID()}`;
  const nextGeneration = `server-${randomUUID()}`;
  const runCommit = 'a'.repeat(40);
  const ownedCommit = 'b'.repeat(40);
  const integratedCommit = 'c'.repeat(40);

  const insertRunning = ({ label, generation, pid, state = ownership.OWNERSHIP_STATES.VERIFIED, runCommitHash = null, integratedCommitHash = null }) => {
    const id = Number(queueDb.prepare(`
      INSERT INTO prompts (
        project, content, status, retries, entry_type, started_at,
        updated_at, last_stream_activity_at, run_commit_hash, integrated_commit_hash
      ) VALUES (?, ?, 'running', 0, 'prompt', '2000-01-01T00:00:00.000Z',
        '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', ?, ?)
    `).run(project, label, runCommitHash, integratedCommitHash).lastInsertRowid);
    queueDb.prepare(`
      INSERT INTO runner_process_ownership (
        queue_row_id, project, pid, run_token, intent_token, launch_attempt_id,
        session_id, runner_type, process_start_identity, server_instance_id,
        lease_deadline, max_attempt_deadline, ownership_state
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'codex', ?, ?, ?, ?, ?)
    `).run(
      id, project, pid, `run-${id}`, `intent-${id}`, `attempt-${id}`,
      `${project}--q${id}`, `${pid}:owned-start`, generation,
      '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', state,
    );
    return id;
  };

  const noCommitId = insertRunning({ label: 'Supervisor interrupted without commit', generation: killedGeneration, pid: 43101 });
  const runCommitId = insertRunning({ label: 'Supervisor interrupted with run commit', generation: killedGeneration, pid: 43102, runCommitHash: runCommit });
  const ownedCommitId = insertRunning({ label: 'Supervisor interrupted with owned commit', generation: killedGeneration, pid: 43103 });
  queueDb.prepare(`
    INSERT INTO prompt_commit_ownership (
      project, commit_hash, queue_row_id, root_queue_row_id,
      authoritative_prompt_number, ownership_source, is_task_commit
    ) VALUES (?, ?, ?, ?, '7375', 'test', 1)
  `).run(project, ownedCommit, ownedCommitId, ownedCommitId);
  const integrationId = insertRunning({ label: 'Supervisor interrupted with integration evidence', generation: killedGeneration, pid: 43104, integratedCommitHash: integratedCommit });
  const otherGenerationId = insertRunning({ label: 'Different generation', generation: nextGeneration, pid: 43105 });
  const independentlyDeadId = insertRunning({ label: 'Independent dead agent', generation: killedGeneration, pid: 43106, state: ownership.OWNERSHIP_STATES.RELEASED });
  queueDb.prepare(`UPDATE runner_process_ownership SET termination_reason = ?, termination_evidence_json = ? WHERE queue_row_id = ?`)
    .run('observed-gone-without-signal', JSON.stringify({ signalAccepted: false }), independentlyDeadId);

  const checkpoint = ownership.recordSupervisorOwnedRunnerInterruptions(queueDb, {
    serverInstanceId: killedGeneration,
    serverPid: 43000,
  });
  assert.equal(checkpoint.ok, true);
  assert.deepEqual(checkpoint.recorded.map(item => item.queueRowId), [noCommitId, runCommitId, ownedCommitId, integrationId]);

  const evidenceRow = queueDb.prepare(`
    SELECT ownership_state, pid, server_instance_id, termination_evidence_json
      FROM runner_process_ownership WHERE queue_row_id = ?
  `).get(noCommitId);
  const evidence = JSON.parse(evidenceRow.termination_evidence_json);
  assert.equal(evidenceRow.ownership_state, ownership.OWNERSHIP_STATES.TERMINATED);
  assert.equal(evidenceRow.pid, 43101);
  assert.equal(evidenceRow.server_instance_id, killedGeneration);
  assert.deepEqual(
    { signalAccepted: evidence.signalAccepted, serverInstanceId: evidence.serverInstanceId, serverPid: evidence.serverPid, queueRowId: evidence.queueRowId, runnerPid: evidence.runnerPid },
    { signalAccepted: true, serverInstanceId: killedGeneration, serverPid: 43000, queueRowId: noCommitId, runnerPid: 43101 },
  );

  const launchedAfterRestartId = insertRunning({ label: 'Launched after restart', generation: nextGeneration, pid: 43107 });
  const result = queue.resetAllRunningOnStartup({ warn: () => {} });
  assert.ok(result.recovered >= 4);

  const interruptedRows = [noCommitId, runCommitId, ownedCommitId, integrationId]
    .map(id => queueDb.prepare('SELECT id, verdict, error, terminal_reason FROM prompts WHERE id = ?').get(id));
  for (const row of interruptedRows) {
    assert.equal(row.verdict, 'partial');
    assert.equal(JSON.parse(row.terminal_reason).state, 'VERIFIED_SHUTDOWN_INTERRUPTION');
  }
  assert.equal(interruptedRows[0].error, 'Orbit restarted this run after the server became unresponsive; no finished commit was found.');
  assert.equal(interruptedRows[1].error, `Orbit restarted while this run was active; work exists in commit ${runCommit}, review or integrate before retrying.`);
  assert.equal(interruptedRows[2].error, `Orbit restarted while this run was active; work exists in commit ${ownedCommit}, review or integrate before retrying.`);
  assert.equal(interruptedRows[3].error, `Orbit restarted while this run was active; work exists in commit ${integratedCommit}, review or integrate before retrying.`);
  assert.doesNotMatch(interruptedRows[1].error, /please retry|retry this run/i);

  for (const id of [otherGenerationId, launchedAfterRestartId, independentlyDeadId]) {
    const row = queueDb.prepare('SELECT verdict, error, terminal_reason FROM prompts WHERE id = ?').get(id);
    assert.equal(row.verdict, 'failed');
    assert.equal(row.error, 'The agent stopped responding and no live process was found.');
    assert.notEqual(JSON.parse(row.terminal_reason).state, 'VERIFIED_SHUTDOWN_INTERRUPTION');
  }
  assert.equal(
    JSON.parse(queueDb.prepare('SELECT termination_evidence_json FROM runner_process_ownership WHERE queue_row_id = ?').get(independentlyDeadId).termination_evidence_json).signalAccepted,
    false,
    'this fails if recovery weakens the exact signalAccepted === true contract',
  );
});
