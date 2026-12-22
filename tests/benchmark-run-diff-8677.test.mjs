// #8677 — each agentic run keeps its own code change after its worktree is
// deleted, and review reads that stored diff. Review never diffs a folder that
// is not the run's own registered worktree: job 133's run 1017 had a leftover
// folder that was no longer a worktree, Git walked up to the user's real
// HereForIt checkout, and its unrelated uncommitted changes were graded.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { git as sanitizedGit } from './helpers/git.mjs';

import { archiveBenchmarkRunDiff, getBenchmarkRunDiff } from '../src/benchmark-response-store.js';
import { defaultGetRunDiff, verifyRunOwnWorktree } from '../src/benchmark-review.js';
import { createBenchmarkJobV2, getBenchmarkJob } from '../src/benchmark-store.js';
import { listJobRuns } from '../src/benchmark-run-store.js';
import { launchBenchmarkJob } from '../src/benchmark-runner.js';
import { defaultRunGitAsync } from '../src/worktree-run-isolation.js';

const Database = createRequire(import.meta.url)('better-sqlite3');
const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(scratch, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function jobDb(t) {
  const root = mkdtempSync(join(scratch, 'diff-8677-'));
  const db = new Database(join(root, 'fixture.sqlite'));
  db.exec(`CREATE TABLE benchmark_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT,
    job_type TEXT, status TEXT, model TEXT, dataset TEXT, worktree_path TEXT, results TEXT,
    prompt_id INTEGER, error TEXT, created_at TEXT, started_at TEXT, completed_at TEXT)`);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  return { db, root };
}

function makeRepo(t) {
  const dir = tempDir(t, 'diff-8677-repo-');
  const git = (...args) => sanitizedGit(dir, args);
  git('init');
  git('config', 'user.email', 'diff@test.local');
  git('config', 'user.name', 'Diff Test');
  writeFileSync(join(dir, 'hello.txt'), 'line one\n', 'utf8');
  git('add', '.');
  git('commit', '-m', 'seed');
  t.after(() => {
    try {
      for (const line of String(sanitizedGit(dir, ['worktree', 'list', '--porcelain']) || '').split('\n')) {
        const m = line.match(/^worktree (.+)$/);
        if (m && m[1].includes('.worktrees')) sanitizedGit(dir, ['worktree', 'remove', m[1].trim(), '--force']);
      }
    } catch { /* best effort */ }
  });
  return dir;
}

test('#8677 a stored diff round-trips with its base commit and size cap', t => {
  const { db } = jobDb(t);
  db.exec('CREATE TABLE benchmark_runs (id INTEGER PRIMARY KEY)');
  db.prepare('INSERT INTO benchmark_runs (id) VALUES (1)').run();
  const record = archiveBenchmarkRunDiff(db, 1, 'diff --git a/x b/x\n+é'.repeat(10), { baseCommit: 'abc123', maxBytes: 40, capturedBytes: 9_000, capturedTruncated: true });
  assert.equal(record.truncated, true);
  assert.equal(record.byteLength, 9_000);
  const stored = getBenchmarkRunDiff(db, 1);
  assert.equal(stored.baseCommit, 'abc123');
  assert.ok(Buffer.byteLength(stored.content, 'utf8') <= 40);
  assert.ok(!stored.content.includes('\uFFFD'), 'cut on a UTF-8 boundary');
  assert.equal(getBenchmarkRunDiff(db, 2), null);
});

test('#8677 review reads the stored diff first, then the saved run record, and never a worktree it cannot prove', async t => {
  const { db } = jobDb(t);
  db.exec('CREATE TABLE benchmark_runs (id INTEGER PRIMARY KEY)');
  db.prepare('INSERT INTO benchmark_runs (id) VALUES (7), (8), (9)').run();
  archiveBenchmarkRunDiff(db, 7, '+stored change', { baseCommit: 'b' });
  const noGit = async () => assert.fail('stored evidence must not touch Git');
  assert.equal(await defaultGetRunDiff({ id: 7, jobId: 3, worktreePath: 'C:\\x\\.worktrees\\benchmark-3-a' }, { db, runGit: noGit }), '+stored change');
  // Jobs before #8677 kept the diff only in the job's saved run records.
  const job = { runs: [{ benchmarkRunId: 8, diff: '+saved record change', baseCommit: 'b' },
    { benchmarkRunId: 9, diff: '', diffCaptureError: 'git diff timed out' }] };
  assert.equal(await defaultGetRunDiff({ id: 8, jobId: 3 }, { db, job, runGit: noGit }), '+saved record change');
  // A failed capture is no evidence, and a missing worktree is never diffed.
  assert.equal(await defaultGetRunDiff({ id: 9, jobId: 3, worktreePath: null }, { db, job, runGit: noGit }), '');
});

test('#8677 the live fallback refuses another job\'s folder and a folder Git resolves to a parent repository', async t => {
  const exists = () => true;
  const other = await verifyRunOwnWorktree({ jobId: 5, worktreePath: 'C:\\repo\\.worktrees\\benchmark-6-agentic-0-t-0' },
    { exists, runGit: async () => assert.fail('name check comes first') });
  assert.equal(other.ok, false);
  const parent = await verifyRunOwnWorktree({ jobId: 5, worktreePath: 'C:\\repo\\.worktrees\\benchmark-5-agentic-0-t-0' },
    { exists, runGit: async () => ({ ok: true, stdout: 'C:/repo' }) });
  assert.equal(parent.ok, false);
  assert.match(parent.reason, /not the run's worktree/);
  const own = await verifyRunOwnWorktree({ jobId: 5, worktreePath: 'C:\\repo\\.worktrees\\benchmark-5-agentic-0-t-0\\' },
    { exists, runGit: async () => ({ ok: true, stdout: 'C:/repo/.worktrees/benchmark-5-agentic-0-t-0' }) });
  assert.equal(own.ok, true);
});

test('#8677 a leftover benchmark folder inside a real repository is not diffed (run 1017)', async t => {
  const repo = makeRepo(t);
  writeFileSync(join(repo, 'hello.txt'), 'the user\'s own uncommitted edit\n', 'utf8');
  const leftover = join(repo, '.worktrees', 'benchmark-5-agentic-0-task-1-0');
  mkdirSync(leftover, { recursive: true });
  const run = { id: 1, jobId: 5, worktreePath: leftover };
  const verdict = await verifyRunOwnWorktree(run, { runGit: defaultRunGitAsync });
  assert.equal(verdict.ok, false);
  assert.equal(await defaultGetRunDiff(run, { runGit: defaultRunGitAsync }), '');
});

test('#8677 a finished agentic run stores its diff per run, and review reads it after the worktree is gone', async t => {
  const repo = makeRepo(t);
  const { db } = jobDb(t);
  const agentEnv = process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {};
  const code = "require('fs').appendFileSync('hello.txt','agent line\\n');require('fs').writeFileSync('new.txt','brand new\\n')";
  const { id } = createBenchmarkJobV2(db, { __internalAgenticTestPath: true, project: 'fixture', mode: 'agentic', prompt: 'Edit hello.txt',
    goals: ['edit', 'add', 'finish'], runs_per_model: 1,
    configs: [{ agent: 'stub', model: 'stub', tier: 'none', command: process.execPath, agentArgs: ['-e', code], agentEnv }] });
  const result = await launchBenchmarkJob({ db, jobId: id, projectRoot: repo, executorDeps: { __internalAgenticTestPath: true } });
  assert.equal(result.ok, true, result.error);
  const [run] = listJobRuns(db, id);
  const stored = getBenchmarkRunDiff(db, run.id);
  assert.ok(stored, 'the run has a stored diff');
  assert.match(stored.content, /agent line/);
  assert.match(stored.content, /brand new/, 'untracked files are part of the diff');
  assert.match(stored.baseCommit, /^[0-9a-f]{40}$/);
  const job = getBenchmarkJob(db, id);
  assert.match(await defaultGetRunDiff(run, { db, job, runGit: async () => assert.fail('no worktree read') }), /agent line/);
});
