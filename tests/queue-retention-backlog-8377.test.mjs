import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { getDatabase } from '../src/db-driver.js';
import { quote, queueHistoryPath } from '../src/queue-history.js';

const root = mkdtempSync(join(tmpdir(), 'orbit-retention-backlog-'));
process.env.ORBIT_CONFIG_DIR = root;
const { initQueue, getDb } = await import('../src/queue.js');
const { runPromptArchiveOffThread, getQueueStorageSnapshot } = await import('../src/prompt-archive-maintenance.js');

async function drain(dbPath) {
  let hasMore = true;
  const slices = [];
  const moved = {};
  let maximumHoldMs = 0;
  let maximumParentGapMs = 0;
  let lastBeat = performance.now();
  let beats = 0;
  const heartbeat = setInterval(() => {
    const now = performance.now();
    maximumParentGapMs = Math.max(maximumParentGapMs, now - lastBeat);
    lastBeat = now;
    beats++;
  }, 5);
  try {
    while (hasMore) {
      // Production defaults: 100 rows, 100 batches and 2000ms. No migrations,
      // server startup, altered scheduler, batch size or time budget.
      const result = await runPromptArchiveOffThread({ storageMaintenance: true, compact: false }, { dbPath });
      assert.equal(result.busy, undefined, 'isolated copy must make progress');
      const storage = result.storageMaintenance;
      if (storage) {
        assert.deepEqual(storage.tableFailures, {});
        for (const [table, count] of Object.entries(storage.moved)) moved[table] = (moved[table] || 0) + count;
        for (const batch of storage.batchMeasurements) {
          maximumHoldMs = Math.max(maximumHoldMs, batch.holdMs);
          assert.ok(batch.rows <= 100, 'production batch size stays bounded');
        }
      }
      if (result.moved) moved.prompts = (moved.prompts || 0) + result.moved;
      slices.push({ promptRows: result.moved, moved: storage?.moved, elapsedMs: storage?.elapsedMs, hasMore: result.hasMore });
      hasMore = result.hasMore;
      assert.ok(slices.length < 500, 'fixture must drain, not loop without progress');
    }
  } finally { clearInterval(heartbeat); }
  assert.ok(beats > 0, 'parent event loop keeps running while archive children work');
  return { slices: slices.length, moved, maximumHoldMs, maximumParentGapMs, beats, measurements: slices };
}

test('#8377 120,000 old usage rows drain through bounded child slices with exact conservation', async () => {
  await initQueue();
  const db = getDb();
  const write = db.prepare("INSERT INTO api_usage (ts,call_type,project,model,prompt_tokens,completion_tokens,cost_usd) VALUES (1,'fixture','backlog','fixture',3,2,0.001)");
  db.transaction(() => { for (let i = 0; i < 120000; i++) write.run(); })();
  db.exec('CREATE TABLE lazy_unmapped (id INTEGER PRIMARY KEY); INSERT INTO lazy_unmapped VALUES (42)');
  const result = await drain(db.name);
  assert.equal(result.moved.api_usage, 120000);
  assert.ok(result.slices > 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM main.api_usage').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM lazy_unmapped').get().n, 1);
  const history = getDatabase(queueHistoryPath(db.name), { queueHistory: false });
  try {
    assert.deepEqual(history.prepare('SELECT COUNT(*) n, COUNT(DISTINCT id) ids, SUM(prompt_tokens) tokens, SUM(completion_tokens) completion FROM api_usage').get(),
      { n: 120000, ids: 120000, tokens: 360000, completion: 240000 });
    assert.equal(db.prepare('SELECT SUM(request_count) n FROM api_usage_daily_rollup').get().n, 120000);
    assert.equal(getQueueStorageSnapshot().status, 'degraded');
    assert.deepEqual(getQueueStorageSnapshot().unmappedTables, ['lazy_unmapped']);
    console.log('[retention-backlog-fixture]', JSON.stringify(result));
  } finally { history.close(); }
});

test('#8377 live snapshot drains with the same archive child and defaults', {
  skip: !process.env.ORBIT_RETENTION_COPY_DIR,
}, async () => {
  const copyDir = resolve(process.env.ORBIT_RETENTION_COPY_DIR);
  assert.ok(copyDir.includes(`${join('.orbit', 'tmp')}`), 'only an explicit worktree scratch copy is allowed');
  const dbPath = join(copyDir, 'queue.db');
  const db = getDatabase(dbPath, { queueHistory: false, fileMustExist: true });
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name);
  const before = Object.fromEntries(tables.map(t => [t, db.prepare(`SELECT COUNT(*) n FROM ${quote(t)}`).get().n]));
  db.close();
  const result = await drain(dbPath);
  const afterDb = getDatabase(dbPath, { queueHistory: false, fileMustExist: true });
  try {
    const after = Object.fromEntries(tables.map(t => [t, afterDb.prepare(`SELECT COUNT(*) n FROM ${quote(t)}`).get().n]));
    for (const [table, count] of Object.entries(result.moved)) {
      const incoming = table === 'prompts_archive' ? result.moved.prompts || 0 : 0;
      assert.equal(before[table] + incoming - after[table], count, `${table} hot change equals measured moves`);
    }
    afterDb.prepare('ATTACH DATABASE ? AS baseline').run(join(copyDir, 'queue-before.db'));
    afterDb.prepare('ATTACH DATABASE ? AS history').run(queueHistoryPath(dbPath));
    result.missingCopies = {};
    for (const table of Object.keys(result.moved)) {
      const columns = afterDb.prepare(`PRAGMA baseline.table_info(${quote(table)})`).all().map(c => c.name);
      const destinations = table === 'prompts' ? ['main.prompts', 'main.prompts_archive', 'history.prompts_archive']
        : [`main.${quote(table)}`, `history.${quote(table)}`];
      const predicates = destinations.map(destination => `NOT EXISTS (SELECT 1 FROM ${destination} a
        WHERE ${columns.map(c => `a.${quote(c)} IS b.${quote(c)}`).join(' AND ')})`);
      const missing = afterDb.prepare(`SELECT COUNT(*) n FROM baseline.${quote(table)} b WHERE ${predicates.join(' AND ')}`).get().n;
      result.missingCopies[table] = missing;
      assert.equal(missing, 0, `${table} every original full row survives in a hot/archive/history tier`);
    }
    assert.equal(afterDb.prepare('SELECT COUNT(*) n FROM prompt_submissions s JOIN prompts p ON p.id=s.queue_row_id').get().n, after.prompt_submissions);
    result.before = before;
    result.after = after;
    result.integrity = afterDb.pragma('integrity_check', { simple: true });
    assert.equal(result.integrity, 'ok');
    writeFileSync(join(copyDir, 'drain-result.json'), JSON.stringify(result, null, 2));
    console.log('[retention-live-copy]', JSON.stringify({ ...result, before: undefined, after: undefined, measurements: undefined }));
  } finally { afterDb.close(); }
});
