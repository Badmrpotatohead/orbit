import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import vm from 'node:vm';
import { git } from './helpers/git.mjs';

const root = mkdtempSync(join(tmpdir(), 'orbit-audit-identity-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });
const { initQueue, getDb, insertAudit, listAudits } = await import('../src/queue.js');
const { upsertAuditRegistration } = await import('../src/audit-registration-service.js');
const { repairAuditIdentity } = await import('../scripts/repair-audit-identity.mjs');
const { resolveArtifactProvenance, detectAndInsertAuditFast, registerAuditForSettledRow, extractTitle, handleAuditCompletion, backfillAudits, startAuditWatcher } = await import('../src/audit-auto-queue.js');
await initQueue();
const db = getDb();
const slug = 'identity-test';
mkdirSync(join(root, 'context/audits'), { recursive: true });
const addPrompt = (number, path, commit = null, audit = true, project = slug) => db.prepare(`INSERT INTO prompts
  (project, prompt_number, content, status, completed_at, commit_verified_hash)
  VALUES (?, ?, ?, 'completed', 'completed', ?)`).run(project, number, `[Test] Prompt #${number} — Inspect\ncomplexity: low\naudit: ${audit}\n${path}`, commit);

test('repair uses path or verified commit, clears orphan sources, fills titles, and is repeatable', () => {
  const path = 'context/audits/audit-046-cross-node.md';
  writeFileSync(join(root, path), '# Cross-node Apollo Sessions audit\n');
  addPrompt('7323', path, 'abc');
  // More recent filename-only and non-audit references must not steal ownership.
  addPrompt('046', '', null);
  addPrompt('8000', path, null, false);
  addPrompt('9000', path, 'abc', true, 'other-project');
  db.prepare(`INSERT INTO audits (project_slug, audit_number, file_path, source_prompt_number, completion_commit)
    VALUES (?, '046', ?, '999999', 'abc')`).run(slug, join(root, path));
  const orphanPath = 'context/audits/audit-046-no-evidence.md';
  db.prepare(`INSERT INTO audits (project_slug, audit_number, file_path) VALUES (?, '046', ?)`).run(slug, join(root, orphanPath));
  const result = repairAuditIdentity(db, slug, root, { apply: true });
  assert.equal(result.repaired, 1);
  assert.equal(result.cleared, 1);
  assert.equal(result.titlesRepaired, 1);
  assert.equal(result.unresolved, 1);
  const row = db.prepare('SELECT * FROM audits WHERE file_path = ?').get(join(root, path));
  assert.equal(row.owner_prompt_number, '7323');
  assert.equal(row.source_prompt_number, null);
  assert.equal(row.title, 'Cross-node Apollo Sessions audit');
  assert.equal(repairAuditIdentity(db, slug, root, { apply: true }).repaired, 0);
  assert.equal(resolveArtifactProvenance(slug, orphanPath, { strictOwnership: true }), null);
  addPrompt('8001', 'context/audits/ambiguous.md');
  addPrompt('8002', 'context/audits/ambiguous.md');
  assert.equal(resolveArtifactProvenance(slug, 'context/audits/ambiguous.md', { strictOwnership: true }), null);
  assert.equal(resolveArtifactProvenance(slug, 'context/audits/renamed.md', { strictOwnership: true, completionCommit: 'abc' }).promptNumber, '7323');
  assert.equal(resolveArtifactProvenance(slug, 'context/audits/audit-046-cross-node.md.bak', { strictOwnership: true }), null);
});

test('ingest keeps nonnumeric labels and persists owners on inserts and upserts', () => {
  const path = 'context/audits/wsl-node-phase9-convergence-report.md';
  writeFileSync(join(root, path), '# WSL convergence report\n');
  addPrompt('7330', path);
  const first = detectAndInsertAuditFast(slug, path, { path: root }, { origin: 'commissioned' });
  const prompt = db.prepare('SELECT * FROM prompts WHERE project = ? AND prompt_number = ?').get(slug, '7330');
  registerAuditForSettledRow(slug, prompt, { path: root });
  const row = db.prepare('SELECT * FROM audits WHERE id = ?').get(first.id);
  assert.equal(row.audit_number, 'wsl-node-phase9-convergence-report');
  assert.equal(row.owner_prompt_number, '7330');
  assert.equal(row.source_prompt_number, '7330');
  assert.equal(row.title, 'WSL convergence report');
  assert.equal(listAudits('new').find(audit => audit.id === first.id).owner_prompt_number, '7330');
  const invalid = insertAudit({ projectSlug: slug, auditNumber: '999', filePath: 'invalid.md', sourcePromptNumber: '9000' });
  assert.equal(db.prepare('SELECT source_prompt_number FROM audits WHERE id = ?').get(invalid.id).source_prompt_number, null);
  assert.equal(extractTitle('# Audit #046 — Strict title\n'), 'Strict title');
  const declared = upsertAuditRegistration(db, { projectSlug: slug, filePath: 'context/audits/declared.md', sourcePromptNumber: '9000' });
  assert.equal(db.prepare('SELECT source_prompt_number FROM audits WHERE id = ?').get(declared.id).source_prompt_number, null);
});

test('watcher, historical scan, and delayed completion retain nonnumeric artifact ownership', async () => {
  const project = 'wsl-identity';
  const projectRoot = join(root, 'wsl');
  const path = 'context/audits/wsl-node-phase8-owner-report.md';
  mkdirSync(join(projectRoot, 'context/audits'), { recursive: true });
  writeFileSync(join(projectRoot, path), '# WSL owner report\n');
  addPrompt('7331', path, null, true, project);
  git(projectRoot, ['init']);
  git(projectRoot, ['config', 'user.email', 'audit-test@example.invalid']);
  git(projectRoot, ['config', 'user.name', 'Orbit audit test']);
  git(projectRoot, ['add', '--', path]);
  const tree = git(projectRoot, ['write-tree']);
  const commit = git(projectRoot, ['commit-tree', tree, '-m', 'audit ownership fixture']);
  git(projectRoot, ['update-ref', 'HEAD', commit]);
  db.prepare('UPDATE prompts SET commit_verified_hash = ? WHERE project = ?').run(commit, project);
  const config = { projects: { [project]: { path: projectRoot } } };
  await backfillAudits(config, {});
  let row = db.prepare('SELECT * FROM audits WHERE project_slug = ?').get(project);
  assert.equal(row.owner_prompt_number, '7331');
  assert.equal(row.audit_number, 'wsl-node-phase8-owner-report');
  const delayed = await handleAuditCompletion(project, '', path, { path: projectRoot }, {
    origin: 'commissioned', ownerPromptNumber: '7331', completionCommit: commit, log: () => {},
  });
  assert.equal(delayed.inserted, false);
  db.prepare('UPDATE audits SET owner_prompt_number = NULL WHERE id = ?').run(row.id);
  let listener;
  let timeout;
  let resolveEvent;
  const event = new Promise((resolve, reject) => {
    resolveEvent = resolve;
    timeout = setTimeout(() => reject(new Error('watcher did not ingest the fixture')), 5000);
  });
  const watcher = startAuditWatcher(config, {
    watchDirectoryFn: (_path, _options, onChange) => {
      listener = onChange;
      return { on() {}, close() {} };
    },
    broadcastDeployEvent: () => resolveEvent(),
  });
  try {
    await watcher.ready();
    listener('change', path.split('/').pop());
    await event;
    row = db.prepare('SELECT * FROM audits WHERE id = ?').get(row.id);
    assert.equal(row.owner_prompt_number, '7331');
    assert.equal(row.title, 'WSL owner report');
  } finally { clearTimeout(timeout); await watcher.close(); }
});

test('Audit Center and notifications show owner and preserve nonnumeric labels', () => {
  const html = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const sandbox = { _auditDisplayLabel: a => /^\d+$/.test(a.audit_number) ? `#${a.audit_number}` : a.audit_number };
  vm.createContext(sandbox);
  for (const name of ['_auditDisplayTitle', '_auditNotificationMessage']) {
    const source = html.match(new RegExp(`function ${name}\\([^]*?\\n\\}`))[0];
    vm.runInContext(source, sandbox);
  }
  const audit = { audit_number: '046', owner_prompt_number: '7323', title: 'Cross-node Apollo Sessions audit', project_slug: 'orbit' };
  assert.match(sandbox._auditDisplayTitle(audit), /Prompt #7323/);
  assert.match(sandbox._auditNotificationMessage(audit), /Prompt #7323.*Cross-node Apollo Sessions audit/);
  assert.match(sandbox._auditDisplayTitle({ audit_number: 'wsl-node-phase9-convergence-report' }), /wsl-node-phase9-convergence-report/);
});

test.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
