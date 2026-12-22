import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { createBenchmarkWorktree } from '../src/queue.js';
import { sweepBenchmarkWorktrees } from '../src/benchmark-runner.js';
import { ensureBenchmarkRunsTable } from '../src/benchmark-run-store.js';

const Database = createRequire(import.meta.url)('better-sqlite3');

function fixture() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE benchmark_jobs (
    id INTEGER PRIMARY KEY, project TEXT, status TEXT, completed_at TEXT,
    benchmark_type TEXT, config TEXT
  )`);
  ensureBenchmarkRunsTable(db);
  return db;
}

function insertTerminalRun(db, {
  id = 1,
  type = 'code',
  responseFormat = 'diff',
  completedAt = '2026-09-01 00:00:00',
  path = 'D:/fixture/.worktrees/benchmark-1-0-task-1-0',
} = {}) {
  db.prepare(`INSERT INTO benchmark_jobs (id, project, status, completed_at, benchmark_type, config)
    VALUES (?, 'fixture', 'completed', ?, ?, ?)`)
    .run(id, completedAt, type, JSON.stringify({ type, responseFormat }));
  db.prepare(`INSERT INTO benchmark_runs (job_id, config_label, sample_index, status, worktree_path, response_format)
    VALUES (?, 'fixture', 0, 'done', ?, ?)`)
    .run(id, path, responseFormat);
  return path;
}

function sweepOptions(db, extra = {}) {
  const cleanupCalls = [];
  const options = {
    db,
    now: Date.parse('2026-10-07T00:00:00Z'),
    resolveProject: () => ({ project: { path: 'D:/fixture' } }),
    scanReparsePoints: () => ({ ok: true, points: [] }),
    runGit: async () => ({ ok: true, stdout: '' }),
    cleanupWorktree: async (...args) => { cleanupCalls.push(args); return { ok: true }; },
    ...extra,
  };
  return { options, cleanupCalls };
}

test('terminal raw/prose benchmark worktrees are swept immediately without a grace delay', async () => {
  const db = fixture();
  const path = insertTerminalRun(db, { type: 'prose', responseFormat: 'raw', completedAt: '2026-10-06 23:59:59' });
  const { options, cleanupCalls } = sweepOptions(db);
  const result = await sweepBenchmarkWorktrees(options);
  assert.deepEqual(result.removed, [{ runId: 1, worktreePath: path }]);
  assert.equal(cleanupCalls.length, 1);
  db.close();
});

test('benchmark sweep preserves uncommitted edits and refuses every reparse-containing tree', async () => {
  const dirtyDb = fixture();
  const dirtyPath = insertTerminalRun(dirtyDb, { type: 'code', completedAt: '2026-09-01 00:00:00' });
  const dirty = sweepOptions(dirtyDb, { runGit: async () => ({ ok: true, stdout: ' M package.json\n' }) });
  const dirtyResult = await sweepBenchmarkWorktrees(dirty.options);
  assert.deepEqual(dirtyResult.retained.map(row => row.reason), ['uncommitted-edits']);
  assert.equal(dirty.cleanupCalls.length, 0);
  assert.equal(dirtyResult.retained[0].worktreePath, dirtyPath);
  dirtyDb.close();

  const linkDb = fixture();
  insertTerminalRun(linkDb, { type: 'code', completedAt: '2026-09-01 00:00:00' });
  let gitCalls = 0;
  const linked = sweepOptions(linkDb, {
    scanReparsePoints: () => ({ ok: true, points: [{ path: 'D:/fixture/.worktrees/benchmark-1-0-task-1-0/node_modules', depth: 1 }] }),
    runGit: async () => { gitCalls++; return { ok: true, stdout: '' }; },
  });
  const linkedResult = await sweepBenchmarkWorktrees(linked.options);
  assert.deepEqual(linkedResult.retained.map(row => row.reason), ['reparse-point-refusal']);
  assert.equal(linked.cleanupCalls.length, 0);
  assert.equal(gitCalls, 0, 'the sweep does not even inspect a reparse-containing checkout with Git');
  linkDb.close();
});

test('code benchmark worktrees retain their seven-day grace period', async () => {
  const db = fixture();
  insertTerminalRun(db, { completedAt: '2026-10-06 23:59:59' });
  const { options, cleanupCalls } = sweepOptions(db);
  const result = await sweepBenchmarkWorktrees(options);
  assert.deepEqual(result.skipped.map(row => row.reason), ['within-seven-day-grace']);
  assert.equal(cleanupCalls.length, 0);
  db.close();
});

test('a failed benchmark cleanup is retained for the next daily sweep', async () => {
  const db = fixture();
  insertTerminalRun(db, { completedAt: '2026-09-01 00:00:00' });
  const { options } = sweepOptions(db, { cleanupWorktree: async () => ({ ok: false, error: 'locked by scanner' }) });
  const result = await sweepBenchmarkWorktrees(options);
  assert.deepEqual(result.retained.map(row => row.reason), ['cleanup-failed-retryable']);
  assert.equal(result.retained[0].error, 'locked by scanner');
  db.close();
});

test('benchmark worktree creation refuses a project drive below the 20 GiB floor', async () => {
  let gitCalled = false;
  const result = await createBenchmarkWorktree('D:/fixture', 'guard-test', {
    getFreeSpaceBytes: () => 19 * 1024 ** 3,
    runGit: async () => { gitCalled = true; return { ok: true }; },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /at least 20 GiB must remain free/);
  assert.equal(gitCalled, false);
});
