import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  createCompletionLogReconciler,
  reconcileCompletionLogAccountingOffThread,
  parseCompletionEntriesOffThread,
  mergeCompletionLogProjectionOffThread,
} from '../src/completion-projection-worker-client.js';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-events-8166-'));
  const dbPath = join(root, 'queue.db');
  const logPath = join(root, 'COMPLETION_LOG.md');
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT,
    status TEXT, created_at TEXT, report_status TEXT);
    CREATE TABLE integrity_flags (queue_row_id INTEGER, class TEXT, resolved_at TEXT);`);
  const insert = id => db.prepare('INSERT INTO prompts VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, 'fixture', String(8166 + id), 'completed', '2026-10-01', 'Shipped');
  writeFileSync(logPath, '');
  const check = ({ rowIds = [] } = {}) => reconcileCompletionLogAccountingOffThread({
    dbPath, project: 'fixture', logPath, projectionRowIds: rowIds,
  });
  return { root, db, logPath, insert, check,
    close() { db.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('startup catch-up handles offline rows; its own projection event converges', async () => {
  const f = fixture();
  try {
    f.insert(1);
    let writes = 0;
    let checks = 0;
    const request = createCompletionLogReconciler({
      check: async batch => { checks++; return f.check(batch); },
      publish: async (result, batch) => {
        if (result.missingEntries.length && batch.isCurrent()) {
          writes++;
          writeFileSync(f.logPath, '| #8167 | ✅ | caught up | abc8167 | 2026-10-01 |\n');
          void request('fixture', { reason: 'projection-publication' });
        }
        return result;
      },
    });
    await request('fixture', { reason: 'startup' });
    assert.equal(writes, 1);
    assert.equal(checks, 2);
    assert.deepEqual((await f.check()).missingEntries, []);
  } finally { f.close(); }
});

test('duplicate events join one submission and an unchanged revision never republishes', async () => {
  const f = fixture();
  try {
    let checks = 0;
    let publications = 0;
    const request = createCompletionLogReconciler({
      check: async batch => { checks++; return f.check(batch); },
      publish: result => { publications++; return result; },
    });
    await Promise.all(Array.from({ length: 20 }, () => request('fixture', { identity: 'row:revision-1' })));
    assert.equal(checks, 1);
    assert.equal(publications, 1);
    await request('fixture', { identity: 'duplicate-file-event' });
    assert.equal(checks, 2);
    assert.equal(publications, 1);
  } finally { f.close(); }
});

test('a second real change before the first result returns retains both corrections and discards the old result', async () => {
  const f = fixture();
  const started = deferred();
  const release = deferred();
  try {
    f.insert(1);
    const batches = [];
    const published = [];
    const request = createCompletionLogReconciler({
      check: async batch => {
        batches.push(batch.rowIds);
        const result = await f.check(batch);
        if (batches.length === 1) { started.resolve(); await release.promise; }
        return result;
      },
      publish: (result, batch) => { assert.equal(batch.isCurrent(), true); published.push(result); return result; },
    });
    const first = request('fixture', { identity: 'first', rowIds: [1] });
    await started.promise;
    f.insert(2);
    const second = request('fixture', { identity: 'second', rowIds: [2] });
    release.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(batches, [[1], [2, 1]]);
    assert.equal(published.length, 1);
    assert.deepEqual(published[0].missingEntries.map(row => row.queueRowId), [1, 2]);
  } finally { release.resolve(); f.close(); }
});

test('one mutation identity covering different rows retains every correction', async () => {
  const batches = [];
  const request = createCompletionLogReconciler({
    check: async batch => { batches.push(batch.rowIds); return { revision: 'batch' }; },
    publish: result => result,
  });
  await Promise.all([
    request('fixture', { identity: 'multi-row-mutation', rowIds: [1] }),
    request('fixture', { identity: 'multi-row-mutation', rowIds: [2] }),
  ]);
  assert.deepEqual(batches, [[1, 2]]);
});

test('a late result cannot overwrite newer completion data, including while publication is awaiting preparation', async () => {
  const started = deferred();
  const release = deferred();
  let oldGuard;
  let applied = null;
  let revision = 'old';
  const batches = [];
  const request = createCompletionLogReconciler({
    check: async batch => { batches.push(batch.rowIds); return { revision }; },
    publish: async (result, batch) => {
      if (result.revision === 'old') {
        oldGuard = batch.isCurrent;
        started.resolve();
        await release.promise;
      }
      if (batch.isCurrent()) applied = result.revision;
      return { stale: !batch.isCurrent() };
    },
  });
  const first = request('fixture', { identity: 'old', rowIds: [1] });
  await started.promise;
  revision = 'new';
  const second = request('fixture', { identity: 'new', rowIds: [2] });
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(applied, 'new');
  assert.deepEqual(batches, [[1], [2, 1]]);
  assert.equal(oldGuard(), false); // a result arriving even later is still fenced
});

test('already-terminal row corrections change the worker revision with an unchanged log', async () => {
  const f = fixture();
  try {
    f.insert(1);
    writeFileSync(f.logPath, '| #8167 | ✅ | terminal | abc8167 | 2026-10-01 |\n');
    const results = [];
    const request = createCompletionLogReconciler({ check: f.check,
      publish: result => { results.push(result); return result; } });
    await request('fixture', { identity: 'initial', rowIds: [1] });
    f.db.prepare('UPDATE prompts SET report_status = ? WHERE id = 1').run('Partial');
    await request('fixture', { identity: 'sanctioned-correction', rowIds: [1] });
    assert.equal(results.length, 2);
    assert.notEqual(results[0].revision, results[1].revision);
    assert.deepEqual(results[1].missingEntries, []);
    f.db.exec('ALTER TABLE prompts ADD COLUMN metadata TEXT; ALTER TABLE prompts ADD COLUMN updated_at TEXT;');
    f.db.prepare('UPDATE prompts SET metadata = ?, updated_at = ? WHERE id = 1')
      .run('{"worktreeProjection":{"state":"projected","at":"observation-only"}}', 'bookkeeping-only');
    await request('fixture', { identity: 'projection-bookkeeping', rowIds: [1] });
    assert.equal(results.length, 2, 'self-authored projection bookkeeping is not a correction');
  } finally { f.close(); }
});

test('cached log-spine parsing still merges fresh attribution, verification and terminal corrections', async () => {
  const f = fixture();
  try {
    writeFileSync(f.logPath, '| #8167 | ✅ | terminal | abc8167 | 2026-10-01 |\n');
    const first = { number: '8167', description: 'terminal', commit: 'abc8167',
      status: 'completed', sourceNode: 'NodeA', verificationStatus: 'pending' };
    assert.equal((await mergeCompletionLogProjectionOffThread([first], f.logPath))[0].status, 'completed');
    const correction = { ...first, status: 'partial', sourceNode: 'NodeB', verificationStatus: 'verified' };
    const result = (await mergeCompletionLogProjectionOffThread([correction], f.logPath))[0];
    assert.equal(result.status, 'partial');
    assert.equal(result.sourceNode, 'NodeB');
    assert.equal(result.verificationStatus, 'verified');
  } finally { f.close(); }
});

test('new rotated files and outside edits invalidate cached parsing without waiting for archive discovery TTL', async () => {
  const f = fixture();
  try {
    f.insert(1);
    assert.equal((await f.check()).missingEntries.length, 1);
    const rotated = join(f.root, 'COMPLETION_LOG.001.md');
    writeFileSync(rotated, '| #8167 | ✅ | external rotation | abc8167 | 2026-10-01 |\n');
    assert.equal((await f.check()).missingEntries.length, 0);
    const parse = () => parseCompletionEntriesOffThread(f.logPath, 0, undefined, { cache: true, skipNotesSanitize: true });
    assert.equal((await parse())[0].number, '8167');
    writeFileSync(rotated, '| #8168 | ⚠️ | external correction changed | abc8168 | 2026-10-01 |\n');
    assert.equal((await parse())[0].number, '8168');
    assert.equal((await f.check()).missingEntries.length, 1);
    rmSync(rotated);
    assert.equal((await parse()).length, 0);
  } finally { f.close(); }
});

test('worker failures retain a later real change and do not create an automatic retry', async () => {
  const started = deferred();
  const release = deferred();
  let checks = 0;
  let errors = 0;
  let publications = 0;
  const request = createCompletionLogReconciler({
    check: async () => {
      if (++checks === 1) { started.resolve(); await release.promise; throw new Error('worker unavailable'); }
      return { revision: 'recovered' };
    },
    publish: () => { publications++; },
    onError: () => { errors++; },
  });
  const first = request('fixture');
  await started.promise;
  void request('fixture', { identity: 'later-real-change' });
  release.resolve();
  await first;
  assert.equal(checks, 2);
  assert.equal(errors, 1);
  assert.equal(publications, 1);
});

test('server connects all existing change hooks and deletes the completion-log sweep', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /completionLogAccountingInterval|reconcileAllCompletionLogs/);
  for (const hook of ['startup', 'completion-log-write', 'completion-log-file-change', 'projection-publication']) {
    assert.ok(server.includes(`'${hook}'`), hook);
  }
  const eventPath = server.slice(server.indexOf('const _requestCompletionLogReconcile'), server.indexOf('// ── Finalize-reconciliation sweep'));
  assert.match(eventPath, /addProjectionInvalidationListener/);
  assert.doesNotMatch(eventPath, /setTimeout|setInterval/);
});
