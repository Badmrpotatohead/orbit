import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  runQueueDatabaseStartupMaintenance,
  settleAdvisoryVerificationRowsAsync,
} from '../src/queue-db-maintenance.js';
import { DatabaseSync } from './helpers/sqlite.mjs';

const HASH = 'd'.repeat(40);

function terminalReason(state = 'VERIFICATION_UNREPORTED') {
  return JSON.stringify({
    state,
    evidence: {
      verificationState: 'verification_unreported',
      verificationChecklist: [{ item: 'fixture', status: 'unreported', answered: false }],
    },
  });
}


// Board #23: the sweep PROPOSES and the caller publishes through the canonical
// verdict gate. These suites are about DISCOVERY — which rows are candidates,
// which are skipped and why, how many Git checks run, and when the sweep is
// allowed to start — so they supply a minimal publisher and leave the AUTHORITY
// contract (verdict_source / rank / write_seq / history / precedence) to
// tests/advisory-settlement-through-gate-6522.test.mjs, which asserts it against
// the real gate on a real queue database.
/** The sweep's counters, without the proposal list it now also returns. */
function counters({ settlements, ...rest } = {}) {
  return rest;
}

function fixturePublisher(db) {
  const update = db.prepare(`UPDATE prompts
       SET status = 'completed', verdict = 'shipped', terminal_reason = @terminal_reason
     WHERE id = @id`);
  return ({ id, terminalReason }) => update.run({
    id,
    terminal_reason: JSON.stringify(terminalReason),
  }).changes > 0;
}

function buildDatabase() {
  const db = new DatabaseSync(':memory:');
  db.transaction = fn => fn;
  db.pragma = () => 0;
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY,
    project TEXT,
    status TEXT,
    verdict TEXT,
    commit_verified_hash TEXT,
    terminal_reason TEXT,
    stderr TEXT
  )`);
  const insert = db.prepare(`INSERT INTO prompts
    (id, project, status, verdict, commit_verified_hash, terminal_reason)
    VALUES (?, 'orbit', 'partial', 'partial', ?, ?)`);
  insert.run(1, HASH, terminalReason());
  insert.run(2, HASH, terminalReason());
  insert.run(3, HASH, terminalReason('VERIFICATION_FAILED'));
  return db;
}

function successfulAsyncGit(calls) {
  return async (_root, args) => {
    calls.push(args);
    await new Promise(resolve => setImmediate(resolve));
    return args[0] === 'merge-base'
      ? { status: 0, stdout: '' }
      : { status: 0, stdout: HASH };
  };
}

test('#6358 advisory settlement yields, coalesces Git checks, and restores verification-failed rows', async () => {
  const db = buildDatabase();
  try {
    const calls = [];
    let heartbeatObserved = false;
    setImmediate(() => { heartbeatObserved = true; });

    const result = await settleAdvisoryVerificationRowsAsync(db, {
      projectRoot: '/fixture',
      runGit: successfulAsyncGit(calls),
      publishSettlement: fixturePublisher(db),
    });

    assert.equal(heartbeatObserved, true, 'the event loop must run while Git reachability is checked');
    assert.equal(calls.length, 3, 'duplicate project/ref/hash checks must share one reachability result');
    assert.deepEqual(counters(result), {
      candidates: 3,
      settled: 3,
      skippedUnreachable: 0,
      skippedFailed: 0,
      skippedUnparseable: 0,
      total: 3,
    });
  } finally {
    db.close();
  }
});

test('#6260 startup maintenance defers advisory Git until dashboard readiness', async () => {
  const db = buildDatabase();
  try {
    const calls = [];
    let releaseDashboard;
    const dashboardReady = new Promise(resolve => { releaseDashboard = resolve; });
    let settlementFinished;
    const finished = new Promise(resolve => { settlementFinished = resolve; });
    const result = runQueueDatabaseStartupMaintenance(db, {
      projectRoot: '/fixture',
      deferAdvisoryVerificationSettlementUntil: dashboardReady,
      publishAdvisorySettlement: fixturePublisher(db),
      runGitAsync: successfulAsyncGit(calls),
      log: message => {
        if (message.includes('advisory verification settlement: candidates=')) settlementFinished();
      },
    });

    assert.equal(result.advisoryVerificationSettlementDeferred, true);
    assert.equal(calls.length, 0, 'startup may not begin advisory Git before the readiness gate opens');
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 1').get().status, 'partial');

    releaseDashboard();
    await finished;
    assert.equal(calls.length, 3);
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 1').get().status, 'completed');
  } finally {
    db.close();
  }
});

test('#6260 startup wiring cannot call synchronous advisory Git', () => {
  const maintenanceSource = readFileSync(new URL('../src/queue-db-maintenance.js', import.meta.url), 'utf8');
  const start = maintenanceSource.indexOf('export function runQueueDatabaseStartupMaintenance');
  const startupBody = maintenanceSource.slice(start);
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

  assert.doesNotMatch(startupBody, /settleAdvisoryVerificationRows\s*\(/);
  assert.doesNotMatch(startupBody, /spawnSync\s*\(/);
  assert.match(serverSource, /deferAdvisoryVerificationSettlementUntil:\s*_dashboardReadyPromise/);
});
