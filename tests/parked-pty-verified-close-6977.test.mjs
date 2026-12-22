import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  requestVerifiedParkedPtyClose,
  PARKED_PTY_CLOSE_MAX_ATTEMPTS,
} from '../src/parked-pty-close.js';
import { terminateVerifiedRunnerIdentity } from '../src/verified-process-runtime.js';
import {
  attachProcessIdentity,
  ensureProcessOwnershipSchema,
  establishLaunchIntent,
} from '../src/verified-process-ownership.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';

function createTestDb(queueRowId = 6977) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE IF NOT EXISTS worktree_run_lifecycle (
      queue_row_id INTEGER PRIMARY KEY,
      project TEXT,
      pid INTEGER,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  ensureProcessOwnershipSchema(db);
  const tuple = {
    queueRowId,
    project: 'orbit',
    runToken: randomUUID(),
    launchAttemptId: randomUUID(),
    sessionId: `orbit--q${queueRowId}`,
    runnerType: 'codex',
    serverInstanceId: randomUUID(),
    leaseDeadline: new Date(Date.now() + 60_000).toISOString(),
    maxAttemptDeadline: new Date(Date.now() + 120_000).toISOString(),
  };
  const intent = establishLaunchIntent(db, tuple);
  attachProcessIdentity(db, {
    queueRowId,
    intentToken: intent.intentToken,
    pid: 12345,
    processStartIdentity: '12345:parked-pty-test',
    registrationEvidence: { test: true },
  });
  return db;
}

function settleOnExit(row, entry) {
  if (entry._ptyDetectorCloseRequested && entry._ptyDetectorExitCode === 0) {
    row.status = 'shipped';
    row.completed = true;
  }
}

test('parked entry without wrapper close method uses verified identity and settles on exit', async () => {
  const db = createTestDb();
  const row = { status: 'running', completed: false };
  const entry = { pid: 12345, _child: { pid: 12345 } };
  let alive = true;
  const signals = [];
  let verifyCalls = 0;
  const result = await requestVerifiedParkedPtyClose({
    entry,
    queueRowId: 6977,
    reason: 'both-signals',
    detectorExitCode: 0,
    currentOwner: () => row.status === 'running',
    db,
    terminateIdentity: (database, identity, options) => terminateVerifiedRunnerIdentity(database, identity, {
      ...options,
      graceMs: 0,
      verifyImpl: async () => {
        verifyCalls += 1;
        return verifyCalls === 1 && alive
          ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS
          : PROCESS_IDENTITY_RESULTS.DEAD;
      },
    }),
    signalVerifiedRunner: async (_entry, pid, signal) => {
      signals.push({ pid, signal });
      alive = false;
      return true;
    },
    isProcessAlive: () => alive,
    graceMs: 0,
  });

  assert.equal(typeof entry._child._requestPtyCompletionClose, 'undefined');
  assert.equal(result.ok, true);
  assert.deepEqual(signals, [{ pid: 12345, signal: 'SIGTERM' }]);
  assert.equal(entry._ptyDetectorCloseRequested, true);
  settleOnExit(row, entry);
  assert.deepEqual(row, { status: 'shipped', completed: true });
  db.close();
});

test('surviving graceful close escalates through SIGKILL and then settles on exit', async () => {
  const db = createTestDb();
  const row = { status: 'running', completed: false };
  const entry = { pid: 12345, _child: { pid: 12345 } };
  let alive = true;
  const signals = [];
  const forceSignals = [];
  const result = await requestVerifiedParkedPtyClose({
    entry,
    queueRowId: 6977,
    reason: 'hard-ceiling',
    detectorExitCode: 0,
    currentOwner: () => row.status === 'running',
    db,
    terminateIdentity: (database, identity, options) => terminateVerifiedRunnerIdentity(database, identity, {
      ...options,
      graceMs: 0,
      verifyImpl: async () => alive
        ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS
        : PROCESS_IDENTITY_RESULTS.DEAD,
      forceKillImpl: async (pid) => {
        forceSignals.push({ pid, signal: 'SIGKILL' });
        alive = false;
        return true;
      },
    }),
    signalVerifiedRunner: async (_entry, pid, signal) => {
      signals.push({ pid, signal });
      return true;
    },
    isProcessAlive: () => alive,
    graceMs: 0,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(signals, [{ pid: 12345, signal: 'SIGTERM' }]);
  assert.deepEqual(forceSignals, [{ pid: 12345, signal: 'SIGKILL' }]);
  assert.equal(alive, false);
  assert.equal(entry._ptyDetectorCloseRequested, true);
  settleOnExit(row, entry);
  assert.equal(row.status, 'shipped');
  assert.equal(row.completed, true);
  db.close();
});

test('no-mechanism path logs every bounded attempt and never latches close requested', async () => {
  const entry = { pid: null, _child: null };
  const logs = [];
  let terminationCalls = 0;
  for (let attempt = 1; attempt <= PARKED_PTY_CLOSE_MAX_ATTEMPTS; attempt += 1) {
    const result = await requestVerifiedParkedPtyClose({
      entry,
      queueRowId: 6977,
      reason: 'both-signals',
      detectorExitCode: 0,
      currentOwner: () => true,
      db: {},
      terminateIdentity: async () => { terminationCalls += 1; return { ok: true }; },
      signalVerifiedRunner: async () => true,
      isProcessAlive: () => false,
      graceMs: 0,
      log: (line) => logs.push(line),
    });
    assert.equal(result.reason, 'no-termination-mechanism');
    assert.equal(entry._ptyDetectorCloseRequested, undefined);
  }

  assert.equal(terminationCalls, 0);
  assert.equal(entry._ptyDetectorCloseExhausted, true);
  assert.equal(logs.filter(line => line.includes('NO TERMINATION MECHANISM')).length, PARKED_PTY_CLOSE_MAX_ATTEMPTS);
  assert.match(logs[0], /_requestPtyCompletionClose=absent/);
  assert.match(logs[0], /_child=absent/);
  assert.match(logs[0], /isProcessAlive=false/);
  assert.match(logs[0], /pid=missing/);
  assert.match(logs.at(-1), /retries exhausted/);
});
