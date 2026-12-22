// A fix that lands only as a pull request has no prompt-tagged commit, so the
// ledger refused it ("Commit subject tag mismatch ... tags #93"). pr_number lets
// the PR merge commit stand as the evidence, and the queue layer assigns the next
// prompt number when none is given.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ensureCompletionRegistrationSchema,
  isPullRequestMergeSubject,
  pullRequestNumberFromSubject,
  registerCompletionRecord,
  resetCompletionBackupGuardForTests,
  verifyPullRequestCommit,
} from '../src/completion-registration.js';
import { resetSharedPromptEvidenceCacheForTests } from '../src/prompt-number-repo-floor.js';

const projectRoot = process.cwd();

function git(repo, args) {
  const env = { ...process.env };
  for (const key of ['GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_PARAMETERS']) delete env[key];
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true, env }).trim();
}

function createRepo(root) {
  const repo = join(root, 'orbitproj');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  const hooksDir = join(repo, '.git', 'no-hooks');
  mkdirSync(hooksDir, { recursive: true });
  git(repo, ['config', 'core.hooksPath', hooksDir]);
  return repo;
}

function commit(repo, subject) {
  const file = `f-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`;
  writeFileSync(join(repo, file), `${subject}\n`, 'utf8');
  git(repo, ['add', '--', file]);
  git(repo, ['commit', '-m', subject]);
  return git(repo, ['rev-parse', 'HEAD']).toLowerCase();
}

function createDb(path) {
  const db = new Database(path);
  db.pragma('journal_mode = DELETE');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, content TEXT NOT NULL DEFAULT '',
      prompt_number TEXT, status TEXT NOT NULL, reported_commit_hash TEXT, commit_verified_hash TEXT,
      report_summary TEXT, error TEXT, expected_outcome TEXT DEFAULT 'commit', completed_at TEXT,
      updated_at TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  ensureCompletionRegistrationSchema(db);
  return db;
}

async function withRepo(fn) {
  const root = join(projectRoot, `.tmp-completion-pr-only-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(root, { recursive: true });
  resetCompletionBackupGuardForTests();
  resetSharedPromptEvidenceCacheForTests();
  let db = null;
  try {
    const repo = createRepo(root);
    db = createDb(join(root, 'queue.db'));
    await fn({ repo, db, backupDir: join(root, 'backups') });
  } finally {
    try { db?.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
}

const base = (repo, db, backupDir) => ({
  db, project: 'orbitproj', projectPath: repo, status: 'shipped', summary: 'PR-only fix',
  featureOverride: true, backupDir, logFn: () => {}, projectConfig: { path: repo, completion_log: 'COMPLETION_LOG.md' },
});

test('PR numbers are read from GitHub merge and squash subjects only', () => {
  assert.equal(pullRequestNumberFromSubject('Merge pull request #93 from owner/branch'), 93);
  assert.equal(pullRequestNumberFromSubject('Import wizard cache (#93)'), 93);
  assert.equal(pullRequestNumberFromSubject('[Orbit] Prompt #8567 — relay fix'), null);
  assert.equal(isPullRequestMergeSubject('Merge pull request #93 from owner/branch'), true);
  assert.equal(isPullRequestMergeSubject('Prompt #93 — something'), false);
});

test('a PR merge commit registers under a prompt label it does not carry', async () => {
  await withRepo(async ({ repo, db, backupDir }) => {
    commit(repo, 'Import wizard: cache peer git state');
    const merge = commit(repo, 'Merge pull request #93 from owner/claude/import-gitinfo-fast');
    const result = await registerCompletionRecord({
      ...base(repo, db, backupDir), promptLabel: '8568', commitHash: merge, prNumber: 93, notes: 'Verified locally.',
    });
    assert.equal(result.action, 'inserted');
    assert.equal(result.registration.prompt_label, '8568');
    assert.equal(result.registration.commit_hash, merge);
    assert.equal(result.registration.notes, 'PR #93 — Verified locally.');

    const again = await registerCompletionRecord({
      ...base(repo, db, backupDir), promptLabel: '8568', commitHash: merge, prNumber: 93, notes: 'Verified locally.',
    });
    assert.equal(again.action, 'noop', 'identical retry stays idempotent');
  });
});

test('pr_number is refused when the commit is not that PR\'s merge', async () => {
  await withRepo(async ({ repo, db, backupDir }) => {
    const other = commit(repo, 'Merge pull request #92 from owner/other');
    await assert.rejects(
      registerCompletionRecord({ ...base(repo, db, backupDir), promptLabel: '8568', commitHash: other, prNumber: 93 }),
      /is not the merge of PR #93: .* names PR #92/,
    );
    const plain = commit(repo, 'Some unrelated change');
    await assert.rejects(
      verifyPullRequestCommit(repo, plain, 93),
      /names no pull request/,
    );
    await assert.rejects(verifyPullRequestCommit(repo, null, 93), /needs commit_hash/);
  });
});

test('without pr_number the prompt-tag rule still applies, and the error points at pr_number', async () => {
  await withRepo(async ({ repo, db, backupDir }) => {
    const merge = commit(repo, 'Merge pull request #93 from owner/branch');
    await assert.rejects(
      registerCompletionRecord({ ...base(repo, db, backupDir), promptLabel: '8568', commitHash: merge }),
      /Commit subject tag mismatch.*pass pr_number/,
    );
    await assert.rejects(
      registerCompletionRecord({ ...base(repo, db, backupDir), commitHash: merge }),
      /prompt_label is required.*pr_number/,
    );
  });
});

test('queue layer assigns the next number only after the PR check passes', async () => {
  const { __assignPromptLabelForPullRequestForTests: assign } = await import('../src/queue.js');
  const calls = [];
  const verify = async (...args) => { calls.push(['verify', ...args]); };
  const allocate = async project => { calls.push(['allocate', project]); return { canonicalNumber: 8568 }; };

  assert.equal(await assign({ project: 'Orbit', promptLabel: '777', prNumber: 93 }, null, { verify, allocate }), null,
    'an explicit label is kept');
  assert.equal(await assign({ project: 'Orbit', promptLabel: '' }, null, { verify, allocate }), null,
    'no PR: the store keeps its own rules');
  assert.equal(calls.length, 0);

  const label = await assign({ project: 'Orbit', projectPath: '/repo', commitHash: 'abc1234', prNumber: 93 }, null,
    { verify, allocate });
  assert.equal(label, '8568');
  assert.deepEqual(calls.map(c => c[0]), ['verify', 'allocate']);
  assert.equal(calls[1][1], 'orbit');

  calls.length = 0;
  const failing = async () => { throw new Error('Commit abc is not the merge of PR #93'); };
  await assert.rejects(assign({ project: 'orbit', commitHash: 'abc1234', prNumber: 93 }, null, { verify: failing, allocate }),
    /not the merge of PR #93/);
  assert.equal(calls.length, 0, 'a failed check never consumes a number');

  await assert.rejects(assign({ project: 'orbit', commitHash: 'abc1234', prNumber: 93, apply: false }, null, { verify, allocate }),
    /dry run cannot assign/);
});

test('both tool definitions accept pr_number and no longer require prompt_label', async () => {
  const { readFileSync } = await import('node:fs');
  for (const file of ['src/mcp-server.js', 'src/tools.js']) {
    const src = readFileSync(join(projectRoot, file), 'utf8');
    const start = src.indexOf("name: 'orbit_register_completion'");
    const block = src.slice(start, start + 3000);
    assert.match(block, /pr_number: \{ type: 'number'/, file);
    assert.match(block, /required: \['project', 'status', 'summary'\]/, file);
    assert.match(src, /prNumber: args\.pr_number \?\? null/, file);
  }
});
