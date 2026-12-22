import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import { git } from './helpers/git.mjs';

const slug = `__audit_watcher_7205a_${process.pid}__`;
const root = mkdtempSync(join(tmpdir(), 'orbit-audit-watcher-7205a-'));
const configDir = mkdtempSync(join(tmpdir(), 'orbit-audit-watcher-config-7205a-'));
process.env.ORBIT_CONFIG_DIR = configDir;
const auditsDir = join(root, 'context', 'audits');
mkdirSync(auditsDir, { recursive: true });

const {
  handleAuditCompletion,
  recordDetectedUnattributedAudit,
  resolveArtifactProvenance,
} = await import('../src/audit-auto-queue.js');
const { countNewAudits, getDb, initQueue, listAudits, listDetectedAudits } = await import('../src/queue.js');

await initQueue();
const db = getDb();

function addPrompt(promptNumber, content, completedAt = '2026-09-06T00:00:00.000Z') {
  db.prepare(`
    INSERT INTO prompts (project, prompt_number, content, metadata, status, completed_at)
    VALUES (?, ?, ?, '{}', 'completed', ?)
  `).run(slug, promptNumber, content, completedAt);
}

test('audit watcher attributes numbered files and headings only to audit:true rows', async () => {
  addPrompt('7205a', '[Orbit] Prompt #7205a — inspect watcher\ncomplexity: low\naudit: true');
  const prefixed = 'context/audits/audit-7205a-renamed.md';
  const headingOnly = 'context/audits/watcher-heading.md';
  writeFileSync(join(root, ...prefixed.split('/')), '# Audit #7205a — Renamed\n');
  writeFileSync(join(root, ...headingOnly.split('/')), '# Prompt #7205a — Heading identity\n');

  const byPrefix = resolveArtifactProvenance(slug, prefixed, {
    artifactContent: '# Audit #7205a — Renamed\n',
  });
  assert.equal(byPrefix?.matchedBy, 'filename-prefix');
  assert.equal(byPrefix?.promptNumber, '7205a');

  const byHeading = resolveArtifactProvenance(slug, headingOnly, {
    artifactContent: '# Prompt #7205a — Heading identity\n',
  });
  assert.equal(byHeading?.matchedBy, 'first-heading');

  const unrequestedPath = 'context/audits/audit-7206-unrequested.md';
  addPrompt('7206', `[Orbit] Prompt #7206 — fix watcher\n${unrequestedPath}`);
  assert.equal(resolveArtifactProvenance(slug, unrequestedPath, {
    artifactContent: '# Audit #7206 — Unrequested\n',
  }), null, 'a non-audit:true producing row must not register');
});

test('completion reads an audit from its integrated commit without committing', async () => {
  const relPath = 'context/audits/audit-7205a-integrated.md';
  const fullPath = join(root, ...relPath.split('/'));
  const content = '# Audit #7205a — Integrated artifact\n\n## Ready-to-Queue Fix Prompt\n\n```prompt\n[Orbit] Prompt #NEXT — Follow-up\ncomplexity: low\n```\n';
  writeFileSync(fullPath, content, 'utf8');
  git(root, ['init']);
  git(root, ['config', 'user.email', 'audit-test@example.invalid']);
  git(root, ['config', 'user.name', 'Orbit audit test']);
  git(root, ['add', '--', relPath]);
  const tree = git(root, ['write-tree']);
  const commit = git(root, ['commit-tree', tree, '-m', 'integrated audit fixture']);
  git(root, ['update-ref', 'HEAD', commit]);
  unlinkSync(fullPath);

  const before = git(root, ['rev-parse', 'HEAD']);
  const result = await handleAuditCompletion(
    slug,
    '[Orbit] Prompt #7205a — audit\ncomplexity: low\naudit: true',
    `Completed ${relPath}`,
    { path: root },
    { origin: 'commissioned', completionCommit: commit, log: () => {} },
  );
  assert.equal(result.inserted, true);
  assert.equal(result.apolloStatus, 'raw');
  assert.equal(git(root, ['rev-parse', 'HEAD']), before, 'registration must not commit in the project checkout');
  assert.match(db.prepare('SELECT extracted_fix_prompt FROM audits WHERE project_slug = ? AND audit_number = ?').get(slug, '7205a').extracted_fix_prompt, /Follow-up/);
});

test('unattributed detection is visible but excluded from actionable counts and rows', () => {
  const relPath = 'context/audits/undelivered-audit.md';
  const fullPath = join(root, ...relPath.split('/'));
  const actionableCountBefore = countNewAudits();
  writeFileSync(fullPath, '# Undelivered audit\n', 'utf8');
  const logs = [];
  const first = recordDetectedUnattributedAudit(slug, { path: root }, fullPath, {
    log: message => logs.push(message),
    reason: 'no audit:true producing row matched the exact path',
  });
  const second = recordDetectedUnattributedAudit(slug, { path: root }, fullPath, {
    log: message => logs.push(message),
    reason: 'no audit:true producing row matched the exact path',
  });
  assert.equal(first.inserted, true);
  assert.equal(second.inserted, false);
  assert.equal(logs.length, 1, 'the same detected artifact is logged once');
  const detected = listDetectedAudits({ limit: 20 }).rows.find(row => row.id === first.id);
  assert.match(detected.title, /detected, not attributed/);
  assert.match(detected.missing_reason, /audit:true/);
  assert.equal(listAudits('new', { limit: 200 }).some(row => row.id === first.id), false);
  assert.equal(countNewAudits(), actionableCountBefore);
});

test.after(() => {
  db.prepare('DELETE FROM audits WHERE project_slug = ?').run(slug);
  db.prepare('DELETE FROM prompts WHERE project = ?').run(slug);
  db.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});
