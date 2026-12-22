import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'orbit-audit-commissioning-7398-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });
const project = `__audit_commissioning_7398_${process.pid}__`;
const projectRoot = join(root, 'project');
mkdirSync(join(projectRoot, 'context', 'audits'), { recursive: true });
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({
  projectsRoot: root,
  projects: { [project]: { path: projectRoot } },
}), 'utf8');

const { enqueue, getDb, initQueue, listAudits } = await import('../src/queue.js');
const { auditRecordOrigin, detectAndInsertAuditFast } = await import('../src/audit-auto-queue.js');
const { reconcileProjectAuditArtifacts } = await import('../src/audit-registration-service.js');

await initQueue();
const db = getDb();

function prompt(number, audit, paths) {
  return [
    `[Test] Prompt #${number} — audit registration fixture`,
    'complexity: low',
    `audit: ${audit}`,
    '',
    ...paths.map(path => `Write the report to ${path}.`),
  ].join('\n');
}

function rowFor(id) {
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
}

test('commissions before execution, fulfills once, preserves volunteered discovery, and surfaces missing', async () => {
  const firstPath = 'context/audits/audit-7398a-commissioned.md';
  const firstId = enqueue(project, prompt('7398a', true, [firstPath]));
  let pending = db.prepare('SELECT * FROM audits WHERE project_slug = ? AND normalized_path = ?').get(project, firstPath);
  assert.equal(pending.status, 'pending_artifact');
  assert.equal(pending.owner_queue_row_id, firstId);
  assert.equal(pending.registration_source, 'declared');

  writeFileSync(join(projectRoot, ...firstPath.split('/')), '# Commissioned audit\n', 'utf8');
  const fulfilled = detectAndInsertAuditFast(project, firstPath, { path: projectRoot }, {
    origin: 'commissioned',
  });
  assert.equal(fulfilled.id, pending.id);
  pending = db.prepare('SELECT * FROM audits WHERE id = ?').get(pending.id);
  assert.equal(pending.status, 'new');
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM audits WHERE project_slug = ? AND normalized_path = ?').get(project, firstPath).total, 1);

  const existingPaths = [
    'context/audits/audit-844-one.md',
    'context/audits/audit-845-two.md',
    'context/audits/audit-846-three.md',
    'context/audits/audit-847-four.md',
  ];
  const existingId = enqueue(project, prompt('7398b', true, existingPaths));
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM audits WHERE owner_queue_row_id = ?').get(existingId).total, 4);
  for (const path of existingPaths) {
    writeFileSync(join(projectRoot, ...path.split('/')), `# ${path}\n`, 'utf8');
    detectAndInsertAuditFast(project, path, { path: projectRoot }, { origin: 'commissioned' });
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM audits WHERE owner_queue_row_id = ?').get(existingId).total, 4);
  assert.equal(db.prepare("SELECT COUNT(*) AS total FROM audits WHERE owner_queue_row_id = ? AND status = 'new'").get(existingId).total, 4);

  const volunteeredPath = 'context/audits/audit-7398-volunteered.md';
  const volunteeredPrompt = prompt('7398c', false, [volunteeredPath]);
  writeFileSync(join(projectRoot, ...volunteeredPath.split('/')), '# Volunteered audit\n', 'utf8');
  assert.equal(auditRecordOrigin(volunteeredPrompt, null, {
    sessionResult: volunteeredPrompt,
    changedFiles: [volunteeredPath],
  }), 'agent-volunteered');
  const volunteered = detectAndInsertAuditFast(project, volunteeredPath, { path: projectRoot }, {
    origin: 'agent-volunteered',
  });
  assert.equal(db.prepare('SELECT origin FROM audits WHERE id = ?').get(volunteered.id).origin, 'agent-volunteered');

  const missingPath = 'context/audits/audit-7398-missing.md';
  const missingId = enqueue(project, prompt('7398d', true, [missingPath]));
  db.prepare("UPDATE prompts SET status = 'completed', completed_at = ? WHERE id = ?")
    .run('2026-09-11T00:00:00.000Z', missingId);
  const runGit = async (_cwd, args) => {
    if (args[0] === 'cat-file') return { status: 1, stdout: '', stderr: 'missing fixture blob' };
    if (args[0] === 'merge-base') return { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'ls-tree') return { status: 0, stdout: '', stderr: '' };
    return { status: 1, stdout: '', stderr: 'not needed by fixture' };
  };
  const deriveTruth = async (_db, rows) => rows.map(row => ({
    queueRowId: row.id,
    integrated: 'yes',
    provenance: { source: 'test-fixture', reason: 'terminal fixture row' },
  }));
  const truth = { projectRoot, canonicalRef: 'HEAD', canonicalTip: 'a'.repeat(40) };
  await reconcileProjectAuditArtifacts({
    db, projectSlug: project, project: { path: projectRoot, stableId: project }, truth, runGit,
    deriveTruth, graceMs: 100, now: new Date('2026-09-11T00:00:00.050Z'), discoverArtifacts: false,
  });
  pending = db.prepare('SELECT * FROM audits WHERE owner_queue_row_id = ?').get(missingId);
  assert.equal(pending.status, 'pending_artifact');
  assert.ok(pending.grace_expires_at);
  await reconcileProjectAuditArtifacts({
    db, projectSlug: project, project: { path: projectRoot, stableId: project }, truth, runGit,
    deriveTruth, graceMs: 100, now: new Date('2026-09-11T00:00:00.101Z'), discoverArtifacts: false,
  });
  const missing = db.prepare('SELECT * FROM audits WHERE owner_queue_row_id = ?').get(missingId);
  assert.equal(missing.status, 'artifact_missing');
  assert.match(missing.missing_reason, /absent after the grace window/);
  assert.equal(listAudits('new', { showUnrequested: false }).some(row => row.id === missing.id), true);
  assert.equal(rowFor(missingId).status, 'completed');
});

test.after(() => {
  db.prepare('DELETE FROM audits WHERE project_slug = ?').run(project);
  db.prepare('DELETE FROM prompts WHERE project = ?').run(project);
  db.close();
  rmSync(root, { recursive: true, force: true });
});
