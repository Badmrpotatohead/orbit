import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

const testRoot = join(tmpdir(), `orbit-queue-all-approval-6985-${randomUUID()}`);
const orbitDir = join(testRoot, 'orbit-config');
const projectRoot = join(testRoot, 'project');
const project = `approval-projection-${randomUUID().slice(0, 8)}`;

mkdirSync(orbitDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';

const config = {
  settings: { nodeName: 'ChrisPC' },
  projects: {
    [project]: {
      path: projectRoot,
      completion_log: 'COMPLETION_LOG.md',
      settings: { dispatchWithoutHumanApproval: false },
    },
  },
};
writeFileSync(join(orbitDir, 'config.json'), JSON.stringify(config, null, 2), 'utf8');

process.on('exit', () => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

const queue = await import('../src/queue.js');
const { queueDb, qaResultsDb } = await import('../src/paths.js');
const { buildQueueAllPayload } = await import('../src/queue-all-builder.js');
await queue.initQueue();

function buildInWorker(worker, id) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('queue/all approval fixture worker timed out')), 10_000);
    const onError = (error) => {
      clearTimeout(timeout);
      worker.off('message', onMessage);
      reject(error);
    };
    const onMessage = (message) => {
      if (message?.id !== id) return;
      clearTimeout(timeout);
      worker.off('error', onError);
      worker.off('message', onMessage);
      if (message.error) reject(new Error(message.error.message));
      else resolve(JSON.parse(Buffer.from(message.result.bodyBuffer).toString('utf8')));
    };
    worker.once('error', onError);
    worker.on('message', onMessage);
    worker.postMessage({
      id,
      op: 'build',
      requestKey: `approval-projection-${id}`,
      inputSignature: `approval-projection-${id}`,
      input: {
        params: { activeOnly: true, showAll: false, days: 1, tab: 'active', limit: 100 },
        nowMs: Date.now(),
        config,
        activeProcesses: [],
        dismissedIds: [],
      },
    });
  });
}

test('queue/all worker verifies a long approved prompt and still rejects a genuinely stale edit', async (t) => {
  const originalContent = [
    '[Orbit] Prompt #6985 — long approved projection fixture',
    'complexity: high',
    '',
    'A'.repeat(2_000),
  ].join('\n');
  const rowId = queue.enqueue(project, originalContent, null, 'pending_approval');
  assert.equal(queue.approvePrompt(rowId, { actor: 'operator', surface: 'dashboard' }).ok, true);
  const receiptBefore = queue.getDb().prepare(
    'SELECT id, approval_subject_hash, approved_at FROM queue_approval_receipts WHERE queue_row_id = ?',
  ).get(rowId);

  const worker = new Worker(new URL('../src/queue-all-build-worker.js', import.meta.url), {
    workerData: { dbPath: queueDb, qaDbPath: qaResultsDb, orbitDir },
    execArgv: [],
  });
  t.after(async () => worker.terminate());

  const approvedPayload = await buildInWorker(worker, 1);
  const approvedItem = approvedPayload.items.find((item) => Number(item.queueRowId) === rowId);
  assert.ok(approvedItem, 'approved fixture row must be present in the actual worker projection');
  assert.deepEqual(approvedItem.dispatchEligibility, {
    eligible: true,
    reason: null,
    authority: 'human_approved',
  });

  queue.getDb().prepare('UPDATE prompts SET content = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(`${originalContent}\nchanged after approval`, rowId);
  const stalePayload = await buildInWorker(worker, 2);
  const staleItem = stalePayload.items.find((item) => Number(item.queueRowId) === rowId);
  assert.deepEqual(staleItem.dispatchEligibility, {
    eligible: false,
    reason: 'approval_receipt_stale',
    authority: 'stale',
  });

  const receiptAfter = queue.getDb().prepare(
    'SELECT id, approval_subject_hash, approved_at FROM queue_approval_receipts WHERE queue_row_id = ?',
  ).get(rowId);
  assert.deepEqual(receiptAfter, receiptBefore, 'projection and content reads must not mutate the approval receipt');
});

test('a truncated projection without a full-row resolver reports unavailable, never stale', () => {
  const body = buildQueueAllPayload({
    dbReader: {
      readSnapshot: () => ({
        rows: [{
          id: 99_985,
          project,
          prompt_number: '6985',
          content: 'A'.repeat(1_000),
          __queueAllContentTruncated: 1,
          status: 'pending',
          expected_outcome: 'commit',
          metadata: '{}',
          approval_policy_version: 1,
          approval_receipt_id: 'receipt-that-cannot-be-verified',
          approval_subject_hash: 'stored-receipt-hash',
          created_at: '2026-09-02T00:00:00.000Z',
        }],
        total: 1,
      }),
    },
    activeProcesses: [],
    params: { activeOnly: true, showAll: false, days: 1, tab: 'active' },
    config,
    nowMs: Date.parse('2026-09-02T01:00:00.000Z'),
  }).body;
  const item = JSON.parse(body).items[0];
  assert.deepEqual(item.dispatchEligibility, {
    eligible: false,
    reason: 'approval_projection_unavailable',
    authority: 'invalid',
  });
  assert.equal(item.approvalReconciliation.reason, 'approval_projection_unavailable');
});
