import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const root = join(process.cwd(), '.orbit', 'tmp', `coordinator-retry-ceiling-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeFileSync(join(root, 'config.json'), JSON.stringify({ projectsRoot: root }));
process.env.ORBIT_CONFIG_DIR = root;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

test.after(() => {
  try { db.close(); } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true });
});

test('unregistered coordinator launches reuse one row and block at the configured ceiling', async () => {
  const project = `coord-ceiling-${randomUUID()}`;
  const created = queue.createCoordinatorWithSubtasks({
    project,
    projectPath: root,
    title: 'Coordinator retry ceiling',
    base_commit: null,
    shared_context: '',
    warnings: [],
    max_subtask_retries: 2,
    subtasks: [{ title: 'Child', prompt: 'Do the bounded work.', phase: 1 }],
  });
  const approval = await queue.approveCoordinatorGate1(created.coordinatorId, project, 'Coordinator retry ceiling');
  const queueRowId = approval.queueEntryIds[0];
  const originalPromptNumber = db.prepare('SELECT prompt_number FROM prompts WHERE id = ?').get(queueRowId).prompt_number;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const claim = queue.claimPromptForRunner(queueRowId, { source: `test-unstarted-${attempt}` });
    assert.equal(claim.ok, true);
    const settled = queue.recordCoordinatorUnstartedLaunch(queueRowId, 'prompt_preparation stopped before process registration', {
      launchAttemptId: claim.row.launch_attempt_id,
      claimedBy: claim.row.claimed_by,
    });
    assert.equal(settled.handled, true);
    assert.equal(settled.blocked, attempt === 2);
  }

  const rows = db.prepare('SELECT id, prompt_number, retries, launch_failure_count, status FROM prompts WHERE coordinator_id = ?').all(created.coordinatorId);
  const subtask = db.prepare('SELECT status, retry_count, unstarted_launch_count FROM subtasks WHERE id = ?').get(created.subtaskIds[0]);
  const coordinator = db.prepare('SELECT status, resume_error, max_subtask_retries FROM coordinators WHERE id = ?').get(created.coordinatorId);

  assert.equal(rows.length, 1, 'no fresh queue row or prompt number is minted for an unregistered launch');
  assert.equal(rows[0].id, queueRowId);
  assert.equal(rows[0].prompt_number, originalPromptNumber);
  assert.equal(rows[0].retries, 0);
  assert.equal(rows[0].launch_failure_count, 0);
  assert.equal(rows[0].status, 'failed_setup');
  assert.equal(subtask.retry_count, 0, 'no agent run means no retry budget is consumed');
  assert.equal(subtask.unstarted_launch_count, 2);
  assert.equal(subtask.status, 'blocked');
  assert.equal(coordinator.max_subtask_retries, 2);
  assert.equal(coordinator.status, 'blocked_by_failed_subtask');
  assert.match(coordinator.resume_error, /never reached process registration/i);
});

test('registered child failures consume the configured budget and block at its ceiling', async () => {
  const project = `coord-real-failure-${randomUUID()}`;
  const created = queue.createCoordinatorWithSubtasks({
    project,
    projectPath: root,
    title: 'Coordinator real failure',
    base_commit: null,
    shared_context: '',
    warnings: [],
    max_subtask_retries: 3,
    subtasks: [{ title: 'Child', prompt: 'Fail after the agent starts.', phase: 1 }],
  });
  const approval = await queue.approveCoordinatorGate1(created.coordinatorId, project, 'Coordinator real failure');
  let queueRowId = approval.queueEntryIds[0];
  for (let attempt = 1; attempt <= 3; attempt++) {
    const result = await queue.handleSubtaskQueueCompletion(queueRowId, 'failed', { errorMessage: 'agent exited non-zero' });
    if (attempt < 3) {
      assert.equal(result.retryAvailable, true);
      queueRowId = await queue.createSubtaskQueueEntry(created.subtaskIds[0], project, 'Fail after the agent starts.', created.coordinatorId);
    } else {
      assert.equal(result.blocked, true);
    }
  }

  const subtask = db.prepare('SELECT status, retry_count FROM subtasks WHERE id = ?').get(created.subtaskIds[0]);
  assert.equal(subtask.status, 'failed');
  assert.equal(subtask.retry_count, 3, 'a registered agent failure consumes the subtask retry budget');
  const coordinator = db.prepare('SELECT status, resume_error FROM coordinators WHERE id = ?').get(created.coordinatorId);
  assert.equal(coordinator.status, 'blocked_by_failed_subtask');
  assert.match(coordinator.resume_error, /Phase 1/i);
});
