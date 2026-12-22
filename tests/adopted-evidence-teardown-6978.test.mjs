import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  planAdoptedEvidenceTeardown,
  requestTerminalEvidenceTeardown,
} from '../src/adopted-evidence-teardown.js';
import { terminateVerifiedRunnerIdentity } from '../src/verified-process-runtime.js';
import {
  attachProcessIdentity,
  ensureProcessOwnershipSchema,
  establishLaunchIntent,
} from '../src/verified-process-ownership.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';

const QUEUE_ROW_ID = 6978;
const PID = 16978;
const PARK_MAX_MS = 1_800_000;
const BACKSTOP_MS = PARK_MAX_MS * 2;

function createTestDb() {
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
  const intent = establishLaunchIntent(db, {
    queueRowId: QUEUE_ROW_ID,
    project: 'orbit',
    runToken: randomUUID(),
    launchAttemptId: randomUUID(),
    sessionId: `orbit--q${QUEUE_ROW_ID}`,
    runnerType: 'codex',
    serverInstanceId: randomUUID(),
    leaseDeadline: new Date(Date.now() + 60_000).toISOString(),
    maxAttemptDeadline: new Date(Date.now() + 120_000).toISOString(),
  });
  attachProcessIdentity(db, {
    queueRowId: QUEUE_ROW_ID,
    intentToken: intent.intentToken,
    pid: PID,
    processStartIdentity: `${PID}:adopted-evidence-test`,
    registrationEvidence: { test: true },
  });
  return db;
}

async function terminateFixture({ entry, evidenceAtMs = 9_000, nowMs = 10_000 }) {
  const db = createTestDb();
  const row = {
    id: QUEUE_ROW_ID,
    status: 'running',
    report_seen_at: 'persisted',
    report_status: 'Shipped',
    commit_verified_hash: 'a'.repeat(40),
  };
  const logs = [];
  const signals = [];
  let alive = true;
  let verifyCalls = 0;
  const result = await requestTerminalEvidenceTeardown({
    row,
    entry,
    sessionId: `orbit--q${QUEUE_ROW_ID}`,
    terminalGradeEvidence: true,
    evidenceAtMs,
    nowMs,
    backstopMs: BACKSTOP_MS,
    requested: new Set(),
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
    graceMs: 0,
    log: line => logs.push(line),
  });
  return { db, row, result, logs, signals, alive };
}

function settleOnExit(row, result, alive) {
  if (result.ok && !alive) row.status = 'shipped';
}

test('hydrated adopted entry with a child requests verified teardown and then settles', async () => {
  const entry = {
    pid: PID,
    exitCode: null,
    _child: { pid: PID },
    _recoveredFromPidRegistry: true,
  };
  const fixture = await terminateFixture({ entry });

  assert.equal(fixture.result.ok, true);
  assert.equal(fixture.result.action, 'terminate');
  assert.equal(fixture.result.reason, 'adopted-entry-has-no-generation-teardown-owner');
  assert.deepEqual(fixture.signals, [{ pid: PID, signal: 'SIGTERM' }]);
  assert.equal(fixture.alive, false);
  settleOnExit(fixture.row, fixture.result, fixture.alive);
  assert.equal(fixture.row.status, 'shipped');
  assert.match(fixture.logs.join('\n'), /decision=teardown reason=adopted-entry-has-no-generation-teardown-owner/);
  assert.match(fixture.logs.join('\n'), /decision=teardown-accepted/);
  fixture.db.close();
});

test('Scenario D same-generation stream owner defers to its normal parked reap', async () => {
  const logs = [];
  let terminationCalls = 0;
  const result = await requestTerminalEvidenceTeardown({
    row: { id: QUEUE_ROW_ID },
    entry: { pid: PID, exitCode: null, _child: { pid: PID }, _ptyParkEvidenceScheduled: true },
    sessionId: `orbit--q${QUEUE_ROW_ID}`,
    terminalGradeEvidence: true,
    evidenceAtMs: 9_000,
    nowMs: 10_000,
    backstopMs: BACKSTOP_MS,
    requested: new Set(),
    db: {},
    terminateIdentity: async () => { terminationCalls += 1; return { ok: true }; },
    signalVerifiedRunner: async () => true,
    graceMs: 0,
    log: line => logs.push(line),
  });

  assert.equal(result.ok, false);
  assert.equal(result.action, 'defer');
  assert.equal(result.reason, 'same-generation-stream-teardown-owner');
  assert.equal(terminationCalls, 0);
  assert.match(logs.join('\n'), /decision=defer reason=same-generation-stream-teardown-owner/);
});

test('latched parked detector cannot exempt a live process and the backstop fires', async () => {
  const entry = {
    pid: PID,
    exitCode: null,
    _child: { pid: PID },
    _ptyParkEvidenceScheduled: true,
    _ptyDetectorCloseRequested: true,
  };
  const recent = planAdoptedEvidenceTeardown({
    entry,
    terminalGradeEvidence: true,
    evidenceAtMs: 9_000,
    nowMs: 10_000,
    backstopMs: BACKSTOP_MS,
  });
  assert.equal(recent.action, 'terminate');
  assert.equal(recent.reason, 'parked-detector-close-already-latched');

  const nowMs = 10_000_000;
  const fixture = await terminateFixture({
    entry,
    evidenceAtMs: nowMs - BACKSTOP_MS,
    nowMs,
  });

  assert.equal(fixture.result.ok, true);
  assert.equal(fixture.result.reason, 'terminal-evidence-backstop-expired');
  assert.deepEqual(fixture.signals, [{ pid: PID, signal: 'SIGTERM' }]);
  fixture.db.close();
});

test('terminal-evidence backstop overrides a repainting same-generation TUI', async () => {
  const nowMs = 10_000_000;
  const entry = {
    pid: PID,
    exitCode: null,
    _child: { pid: PID, _ptyRunState: { lastWorkingAt: nowMs } },
    _ptyParkEvidenceScheduled: true,
    lastActivityTime: nowMs,
  };
  const fixture = await terminateFixture({
    entry,
    evidenceAtMs: nowMs - BACKSTOP_MS,
    nowMs,
  });

  assert.equal(fixture.result.ok, true);
  assert.equal(fixture.result.reason, 'terminal-evidence-backstop-expired');
  assert.deepEqual(fixture.signals, [{ pid: PID, signal: 'SIGTERM' }]);
  fixture.db.close();
});

test('server wiring keeps the backstop relative to the parked ceiling and excludes raw activity', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const policy = readFileSync(new URL('../src/adopted-evidence-teardown.js', import.meta.url), 'utf8');
  assert.match(
    server,
    /const ADOPTED_EVIDENCE_TEARDOWN_BACKSTOP_MS = PTY_COMPLETION_PARK_MAX_MS \* 2;/,
  );
  assert.match(server, /terminateIdentity: terminateVerifiedRunnerIdentity/);
  assert.doesNotMatch(policy, /lastActivityTime|last_stream_activity_at|lastWorkingAt/);
  assert.equal(
    planAdoptedEvidenceTeardown({
      entry: { pid: PID, exitCode: null, _child: { pid: PID } },
      terminalGradeEvidence: true,
      evidenceAtMs: 1,
      nowMs: BACKSTOP_MS + 1,
      backstopMs: BACKSTOP_MS,
    }).action,
    'terminate',
  );
});
