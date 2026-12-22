// 2026-11-27 23:57-00:07: orbit_register_completion for #8592 hit its 90 s MCP
// timeout twice. Two mechanisms in the Git executor produced it:
//   1. reap-process-tree (killing a Windows process-inspector helper) was keyed
//      to Orbit's own repository by cwd, so every reap queued behind Orbit-repo
//      Git work and then held that repository slot for its 5 s budget;
//   2. registration's ~20 sequential evidence Git calls ran in the default
//      lane, each paying the full 30 s+ backlog wait.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  currentGitLane,
  execGitInWorker,
  resetGitExecutorForTests,
  runGitInWorker,
  runGitTaskInWorker,
} from '../src/git-executor.js';
import {
  REGISTRATION_GIT_LANE,
  ensureCompletionRegistrationSchema,
  registerCompletionRecord,
  resetCompletionBackupGuardForTests,
} from '../src/completion-registration.js';
import { resetSharedPromptEvidenceCacheForTests } from '../src/prompt-number-repo-floor.js';

const projectRoot = process.cwd();

function git(repo, args) {
  const env = { ...process.env };
  for (const key of ['GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_PARAMETERS']) delete env[key];
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true, env }).trim();
}

function makeRoot(tag) {
  const root = join(projectRoot, `.tmp-git-queue-8603-${tag}-${process.pid}-${Date.now()}`);
  mkdirSync(root, { recursive: true });
  return root;
}

function createRepo(root) {
  const repo = join(root, 'orbitproj');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  const hooksDir = join(repo, '.git', 'no-hooks');
  mkdirSync(hooksDir, { recursive: true });
  git(repo, ['config', 'core.hooksPath', hooksDir]);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, ['add', '--', 'a.txt']);
  git(repo, ['commit', '-m', '[Orbit] Prompt #8603 — fixture']);
  return { repo, head: git(repo, ['rev-parse', 'HEAD']).toLowerCase() };
}

test('a process reap does not wait behind Git work in the cwd repository', async (t) => {
  const root = makeRoot('reap');
  const victim = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  t.after(async () => {
    try { victim.kill(); } catch {}
    await resetGitExecutorForTests();
    rmSync(root, { recursive: true, force: true });
  });
  const { repo } = createRepo(root);

  // A Git job in `repo` that occupies that repository slot for ~3 s.
  const slowStarted = Date.now();
  const slow = execGitInWorker(repo, ['-c', 'alias.orbitslow=!sleep 3', 'orbitslow'], { timeout: 20_000, label: 'test-slow' })
    .then(() => Date.now() - slowStarted, () => Date.now() - slowStarted);
  // Let the slow job dispatch first, exactly as an Orbit-repo job ahead of a reap.
  await new Promise(resolve => setTimeout(resolve, 300));

  // taskkill /T itself can take 5-12 s on a loaded Windows host (measured in
  // the incident window), so the assertion is on queue wait, not kill time. The
  // run budget starts at dispatch: a reap stuck behind the slow job times out
  // reporting ~2.7 s of queue wait; a reap that dispatched at once either
  // finishes early or times out reporting none.
  const reapStarted = Date.now();
  let reapMs = null;
  let queueWaitMs = null;
  try {
    await runGitTaskInWorker(repo, 'reap-process-tree', { pid: victim.pid, label: 'test-reap' }, {
      timeout: 2_000, label: 'test-reap', lane: 'recovery',
    });
    reapMs = Date.now() - reapStarted;
  } catch (error) {
    assert.equal(error?.code, 'ETIMEDOUT', `unexpected reap failure: ${error?.message}`);
    queueWaitMs = Number(error.diagnostics?.queueWaitMs);
    assert.equal(error.diagnostics?.repositoryQueueDepthAheadAtEnqueue, 0,
      'the reap shares no repository queue with the Git job in its cwd');
  }
  const slowMs = await slow;

  assert.ok(slowMs >= 2_500, `the slow job really held its repository (${slowMs} ms)`);
  if (reapMs != null) {
    assert.ok(reapMs < slowMs - 500,
      `the reap ran beside the repository's Git work, not after it (reap ${reapMs} ms, slow job ${slowMs} ms)`);
  } else {
    assert.ok(queueWaitMs < 1_000,
      `the reap dispatched without waiting for the repository (queue wait ${queueWaitMs} ms, slow job ${slowMs} ms)`);
  }
});

test('registration evidence Git calls take the interactive lane; the caller keeps its own', async (t) => {
  const root = makeRoot('lane');
  resetCompletionBackupGuardForTests();
  resetSharedPromptEvidenceCacheForTests();
  const db = new Database(join(root, 'queue.db'));
  t.after(async () => {
    try { db.close(); } catch {}
    await resetGitExecutorForTests();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, content TEXT NOT NULL DEFAULT '',
      prompt_number TEXT, status TEXT NOT NULL, reported_commit_hash TEXT, commit_verified_hash TEXT,
      report_summary TEXT, error TEXT, expected_outcome TEXT DEFAULT 'commit', completed_at TEXT,
      updated_at TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  ensureCompletionRegistrationSchema(db);
  const { repo, head } = createRepo(root);

  assert.equal(REGISTRATION_GIT_LANE, 'interactive');
  const lanes = [];
  const runGit = (args, cwd, options = {}) => {
    lanes.push(currentGitLane());
    return runGitInWorker(cwd, args, { encoding: 'utf8', timeout: options.timeout || 30_000 });
  };

  assert.equal(currentGitLane(), 'default');
  const result = await registerCompletionRecord({
    db, project: 'orbitproj', projectPath: repo, status: 'shipped', summary: 'lane fixture',
    promptLabel: '8603', commitHash: head, featureOverride: true, backupDir: join(root, 'backups'),
    logFn: () => {}, projectConfig: { path: repo, completion_log: 'COMPLETION_LOG.md' }, runGit,
  });
  assert.equal(result.action, 'inserted');
  assert.ok(lanes.length >= 2, `registration made its evidence Git calls through the runner (${lanes.length})`);
  assert.deepEqual([...new Set(lanes)], ['interactive'], `every evidence call was interactive: ${lanes.join(',')}`);
  assert.equal(currentGitLane(), 'default', 'the lane does not leak past the evidence phase');
});
