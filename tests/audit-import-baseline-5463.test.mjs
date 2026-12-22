import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from './helpers/git.mjs';
import { backfillAudits, detectAndInsertAuditFast } from '../src/audit-auto-queue.js';
import { getDb, initQueue } from '../src/queue.js';

const slug = `__audit_import_baseline_5463_${process.pid}__`;
const root = mkdtempSync(join(tmpdir(), 'orbit-audit-import-'));
const auditsDir = join(root, 'context', 'audits');

function writeAudit(name, title) {
  const fullPath = join(auditsDir, name);
  writeFileSync(fullPath, `# Audit #${name.match(/audit-(\d+)/)?.[1] || 'next'} — ${title}\n`, 'utf8');
  git(root, ['add', '--', `context/audits/${name}`]);
  git(root, ['commit', '-m', `audit: ${title}`]);
}

await initQueue();
mkdirSync(auditsDir, { recursive: true });
git(root, ['init']);
git(root, ['config', 'user.email', 'audit-test@example.invalid']);
git(root, ['config', 'user.name', 'Orbit audit test']);

try {
  writeAudit('audit-100-existing.md', 'Existing imported finding');
  writeAudit('audit-101-existing.md', 'Second imported finding');

  await backfillAudits({ projects: { [slug]: { path: root } } });
  let rows = getDb().prepare('SELECT audit_number, status, seen FROM audits WHERE project_slug = ? ORDER BY audit_number').all(slug);
  assert.deepEqual(rows, [
    { audit_number: '100', status: 'dismissed', seen: 1 },
    { audit_number: '101', status: 'dismissed', seen: 1 },
  ], 'first import baselines existing audits as dismissed and seen');
  assert.equal(getDb().prepare('SELECT COUNT(*) AS count FROM audit_import_baselines WHERE project_slug = ?').get(slug).count, 3, 'baseline persists each file plus the project marker');

  writeAudit('audit-102-after-import.md', 'New finding after import');
  const newAudit = detectAndInsertAuditFast(slug, 'context/audits/audit-102-after-import.md', { path: root });
  assert.equal(newAudit?.inserted, true, 'an audit authored after the baseline is inserted');
  rows = getDb().prepare('SELECT audit_number, status, seen FROM audits WHERE project_slug = ? ORDER BY audit_number').all(slug);
  assert.deepEqual(rows, [
    { audit_number: '100', status: 'dismissed', seen: 1 },
    { audit_number: '101', status: 'dismissed', seen: 1 },
    { audit_number: '102', status: 'new', seen: 0 },
  ], 'post-import audit remains actionable');

  await backfillAudits({ projects: { [slug]: { path: root } } });
  assert.equal(getDb().prepare('SELECT COUNT(*) AS count FROM audits WHERE project_slug = ?').get(slug).count, 3, 're-scan stays deduplicated');
  assert.equal(getDb().prepare("SELECT COUNT(*) AS count FROM audits WHERE project_slug = ? AND status = 'new'").get(slug).count, 1, 're-scan cannot resurrect imported audits');
  console.log('audit import baseline verification passed');
} finally {
  getDb().prepare('DELETE FROM audit_import_baselines WHERE project_slug = ?').run(slug);
  getDb().prepare('DELETE FROM audits WHERE project_slug = ?').run(slug);
  rmSync(root, { recursive: true, force: true });
}
