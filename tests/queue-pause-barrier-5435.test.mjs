import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';

import {
  claimPromptForRunnerWithDb,
  getManualQueuePauseStateWithDb,
  setManualQueuePauseStateWithDb,
} from '../src/queue.js';

const ROOT = resolve(import.meta.dirname, '..');
const QUEUE_MODULE_URL = pathToFileURL(join(ROOT, 'src', 'queue.js')).href;

function openFixture(name = 'queue.db') {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-pause-5435-'));
  const path = join(dir, name);
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      metadata TEXT,
      coordinator_id INTEGER,
      cwd_override TEXT,
      sandbox_session_id TEXT,
      claimed_by TEXT,
      launch_state TEXT,
      lease_started_at TEXT,
      launch_attempt_id TEXT,
      source_queue_id INTEGER,
      expected_worktree TEXT,
      started_at TEXT,
      completed_at TEXT,
      error TEXT,
      stderr TEXT
    );
  `);
  return {
    db,
    path,
    close() {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function addRow(db, id, { project = 'orbit', status = 'pending' } = {}) {
  db.prepare('INSERT INTO prompts (id, project, status) VALUES (?, ?, ?)').run(id, project, status);
}

test('pause mutation is immediately visible to the already-running scheduler interface and API status reader', () => {
  const f = openFixture();
  try {
    assert.equal(getManualQueuePauseStateWithDb(f.db).paused, false);
    const apiWrite = setManualQueuePauseStateWithDb(f.db, true, { source: 'pause-api' });
    assert.equal(apiWrite.paused, true);
    assert.equal(getManualQueuePauseStateWithDb(f.db).paused, true);
    assert.equal(getManualQueuePauseStateWithDb(f.db).updatedBy, 'pause-api');
  } finally { f.close(); }
});

test('every queued dispatch source is blocked by the shared final claim barrier', () => {
  const f = openFixture();
  try {
    const sources = [
      'queue-runner', 'on-exit', 'watchdog', 'stale-watchdog',
      'retry', 'codex-clean-launch-retry', 'provider-fallback',
      'auth-resume', 'auth-retry', 'relay', 'dependency-release',
      'coordinator-recovery', 'clean-worktree-resolution',
    ];
    sources.forEach((source, index) => addRow(f.db, index + 1, { status: index % 3 === 0 ? 'queued' : index % 3 === 1 ? 'retrying' : 'pending' }));
    setManualQueuePauseStateWithDb(f.db, true, { source: 'test' });
    sources.forEach((source, index) => {
      const result = claimPromptForRunnerWithDb(f.db, index + 1, { source, maxParallel: 3, maxGlobalParallel: 8 });
      assert.equal(result.ok, false, source);
      assert.equal(result.reason, 'manual-pause', source);
    });
    assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM prompts WHERE status IN ('launching','running')").get().count, 0);
  } finally { f.close(); }
});

test('pausing after row selection but before the synchronous claim blocks the claim', () => {
  const f = openFixture();
  try {
    addRow(f.db, 1);
    const selected = f.db.prepare("SELECT id FROM prompts WHERE status = 'pending'").get();
    assert.equal(selected.id, 1);
    setManualQueuePauseStateWithDb(f.db, true, { source: 'pause-api' });
    const result = claimPromptForRunnerWithDb(f.db, selected.id, { source: 'queue-runner', maxParallel: 3 });
    assert.equal(result.reason, 'manual-pause');
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 1').get().status, 'pending');
  } finally { f.close(); }
});

test('running work can finalize while paused without advancing pending work', () => {
  const f = openFixture();
  try {
    addRow(f.db, 1, { status: 'running' });
    addRow(f.db, 2, { status: 'pending' });
    setManualQueuePauseStateWithDb(f.db, true, { source: 'pause-api' });
    f.db.prepare("UPDATE prompts SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = 1").run();
    assert.equal(claimPromptForRunnerWithDb(f.db, 2, { source: 'on-exit', maxParallel: 3 }).reason, 'manual-pause');
    assert.deepEqual(f.db.prepare('SELECT id, status FROM prompts ORDER BY id').all(), [
      { id: 1, status: 'completed' },
      { id: 2, status: 'pending' },
    ]);
  } finally { f.close(); }
});

test('pause survives restart and resume claims each eligible row exactly once', () => {
  const f = openFixture();
  try {
    addRow(f.db, 1);
    setManualQueuePauseStateWithDb(f.db, true, { source: 'pause-api' });
    f.db.close();
    const restarted = new Database(f.path);
    restarted.pragma('busy_timeout = 5000');
    assert.equal(getManualQueuePauseStateWithDb(restarted).paused, true);
    assert.equal(claimPromptForRunnerWithDb(restarted, 1, { source: 'queue-runner', maxParallel: 3 }).ok, false);
    setManualQueuePauseStateWithDb(restarted, false, { source: 'pause-api' });
    assert.equal(claimPromptForRunnerWithDb(restarted, 1, { source: 'queue-runner', maxParallel: 3 }).ok, true);
    assert.equal(claimPromptForRunnerWithDb(restarted, 1, { source: 'on-exit', maxParallel: 3 }).ok, false);
    restarted.close();
  } finally { f.close(); }
});

const WORKER_SOURCE = `
  const { parentPort, workerData } = require('node:worker_threads');
  const Database = require('better-sqlite3');
  (async () => {
    const queue = await import(workerData.queueModuleUrl);
    const db = new Database(workerData.path);
    db.pragma('busy_timeout = 5000');
    const ready = new Int32Array(workerData.ready);
    const start = new Int32Array(workerData.start);
    Atomics.add(ready, 0, 1);
    Atomics.notify(ready, 0);
    Atomics.wait(start, 0, 0);
    const result = queue.claimPromptForRunnerWithDb(db, workerData.rowId, {
      source: workerData.source,
      maxParallel: 3,
      maxGlobalParallel: 20,
    });
    db.close();
    parentPort.postMessage({ ok: result.ok, reason: result.reason });
  })().catch(error => { throw error; });
`;

async function simultaneousClaims(f, paused) {
  setManualQueuePauseStateWithDb(f.db, paused, { source: 'pause-api' });
  const readyBuffer = new SharedArrayBuffer(4);
  const startBuffer = new SharedArrayBuffer(4);
  const ready = new Int32Array(readyBuffer);
  const start = new Int32Array(startBuffer);
  const run = (rowId, source) => new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { path: f.path, rowId, source, queueModuleUrl: QUEUE_MODULE_URL, ready: readyBuffer, start: startBuffer },
    });
    worker.once('message', resolvePromise);
    worker.once('error', rejectPromise);
  });
  const resultsPromise = Promise.all([run(3, 'queue-runner'), run(4, 'on-exit')]);
  while (Atomics.load(ready, 0) < 2) await new Promise(resolveImmediate => setImmediate(resolveImmediate));
  Atomics.store(start, 0, 1);
  Atomics.notify(start, 0, 2);
  return resultsPromise;
}

test('simultaneous queue-runner and on-exit claims obey pause before the three-session cap', async () => {
  const f = openFixture();
  try {
    addRow(f.db, 1, { status: 'running' });
    addRow(f.db, 2, { status: 'running' });
    addRow(f.db, 3);
    addRow(f.db, 4);

    const paused = await simultaneousClaims(f, true);
    assert.equal(paused.filter(result => result.ok).length, 0);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM prompts WHERE status IN ('launching','running')").get().count, 2);

    const resumed = await simultaneousClaims(f, false);
    assert.equal(resumed.filter(result => result.ok).length, 1);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM prompts WHERE status IN ('launching','running')").get().count, 3);
  } finally { f.close(); }
});

test('the authoritative claim preserves the global cap across projects', () => {
  const f = openFixture();
  try {
    addRow(f.db, 1, { project: 'orbit', status: 'running' });
    addRow(f.db, 2, { project: 'other', status: 'running' });
    addRow(f.db, 3, { project: 'orbit' });
    addRow(f.db, 4, { project: 'other' });
    assert.equal(claimPromptForRunnerWithDb(f.db, 3, {
      source: 'queue-runner', maxParallel: 3, maxGlobalParallel: 3,
    }).ok, true);
    assert.equal(claimPromptForRunnerWithDb(f.db, 4, {
      source: 'on-exit', maxParallel: 3, maxGlobalParallel: 3,
    }).ok, false);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM prompts WHERE status IN ('launching','running')").get().count, 3);
  } finally { f.close(); }
});

test('source architecture has one claim barrier and no queue-runner shadow config', () => {
  const queueSource = readFileSync(join(ROOT, 'src', 'queue.js'), 'utf8');
  const serverSource = readFileSync(join(ROOT, 'src', 'server.js'), 'utf8');
  assert.match(queueSource, /UPDATE prompts[\s\S]*SET status = 'launching'[\s\S]*queue_dispatch_control[\s\S]*manual_paused = 1/);
  assert.equal((queueSource.match(/SET status = 'launching'/g) || []).length, 1, 'queued-row claims must have one shared writer');
  const runner = serverSource.slice(serverSource.indexOf('function startQueueRunner()'), serverSource.indexOf('startQueueRunner();'));
  assert.doesNotMatch(runner, /const config = loadConfig\(\)/);
  assert.match(runner, /queueGetManualPauseState\(\)\.paused/);
  assert.match(serverSource, /app\.get\('\/api\/queue\/pause'[\s\S]*queueGetManualPauseState\(\)/);
  assert.match(serverSource, /app\.post\('\/api\/queue\/pause'[\s\S]*queueSetManualPauseState/);
  assert.doesNotMatch(serverSource, /executeApolloFallback/, '#8579: Orbit own model no longer runs queued tasks');
  assert.match(serverSource, /selected row=q\$\{selectedRow\.id\} but claim was rejected reason=\$\{rejectedClaim\.reason/);
  assert.match(queueSource, /onClaimRejected/);
  assert.doesNotMatch(queueSource, /if \(!claimed && now - last < 60_000\) return/);
  assert.match(serverSource, /Final pre-spawn re-check after asynchronous routing\/preflight work/);
  assert.doesNotMatch(serverSource, /launch_(?:pid|session_id)\s*=/, 'launch reset paths must only write columns owned by the prompts schema');
  const genericPtyLauncher = serverSource.slice(serverSource.indexOf('async function spawnAgentPtyAsChild'), serverSource.indexOf('async function spawnAgentPtyAsChild') + 2500);
  assert.doesNotMatch(genericPtyLauncher, /queueGetManualPauseState|holdQueuedDispatchForManualPause/, 'non-queue manual sessions must remain usable');
});
