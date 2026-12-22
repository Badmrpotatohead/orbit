import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import express from 'express';
import { openNativeDatabase } from '../src/db-driver.js';
import { observeExit } from '../src/exit-shadow.js';
import { reduceExitEvents, mountExitShadowDiagnostic, appendExitObservation } from '../src/exit-shadow-store.js';

test('receipt replay and crash before acknowledgement imply no terminal outcome', () => {
  const receipt = { kind: 'receipt' };
  const snapshot = reduceExitEvents([receipt]);
  assert.deepEqual(reduceExitEvents([receipt, receipt]), snapshot);
  assert.equal(snapshot.received, true);
  assert.equal(snapshot.acknowledged, false);
  assert.equal(snapshot.terminal, null);
  assert.deepEqual(reduceExitEvents([{ kind: 'ack' }]).issues, ['ack-without-receipt']);
  assert.deepEqual(reduceExitEvents([{ kind: 'ack' }, receipt]).issues, []);
});

test('late conflicting settlement preserves the first outcome and reports both', () => {
  const state = reduceExitEvents([{ kind: 'receipt' }, { kind: 'settle', status: 'partial' },
    { kind: 'settle', status: 'completed' }]);
  assert.equal(state.terminal, 'partial');
  assert.deepEqual(state.statuses, ['partial', 'completed']);
  assert.deepEqual(state.issues, ['conflicting-settlements']);
});

test('operator sees deduplicated worker facts, drift and attempt replacement via diagnostics', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'exit-shadow-'));
  const path = join(dir, 'queue.db');
  const queue = openNativeDatabase(path);
  const app = express();
  mountExitShadowDiagnostic(app, (_req, _res, next) => next(), () => queue);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/diagnostics/exit-shadow?rowId=';
  queue.exec("CREATE TABLE prompts(id INTEGER PRIMARY KEY, launch_attempt_id TEXT, status TEXT); INSERT INTO prompts VALUES(1,'a','partial')");
  assert.equal((await fetch(url + 'bad')).status, 400);
  const read = async () => {
    const response = await fetch(url + '1');
    const body = await response.json();
    if (response.status === 503 && body.code === 'SQLITE_BUSY') return [];
    assert.equal(response.status, 200, JSON.stringify(body));
    return body.comparisons;
  };
  assert.deepEqual(await read(), []);
  const event = { eventId: 'e', grant: { launchAttemptId: 'a', queueRowId: 1 } };
  for (const kind of ['receipt', 'receipt', 'ack', 'settle']) observeExit(path, event, kind, kind === 'settle' ? 'partial' : '');
  let result;
  for (let i = 0; i < 200; i++) {
    [result] = await read();
    if (result?.state.terminal) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(result?.events.length, 3);
  assert.deepEqual(result.state.issues, []);
  queue.exec("UPDATE prompts SET status='completed'");
  assert.deepEqual((await read())[0].state.issues, ['terminal-status-mismatch']);
  appendExitObservation(path, { rowId: 1, attempt: 'a', eventId: 'e', kind: 'settle', status: 'completed' });
  queue.exec("UPDATE prompts SET launch_attempt_id='b'");
  const [old] = await read();
  assert.equal(old.current, false);
  assert.equal(old.actual, null);
  assert.deepEqual(old.state.issues, ['conflicting-settlements']);
});

test('an append prunes the retained tail without a timer', t => {
  const dir = mkdtempSync(join(tmpdir(), 'exit-shadow-retention-'));
  const path = join(dir, 'queue.db');
  const queue = openNativeDatabase(path);
  t.after(() => { queue.close(); rmSync(dir, { recursive: true, force: true }); });
  queue.exec('CREATE TABLE prompts(id INTEGER PRIMARY KEY, launch_attempt_id TEXT, status TEXT)');
  const fact = { rowId: 1, attempt: 'a', eventId: 'first', kind: 'receipt', status: '' };
  appendExitObservation(path, fact);
  const db = openNativeDatabase(path + '.exit-shadow.db');
  try {
    db.exec(`WITH RECURSIVE seq(n) AS (VALUES(2) UNION ALL SELECT n+1 FROM seq WHERE n<5000)
      INSERT INTO exit_events(row_id,attempt,event_id,kind,status,observed_ms)
      SELECT n,'a','fill','receipt','',0 FROM seq`);
    appendExitObservation(path, { ...fact, eventId: 'last', rowId: 5001 });
    assert.deepEqual(db.prepare('SELECT count(*) AS count, min(id) AS oldest FROM exit_events').get(),
      { count: 5000, oldest: 2 });
  } finally { db.close(); }
});
