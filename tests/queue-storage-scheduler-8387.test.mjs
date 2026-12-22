import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from '../src/managed-child-process.js';

const root = mkdtempSync(join(tmpdir(), 'orbit-storage-scheduler-'));
process.env.ORBIT_CONFIG_DIR = root;
const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
const { getDatabase } = await import('../src/db-driver.js');
const { queueStorageMetrics } = await import('../src/queue-storage-maintenance.js');
const { createPromptArchiveScheduler, runPromptArchiveOffThread } = await import('../src/prompt-archive-maintenance.js');

function freePages() {
  db.exec('CREATE TABLE reclaim_fixture(b BLOB)');
  const insert = db.prepare('INSERT INTO reclaim_fixture VALUES(zeroblob(4000))');
  db.transaction(() => { for (let i = 0; i < 6000; i++) insert.run(); })();
  db.exec('DROP TABLE reclaim_fixture');
  db.pragma('wal_checkpoint(TRUNCATE)');
  assert.ok(db.pragma('freelist_count', { simple: true }) > 0);
}

async function scheduledCycle(check, { budgetClock = false, ...options } = {}) {
  const results = [];
  const deferred = [];
  const timers = [];
  const errors = [];
  let complete;
  let nextSchedule;
  const first = new Promise(resolve => { complete = resolve; });
  const waitForSchedule = () => new Promise(resolve => { nextSchedule = resolve; });
  const scheduled = () => { complete(); nextSchedule?.(); nextSchedule = null; };
  const scheduler = createPromptArchiveScheduler({
    requestRun: async (_name, task) => task(),
    log: message => errors.push(message),
    runSlice: async () => {
      const spawnChild = budgetClock ? (exe, args, opts) => spawn(exe, [
        '--import', new URL('./fixtures/storage-budget-clock-8387.mjs', import.meta.url).href, ...args,
      ], opts) : spawn;
      const result = await runPromptArchiveOffThread({ storageMaintenance: true, budgetMs: 0, ...options }, { dbPath: db.name, spawnChild });
      results.push(result);
      return result;
    },
    defer: task => { deferred.push(task); scheduled(); },
    setTimer: (task, ms) => { timers.push({ task, ms }); scheduled(); return timers.length; },
    clearTimer: () => {},
  });
  scheduler.start();
  try {
    await first;
    assert.deepEqual(errors, []);
    await check({ results, deferred, timers, waitForSchedule });
  } finally { scheduler.stop(); }
}

test('#8387 real scheduler reclaims a drained database after setup spends its budget', async () => {
  freePages();
  const before = db.pragma('freelist_count', { simple: true });
  await scheduledCycle(async ({ results, deferred, timers }) => {
    while (deferred.length && results.length < 100) await deferred.shift()();
    for (const result of results) {
      assert.equal(result.storageMaintenance.budgetHit, true);
      assert.equal(result.storageMaintenance.hasMore, false);
      assert.ok(result.storageMaintenance.compaction);
      assert.deepEqual(result.storageMaintenance.tableFailures, {});
    }
    assert.ok(results.some(r => r.storageMaintenance.compaction.compacted), JSON.stringify(results.map(r => r.storageMaintenance.compaction)));
    assert.ok(results.length > 1, 'budget-exhausted compaction continues through real child slices');
    assert.ok(results.slice(0, -1).every(r => r.storageMaintenance.compaction.reason === 'budget-exhausted'));
    assert.equal(results.at(-1).storageMaintenance.compaction.freePages, 0);
    assert.ok(results.at(-1).storageMaintenance.compaction.bytesAfter < results[0].storageMaintenance.compaction.bytesBefore);
    assert.equal(db.pragma('freelist_count', { simple: true }), 0);
    assert.equal(deferred.length, 0);
    assert.equal(timers.at(-1).ms, 24 * 60 * 60 * 1000);
    assert.ok(before > 0);
  }, { budgetClock: true });
});

test('#8387 real scheduler defers active prompts and reclaims on its idle retry', async () => {
  freePages();
  const id = db.prepare("INSERT INTO prompts(project,content,status) VALUES('storage-test','active','running')").run().lastInsertRowid;
  await scheduledCycle(async ({ results, deferred, timers, waitForSchedule }) => {
    const busy = results[0].storageMaintenance.compaction;
    assert.equal(busy.reason, 'prompts-active');
    assert.equal(busy.compacted, false);
    assert.equal(busy.freePagesBefore, busy.freePages);
    assert.equal(timers.at(-1).ms, 30 * 60 * 1000);
    db.prepare('DELETE FROM prompts WHERE id=?').run(id);
    const next = waitForSchedule();
    timers.at(-1).task();
    // The timer callback intentionally starts tick without returning its promise.
    await next;
    while (deferred.length && results.length < 100) await deferred.shift()();
    assert.equal(results.at(-1).storageMaintenance.compaction.freePages, 0);
    assert.equal(timers.at(-1).ms, 24 * 60 * 60 * 1000);
  });
});

test('#8387 zero-progress history lock still returns hot compaction after final backlog correction', async () => {
  freePages();
  const history = getDatabase(join(root, 'queue-history.db'), { queueHistory: false });
  try {
    history.pragma('journal_mode=WAL');
    history.exec(`CREATE TABLE IF NOT EXISTS jev_shadow_log(id TEXT PRIMARY KEY,created_at TEXT);
      CREATE INDEX IF NOT EXISTS idx_queue_history_expiration_jev_shadow_log ON jev_shadow_log(julianday(created_at));
      INSERT INTO jev_shadow_log VALUES('locked-expiration','2020-01-01'); BEGIN IMMEDIATE;`);
    await scheduledCycle(async ({ results, deferred, timers }) => {
      while (deferred.length && results.length < 100) await deferred.shift()();
      const storage = results.at(-1).storageMaintenance;
      assert.equal(storage.historyExpiration.skipped, 'connections-busy');
      assert.deepEqual(storage.historyExpired, {});
      assert.equal(storage.hasMore, false);
      assert.ok(storage.compaction);
      assert.equal(storage.compaction.freePages, 0);
      assert.equal(timers.at(-1).ms, 24 * 60 * 60 * 1000);
      assert.equal(history.prepare("SELECT COUNT(*) n FROM jev_shadow_log WHERE id='locked-expiration'").get().n, 1);
    });
  } finally { history.exec('ROLLBACK'); history.close(); }
});

test('#8387 per-object dbstat aggregates preserve exact largest-table byte totals', () => {
  const expected = db.prepare(`SELECT s.tbl_name AS tableName, SUM(d.pgsize) AS bytes
    FROM dbstat d JOIN main.sqlite_schema s ON s.name=d.name
    WHERE s.type IN ('table','index') AND s.tbl_name NOT LIKE 'sqlite_%'
    GROUP BY s.tbl_name ORDER BY bytes DESC LIMIT 10`).all();
  assert.deepEqual(queueStorageMetrics(db).largestTables, expected);
});

process.on('exit', () => { try { db.close(); rmSync(root, { recursive: true, force: true }); } catch {} });
