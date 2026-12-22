import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';

const scratch = resolve('.orbit/tmp/7016');
mkdirSync(scratch, { recursive: true });
const state = mkdtempSync(join(scratch, 'review-retry-'));
const previousConfigDir = process.env.ORBIT_CONFIG_DIR;
process.env.ORBIT_CONFIG_DIR = state;
writeFileSync(join(state, 'config.json'), JSON.stringify({ settings: {}, projects: {
  'review-retry': { path: state, settings: { dispatchWithoutHumanApproval: false } },
} }));
const { createRetryModelFixtureDb } = await import('./helpers/retry-successor-model-fixture.mjs');
const { resolveDispatchApproval } = await import('../src/dispatch-approval-authority.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
const { createRetrySuccessorWithDb } = await import('../src/retry-successor.js');
test.after(() => {
  if (previousConfigDir === undefined) delete process.env.ORBIT_CONFIG_DIR;
  else process.env.ORBIT_CONFIG_DIR = previousConfigDir;
  rmSync(state, { recursive: true, force: true });
});

async function fixture(t, verdict = 'NEEDS_FIX') {
  const db = createRetryModelFixtureDb();
  t.after(() => db.close());
  db.exec('ALTER TABLE prompts ADD COLUMN review_verdict TEXT; ALTER TABLE prompts ADD COLUMN review_text TEXT;');
  const content = '[Foundation] Prompt #15 — Implement issuer\ncomplexity: high\naudit: false\n\nImplement and verify the candidate.';
  const text = JSON.stringify({ verdict, fullText: 'Recorded review evidence, explicitly acknowledged by the operator.' });
  const id = Number(db.prepare(`INSERT INTO prompts
    (project, content, status, prompt_number, authoritative_prompt_number, metadata, review_verdict, review_text, review_ack, review_status)
    VALUES ('review-retry', ?, 'pending_approval', '15', '15', '{}', ?, ?, 1, 'acknowledged')`).run(content, verdict, text).lastInsertRowid);
  const native = createNativeApprovalService({ db, confirmNative: async () => true });
  await native.execute(native.prepare({ action: 'approve', project: 'review-retry', rowIds: [id] }));
  assert.equal(resolveDispatchApproval(db.prepare('SELECT * FROM prompts WHERE id = ?').get(id), { db }).authority, 'human_approved');
  db.prepare("UPDATE prompts SET status = 'failed' WHERE id = ?").run(id);
  return { db, id, text, retry: () => createRetrySuccessorWithDb(db, id, { project: 'review-retry', projectPolicy: { enabled: false } }) };
}

for (const verdict of ['READY', 'NEEDS_FIX', 'REVIEW_UNAVAILABLE']) {
  test(`Retry preserves acknowledged ${verdict} review and derives approval for its own row and label`, async t => {
    const f = await fixture(t, verdict);
    const result = f.retry();
    assert.equal(result.ok, true);
    assert.equal(result.approvalInherited, true);
    assert.equal(result.successor.status, 'pending');
    assert.equal(result.successor.prompt_number, '15a');
    assert.equal(result.successor.review_verdict, verdict);
    assert.equal(result.successor.review_text, f.text);
    assert.equal(result.successor.review_ack, 1);
    assert.equal(result.successor.review_status, 'acknowledged');
    const parent = f.db.prepare('SELECT * FROM prompts WHERE id = ?').get(f.id);
    assert.notEqual(result.successor.approval_receipt_id, parent.approval_receipt_id);
    assert.equal(resolveDispatchApproval(result.successor, { db: f.db, projectPolicy: { enabled: false } }).authority, 'human_approved');
  });
}

test('a review changed after approval still requires fresh approval', async t => {
  const f = await fixture(t);
  f.db.prepare('UPDATE prompts SET review_text = ? WHERE id = ?').run('Changed after the human approved it', f.id);
  const result = f.retry();
  assert.equal(result.ok, true);
  assert.equal(result.approvalInherited, false);
  assert.equal(result.successor.status, 'pending_approval');
  assert.equal(result.successor.approval_receipt_id, null);
});

function archive(f) {
  f.db.prepare("UPDATE prompts SET status = 'cancelled' WHERE id = ?").run(f.id);
  f.db.exec('CREATE TABLE prompts_archive AS SELECT * FROM prompts WHERE 0;');
  f.db.prepare('INSERT INTO prompts_archive SELECT * FROM prompts WHERE id = ?').run(f.id);
  f.db.prepare('DELETE FROM prompts WHERE id = ?').run(f.id);
}

test('Retry restores a cancelled cold-history attempt atomically and remains idempotent', async t => {
  const f = await fixture(t);
  archive(f);
  const result = f.retry();
  assert.equal(result.ok, true);
  assert.equal(result.approvalInherited, true);
  assert.equal(result.successor.retry_of_queue_id, f.id);
  const parent = f.db.prepare('SELECT * FROM prompts WHERE id = ?').get(f.id);
  assert.equal(parent.status, 'superseded');
  assert.equal(parent.review_text, f.text);
  assert.equal(parent.replaced_by_queue_id, result.newId);
  assert.equal(f.db.prepare('SELECT count(*) n FROM prompts_archive WHERE id = ?').get(f.id).n, 0);
  const repeated = f.retry();
  assert.equal(repeated.idempotent, true);
  assert.equal(repeated.newId, result.newId);
  assert.equal(f.db.prepare('SELECT count(*) n FROM prompt_retry_successor_audit').get().n, 1);
});

test('Retry does not move a foreign-project or still-owned archived row', async t => {
  const f = await fixture(t);
  archive(f);
  const foreign = createRetrySuccessorWithDb(f.db, f.id, { project: 'different-project' });
  assert.equal(foreign.ok, false);
  f.db.prepare('UPDATE prompts_archive SET owner_pid = 1234 WHERE id = ?').run(f.id);
  assert.equal(f.retry().ok, false);
  assert.equal(f.db.prepare('SELECT count(*) n FROM prompts').get().n, 0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM prompts_archive').get().n, 1);
});

test('archive schema mismatch rolls back without discarding historical evidence', async t => {
  const f = await fixture(t);
  archive(f);
  f.db.exec('ALTER TABLE prompts ADD COLUMN new_evidence TEXT;');
  assert.throws(() => f.retry(), /archive schema/);
  assert.equal(f.db.prepare('SELECT count(*) n FROM prompts').get().n, 0);
  assert.equal(f.db.prepare('SELECT review_text FROM prompts_archive').get().review_text, f.text);
});

test('a failure after archive transfer rolls the entire retry back', async t => {
  const f = await fixture(t);
  archive(f);
  const beforeReceipts = f.db.prepare('SELECT count(*) n FROM queue_approval_receipts').get().n;
  f.db.exec(`CREATE TRIGGER reject_retry_audit BEFORE INSERT ON prompt_retry_successor_audit
    BEGIN SELECT RAISE(ABORT, 'fixture audit refusal'); END;`);
  assert.throws(() => f.retry(), /fixture audit refusal/);
  assert.equal(f.db.prepare('SELECT count(*) n FROM prompts').get().n, 0);
  assert.equal(f.db.prepare('SELECT review_text FROM prompts_archive').get().review_text, f.text);
  assert.equal(f.db.prepare('SELECT count(*) n FROM queue_approval_receipts').get().n, beforeReceipts);
});
