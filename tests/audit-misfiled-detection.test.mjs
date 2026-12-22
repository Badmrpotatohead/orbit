import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initQueue, getDb } from '../src/queue.js';
import { detectAndInsertMisfiledAudits, detectMisfiledAuditFile } from '../src/audit-auto-queue.js';

const slug = '__misfiled_audit_test__';
const root = join(tmpdir(), `orbit-misfiled-audit-${Date.now()}`);
const config = { path: root };
const positive = 'results/level1-orchestrator-gap-audit.md';
const noContent = 'results/empty-gap-report.md';

await initQueue();
mkdirSync(join(root, 'results'), { recursive: true });
writeFileSync(join(root, positive), '# Verdict\n\n## Gap audit\n\nP0 and P1 findings.\n');
writeFileSync(join(root, noContent), '# Release notes\n\nNothing to see here.\n');

try {
  assert.deepEqual(detectMisfiledAuditFile(root, positive)?.relPath, positive, 'path and heading signals should match');
  assert.equal(detectMisfiledAuditFile(root, 'src/report-generator.js'), null, 'non-markdown source must not match');
  assert.equal(detectMisfiledAuditFile(root, noContent), null, 'audit-like filename without confirmatory content must not match');

  const completion = { promptNumber: '517', commit: 'abc517', changedFiles: [positive, noContent] };
  const first = detectAndInsertMisfiledAudits(slug, completion, config);
  assert.equal(first.length, 1, 'only the content-confirmed file should register');
  assert.equal(first[0].inserted, true, 'first registration should insert');
  const second = detectAndInsertMisfiledAudits(slug, completion, config);
  assert.equal(second.length, 1, 'repeat completion should still resolve the same record');
  assert.equal(second[0].inserted, false, 'registration key must make repeats idempotent');

  const rows = getDb().prepare('SELECT source_prompt_number, is_misfiled, original_path, completion_commit FROM audits WHERE project_slug = ?').all(slug);
  assert.equal(rows.length, 1, 'idempotency must prevent duplicate audit rows');
  assert.deepEqual(rows[0], { source_prompt_number: '517', is_misfiled: 1, original_path: positive, completion_commit: 'abc517' });
  console.log('misfiled audit detector verification passed');
} finally {
  getDb().prepare('DELETE FROM audits WHERE project_slug = ?').run(slug);
  rmSync(root, { recursive: true, force: true });
}
