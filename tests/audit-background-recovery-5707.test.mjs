import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git as sanitizedGit } from './helpers/git.mjs';
const slug = `__audit_recovery_5707_${process.pid}__`;
const auditNumber = '5707';
const relativeAuditPath = 'context/audits/audit-5707-background-recovery.md';
const root = mkdtempSync(join(tmpdir(), 'orbit-audit-recovery-'));
const auditPath = join(root, relativeAuditPath);
const configDir = mkdtempSync(join(tmpdir(), 'orbit-audit-recovery-config-'));
process.env.ORBIT_CONFIG_DIR = configDir;

const {
  auditRecordOrigin,
  backfillAudits,
  detectAuditFilePath,
  handleAuditCompletion,
} = await import('../src/audit-auto-queue.js');
const { getDb, initQueue, listAudits } = await import('../src/queue.js');

function git(args) {
  return sanitizedGit(root, args);
}

function cleanup() {
  try { getDb().prepare('DELETE FROM prompts WHERE project = ?').run(slug); } catch {}
  try { getDb().prepare('DELETE FROM audit_import_baselines WHERE project_slug = ?').run(slug); } catch {}
  try { getDb().prepare('DELETE FROM audits WHERE project_slug = ?').run(slug); } catch {}
  rmSync(root, { recursive: true, force: true });
}

test('#5707 delayed handling and provenance backfill recover a commissioned audit without Gemini', async () => {
  await initQueue();
  cleanup();
  mkdirSync(join(root, 'context', 'audits'), { recursive: true });
  writeFileSync(auditPath, `# Audit #5707 — Background recovery

## Ready-to-Queue Fix Prompt

\`\`\`prompt
[Orbit] Prompt #NEXT — Follow-up
complexity: low
\`\`\`
`, 'utf8');
  writeFileSync(join(root, 'COMPLETION_LOG.md'), '## PROMPT #5706\n', 'utf8');
  git(['init']);
  git(['config', 'user.email', 'audit-test@example.invalid']);
  git(['config', 'user.name', 'Orbit audit test']);
  git(['add', '--', relativeAuditPath, 'COMPLETION_LOG.md']);
  const tree = git(['write-tree']);
  const commit = git(['commit-tree', tree, '-m', 'audit recovery fixture']);
  git(['update-ref', 'HEAD', commit]);

  const promptContent = '[Orbit] Prompt #5707 — AUDIT: background recovery\ncomplexity: low\naudit: true';
  const origin = auditRecordOrigin(promptContent);
  assert.equal(origin, 'commissioned');
  assert.equal(
    auditRecordOrigin('[Orbit] Prompt #5707 \u00e2\u20ac\u201d Audit: background recovery\ncomplexity: low\naudit: true'),
    'commissioned',
    'legacy mojibake separator must preserve commissioned provenance',
  );
  getDb().prepare(`
    INSERT INTO prompts (project, prompt_number, content, metadata, status, reported_commit_hash, completed_at)
    VALUES (?, ?, ?, ?, 'partial', ?, CURRENT_TIMESTAMP)
  `).run(slug, auditNumber, promptContent, '{}', commit);
  getDb().prepare(`
    INSERT OR IGNORE INTO audit_import_baselines (project_slug, registration_key)
    VALUES (?, '__project_baseline__')
  `).run(slug);

  const messages = [];
  let modelCalls = 0;
  const handled = await handleAuditCompletion(
    slug,
    promptContent,
    `Completed ${relativeAuditPath}`,
    { path: root, completion_log: 'COMPLETION_LOG.md' },
    {
      log: message => messages.push(message),
      origin,
      disposition: 'pending',
      completionCommit: commit,
      callSivants: async () => { modelCalls += 1; throw new Error('forced auth failure'); },
      commitAuditFileFn: async () => null,
    },
  );
  assert.equal(handled.inserted, true);
  assert.equal(handled.apolloStatus, 'raw');
  assert.equal(modelCalls, 0, 'audit_extraction makes no model call');
  let row = getDb().prepare('SELECT * FROM audits WHERE project_slug = ? AND audit_number = ?').get(slug, auditNumber);
  assert.equal(row.origin, 'commissioned');
  assert.equal(row.disposition, 'pending');
  assert.match(row.extracted_fix_prompt, /Follow-up/);

  getDb().prepare('DELETE FROM audits WHERE project_slug = ? AND audit_number = ?').run(slug, auditNumber);
  await backfillAudits({ projects: { [slug]: { path: root } } }, { log: message => messages.push(message) });
  row = getDb().prepare('SELECT * FROM audits WHERE project_slug = ? AND audit_number = ?').get(slug, auditNumber);
  assert.ok(row, 'backfill should recover the audit from its producing queue row');
  assert.equal(row.status, 'new');
  assert.equal(row.origin, 'commissioned');
  assert.equal(row.disposition, 'pending');
  assert.equal(row.completion_commit, commit);
});

test('#6769 bounded initial scan stays historical and idempotent across later boots', async () => {
  await initQueue();
  cleanup();
  const deferredNumber = '6769';
  const deferredRelativePath = 'context/audits/audit-6769-deferred-history.md';
  const deferredPath = join(root, deferredRelativePath);
  mkdirSync(join(root, 'context', 'audits'), { recursive: true });
  writeFileSync(deferredPath, '# Audit #6769 — Deferred historical audit\n', 'utf8');
  git(['init']);
  git(['config', 'user.email', 'audit-test@example.invalid']);
  git(['config', 'user.name', 'Orbit audit test']);
  git(['add', '--', deferredRelativePath]);
  const tree = git(['write-tree']);
  const commit = git(['commit-tree', tree, '-m', 'historical commissioned audit fixture']);
  git(['update-ref', 'HEAD', commit]);

  getDb().prepare(`
    INSERT INTO prompts (project, prompt_number, content, metadata, status, reported_commit_hash, completed_at)
    VALUES (?, ?, ?, '{}', 'completed', ?, CURRENT_TIMESTAMP)
  `).run(slug, deferredNumber, `[Orbit] Prompt #6769 — AUDIT: write ${deferredRelativePath}\ncomplexity: low\naudit: true`, commit);

  const messages = [];
  await backfillAudits(
    { projects: { [slug]: { path: root } } },
    { log: message => messages.push(message), historicalCompletionLimit: 0, fileEvidenceLimit: 0 },
  );
  assert.equal(
    getDb().prepare('SELECT COUNT(*) AS total FROM audits WHERE project_slug = ?').get(slug).total,
    0,
    'the first boot records baseline identity even when evidence processing is deferred',
  );

  await backfillAudits(
    { projects: { [slug]: { path: root } } },
    { log: message => messages.push(message), historicalCompletionLimit: 0, fileEvidenceLimit: 1 },
  );
  const row = getDb().prepare('SELECT * FROM audits WHERE project_slug = ? AND audit_number = ?')
    .get(slug, deferredNumber);
  assert.ok(row);
  assert.equal(row.status, 'dismissed');
  assert.equal(row.seen, 1);
  assert.equal(row.origin, 'commissioned');
  assert.match(messages.join('\n'), /"classification":"initial-import"/);
  assert.match(messages.join('\n'), /"badgeEligible":false/);

  await backfillAudits(
    { projects: { [slug]: { path: root } } },
    { log: message => messages.push(message), historicalCompletionLimit: 0, fileEvidenceLimit: 1 },
  );
  assert.equal(
    getDb().prepare('SELECT COUNT(*) AS total FROM audits WHERE project_slug = ? AND audit_number = ?')
      .get(slug, deferredNumber).total,
    1,
    'a repeated restart does not duplicate or re-notify the historical row',
  );
});

test('#5785 accepts probe artifacts from Windows output and commit evidence', async () => {
  await initQueue();
  cleanup();
  mkdirSync(join(root, 'context', 'audits'), { recursive: true });
  writeFileSync(auditPath, '# Audit #5707 — Probe evidence\n', 'utf8');
  git(['init']);
  git(['config', 'user.email', 'audit-test@example.invalid']);
  git(['config', 'user.name', 'Orbit audit test']);
  git(['add', '--', relativeAuditPath]);
  const tree = git(['write-tree']);
  const commit = git(['commit-tree', tree, '-m', 'probe evidence fixture']);
  git(['update-ref', 'HEAD', commit]);

  const probePrompt = '[Orbit] Prompt #5707 — BINDING PROBE: audit registration\ncomplexity: low\naudit: true';
  const windowsPath = 'context\\audits\\audit-5707-background-recovery.md';
  assert.equal(detectAuditFilePath(`Wrote ${windowsPath}`), relativeAuditPath);
  assert.equal(auditRecordOrigin(probePrompt, null, { changedFiles: [windowsPath] }), 'commissioned');

  const messages = [];
  const unresolved = await handleAuditCompletion(slug, probePrompt, 'Completed successfully', { path: root }, {
    log: message => messages.push(message),
    origin: 'commissioned',
  });
  assert.equal(unresolved.skipped, 'missing-audit-file-path');
  assert.match(messages.join('\n'), /could not resolve an audit file path/);

  const handled = await handleAuditCompletion(slug, probePrompt, 'Completed successfully', { path: root }, {
    log: message => messages.push(message),
    origin: 'commissioned',
    changedFiles: [windowsPath],
    completionCommit: commit,
    commitAuditFileFn: async () => null,
  });
  assert.equal(handled.auditNumber, auditNumber);

  getDb().prepare('DELETE FROM audits WHERE project_slug = ? AND audit_number = ?').run(slug, auditNumber);
  getDb().prepare(`
    INSERT INTO prompts (project, prompt_number, content, metadata, status, reported_commit_hash, completed_at)
    VALUES (?, ?, ?, '{}', 'completed', ?, CURRENT_TIMESTAMP)
  `).run(slug, auditNumber, probePrompt, commit);
  getDb().prepare(`
    INSERT OR IGNORE INTO audit_import_baselines (project_slug, registration_key)
    VALUES (?, '__project_baseline__')
  `).run(slug);
  await backfillAudits({ projects: { [slug]: { path: root } } }, { log: message => messages.push(message) });
  const row = getDb().prepare('SELECT * FROM audits WHERE project_slug = ? AND audit_number = ?').get(slug, auditNumber);
  assert.equal(row.origin, 'commissioned');
  assert.equal(row.completion_commit, commit);
});

test('#6601 backfill reclassifies an ordinary prompt audit and visibility follows showUnrequested', async () => {
  await initQueue();
  cleanup();
  const volunteeredNumber = '6592';
  const volunteeredRelativePath = 'context/audits/audit-6592-agent-notes.md';
  const volunteeredPath = join(root, volunteeredRelativePath);
  mkdirSync(join(root, 'context', 'audits'), { recursive: true });
  writeFileSync(volunteeredPath, '# Audit notes volunteered while fixing the queue\n', 'utf8');
  git(['init']);
  git(['config', 'user.email', 'audit-test@example.invalid']);
  git(['config', 'user.name', 'Orbit audit test']);
  git(['add', '--', volunteeredRelativePath]);
  const tree = git(['write-tree']);
  const commit = git(['commit-tree', tree, '-m', 'ordinary queue fix with agent notes']);
  git(['update-ref', 'HEAD', commit]);

  const ordinaryPrompt = '[Orbit] Prompt #6592 — Fix queue retry handling';
  getDb().prepare(`
    INSERT INTO prompts (
      project, prompt_number, content, metadata, status, expected_outcome,
      outcome_paths, reported_commit_hash, completed_at
    ) VALUES (?, ?, ?, '{}', 'completed', 'commit', '[]', ?, CURRENT_TIMESTAMP)
  `).run(slug, volunteeredNumber, ordinaryPrompt, commit);
  getDb().prepare(`
    INSERT INTO audits (
      project_slug, audit_number, title, file_path, source_prompt_number,
      origin, disposition, status
    ) VALUES (?, ?, ?, ?, ?, 'commissioned', 'pending', 'new')
  `).run(slug, volunteeredNumber, 'Agent notes', volunteeredPath, volunteeredNumber);
  getDb().prepare(`
    INSERT INTO audits (
      project_slug, audit_number, title, file_path, source_prompt_number,
      origin, disposition, status
    ) VALUES (?, '6601-control', 'Commissioned control', ?, '6601', 'commissioned', 'pending', 'new')
  `).run(slug, join(root, 'context/audits/audit-6601-control.md'));
  getDb().prepare(`
    INSERT OR IGNORE INTO audit_import_baselines (project_slug, registration_key)
    VALUES (?, '__project_baseline__')
  `).run(slug);

  const messages = [];
  await backfillAudits({ projects: { [slug]: { path: root } } }, { log: message => messages.push(message) });

  const row = getDb().prepare('SELECT origin FROM audits WHERE project_slug = ? AND audit_number = ?')
    .get(slug, volunteeredNumber);
  assert.equal(row.origin, 'agent-volunteered');
  assert.match(messages.join('\n'), /reclassified 1 unrequested audit/);
  const defaultRows = listAudits('new', { limit: 200 });
  const unrequestedRows = listAudits('new', { limit: 200, showUnrequested: true });
  assert.equal(defaultRows.some(item => item.project_slug === slug && item.audit_number === volunteeredNumber), false);
  assert.equal(defaultRows.some(item => item.project_slug === slug && item.audit_number === '6601-control'), true);
  assert.equal(unrequestedRows.some(item => item.project_slug === slug && item.audit_number === volunteeredNumber), true);
});

test.after(() => {
  cleanup();
  try { rmSync(configDir, { recursive: true, force: true }); } catch { /* best effort */ }
});
