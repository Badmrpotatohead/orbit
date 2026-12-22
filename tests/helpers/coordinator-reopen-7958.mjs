import assert from 'node:assert/strict';
const q = await import('../../src/queue.js');
await q.initQueue();
const db = q.getDb(), id = Number(process.argv[2]);
assert.notEqual(process.pid, Number(process.argv[3]), 'store is reopened by a different fixture process');
const counts = () => ['prompts', 'prompt_number_assignments', 'queue_approval_receipts'].map(table => db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n);
const before = counts();
for (const sub of q.getSubtasksByCoordinator(id)) {
  const original = q.getById(sub.queue_entry_id);
  assert.equal(await q.createSubtaskQueueEntry(sub.id, q.getCoordinator(id).project, sub.prompt, id), sub.queue_entry_id);
  const reused = q.getById(sub.queue_entry_id);
  for (const key of ['id', 'prompt_number', 'content', 'approval_receipt_id', 'approval_subject_hash']) assert.equal(reused[key], original[key]);
}
assert.deepEqual(counts(), before);
assert.equal(db.prepare('SELECT COUNT(*) n FROM agent_cli_processes').get().n, 0);
db.close();
process.stdout.write('REOPEN_REUSE_OK\n');
