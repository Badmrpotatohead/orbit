import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

const testDir = join(tmpdir(), `orbit-fallback-approval-7314-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
writeFileSync(join(testDir, 'config.json'), JSON.stringify({ projectsRoot: testDir, projects: {}, settings: {} }), 'utf8');
process.env.ORBIT_CONFIG_DIR = testDir;
const priorApprovalStampSetting = process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

test.after(() => {
  if (priorApprovalStampSetting === undefined) delete process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP;
  else process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = priorApprovalStampSetting;
  try { db.close(); } catch { /* best effort */ }
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

function approvedFailedSource(project, model) {
  const id = queue.enqueue(project, '[Orbit] Prompt #7314 — fallback dispatch approval\ncomplexity: high', null, 'pending_approval', model);
  assert.equal(queue.approvePrompt(id).ok, true);
  db.prepare(`UPDATE prompts SET status = 'failed' WHERE id = ?`).run(id);
  return queue.getById(id);
}

test('fallback receipt inheritance is claimable only within the parent provider scope', () => {
  const project = `fallback-approval-${randomUUID()}`;
  const inherited = queue.enqueueFallback(approvedFailedSource(project, 'gpt-5.6-terra'), 'gpt-5.6-luna');
  assert.equal(inherited.ok, true);
  const inheritedRow = queue.getById(inherited.newId);
  assert.equal(inheritedRow.status, 'pending');
  assert.ok(inheritedRow.approval_receipt_id);
  assert.equal(queue.claimPromptForRunner(inherited.newId, { source: 'fallback-receipt-test' }).ok, true);

  const outOfScope = queue.enqueueFallback(approvedFailedSource(project, 'gpt-5.6-terra'), 'claude-sonnet-5');
  assert.equal(outOfScope.ok, true);
  const outOfScopeRow = queue.getById(outOfScope.newId);
  assert.equal(outOfScopeRow.status, 'pending_approval');
  assert.equal(outOfScopeRow.pre_approved, 0);
  assert.equal(outOfScopeRow.approval_receipt_id, null);

  const noReceiptSourceId = queue.enqueue(project, '[Orbit] Prompt #7314b — receipt absent\ncomplexity: high', null, 'failed', 'gpt-5.6-terra');
  const noReceipt = queue.enqueueFallback(queue.getById(noReceiptSourceId), 'gpt-5.6-luna');
  assert.equal(noReceipt.ok, true);
  const noReceiptRow = queue.getById(noReceipt.newId);
  assert.equal(noReceiptRow.status, 'pending_approval');
  assert.equal(noReceiptRow.pre_approved, 0);
  assert.equal(noReceiptRow.approval_receipt_id, null);
});
