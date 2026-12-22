import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const root = join(process.cwd(), '.orbit', 'tmp', `coordinator-retry-blocked-${randomUUID()}`);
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

async function blockedCoordinator(title) {
  const project = `coord-retry-blocked-${randomUUID()}`;
  const created = queue.createCoordinatorWithSubtasks({
    project, projectPath: root, title, base_commit: null, shared_context: '', warnings: [],
    max_subtask_retries: 2,
    subtasks: [
      { title: 'Blocks', prompt: 'First piece.', phase: 1 },
      { title: 'Sibling', prompt: 'Second piece.', phase: 1 },
    ],
  });
  const approval = await queue.approveCoordinatorGate1(created.coordinatorId, project, title);
  const [blockingRow, siblingRow] = approval.queueEntryIds;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const claim = queue.claimPromptForRunner(blockingRow, { source: `test-unstarted-${attempt}` });
    assert.equal(claim.ok, true);
    queue.recordCoordinatorUnstartedLaunch(blockingRow, 'stopped before process registration', {
      launchAttemptId: claim.row.launch_attempt_id, claimedBy: claim.row.claimed_by,
    });
  }
  // Blocking the parent retires the rest of its children.
  db.prepare("UPDATE subtasks SET status = 'cancelled_with_parent' WHERE queue_entry_id = ?").run(siblingRow);
  db.prepare("UPDATE prompts SET status = 'cancelled_with_parent' WHERE id = ?").run(siblingRow);
  return { project, created, blockingRow, siblingRow };
}

test('Retry on a coordinator blocked by a failed subtask reopens it and requeues the blocked and cancelled subtasks', async () => {
  const { project, created } = await blockedCoordinator('Blocked parent retry');
  const [blockingId, siblingId] = created.subtaskIds;
  assert.equal(db.prepare('SELECT status FROM coordinators WHERE id = ?').get(created.coordinatorId).status, 'blocked_by_failed_subtask');
  assert.equal(db.prepare('SELECT status FROM subtasks WHERE id = ?').get(blockingId).status, 'blocked');
  assert.equal(db.prepare('SELECT unstarted_launch_count FROM subtasks WHERE id = ?').get(blockingId).unstarted_launch_count, 2);

  // The pre-fix behaviour: nothing to retry, and a direct queue attempt is refused.
  await assert.rejects(
    queue.createSubtaskQueueEntry(blockingId, project, 'First piece.', created.coordinatorId),
    /parent terminal/,
  );

  const prepared = queue.prepareCoordinatorRetry(created.coordinatorId);
  assert.deepEqual(prepared.subtaskIds, [blockingId, siblingId]);
  assert.equal(prepared.revived, true);
  assert.equal(db.prepare('SELECT status FROM coordinators WHERE id = ?').get(created.coordinatorId).status, 'running');
  assert.equal(db.prepare('SELECT unstarted_launch_count FROM subtasks WHERE id = ?').get(blockingId).unstarted_launch_count, 0);

  for (const id of prepared.subtaskIds) {
    const queueId = await queue.createSubtaskQueueEntry(id, project, 'retry prompt', created.coordinatorId);
    const row = db.prepare('SELECT status, coordinator_id FROM prompts WHERE id = ?').get(queueId);
    assert.equal(row.coordinator_id, created.coordinatorId);
    assert.ok(['pending', 'queued', 'provisioning'].includes(row.status), `new child row is launchable, was ${row.status}`);
  }
  assert.equal(db.prepare('SELECT status FROM coordinators WHERE id = ?').get(created.coordinatorId).status, 'running');
});

test('Retry with nothing failed changes nothing', async () => {
  const project = `coord-retry-none-${randomUUID()}`;
  const created = queue.createCoordinatorWithSubtasks({
    project, projectPath: root, title: 'Nothing to retry', base_commit: null, shared_context: '', warnings: [],
    max_subtask_retries: 2, subtasks: [{ title: 'Only', prompt: 'Only piece.', phase: 1 }],
  });
  await queue.approveCoordinatorGate1(created.coordinatorId, project, 'Nothing to retry');
  const before = db.prepare('SELECT status FROM coordinators WHERE id = ?').get(created.coordinatorId).status;
  assert.deepEqual(queue.prepareCoordinatorRetry(created.coordinatorId), { subtaskIds: [], revived: false });
  assert.equal(db.prepare('SELECT status FROM coordinators WHERE id = ?').get(created.coordinatorId).status, before);
});
