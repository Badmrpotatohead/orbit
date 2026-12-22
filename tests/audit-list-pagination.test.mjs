import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-audit-list-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function insertAuditRow(overrides = {}) {
  const id = overrides.id || randomUUID().slice(0, 8);
  db.prepare(`
    INSERT INTO audits (
      project_slug,
      audit_number,
      title,
      file_path,
      source_prompt_number,
      extracted_fix_prompt,
      status,
      file_size,
      completed_at,
      linked_fix_queue_id,
      origin,
      disposition
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    overrides.project_slug || 'orbit',
    overrides.audit_number || id,
    overrides.title || `Audit ${id}`,
    overrides.file_path || `C:\\Sivants Projects\\Orbit\\context\\audits\\audit-${id}.md`,
    overrides.source_prompt_number ?? 4632,
    overrides.extracted_fix_prompt ?? null,
    overrides.status || 'new',
    overrides.file_size ?? 1234,
    overrides.completed_at || '2026-07-05T12:00:00.000Z',
    overrides.linked_fix_queue_id ?? null,
    overrides.origin ?? 'commissioned',
    overrides.disposition ?? 'pending',
  );
}

test('listAudits returns lightweight projected rows with pagination metadata', () => {
  insertAuditRow({
    audit_number: 'older',
    title: 'Older audit',
    extracted_fix_prompt: '[Orbit] Prompt #1 - older fix',
    completed_at: '2026-07-04T12:00:00.000Z',
  });
  insertAuditRow({
    audit_number: 'newer',
    title: 'Newer audit',
    extracted_fix_prompt: null,
    completed_at: '2026-07-05T12:00:00.000Z',
  });

  const page = queue.listAudits('new', { limit: 1, offset: 0, returnPage: true });

  assert.equal(page.total, 2);
  assert.equal(page.limit, 1);
  assert.equal(page.offset, 0);
  assert.equal(page.hasMore, true);
  assert.equal(page.rows.length, 1);
  assert.equal(page.rows[0].audit_number, 'newer');
  assert.equal(page.rows[0].has_markdown, 1);
  assert.equal(page.rows[0].has_fix_prompt, 0);
  assert.equal(Object.hasOwn(page.rows[0], 'extracted_fix_prompt'), false);
});

test('listAudits reviewed filter includes linked fix statuses and exposes has_fix_prompt', () => {
  insertAuditRow({
    audit_number: 'reviewed-fix',
    status: 'fix_queued',
    extracted_fix_prompt: '[Orbit] Prompt #2 - reviewed fix',
    completed_at: '2026-07-06T12:00:00.000Z',
    linked_fix_queue_id: 42,
  });

  const page = queue.listAudits('reviewed', { limit: 10, offset: 0, returnPage: true });
  const row = page.rows.find((item) => item.audit_number === 'reviewed-fix');

  assert.ok(row);
  assert.equal(row.has_fix_prompt, 1);
  assert.equal(row.linked_fix_queue_id, 42);
  assert.equal(Object.hasOwn(row, 'extracted_fix_prompt'), false);
});

test('getAuditById still returns detail fields including extracted_fix_prompt', () => {
  insertAuditRow({
    audit_number: 'detail',
    extracted_fix_prompt: '[Orbit] Prompt #3 - detail fix',
    completed_at: '2026-07-07T12:00:00.000Z',
  });
  const id = db.prepare(`SELECT id FROM audits WHERE audit_number = ?`).get('detail').id;

  const detail = queue.getAuditById(id);

  assert.equal(detail.audit_number, 'detail');
  assert.equal(detail.extracted_fix_prompt, '[Orbit] Prompt #3 - detail fix');
});

test('resolved commissioned audits remain countable and can be explicitly listed', () => {
  insertAuditRow({
    audit_number: 'resolved-visible',
    status: 'new',
    disposition: 'resolved',
  });

  const restricted = queue.listAudits('new', { limit: 100, returnPage: true });
  const expanded = queue.listAudits('new', { limit: 100, returnPage: true, showResolved: true });

  assert.equal(restricted.rows.some(row => row.audit_number === 'resolved-visible'), false);
  assert.equal(expanded.rows.some(row => row.audit_number === 'resolved-visible'), true);
  assert.equal(queue.countAudits('new', { showResolved: true }), expanded.total);
  assert.equal(queue.countNewAudits(), restricted.total);
  assert.equal(
    queue.countUnseenAudits(),
    db.prepare(`
      SELECT COUNT(*) AS total FROM audits
      WHERE status = 'new' AND origin = 'commissioned'
        AND disposition = 'pending' AND seen = 0
    `).get().total,
    'the sidebar count uses the same default Open visibility contract',
  );
});
