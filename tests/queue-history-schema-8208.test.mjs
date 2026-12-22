import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';

const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });
const config = mkdtempSync(join(scratch, 'history-schema-8208-'));
process.env.ORBIT_CONFIG_DIR = config;
const { getDatabase } = await import('../src/db-driver.js');
const { getQueueReadSchema, installQueueHistoryReads } = await import('../src/queue-history.js');
const { createQueueAllDbReader } = await import('../src/queue-all-worker-db.js');
const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
const project = 'history-schema-test';
const insert = db.prepare(`INSERT INTO prompts (project, content, prompt_number, status, verdict, completed_at)
  VALUES (?, 'history fixture', ?, 'completed', 'shipped', '2026-10-01 12:00:00')`);
const hotId = Number(insert.run(project, '1').lastInsertRowid);
const archiveId = Number(insert.run(project, '2').lastInsertRowid);
const coldId = Number(insert.run(project, '3').lastInsertRowid);
db.exec(`INSERT INTO prompts_archive SELECT * FROM prompts WHERE id IN (${archiveId}, ${coldId});
  DELETE FROM prompts WHERE id IN (${archiveId}, ${coldId})`);

function observe(connection) {
  const counts = { pragma: 0, ddl: 0 };
  const prepare = connection.prepare.bind(connection);
  const exec = connection.exec.bind(connection);
  const pragma = connection.pragma.bind(connection);
  const count = sql => {
    counts.pragma += (String(sql).match(/\bPRAGMA\b/gi) || []).length;
    counts.ddl += (String(sql).match(/\b(?:CREATE|ALTER|DROP)\s+(?:TABLE|INDEX|TEMP|VIEW|TRIGGER)/gi) || []).length;
  };
  connection.prepare = sql => { count(sql); return prepare(sql); };
  connection.exec = sql => { count(sql); return exec(sql); };
  connection.pragma = (...args) => { counts.pragma++; return pragma(...args); };
  return { counts, reset() { counts.pragma = counts.ddl = 0; }, restore() {
    connection.prepare = prepare; connection.exec = exec; connection.pragma = pragma;
  } };
}

const readers = [
  () => queue.getAllHistory(project),
  () => queue.getAllHistory(project, { columns: queue.PROMPT_HISTORY_EVIDENCE_COLUMNS }),
  () => queue.getRecentTerminal(0),
  () => queue.getRecentCompleted(0),
  () => queue.getRecentCompletionRecords(project),
  () => queue.getRecentCompletionRecordsFromDb(db, project),
  () => queue.getPromptRowByProjectNumber(project, '2'),
  () => queue.getPromptRowsByProjectNumbers(project, ['1', '2', '3']),
  () => queue.getCompletionCardRows(project, [{ number: '1' }, { number: '2', queueRowId: archiveId }]),
  () => queue.getNeedsInputTerminalLite(),
];

test('every inventoried public history reader is free of PRAGMA and DDL after warm-up', () => {
  const worker = createQueueAllDbReader(db);
  const allReaders = [...readers,
    () => worker.readLegacyRows({ showAll: true, days: 0 }),
    () => worker.readSnapshot({ showAll: true, days: 0 }),
    () => worker.readNeedsYouSnapshot({ candidateStatuses: ['waiting'] }),
    () => worker.readDeepReviewSessions({ promptIds: [hotId] }),
  ];
  const expected = allReaders.map(read => read());
  const observer = observe(db);
  try {
    for (let repeat = 0; repeat < 3; repeat++) allReaders.forEach((read, i) => assert.deepEqual(read(), expected[i]));
    assert.deepEqual(observer.counts, { pragma: 0, ddl: 0 });
  } finally { observer.restore(); }
});

test('1000 mixed public history lookups preserve warm results with zero PRAGMA/DDL', () => {
  const expected = readers.map(read => read());
  const observer = observe(db);
  try {
    const started = performance.now();
    for (let i = 0; i < 1000; i++) assert.deepEqual(readers[i % readers.length](), expected[i % readers.length]);
    console.log(JSON.stringify({ lookups: 1000, elapsedMs: performance.now() - started, equality: true, ...observer.counts }));
    assert.deepEqual(observer.counts, { pragma: 0, ddl: 0 });
  } finally { observer.restore(); }
});

test('successful migration refreshes two writers and a read-only connection, retained views and prepared readers', () => {
  const second = getDatabase(db.name);
  const reader = getDatabase(db.name, { readonly: true, queueHistory: false });
  const observation = observe(reader);
  try {
    installQueueHistoryReads(reader);
    reader.pragma('query_only = ON');
    assert.equal(observation.counts.ddl, 0, 'read-only initialization must never issue DDL');
    const workers = [db, second, reader].map(createQueueAllDbReader);
    workers.forEach(worker => worker.readSnapshot({ showAll: true, days: 0 }));
    const held = second.prepare('SELECT * FROM prompts_archive WHERE project = ?');
    const old = getQueueReadSchema(reader);
    observation.reset();
    db.exec('ALTER TABLE prompts ADD COLUMN migration_value TEXT');
    assert.equal(getQueueReadSchema(reader), old, 'a new descriptor is not published before archive migration');
    queue.ensurePromptArchiveSchema(db);
    assert.deepEqual(observation.counts, { pragma: 0, ddl: 0 }, 'read-only migration refresh performs no PRAGMA or DDL');
    db.prepare('UPDATE prompts SET migration_value = ? WHERE id = ?').run('hot value', hotId);
    db.prepare('UPDATE prompts_archive SET migration_value = ? WHERE id = ?').run('archive value', archiveId);
    db.prepare('UPDATE prompts_archive SET migration_value = ? WHERE id = ?').run('cold value', coldId);
    const history = getDatabase(join(config, 'queue-history.db'), { queueHistory: false });
    try {
      history.prepare('ATTACH DATABASE ? AS hot').run(db.name);
      history.exec(`INSERT INTO prompts_archive SELECT * FROM hot.prompts_archive WHERE id = ${coldId}`);
    } finally { history.close(); }
    db.prepare('DELETE FROM prompts_archive WHERE id = ?').run(coldId);
    assert.throws(() => held.all(project), /invalidated by migration/);
    const expected = new Map([[hotId, 'hot value'], [archiveId, 'archive value'], [coldId, 'cold value']]);
    observation.reset();
    for (const connection of [db, second, reader]) {
      const schema = getQueueReadSchema(connection, { requireArchive: true });
      const rows = connection.prepare(`SELECT ${schema.columns} FROM prompts WHERE project = ?
        UNION ALL SELECT ${schema.columns} FROM prompts_archive WHERE project = ?`).all(project, project);
      assert.deepEqual(new Map(rows.map(row => [row.id, row.migration_value])), expected);
      assert.equal(queue.getRecentCompletionRecordsFromDb(connection, project).length, 3);
    }
    for (const worker of workers) {
      const rows = worker.readSnapshot({ showAll: true, days: 0 }).rows.filter(row => row.project === project);
      assert.deepEqual(new Map(rows.map(row => [row.id, row.migration_value])), expected);
    }
    assert.deepEqual(new Map(queue.getAllHistory(project).map(row => [row.id, row.migration_value])), expected);
    assert.deepEqual(observation.counts, { pragma: 0, ddl: 0 });
    assert.equal(reader.pragma('query_only', { simple: true }), 1);
    observation.reset();
    assert.throws(() => queue.ensurePromptArchiveSchema(reader), /write-authorized/);
    assert.equal(observation.counts.ddl, 0);
  } finally { observation.restore(); second.close(); reader.close(); }
});

test('failed migrations and unavailable schemas surface as errors, never an absent prompt or empty history', () => {
  const second = getDatabase(db.name);
  const exec = db.exec.bind(db);
  try {
    db.exec('ALTER TABLE prompts ADD COLUMN failed_migration_value TEXT');
    db.exec = sql => {
      if (/ALTER TABLE prompts_archive ADD COLUMN/.test(sql)) throw new Error('injected archive migration failure');
      return exec(sql);
    };
    assert.throws(() => queue.ensurePromptArchiveSchema(db), /injected archive migration failure/);
    assert.throws(() => queue.getPromptRowByProjectNumber(project, 'missing'), /migration has not completed/);
    assert.throws(() => queue.getAllHistory(project), /migration has not completed/);
    assert.throws(() => queue.getRecentCompletionRecordsFromDb(second, project), /migration has not completed/);
    assert.throws(() => second.prepare('SELECT * FROM prompts_archive').all(), /migration has not completed/);
    assert.throws(() => getDatabase(db.name, { readonly: true }), /missing columns/);
    db.exec = exec;
    queue.ensurePromptArchiveSchema(db);
    assert.equal(queue.getPromptRowByProjectNumber(project, 'missing'), null);
    assert.equal(queue.getPromptRowByProjectNumber(project, '2').id, archiveId);
    const uninitialized = getDatabase(':memory:', { queueHistory: false });
    try { assert.throws(() => queue.getRecentCompletionRecordsFromDb(uninitialized, project), /not initialized/); }
    finally { uninitialized.close(); }
  } finally { db.exec = exec; second.close(); }
});

test('a separate read-only worker refreshes its connection and cached projections after migration', async () => {
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const { openQueueAllReadOnlyDb, createQueueAllDbReader } = await import(workerData.readerUrl);
      const { synchronizeQueueReadConnection } = await import(workerData.historyUrl);
      const handle = openQueueAllReadOnlyDb(workerData.path);
      const reader = createQueueAllDbReader(handle);
      parentPort.on('message', () => {
        try {
          synchronizeQueueReadConnection(handle);
          parentPort.postMessage({ rows: reader.readSnapshot({showAll:true, days:0}).rows });
        } catch (error) { parentPort.postMessage({ error: error.message }); }
      });
      parentPort.postMessage({ ready: true });
    })().catch(error => { throw error; });
  `, { eval: true, execArgv: [], workerData: {
    path: db.name,
    readerUrl: new URL('../src/queue-all-worker-db.js', import.meta.url).href,
    historyUrl: new URL('../src/queue-history.js', import.meta.url).href,
  } });
  const receive = () => new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  const read = () => { const response = receive(); worker.postMessage({ read: true }); return response; };
  try {
    assert.deepEqual(await receive(), { ready: true });
    const initial = await read();
    assert.equal(initial.error, undefined);
    db.exec('ALTER TABLE prompts ADD COLUMN worker_migration_value TEXT');
    assert.match((await read()).error, /missing columns/);
    queue.ensurePromptArchiveSchema(db);
    db.prepare('UPDATE prompts SET worker_migration_value = ? WHERE id = ?').run('worker hot', hotId);
    db.prepare('UPDATE prompts_archive SET worker_migration_value = ? WHERE id = ?').run('worker archive', archiveId);
    const history = getDatabase(join(config, 'queue-history.db'), { queueHistory: false });
    try { history.prepare('UPDATE prompts_archive SET worker_migration_value = ? WHERE id = ?').run('worker cold', coldId); }
    finally { history.close(); }
    const response = await read();
    assert.equal(response.error, undefined);
    const rows = response.rows.filter(row => row.project === project);
    assert.deepEqual(new Map(rows.map(row => [row.id, row.worker_migration_value])),
      new Map([[hotId, 'worker hot'], [archiveId, 'worker archive'], [coldId, 'worker cold']]));
  } finally { await worker.terminate(); }
});

test.after(() => {
  db.close();
  try { rmSync(config, { recursive: true, force: true }); } catch { /* background backup worker can still hold scratch files */ }
});
