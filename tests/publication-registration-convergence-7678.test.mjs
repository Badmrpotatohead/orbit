import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import { git as sanitizedGit } from './helpers/git.mjs';

const testDir = join(tmpdir(), `orbit-7678-${randomUUID()}`);
const origin = join(testDir, 'origin.git');
const checkout = join(testDir, 'checkout');
const noHooks = join(testDir, 'no-hooks');
mkdirSync(checkout, { recursive: true });
mkdirSync(noHooks, { recursive: true });

function git(cwd, args) {
  return sanitizedGit(cwd, ['-c', `core.hooksPath=${noHooks}`, ...args], { MEMTRACE_PRECOMMIT: 'off' });
}

git(testDir, ['init', '--bare', '-b', 'master', origin]);
git(checkout, ['init', '-b', 'master']);
git(checkout, ['config', 'user.name', 'Orbit Test']);
git(checkout, ['config', 'user.email', 'orbit@example.test']);
git(checkout, ['config', 'core.hooksPath', noHooks]);
git(checkout, ['remote', 'add', 'origin', origin]);

function commitPrompt(number, summary) {
  const path = join(checkout, `prompt-${number}.txt`);
  writeFileSync(path, `${summary}\n`, 'utf8');
  git(checkout, ['add', '--', path]);
  git(checkout, ['commit', '-m', `[Orbit] Prompt #${number} — ${summary}`]);
  return git(checkout, ['rev-parse', 'HEAD']).toLowerCase();
}

const published7678 = commitPrompt('7678', 'registration fixture');
const published7679 = commitPrompt('7679', 'reconciliation fixture');
git(checkout, ['push', '-u', 'origin', 'master']);
let published7681 = null;
let runBranchOnly7680 = null;

writeFileSync(join(testDir, 'config.json'), JSON.stringify({
  projectsRoot: testDir,
  projects: {
    fixture: {
      path: checkout,
      completion_log: 'COMPLETION_LOG.md',
      gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
    },
  },
}));
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
const projectConfig = { path: checkout, completion_log: 'COMPLETION_LOG.md', gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } };

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
});

function insertRow(number, {
  status = 'evidence_incomplete',
  verdict = 'evidence_incomplete',
  verdictSource = 'evidence_timeout',
  commit = null,
} = {}) {
  const info = db.prepare(`
    INSERT INTO prompts
      (project, content, status, prompt_number, authoritative_prompt_number, expected_outcome,
       verdict, verdict_source, verdict_source_canonical, report_status, terminal_reason,
       commit_verified_hash, reported_commit_hash, metadata, started_at, created_at, updated_at)
    VALUES
      ('fixture', ?, ?, ?, ?, 'commit', ?, ?, ?, ?, ?, ?, ?, '{}', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  `).run(
    `[Orbit] Prompt #${number} — fixture`, status, number, number, verdict, verdictSource, verdictSource,
    verdict === 'evidence_incomplete' ? 'Evidence Incomplete' : verdict,
    JSON.stringify({ state: String(verdict || status).toUpperCase(), evidence: { source: verdictSource } }),
    commit, commit,
  );
  return Number(info.lastInsertRowid);
}

test('published registration repairs the #7673 split state and /queue/all agrees', async () => {
  const rowId = insertRow('7678');
  const result = await queue.registerCompletionRecord({
    project: 'fixture',
    projectPath: checkout,
    promptLabel: '7678',
    status: 'shipped',
    summary: 'registration fixture',
    commitHash: published7678,
    queueRowId: rowId,
    featureOverride: true,
    backupDir: join(testDir, 'backups'),
    projectConfig,
    readSharedPromptEvidence: async () => [],
  });

  assert.equal(result.registration.resolved_state, 'SHIPPED');
  assert.equal(result.queueSettlement.changed, true);
  assert.equal(queue.getById(rowId).status, 'completed');
  const fromQueueAll = queue.getAll('fixture').find(row => Number(row.id) === rowId);
  assert.equal(fromQueueAll.status, 'completed');
  assert.equal(fromQueueAll.verdict, 'shipped');
  assert.match(fromQueueAll.terminal_reason, new RegExp(published7678.slice(0, 8)));
});

test('history reconciliation uses the same writer to settle a published row', async () => {
  const rowId = insertRow('7679', { commit: published7679 });
  const result = await queue.reconcileCompletionHistory({
    project: 'fixture',
    projectPath: checkout,
    apply: true,
    allHistory: true,
    featureOverride: true,
    backupDir: join(testDir, 'backups'),
    projectConfig,
  });
  const settlement = result.queueSettlements.find(item => Number(item?.row?.id) === rowId);
  assert.equal(settlement?.changed, true);
  assert.equal(queue.getById(rowId).verdict, 'shipped');
  assert.equal(queue.getAll('fixture').find(row => Number(row.id) === rowId).status, 'completed');
});

test('published evidence settles finalizing, while run-branch-only and manual terminals stay non-shipped', async () => {
  published7681 = commitPrompt('7681', 'finalizing fixture');
  git(checkout, ['push', 'origin', 'master']);
  runBranchOnly7680 = commitPrompt('7680', 'run branch only fixture');
  const finalizingId = insertRow('7681', { status: 'finalizing', verdict: null, verdictSource: null });
  const finalizingRegistration = await queue.registerCompletionRecord({
    project: 'fixture',
    projectPath: checkout,
    promptLabel: '7681', status: 'shipped', summary: 'finalizing fixture', commitHash: published7681,
    queueRowId: finalizingId, featureOverride: true, backupDir: join(testDir, 'backups'), projectConfig,
    readSharedPromptEvidence: async () => [],
  });
  const finalizing = finalizingRegistration.queueSettlement;
  assert.equal(finalizing.changed, true);
  assert.equal(queue.getById(finalizingId).verdict, 'shipped');

  const localOnlyId = insertRow('7680', { commit: runBranchOnly7680 });
  await assert.rejects(() => queue.registerCompletionRecord({
    project: 'fixture', projectPath: checkout, promptLabel: '7680', status: 'shipped',
    summary: 'run branch only fixture', commitHash: runBranchOnly7680, queueRowId: localOnlyId,
    featureOverride: true, backupDir: join(testDir, 'backups'), projectConfig,
    readSharedPromptEvidence: async () => [],
  }), /not SHIPPED/);
  assert.equal(queue.getById(localOnlyId).verdict, 'evidence_incomplete');

  for (const [number, status, verdict] of [['7690', 'evidence_incomplete', 'failed'], ['7691', 'cancelled', 'cancelled'], ['7692', 'superseded', 'superseded']]) {
    const id = insertRow(number, { status, verdict, verdictSource: 'manual' });
    const result = queue.settleVerifiedPublishedCompletion({
      queueRowId: id, project: 'fixture', promptLabel: number, commitHash: published7678,
      status: 'shipped', resolvedState: 'SHIPPED', publishEvidence: { state: 'SHIPPED', upstream: { ref: 'origin/master' } },
    });
    assert.equal(result.changed, false);
    assert.equal(queue.getById(id).verdict, verdict);
    assert.equal(queue.getById(id).verdict_source, 'manual');
  }
});

test('run-branch-only recovery exposes the real integration endpoint as the primary action', () => {
  const source = readFileSync(join(process.cwd(), 'src', 'modules', 'pipeline.js'), 'utf8');
  assert.match(source, /rpPipelineIntegratePendingWork\(\$\{item\.queueRowId\}/);
  assert.match(source, /Integrate &amp; Publish/);
  assert.match(source, /\/api\/queue\/\$\{encodeURIComponent\(queueRowId\)\}\/integrate/);
  assert.match(source, /Exceptional manual override after independently confirming publication/);
});
