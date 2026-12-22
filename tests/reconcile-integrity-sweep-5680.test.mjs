import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';

import {
  buildIncrementalSweepPlan,
  createAdaptiveReconcileSweepController,
  loadReconcileSweepProgress,
  loadReconcileSweepWatermark,
  saveReconcileSweepProgress,
  saveReconcileSweepWatermark,
} from '../src/reconcile-integrity-sweep.js';

function createDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      created_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      updated_at TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      entry_type TEXT NOT NULL DEFAULT 'prompt',
      prompt_number TEXT,
      authoritative_prompt_number TEXT,
      report_seen_at TEXT,
      reported_commit_hash TEXT,
      commit_verified_hash TEXT
    )
  `);
  return db;
}

test('watermark makes the sweep incremental across row and git changes', async () => {
  const db = createDb();
  db.prepare('INSERT INTO prompts (id, project, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(1, 'orbit', '2026-07-20T00:00:00.000Z', '2026-07-20T00:00:00.000Z');
  db.prepare('INSERT INTO prompts (id, project, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(2, 'other', '2026-07-20T00:00:00.000Z', '2026-07-20T00:00:00.000Z');
  const projects = { orbit: { path: 'C:/orbit' }, other: { path: 'C:/other' } };
  const heads = new Map([['orbit', 'a'.repeat(40)], ['other', 'b'.repeat(40)]]);
  let clock = Date.parse('2026-07-21T00:00:00.000Z');
  const build = (options = {}) => buildIncrementalSweepPlan({
    db,
    projects,
    now: () => clock,
    readProjectHead: async slug => heads.get(slug),
    ...options,
  });

  const first = await build();
  assert.equal(first.full, true, 'an absent watermark forces the one initial full sweep');
  assert.deepEqual(first.candidateRowIds, [1, 2]);
  assert.equal(saveReconcileSweepWatermark(db, first.nextWatermark), true);

  clock += 60_000;
  const idle = await build();
  assert.equal(idle.full, false);
  assert.equal(idle.foundWork, false);
  assert.deepEqual(idle.candidateRowIds, []);

  db.prepare('UPDATE prompts SET updated_at = ? WHERE id = 1').run('2026-07-21T00:00:30.000Z');
  const rowChanged = await build();
  assert.deepEqual(rowChanged.candidateRowIds, [1]);
  assert.deepEqual(rowChanged.candidateProjects, ['orbit']);

  db.prepare('UPDATE prompts SET updated_at = ? WHERE id = 1').run('2026-07-20T00:00:00.000Z');
  heads.set('other', 'c'.repeat(40));
  const gitChanged = await build();
  assert.deepEqual(gitChanged.changedProjects, ['other']);
  assert.deepEqual(gitChanged.candidateRowIds, [2]);
  db.close();
});

test('a failed project HEAD read prevents watermark advancement', async () => {
  const db = createDb();
  db.prepare('INSERT INTO prompts (id, project, created_at, updated_at) VALUES (1, ?, ?, ?)')
    .run('orbit', '2026-07-20T00:00:00.000Z', '2026-07-20T00:00:00.000Z');
  const plan = await buildIncrementalSweepPlan({
    db,
    projects: { orbit: { path: 'C:/orbit' } },
    now: () => Date.parse('2026-07-21T00:00:00.000Z'),
    readProjectHead: async () => { throw new Error('git unavailable'); },
  });
  assert.equal(plan.watermarkEligible, false);
  assert.equal(plan.headErrors.length, 1);
  assert.equal(loadReconcileSweepWatermark(db), null);
  db.close();
});

test('persisted chunk progress advances only after a successful chunk', async () => {
  const db = createDb();
  for (const id of [1, 2, 3]) {
    db.prepare('INSERT INTO prompts (id, project, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, 'orbit', '2026-07-20T00:00:00.000Z', '2026-07-20T00:00:00.000Z');
  }
  const options = {
    db,
    projects: { orbit: { path: 'C:/orbit' } },
    now: () => Date.parse('2026-07-21T00:00:00.000Z'),
    readProjectHead: async () => 'a'.repeat(40),
    rowLimit: 2,
  };
  const first = await buildIncrementalSweepPlan(options);
  assert.deepEqual(first.candidateRowIds, [1, 2]);
  assert.equal(first.hasRemainder, true);
  assert.equal(loadReconcileSweepProgress(db), null, 'planning alone never advances progress');

  saveReconcileSweepProgress(db, first.nextProgress);
  const second = await buildIncrementalSweepPlan(options);
  assert.deepEqual(second.candidateRowIds, [3]);
  assert.equal(second.hasRemainder, false);
  saveReconcileSweepWatermark(db, second.nextWatermark);
  assert.equal(loadReconcileSweepProgress(db), null, 'successful full completion clears chunk progress');
  assert.ok(loadReconcileSweepWatermark(db));
  db.close();
});

test('idle runs back off, work resets cadence, and over-budget runs skip the next schedule', async () => {
  let now = 0;
  const timers = [];
  const logs = [];
  const outcomes = [{ foundWork: false }, { foundWork: false }, { foundWork: true }];
  let calls = 0;
  const controller = createAdaptiveReconcileSweepController({
    baseIntervalMs: 100,
    maxIntervalMs: 800,
    wallBudgetMs: 60,
    now: () => now,
    memoryUsage: () => ({ rss: 100 * 1024 * 1024 }),
    setTimeoutFn(callback, delay) {
      const timer = { callback, delay, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeoutFn(timer) { timer.cleared = true; },
    log: message => logs.push(message),
    runSweep: async () => {
      calls += 1;
      return outcomes.shift() || { foundWork: true };
    },
  });

  assert.equal((await controller.runNow('scheduled')).intervalMs, 200);
  assert.equal((await controller.runNow('scheduled')).intervalMs, 400);
  assert.equal((await controller.runNow('scheduled')).intervalMs, 100);

  const aborting = createAdaptiveReconcileSweepController({
    baseIntervalMs: 100,
    wallBudgetMs: 60,
    now: () => now,
    memoryUsage: () => ({ rss: 100 * 1024 * 1024 }),
    setTimeoutFn(callback, delay) {
      const timer = { callback, delay, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeoutFn(timer) { timer.cleared = true; },
    log: message => logs.push(message),
    runSweep: ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        const error = new Error('stopped');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    }),
  });
  const pending = aborting.runNow('scheduled');
  const budgetTimer = timers.findLast(timer => timer.delay === 60 && !timer.cleared);
  now = 61;
  budgetTimer.callback();
  const aborted = await pending;
  assert.equal(aborted.aborted, true);
  const skipped = await aborting.runNow('scheduled');
  assert.equal(skipped.skipped, 'circuit-breaker');
  assert.ok(logs.some(line => line.includes('[reconcile] ABORTED over budget wall_ms=61')));
  assert.ok(logs.some(line => line.includes('wall_ms=') && line.includes('unit_ms=') && line.includes('rss_start_mb=100') && line.includes('rss_end_mb=100')));
  assert.equal(calls, 3);
});
