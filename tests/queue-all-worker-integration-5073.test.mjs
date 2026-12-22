import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { orbitDir, queueDb } from '../src/paths.js';
import { createQueueAllDbReader, openQueueAllReadOnlyDb } from '../src/queue-all-worker-db.js';
import {
  buildQueueAllOffThread,
  canonicalQueueAllRequestKey,
  queueAllBuildWorkerHealth,
  resetQueueAllBuildWorkerForTests,
} from '../src/queue-all-build-worker-client.js';

const SQLITE_ABI = '130';
const ABI_SKIP = process.versions.modules === SQLITE_ABI
  ? false
  : `better-sqlite3 is compiled for Electron NODE_MODULE_VERSION ${SQLITE_ABI}; plain Node provides ${process.versions.modules}`;
const sqliteTest = (name, fn) => test(name, { skip: ABI_SKIP }, fn);

sqliteTest('read-only worker database rejects a write and holds all reads in one snapshot', () => {
  const db = openQueueAllReadOnlyDb(queueDb);
  try {
    const reader = createQueueAllDbReader(db);
    assert.equal(reader.assertReadOnly(), true);
    assert.throws(() => reader.attemptWriteForTest(), /read.?only|readonly|attempt to write/i);
    const snapshot = reader.readSnapshot({ activeOnly: true, showAll: false, days: 1 });
    assert.ok(Array.isArray(snapshot.rows));
    assert.ok(Number.isInteger(snapshot.total));
  } finally {
    db.close();
  }
});

sqliteTest('singleton worker builds and transfers the real queue payload', async t => {
  t.after(() => resetQueueAllBuildWorkerForTests());
  const params = { activeOnly: true, showAll: false, days: 1, tab: 'active', limit: 5 };
  const input = { params, nowMs: Date.now(), config: { projects: {} }, activeProcesses: [], dismissedIds: [] };
  const result = await buildQueueAllOffThread(input, { requestKey: canonicalQueueAllRequestKey(params) });
  const payload = JSON.parse(result.bodyBuffer);
  assert.equal(payload.activeOnly, true);
  assert.ok(Array.isArray(payload.items));
  assert.equal(result.bodyBuffer.byteLength, result.payloadBytes);
  assert.equal(queueAllBuildWorkerHealth().state, 'healthy');
});

sqliteTest('timeout recycles the slow worker and the next build starts cleanly', async t => {
  t.after(() => resetQueueAllBuildWorkerForTests());
  const params = { activeOnly: true, showAll: false, days: 1, tab: 'active', limit: 5 };
  const input = { params, nowMs: Date.now(), config: { projects: {} }, activeProcesses: [], dismissedIds: [] };
  const requestKey = canonicalQueueAllRequestKey(params, 'timeout-test');
  await assert.rejects(
    buildQueueAllOffThread(input, { requestKey, op: 'hang-for-test', timeoutMs: 50 }),
    /timed out/i,
  );
  assert.equal(queueAllBuildWorkerHealth().state, 'slow');
  assert.equal(queueAllBuildWorkerHealth().restarts, 1);
  assert.equal(queueAllBuildWorkerHealth().running, false);
  assert.equal(queueAllBuildWorkerHealth().pending, 0);

  const recovered = await buildQueueAllOffThread(input, {
    requestKey: canonicalQueueAllRequestKey(params, 'timeout-recovery'),
  });
  assert.equal(JSON.parse(recovered.bodyBuffer).activeOnly, true);
  assert.equal(queueAllBuildWorkerHealth().state, 'healthy');
  assert.equal(queueAllBuildWorkerHealth().restarts, 1);
});

sqliteTest('Needs You snapshot is projected by the read-only worker without touching the main thread', async t => {
  const fixturePath = join(process.cwd(), 'tests', `.needs-you-worker-5073-${randomUUID()}.db`);
  const fixture = new Database(fixturePath);
  fixture.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT,
      authoritative_prompt_number TEXT, status TEXT, metadata TEXT, error TEXT,
      terminal_reason TEXT, needs_input_question TEXT, next_recheck_at TEXT,
      integrated_commit_hash TEXT, integration_push_state TEXT, push_confirmed_at TEXT,
      push_error TEXT, push_result TEXT, commit_verified_hash TEXT,
      reported_commit_hash TEXT, verdict_source TEXT, report_summary TEXT,
      report_seen_at TEXT, report_status TEXT, completed_at TEXT, started_at TEXT,
      created_at TEXT, updated_at TEXT, depends_on TEXT, run_commit_hash TEXT,
      content TEXT
    );
    CREATE TABLE autonomy_stall_incidents (
      id INTEGER PRIMARY KEY, condition_id TEXT, instance_key TEXT, project TEXT,
      entity TEXT, diagnosis TEXT, metadata_json TEXT, alarmed_at TEXT,
      cleared_at TEXT, suppressed_at TEXT, suppressed_by TEXT, suppression_reason TEXT
    );
    CREATE TABLE mechanical_stall_heals (id INTEGER PRIMARY KEY, evidence_json TEXT);
    CREATE TABLE needs_you_dismissals (id INTEGER PRIMARY KEY, dismissed_at TEXT);
    INSERT INTO prompts (id, project, prompt_number, status, needs_input_question, content)
      VALUES (1, 'orbit', '1', 'needs_input', 'Choose', 'Action required');
    INSERT INTO prompts (id, project, prompt_number, status, content)
      VALUES (2, 'orbit', '2', 'completed', 'Historical row');
    INSERT INTO autonomy_stall_incidents
      (id, condition_id, instance_key, project, entity, diagnosis, metadata_json, alarmed_at)
      VALUES (10, 'queue-idle-with-capacity', 'idle', 'orbit', 'Queue', 'Idle', '{}', '2026-01-01');
    INSERT INTO mechanical_stall_heals (id, evidence_json)
      VALUES (1, '{"au1Alarm":{"incidentId":10}}');
  `);
  fixture.close();

  const worker = new Worker(new URL('../src/queue-all-build-worker.js', import.meta.url), {
    workerData: { dbPath: fixturePath, qaDbPath: join(orbitDir, 'missing-qa-fixture.db'), orbitDir }, execArgv: [],
  });
  t.after(async () => {
    await worker.terminate();
    rmSync(fixturePath, { force: true });
  });
  const result = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Needs You fixture worker timed out')), 10_000);
    worker.once('error', error => { clearTimeout(timeout); reject(error); });
    worker.once('message', message => {
      clearTimeout(timeout);
      message.error ? reject(new Error(message.error.message)) : resolve(message.result);
    });
    worker.postMessage({
      id: 1,
      op: 'read-needs-you-snapshot',
      requestKey: 'needs-you-fixture',
      inputSignature: 'needs-you-fixture',
      input: { candidateStatuses: ['needs_input'] },
    });
  });
  assert.deepEqual(result.rows.map(row => row.id), [1]);
  assert.deepEqual(result.incidents, []);
  assert.deepEqual(result.resolvedIncidents, []);
  assert.deepEqual(result.dismissedAlarmRows, []);
  assert.deepEqual(result.dismissals, []);
});

sqliteTest('900+ row build and transferable response stay below the main-loop block budget', async t => {
  const fixturePath = join(process.cwd(), 'tests', `.queue-all-5073-${randomUUID()}.db`);
  const fixture = new Database(fixturePath);
  fixture.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, prompt_number INTEGER, content TEXT,
      status TEXT, created_at TEXT, updated_at TEXT, started_at TEXT,
      completed_at TEXT, coordinator_id INTEGER
    )
  `);
  const insert = fixture.prepare('INSERT INTO prompts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  fixture.transaction(() => {
    for (let i = 1; i <= 950; i += 1) {
      insert.run(i, 'orbit', 4000 + i, `[Orbit] Prompt #${4000 + i} — ${'large-note-'.repeat(90)}`, 'pending', '2026-07-12 11:00:00', null, null, null, null);
    }
  })();
  fixture.close();

  const worker = new Worker(new URL('../src/queue-all-build-worker.js', import.meta.url), {
    workerData: { dbPath: fixturePath, qaDbPath: join(orbitDir, 'missing-qa-fixture.db'), orbitDir }, execArgv: [],
  });
  t.after(async () => {
    await worker.terminate();
    rmSync(fixturePath, { force: true });
  });
  let previous = performance.now();
  let maxGap = 0;
  const ticker = setInterval(() => {
    const current = performance.now();
    maxGap = Math.max(maxGap, current - previous);
    previous = current;
  }, 2);
  const result = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('fixture worker timed out')), 10_000);
    worker.once('error', error => { clearTimeout(timeout); reject(error); });
    worker.once('message', message => {
      clearTimeout(timeout);
      message.error ? reject(new Error(message.error.message)) : resolve(message.result);
    });
    worker.postMessage({
      id: 1, op: 'build', requestKey: 'perf', inputSignature: 'perf',
      input: {
        params: { activeOnly: true, showAll: false, days: 1, tab: 'active', limit: 1000 },
        nowMs: NOW_FOR_PERF, config: { projects: { orbit: { display_name: 'Orbit' } } },
        activeProcesses: [], dismissedIds: [],
      },
    });
  }).finally(() => clearInterval(ticker));
  assert.equal(result.itemCount, 950);
  assert.ok(result.payloadBytes > 100_000);
  assert.ok(maxGap < 200, `main event loop gap ${maxGap.toFixed(1)}ms exceeded 200ms`);
});

const NOW_FOR_PERF = Date.parse('2026-07-12T12:00:00.000Z');
