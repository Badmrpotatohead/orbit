import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'orbit-archive-responsive-'));
process.env.ORBIT_CONFIG_DIR = root;
const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
const { runPromptArchiveOffThread, createPromptArchiveScheduler } = await import('../src/prompt-archive-maintenance.js');
const { getDatabase } = await import('../src/db-driver.js');
const lineage = ['root_queue_row_id', 'parent_queue_row_id', 'source_queue_id',
  'retry_of_queue_id', 'replaced_by_queue_id', 'fallback_from'];

// Measured outage shape: >10k hot rows, populated lineage, hundreds of live rows.
const insert = db.prepare(`INSERT INTO prompts
  (id, project, content, prompt_number, status, completed_at, ${lineage.join(',')})
  VALUES (?, 'responsive', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
db.transaction(() => {
  for (let id = 1; id <= 10_900; id++) {
    const active = id > 10_600;
    insert.run(id, 'fixture body '.repeat(1024), String(id), active ? 'waiting' : 'completed',
      active ? null : '2024-01-01 12:00:00', ...lineage.map((_, n) => n === 3 ? id : active ? n + 1 : id));
  }
})();

test('measured archive shape uses indexed protection before executing candidates', () => {
  const source = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8').slice(
    readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8').indexOf('async function _preparePromptArchiveEligibility'),
    readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8').indexOf('function _registrationPublicationEvidence'));
  assert.doesNotMatch(source, /active\.root_queue_row_id = p\.id OR active\.parent_queue_row_id = p\.id/);
  assert.match(source, /prompt_archive_protected_ids/);
});

test('every archive statement stays below 250ms and setup yields between SQL operations', async () => {
  const statements = [];
  let yields = 0;
  let lastYield = -1;
  let consecutiveOutsideTransaction = 0;
  const observed = new Proxy(db, {
    get(target, key) {
      const time = (sql, fn) => (...args) => {
        const inTransaction = target.inTransaction;
        const start = performance.now();
        const result = fn(...args);
        const elapsedMs = performance.now() - start;
        statements.push({ sql, elapsedMs });
        // Schema alignment is existing initialization, measured separately.
        if (!inTransaction && /prompt_archive_(protected|active|project)|SELECT p\.id/.test(sql)) {
          if (lastYield === yields) consecutiveOutsideTransaction++;
          lastYield = yields;
        }
        return result;
      };
      if (key === 'exec') return sql => time(sql, target.exec.bind(target))(sql);
      if (key === 'prepare') return sql => {
        const statement = target.prepare(sql);
        return new Proxy(statement, { get(stmt, method) {
          const value = Reflect.get(stmt, method, stmt);
          return ['all', 'get', 'run'].includes(method) ? time(sql, value.bind(stmt))
            : typeof value === 'function' ? value.bind(stmt) : value;
        } });
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const result = await queue.runPromptArchiveSweep({ db: observed, keepPerProject: 2,
    batchSize: 100, maxBatches: 2, budgetMs: 2000,
    yieldToEventLoop: async () => { yields++; await new Promise(resolve => setImmediate(resolve)); },
  });
  assert.equal(result.moved, 200);
  assert.equal(result.totalBefore, result.totalAfter);
  assert.ok(yields > result.batches, 'setup and selection yield as well as batches');
  assert.equal(consecutiveOutsideTransaction, 0, 'outside atomic copy/delete, SQL operations yield');
  const slowest = statements.reduce((a, b) => a.elapsedMs > b.elapsedMs ? a : b);
  assert.ok(slowest.elapsedMs < 250, `${slowest.elapsedMs.toFixed(1)}ms: ${slowest.sql}`);
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM prompts INDEXED BY idx_prompts_archive_completed_id
    WHERE status IN (${queue.PROMPT_ARCHIVE_TERMINAL_STATUSES.map(s => `'${s}'`).join(',')})
      AND completed_at < '2025-01-01' ORDER BY completed_at, id LIMIT 100`).all();
  assert.ok(plan.some(row => /idx_prompts_archive_completed_id/.test(row.detail)));
  assert.ok(!plan.some(row => /TEMP B-TREE/.test(row.detail)));
  for (const id of [1, 2, 3, 5, 6]) assert.ok(db.prepare('SELECT id FROM prompts WHERE id = ?').get(id));
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  console.log(`[archive-responsive] statements=${statements.length} maxStatementMs=${slowest.elapsedMs.toFixed(1)} elapsedMs=${result.elapsedMs}`);
});

test('production child sweeps leave the parent event loop responsive and coalesce callers', async () => {
  let beats = 0;
  let maximumGapMs = 0;
  let previous = performance.now();
  const heartbeat = setInterval(() => {
    const current = performance.now();
    maximumGapMs = Math.max(maximumGapMs, current - previous);
    previous = current;
    beats++;
  }, 10);
  try {
    const promise = runPromptArchiveOffThread({ keepPerProject: 2, budgetMs: 2000, maxBatches: 2 },
      { dbPath: join(root, 'queue.db') });
    assert.equal(runPromptArchiveOffThread({}, { dbPath: join(root, 'queue.db') }), promise);
    const result = await promise;
    assert.equal(result.moved, 200);
    assert.ok(beats >= 5, `parent heartbeat count ${beats}`);
    assert.ok(maximumGapMs < 250, `parent maximum heartbeat gap ${maximumGapMs.toFixed(1)}ms`);
    console.log(`[archive-child] beats=${beats} maxParentGapMs=${maximumGapMs.toFixed(1)}`);
  } finally { clearInterval(heartbeat); }
});

test('a concurrent lineage write invalidates the pass before copy/delete', async () => {
  const other = getDatabase(join(root, 'queue.db'));
  const id = db.prepare("SELECT MIN(id) AS id FROM prompts WHERE status = 'completed' AND id > 6").get().id;
  try {
    const result = await queue.runPromptArchiveSweep({ db, keepPerProject: 2, maxBatches: 1, budgetMs: 2000,
      onEligibilityPrepared: () => other.prepare('UPDATE prompts SET source_queue_id = ? WHERE id = 10900').run(id) });
    assert.equal(result.moved, 0);
    assert.equal(result.hasMore, true);
    assert.equal(result.concurrentWrites, true);
    assert.ok(db.prepare('SELECT id FROM prompts WHERE id = ?').get(id));
  } finally { other.close(); }
});

test('new physical FK tables and both lineage directions preserve parents', async () => {
  db.exec('CREATE TABLE future_archive_reference (queue_id INTEGER REFERENCES prompts(id))');
  const ids = db.prepare("SELECT id FROM prompts WHERE status = 'completed' AND id > 6 ORDER BY id LIMIT 2").all().map(r => r.id);
  db.prepare('INSERT INTO future_archive_reference VALUES (?)').run(ids[0]);
  db.prepare('UPDATE prompts SET parent_queue_row_id = 10900 WHERE id = ?').run(ids[1]);
  const result = await queue.runPromptArchiveSweep({ db, keepPerProject: 2, maxBatches: 1, budgetMs: 2000 });
  assert.equal(result.moved, 100);
  for (const id of ids) assert.ok(db.prepare('SELECT id FROM prompts WHERE id = ?').get(id));
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

test('copy verification rolls back an altered archive copy before deletion', async () => {
  db.exec(`CREATE TRIGGER corrupt_archive_copy AFTER INSERT ON prompts_archive
    BEGIN UPDATE prompts_archive SET content = 'altered' WHERE id = NEW.id; END`);
  const before = db.prepare('SELECT COUNT(*) AS count FROM prompts').get().count;
  try {
    await assert.rejects(queue.runPromptArchiveSweep({ db, keepPerProject: 2, maxBatches: 1, budgetMs: 2000 }), /copy verification failed/);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM prompts').get().count, before);
  } finally { db.exec('DROP TRIGGER corrupt_archive_copy'); }
});

test('legacy archive checks widen through a verified copy and preserve archive schema objects', async () => {
  const isolated = getDatabase(join(root, 'legacy-checks.db'));
  try {
    isolated.exec('CREATE TABLE coordinators (id INTEGER PRIMARY KEY, status TEXT)');
    const ddl = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'prompts'").get().sql;
    isolated.exec(ddl);
    isolated.exec(ddl.replace(/CREATE TABLE "?prompts"?/i, 'CREATE TABLE prompts_archive')
      .replace(/CHECK \(verdict IS NULL OR verdict IN \([^)]*\)\)/,
        "CHECK (verdict IS NULL OR verdict IN ('shipped', 'partial', 'failed'))")
      .replace(/CHECK \(verdict_source IS NULL OR verdict_source IN \([^)]*\)\)/,
        "CHECK (verdict_source IS NULL OR verdict_source IN ('completion_log', 'inferred', 'manual'))"));
    isolated.exec(`CREATE INDEX custom_archive_number ON prompts_archive(prompt_number);
      CREATE TRIGGER custom_archive_trigger AFTER INSERT ON prompts_archive BEGIN SELECT 1; END`);
    isolated.prepare(`INSERT INTO prompts_archive (id, project, content, status, prompt_number, completed_at, verdict)
      VALUES (1, 'legacy', 'old copy', 'completed', '1', '2024-01-01 00:00:00', 'shipped')`).run();
    isolated.prepare(`INSERT INTO prompts (id, project, content, status, prompt_number, completed_at, verdict, verdict_source)
      VALUES (2, 'legacy', 'new copy', 'cancelled', '2', '2024-01-02 00:00:00', 'cancelled', 'result_file_recovery')`).run();
    const result = await queue.runPromptArchiveSweep({ db: isolated, keepPerProject: 0 });
    assert.equal(result.moved, 1);
    assert.equal(isolated.prepare('SELECT content FROM prompts_archive WHERE id = 1').get().content, 'old copy');
    assert.equal(isolated.prepare('SELECT verdict FROM prompts_archive WHERE id = 2').get().verdict, 'cancelled');
    assert.equal(isolated.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name IN ('custom_archive_number','custom_archive_trigger')").get().count, 2);
    assert.deepEqual(isolated.pragma('foreign_key_check'), []);
  } finally { isolated.close(); }
});

test('scheduler waits for admission and releases the lane between backlog slices', async () => {
  let ready;
  const gate = new Promise(resolve => { ready = resolve; });
  const deferred = [];
  const timers = [];
  const calls = [];
  let slices = 0;
  const scheduler = createPromptArchiveScheduler({
    requestRun: async (name, task) => { await gate; calls.push(name); return task(); },
    cleanupLogs: async () => calls.push('logs'),
    runSlice: async () => ({ hasMore: ++slices < 3 }),
    defer: task => deferred.push(task),
    setTimer: task => { timers.push(task); return 1; }, clearTimer: () => {},
  });
  scheduler.start();
  scheduler.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(slices, 0);
  ready();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(slices, 1);
  assert.equal(timers.length, 0);
  await deferred.shift()();
  await deferred.shift()();
  assert.equal(slices, 3);
  assert.equal(calls.filter(name => name === 'logs').length, 1);
  assert.equal(timers.length, 1);
  scheduler.stop();
});

test('#8047 reclaim deferred by active prompts retries after idleRetryMs, and the daily cycle still comes due', async () => {
  const timers = [];
  const calls = [];
  let clock = 0;
  const slices = [
    { hasMore: false, storageMaintenance: { compaction: { reason: 'prompts-active', freePages: 5000 } } },
    { hasMore: false, storageMaintenance: { compaction: { reason: 'budget-exhausted', freePages: 100 } } },
    { hasMore: false, storageMaintenance: { compaction: { reason: 'reclaimed', freePages: 0 } } },
  ];
  const deferred = [];
  const scheduler = createPromptArchiveScheduler({
    requestRun: async (name, task) => { calls.push(name); return task(); },
    cleanupLogs: async () => 'logs',
    runSlice: async () => slices.shift() || { hasMore: false },
    defer: task => deferred.push(task),
    setTimer: (task, ms) => { timers.push({ task, ms }); return timers.length; }, clearTimer: () => {},
    intervalMs: 1000, idleRetryMs: 10, now: () => clock,
  });
  scheduler.start();
  await new Promise(resolve => setImmediate(resolve));
  // prompts-active: an idle retry, not the daily interval.
  assert.equal(timers.at(-1).ms, 10);
  clock = 5;
  await timers.at(-1).task();
  await new Promise(resolve => setImmediate(resolve));
  // budget-exhausted continues at once, like a backlog slice.
  assert.equal(deferred.length, 1);
  await deferred.shift()();
  // fully reclaimed: back to the daily interval.
  assert.equal(timers.at(-1).ms, 1000);
  assert.equal(calls.filter(name => name === 'agentLogRetention.cleanupOld').length, 1);
  scheduler.stop();
});

test('#8047 an idle retry runs the full cycle once the daily interval has elapsed', async () => {
  const timers = [];
  let clock = 0;
  let logRuns = 0;
  const scheduler = createPromptArchiveScheduler({
    requestRun: async (name, task) => { if (name === 'agentLogRetention.cleanupOld') logRuns += 1; return task(); },
    cleanupLogs: async () => {},
    runSlice: async () => ({ hasMore: false, storageMaintenance: { compaction: { reason: 'prompts-active', freePages: 9 } } }),
    defer: () => {}, setTimer: (task, ms) => { timers.push({ task, ms }); return timers.length; }, clearTimer: () => {},
    intervalMs: 1000, idleRetryMs: 10, now: () => clock,
  });
  scheduler.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(logRuns, 1);
  clock = 2000;
  await timers.at(-1).task();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(logRuns, 2, 'daily log cleanup is not starved by idle retries');
  scheduler.stop();
});

process.on('exit', () => { try { db.close(); rmSync(root, { recursive: true, force: true }); } catch {} });
