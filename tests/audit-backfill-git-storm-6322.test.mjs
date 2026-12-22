import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git as sanitizedGit } from './helpers/git.mjs';

// queue.js resolves its database path at module import time. This stress suite
// used to import it before selecting a test directory, so an interrupted test
// could leave thousands of unmistakable fixture rows in the live queue.db.
const testOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-audit-storm-config-6322-'));
process.env.ORBIT_CONFIG_DIR = testOrbitDir;

const {
  AUDIT_HISTORY_BACKFILL_BOOT_LIMIT,
  AUDIT_FILE_EVIDENCE_BOOT_LIMIT,
  backfillAudits,
} = await import('../src/audit-auto-queue.js');
const { gitExecutorDiagnostics, resetGitExecutorForTests } = await import('../src/git-executor.js');
const {
  getCompletedAuditBackfillRows,
  getDb,
  initQueue,
  insertAudit,
} = await import('../src/queue.js');

const suffix = `${process.pid}-${Math.random().toString(16).slice(2)}`;
const upsertSlug = `__audit_upsert_6322_${suffix}__`;
const stormSlug = `__audit_storm_6322_${suffix}__`;
const fileStormSlug = `__audit_file_storm_6322_${suffix}__`;
const root = mkdtempSync(join(tmpdir(), 'orbit-audit-storm-6322-'));
const fileRoot = mkdtempSync(join(tmpdir(), 'orbit-audit-file-storm-6322-'));

function git(args) {
  return sanitizedGit(root, args);
}

function fileGit(args) {
  return sanitizedGit(fileRoot, args);
}

function cleanProject(slug) {
  try { getDb().prepare('DELETE FROM prompts WHERE project = ?').run(slug); } catch {}
  try { getDb().prepare('DELETE FROM audit_import_baselines WHERE project_slug = ?').run(slug); } catch {}
  try { getDb().prepare('DELETE FROM audits WHERE project_slug = ?').run(slug); } catch {}
}

test('#6322 path-identity audit writes survive the removed number uniqueness rule', async () => {
  await initQueue();
  cleanProject(upsertSlug);
  const firstPath = join(root, 'context', 'audits', 'audit-6322-first.md');
  const secondPath = join(root, 'context', 'audits', 'audit-6322-second.md');

  const first = insertAudit({
    projectSlug: upsertSlug,
    auditNumber: '6322',
    title: 'First path',
    filePath: firstPath,
    sourcePromptNumber: '6322',
    extractedFixPrompt: 'first',
    origin: 'commissioned',
    disposition: 'pending',
  });
  const replay = insertAudit({
    projectSlug: upsertSlug,
    auditNumber: '6322',
    title: 'First path replay',
    filePath: firstPath,
    sourcePromptNumber: '6322',
    extractedFixPrompt: 'updated',
    registrationKey: `${upsertSlug}|first`,
    origin: 'commissioned',
    disposition: 'pending',
  });
  const sameNumberDifferentPath = insertAudit({
    projectSlug: upsertSlug,
    auditNumber: '6322',
    title: 'Second path',
    filePath: secondPath,
    sourcePromptNumber: '6322',
    extractedFixPrompt: 'second',
    registrationKey: `${upsertSlug}|second`,
    origin: 'commissioned',
    disposition: 'pending',
  });

  assert.equal(first.inserted, true);
  assert.equal(replay.id, first.id, 'the same path must update its original row');
  assert.equal(replay.inserted, false);
  assert.notEqual(sameNumberDifferentPath.id, first.id, 'different paths may share one audit number');
  assert.equal(
    getDb().prepare('SELECT COUNT(*) AS count FROM audits WHERE project_slug = ?').get(upsertSlug).count,
    2,
  );
});

test('#6322 5,000 historical rows consume a bounded, durable Git budget', async () => {
  await initQueue();
  cleanProject(stormSlug);
  assert.equal(AUDIT_HISTORY_BACKFILL_BOOT_LIMIT, 8);

  writeFileSync(join(root, 'README.md'), 'audit storm fixture\n', 'utf8');
  git(['init']);
  git(['config', 'user.email', 'audit-storm@example.invalid']);
  git(['config', 'user.name', 'Orbit audit storm test']);
  git(['add', '--', 'README.md']);
  const tree = git(['write-tree']);
  const commits = [];
  let parent = null;
  for (let index = 0; index < 20; index += 1) {
    const args = ['commit-tree', tree];
    if (parent) args.push('-p', parent);
    args.push('-m', `audit storm ${index}`);
    parent = git(args);
    commits.push(parent);
  }
  git(['update-ref', 'HEAD', parent]);

  const insert = getDb().prepare(`
    INSERT INTO prompts (
      project, prompt_number, content, metadata, status, verdict,
      report_status, reported_commit_hash, completed_at
    ) VALUES (?, ?, ?, '{}', 'completed', 'shipped', '✅ Shipped', ?, CURRENT_TIMESTAMP)
  `);
  getDb().transaction(() => {
    for (let index = 0; index < 5_000; index += 1) {
      insert.run(
        stormSlug,
        `6322-storm-${index}`,
        `[Orbit] Prompt #6322-storm-${index} — ordinary completion`,
        commits[index % commits.length],
      );
    }
  })();

  const messages = [];
  const runPage = async () => {
    const before = gitExecutorDiagnostics().spawnCount;
    await backfillAudits(
      { projects: { [stormSlug]: { path: root } } },
      { historicalCompletionLimit: AUDIT_HISTORY_BACKFILL_BOOT_LIMIT, log: message => messages.push(message) },
    );
    return gitExecutorDiagnostics().spawnCount - before;
  };

  assert.equal(await runPage(), 16, 'eight unique commits require exactly two Git reads each');
  assert.equal(getCompletedAuditBackfillRows(stormSlug).length, 3_000);
  assert.equal(await runPage(), 16);
  assert.equal(getCompletedAuditBackfillRows(stormSlug).length, 1_000);
  assert.equal(await runPage(), 8);
  assert.equal(getCompletedAuditBackfillRows(stormSlug).length, 0, 'durable checkpoints must drain the history exactly once');
  assert.match(messages.join('\n'), /historical_commits=8/);
  assert.doesNotMatch(messages.join('\n'), /ON CONFLICT clause does not match/);
});

test('#6322 new audit files advance eight evidence commits per boot', async () => {
  await initQueue();
  cleanProject(fileStormSlug);
  assert.equal(AUDIT_FILE_EVIDENCE_BOOT_LIMIT, 8);

  const auditsDir = join(fileRoot, 'context', 'audits');
  mkdirSync(auditsDir, { recursive: true });
  fileGit(['init']);
  fileGit(['config', 'user.email', 'audit-file-storm@example.invalid']);
  fileGit(['config', 'user.name', 'Orbit audit file storm test']);

  const insert = getDb().prepare(`
    INSERT INTO prompts (
      project, prompt_number, content, metadata, status, verdict,
      report_status, reported_commit_hash, completed_at
    ) VALUES (?, ?, ?, '{}', 'completed', 'shipped', '✅ Shipped', ?, CURRENT_TIMESTAMP)
  `);
  for (let index = 0; index < 20; index += 1) {
    const number = String(7000 + index);
    const relativePath = `context/audits/audit-${number}-storm.md`;
    writeFileSync(
      join(fileRoot, relativePath),
      `# Audit #${number} — File storm ${index}\n`,
      'utf8',
    );
    fileGit(['add', '--', relativePath]);
    fileGit(['commit', '-m', `audit: file storm ${index}`]);
    insert.run(
      fileStormSlug,
      number,
      `[Orbit] Prompt #${number} — AUDIT: file storm ${index}`,
      fileGit(['rev-parse', 'HEAD']),
    );
  }

  const runPage = async () => {
    const before = gitExecutorDiagnostics().spawnCount;
    await backfillAudits(
      { projects: { [fileStormSlug]: { path: fileRoot } } },
      { historicalCompletionLimit: 0, fileEvidenceLimit: AUDIT_FILE_EVIDENCE_BOOT_LIMIT },
    );
    return gitExecutorDiagnostics().spawnCount - before;
  };
  const countRows = () => getDb().prepare('SELECT COUNT(*) AS count FROM audits WHERE project_slug = ?').get(fileStormSlug).count;

  assert.equal(await runPage(), 17, 'one bulk walk plus two evidence reads for eight commits');
  assert.equal(countRows(), 8);
  assert.equal(await runPage(), 17);
  assert.equal(countRows(), 16);
  assert.equal(await runPage(), 9);
  assert.equal(countRows(), 20);
  assert.equal(await runPage(), 1, 'a fully checkpointed file set needs only its one bulk walk');
  assert.equal(countRows(), 20);
});

test.after(async () => {
  cleanProject(upsertSlug);
  cleanProject(stormSlug);
  cleanProject(fileStormSlug);
  await resetGitExecutorForTests();
  rmSync(root, { recursive: true, force: true });
  rmSync(fileRoot, { recursive: true, force: true });
  rmSync(testOrbitDir, { recursive: true, force: true });
});
