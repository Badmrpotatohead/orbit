import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = mkdtempSync(join(process.cwd(), '.orbit/tmp/events-8210-'));
process.env.ORBIT_CONFIG_DIR = dir;
writeFileSync(join(dir, 'config.json'), JSON.stringify({ projectsRoot: join(dir, 'projects'), projects: {}, settings: {} }));
const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
const { runLaunchWorkerTask } = await import('../src/launch-worker-tasks.js');
const { consumeTerminalAgentProcessCandidates } = await import('../src/terminal-agent-process-cleanup.js');
process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });

test('real queue terminal and deletion events recover durable mappings created after startup', async () => {
  const id = queue.enqueue('fixture', 'cleanup event fixture', null, 'pending');
  db.prepare(`INSERT INTO agent_cli_processes (queue_row_id, session_id, project, runner, pid, started_at_ms)
    VALUES (?, 'event-session', 'fixture', 'codex', 9002, 1)`).run(id);
  const jobs = [];
  const consumed = [];
  const unsubscribe = queue.addProjectionInvalidationListener(descriptor => {
    jobs.push((async () => {
      const candidates = await runLaunchWorkerTask('terminal-agent-process-candidates', { dbPath: db.name,
        rowIds: descriptor.rowIds.length ? descriptor.rowIds : null });
      await consumeTerminalAgentProcessCandidates(db, candidates, { terminate: async (_row, options) => consumed.push(options.reason) });
    })());
  });
  try {
    queue.updateStatus(id, 'failed', 'post-startup failure');
    await Promise.all(jobs.splice(0));
    assert.equal(queue.getById(id).status, 'failed');
    assert.ok(consumed.includes('terminal-owner-failed'));
    consumed.length = 0;
    queue.deletePrompt(id);
    await Promise.all(jobs.splice(0));
    assert.ok(consumed.includes('missing-owner'));
  } finally { unsubscribe(); }
});

test('real headless question remains stored and answerable after exit and startup reconciliation', () => {
  const id = queue.enqueue('fixture', 'question fixture', null, 'pending');
  queue.markNeedsInput(id, 'Which target?', '{"orbit":"needs_input","question":"Which target?"}');
  queue.resetAllRunningOnStartup();
  assert.equal(queue.getById(id).status, 'needs_input');
  assert.equal(queue.getById(id).needs_input_question, 'Which target?');
  queue.resumeParkedNeedsInput(id, 'Use staging');
  assert.equal(queue.getById(id).needs_input_answer, 'Use staging');
});

test('post-startup child completion progresses its coordinator and interrupted delivery resumes from durable state', async () => {
  const coordId = Number(db.prepare("INSERT INTO coordinators (project, title, status) VALUES ('fixture', 'child exit', 'executing')").run().lastInsertRowid);
  const id = queue.enqueue('fixture', 'child fixture', null, 'pending');
  db.prepare('UPDATE prompts SET coordinator_id = ? WHERE id = ?').run(coordId, id);
  db.prepare(`INSERT INTO subtasks (coordinator_id, title, prompt, phase, status, queue_entry_id)
    VALUES (?, 'child', 'child', 1, 'running', ?)`).run(coordId, id);
  const result = await queue.handleSubtaskQueueCompletion(id, 'completed');
  assert.equal(result.finalStatus, 'pending_gate2');
  assert.equal(queue.getCoordinator(coordId).status, 'pending_gate2');
  db.prepare("UPDATE coordinators SET status = 'running' WHERE id = ?").run(coordId);
  const replay = await queue.resumeStalledCoordinator(coordId);
  assert.equal(replay.action, 'finalized');
  assert.equal(queue.getCoordinator(coordId).status, 'pending_gate2');
});

test('bulk deletion emits an unscoped invalidation for durable cleanup replay', () => {
  const descriptors = [];
  const unsubscribe = queue.addProjectionInvalidationListener(descriptor => descriptors.push(descriptor));
  try {
    const id = queue.enqueue('fixture', 'bulk delete fixture', null, 'pending');
    queue.updateStatus(id, 'failed', 'bulk failure');
    queue.clearAllFailed();
    assert.ok(descriptors.some(descriptor => descriptor.rowIds.length === 0));
  } finally { unsubscribe(); }
});

test('a genuinely ended orphan execution settles through the existing completion authority after startup', () => {
  const id = queue.enqueue('fixture', 'ended orphan fixture', null, 'pending');
  db.prepare(`UPDATE prompts SET status = 'running', launch_state = 'running', started_at = CURRENT_TIMESTAMP,
    owner_pid = 9003, owner_session_id = 'orphan-session', launch_attempt_id = 'orphan-attempt' WHERE id = ?`).run(id);
  const result = queue.beginCompletionFinalization(id, {
    processEnded: true, observedVerdict: 'failed', source: 'classifier',
    expectedOwnerPid: 9003, expectedOwnerSessionId: 'orphan-session', expectedLaunchAttemptId: 'orphan-attempt',
    terminalReason: { state: 'FAILED', headline: 'Exact orphan process ended without a completion report.', evidence: { processEnded: true } },
    error: 'Exact orphan process ended without a completion report.',
  });
  assert.equal(result.rejected, false, JSON.stringify(result));
  assert.equal(queue.getById(id).status, 'failed');
  assert.equal(queue.getById(id).verdict, 'failed');
});
