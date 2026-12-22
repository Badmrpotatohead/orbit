import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const root = join(process.cwd(), '.orbit', 'tmp', `coordinator-number-ledger-${randomUUID()}`);
const project = `coordinator-ledger-${randomUUID()}`;
mkdirSync(root, { recursive: true });
writeFileSync(join(root, 'COMPLETION_LOG.md'), '# Completion Log — Coordinator allocation fixture\n');
writeFileSync(join(root, 'config.json'), JSON.stringify({
  projectsRoot: root,
  projects: {
    [project]: { path: root, completion_log: 'COMPLETION_LOG.md', nextPromptNumber: 1 },
  },
}));
process.env.ORBIT_CONFIG_DIR = root;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
queue.configurePromptNumberAssignments({
  localNodeId: 'local-only',
  authorityNodeId: 'local-only',
  authorityReady: true,
  inspectAuthorityEvidence: async () => ({
    ok: true,
    refresh: { ok: true, refreshed: false, reason: 'coordinator-test-double', projectRoot: root },
    repo: { logNums: [], gitNums: [] },
  }),
});

test.after(() => {
  try { db.close(); } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true });
});

test('every numbered coordinator child is minted and bound by the prompt-number ledger', async () => {
  const created = queue.createCoordinatorWithSubtasks({
    project,
    projectPath: root,
    title: '[Orbit] Prompt #6522 — coordinator allocation fixture',
    base_commit: null,
    shared_context: 'Scratch-database regression fixture.',
    warnings: [],
    subtasks: [
      { title: 'First child', prompt: 'Implement the first independent child.', phase: 1, complexity: 'low' },
      { title: 'Second child', prompt: 'Implement the second independent child.', phase: 1, complexity: 'low' },
    ],
  });

  const approval = await queue.approveCoordinatorGate1(
    created.coordinatorId,
    project,
    'coordinator allocation fixture',
  );
  assert.equal(approval.queueEntryIds.length, 2);

  const subtasks = db.prepare(
    'SELECT id, queue_entry_id FROM subtasks WHERE coordinator_id = ? ORDER BY id ASC',
  ).all(created.coordinatorId);
  for (const subtask of subtasks) {
    db.prepare("UPDATE prompts SET status = 'completed' WHERE id = ?").run(subtask.queue_entry_id);
    db.prepare("UPDATE subtasks SET status = 'completed' WHERE id = ?").run(subtask.id);
  }

  const retryId = await queue.createSubtaskQueueEntry(
    subtasks[0].id,
    project,
    'Retry the first independent child.',
    created.coordinatorId,
  );
  db.prepare("UPDATE prompts SET status = 'completed' WHERE id = ?").run(retryId);
  db.prepare("UPDATE subtasks SET status = 'completed' WHERE id = ?").run(subtasks[0].id);
  const followUp = await queue.createFollowUpSubtask(
    created.coordinatorId,
    project,
    'Verification follow-up',
    'Address the final verification finding.',
  );
  assert.ok(followUp.queueId > retryId);

  const rows = db.prepare(`
    SELECT p.id, p.prompt_number, p.metadata,
           a.assignment_id, a.queue_row_id, a.authority_node_id
      FROM prompts p
      LEFT JOIN prompt_number_assignments a ON a.queue_row_id = p.id
     WHERE p.coordinator_id = ? AND p.prompt_number IS NOT NULL
     ORDER BY p.id ASC
  `).all(created.coordinatorId);

  assert.equal(rows.length, 4);
  for (const row of rows) {
    const metadata = JSON.parse(row.metadata || '{}');
    assert.ok(row.assignment_id, `q${row.id} #${row.prompt_number} has no ledger allocation`);
    assert.equal(row.queue_row_id, row.id);
    assert.equal(metadata.promptNumberAllocation, 'primary-live-assignment');
    assert.equal(metadata.promptNumberAssignmentId, row.assignment_id);
    assert.equal(metadata.promptNumberAuthorityNodeId, row.authority_node_id);
  }
});
