import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

const testDir = join(tmpdir(), `orbit-fallback-approval-7334-${randomUUID()}`);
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
  const id = queue.enqueue(project, '[Orbit] Prompt #7334 — fallback dispatch approval\ncomplexity: high', null, 'pending_approval', model);
  assert.equal(queue.approvePrompt(id).ok, true);
  db.prepare(`UPDATE prompts SET status = 'failed', verdict = 'failed', verdict_source = 'inferred' WHERE id = ?`).run(id);
  return queue.getById(id);
}


test('fallback creation and reuse atomically persist canonical lineage without numbering the clone', () => {
  const source = approvedFailedSource(`fallback-lineage-${randomUUID()}`, 'gpt-5.6-terra');
  const result = queue.enqueueFallback(source, 'gpt-5.6-luna');
  assert.equal(result.ok, true, result.error);
  const parent = queue.getById(source.id);
  const child = queue.getById(result.newId);
  assert.equal(parent.replaced_by_queue_id, child.id);
  assert.equal(parent.metadata.fallback_to, child.id);
  assert.equal(child.fallback_from, parent.id);
  assert.equal(child.parent_queue_row_id, parent.id);
  assert.equal(child.prompt_number, null);
  assert.equal(parent.commit_verified_hash, null);
  const repeat = queue.enqueueFallback(source, 'gpt-5.6-luna');
  assert.equal(repeat.ok, true, repeat.error);
  assert.equal(repeat.newId, child.id);
  assert.equal(repeat.reused, true);
  assert.equal(db.prepare('SELECT count(*) AS n FROM prompts WHERE fallback_from = ?').get(source.id).n, 1);
});

test('fallback creation refuses missing and conflicting durable or legacy targets without creating a clone', () => {
  for (const field of ['replaced_by_queue_id', 'metadata']) {
    const source = approvedFailedSource(`fallback-invalid-${randomUUID()}`, 'gpt-5.6-terra');
    const value = field === 'metadata' ? JSON.stringify({ fallback_to: 99999999 }) : 99999999;
    db.prepare(`UPDATE prompts SET ${field} = ? WHERE id = ?`).run(value, source.id);
    const result = queue.enqueueFallback(source, 'gpt-5.6-luna');
    assert.equal(result.ok, false);
    assert.match(result.error, /lineage/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM prompts WHERE fallback_from = ?').get(source.id).n, 0);
  }
});

test('setFallbackTo refuses another project or parent and cannot overwrite an existing lineage', () => {
  const first = approvedFailedSource(`fallback-first-${randomUUID()}`, 'gpt-5.6-terra');
  const second = approvedFailedSource(`fallback-second-${randomUUID()}`, 'gpt-5.6-terra');
  const fallback = queue.enqueueFallback(first, 'gpt-5.6-luna');
  assert.equal(fallback.ok, true);
  assert.equal(queue.setFallbackTo(second.id, fallback.newId, 'gpt-5.6-luna').ok, false);
  assert.equal(queue.getById(second.id).replaced_by_queue_id, null);
  assert.equal(queue.setFallbackTo(first.id, fallback.newId, 'gpt-5.6-luna').ok, true);
  assert.equal(queue.setFallbackTo(first.id, second.id, 'gpt-5.6-luna').ok, false);
  assert.equal(queue.getById(first.id).replaced_by_queue_id, fallback.newId);
});

test('manual retry creation writes the same durable replacement edge', () => {
  const source = approvedFailedSource(`manual-lineage-${randomUUID()}`, 'gpt-5.6-terra');
  const result = queue.requeue(source.id);
  assert.equal(result.ok, true, result.error);
  assert.equal(queue.getById(source.id).replaced_by_queue_id, result.newId);
  assert.equal(queue.getById(result.newId).parent_queue_row_id, source.id);
});

test('an archived reverse-only fallback is reused and its canonical link is repaired without a new clone', () => {
  const source = approvedFailedSource(`archived-fallback-${randomUUID()}`, 'gpt-5.6-terra');
  const created = queue.enqueueFallback(source, 'gpt-5.6-luna');
  assert.equal(created.ok, true, created.error);
  const columns = db.prepare('PRAGMA table_info(prompts)').all().map(column => column.name);
  const list = columns.map(column => `"${column}"`).join(',');
  db.prepare(`INSERT INTO prompts_archive (${list}) SELECT ${list} FROM prompts WHERE id = ?`).run(created.newId);
  db.prepare('DELETE FROM prompts WHERE id = ?').run(created.newId);
  db.prepare("UPDATE prompts SET metadata = '{}', replaced_by_queue_id = NULL WHERE id = ?").run(source.id);
  const reused = queue.enqueueFallback(source, 'gpt-5.6-luna');
  assert.equal(reused.ok, true, reused.error);
  assert.equal(reused.newId, created.newId);
  assert.equal(reused.reused, true);
  assert.equal(queue.getById(source.id).replaced_by_queue_id, created.newId);
  assert.equal(db.prepare('SELECT count(*) AS n FROM prompts WHERE fallback_from = ?').get(source.id).n, 0);
});
