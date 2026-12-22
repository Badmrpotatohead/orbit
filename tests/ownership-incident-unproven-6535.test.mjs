// #6535 — an unprovable refusal must not permanently quarantine a live runner.
//
// MEASURED 2026-08-20, q10812 and q10810. At 18:46:18 a termination attempt was
// refused `process-identity-unknown` — the Windows process inspector timed out
// under event-loop pressure (eventLoopMaxMs 2090, activeAgents 9). That refusal
// wrote ownership_state = 'incident'. Eight seconds later, and for the next hour,
// every attempt returned `ownership-state-invalid`, because `incident` is a SINK:
//
//   - verifyOwnership's state gate accepts only registered|verified
//   - releaseProcessOwnership's UPDATE lists only intent|registered|verified, so
//     even a natural exit could not clear it
//   - reconcilePriorInstanceProcesses queries only intent|registered|verified, so
//     startup could not see the row either
//
// Orbit could not kill its own child. At 19:43:48 its shutdown protocol reported
// verifiedTermination: [], survivors: 3, complete: false — and restarted anyway.
// The runners never exited, so handleProcessExit never ran, so integration never
// ran, and their commits stranded on run/qNNNN.
//
// The distinction the code misses: an incident is a PROOF of contradiction.
// `process-identity-unknown` and `database-error` prove nothing — they say the
// inspector could not answer THIS TIME. Quarantining on them makes a transient
// timeout permanent.
//
// The signal is still refused either way: nothing is killed on unproven identity,
// so the protection this guard exists for is unchanged. The row simply stays
// verifiable, and the next attempt ~90s later re-probes instead of reading a
// frozen verdict.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  ensureProcessOwnershipSchema,
  OWNERSHIP_STATES,
  establishLaunchIntent,
  attachProcessIdentity,
  terminateVerifiedOrbitProcess,
} from '../src/verified-process-ownership.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';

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
  return db;
}

function baseTuple() {
  return {
    queueRowId: 1,
    project: 'test-project',
    runToken: randomUUID(),
    launchAttemptId: randomUUID(),
    sessionId: randomUUID(),
    runnerType: 'claude-code',
    serverInstanceId: randomUUID(),
    leaseDeadline: new Date(Date.now() + 4 * 3600 * 1000).toISOString(),
    maxAttemptDeadline: new Date(Date.now() + 8 * 3600 * 1000).toISOString(),
  };
}

function registerProcess(db, tuple, pid, startIdentity) {
  const intent = establishLaunchIntent(db, tuple);
  attachProcessIdentity(db, {
    queueRowId: tuple.queueRowId,
    intentToken: intent.intentToken,
    pid,
    processStartIdentity: startIdentity,
    registrationEvidence: { test: true },
  });
}

function stateOf(db, queueRowId) {
  return db.prepare('SELECT ownership_state FROM runner_process_ownership WHERE queue_row_id = ?')
    .get(queueRowId)?.ownership_state;
}

function makeKiller() {
  const calls = [];
  const fn = (pid, signal) => { calls.push({ pid, signal }); return true; };
  fn.calls = calls;
  return fn;
}

// Returns each queued result in turn, so one probe can fail and the next succeed.
function sequenceVerifier(...results) {
  let i = 0;
  return async () => results[Math.min(i++, results.length - 1)];
}

const nullLog = () => {};
const IDENTITY = '12345:2026-08-17T00:00:00Z';

describe('#6535 unprovable refusals must not quarantine', () => {
  it('a probe timeout refuses the signal WITHOUT quarantining the record', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, IDENTITY);

    const result = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'liveness-watchdog', policy: 'test',
      killImpl: makeKiller(),
      verifyImpl: sequenceVerifier(PROCESS_IDENTITY_RESULTS.UNKNOWN),
      graceMs: 10, log: nullLog,
    });

    // The signal is still refused — nothing may be killed on unproven identity.
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'process-identity-unknown');

    // ...but the record must remain verifiable. THIS IS THE ASSERTION THAT FAILS TODAY.
    assert.notEqual(
      stateOf(db, tuple.queueRowId),
      OWNERSHIP_STATES.INCIDENT,
      'an inspector that could not answer is not proof of contradiction; quarantining here makes a transient timeout permanent',
    );
    db.close();
  });

  it('a later attempt can still terminate after a transient probe failure', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, IDENTITY);
    const killer = makeKiller();

    // Attempt 1: inspector times out. Attempt 2 (~90s later in production): it answers.
    const verifier = sequenceVerifier(
      PROCESS_IDENTITY_RESULTS.UNKNOWN,
      PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    );
    const first = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'liveness-watchdog', policy: 'test',
      killImpl: killer, verifyImpl: verifier, graceMs: 10, log: nullLog,
    });
    assert.equal(first.ok, false);

    const second = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'liveness-watchdog', policy: 'test',
      killImpl: killer, verifyImpl: verifier, graceMs: 10, log: nullLog,
    });
    assert.equal(second.ok, true, 'the runner must still be killable after a transient probe failure');
    assert.equal(stateOf(db, tuple.queueRowId), OWNERSHIP_STATES.TERMINATED);
    db.close();
  });

  // ─── Guardrails: PROVEN contradictions must still quarantine ───
  it('a proven identity mismatch still records an incident', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, IDENTITY);

    const result = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'liveness-watchdog', policy: 'test',
      killImpl: makeKiller(),
      verifyImpl: sequenceVerifier(PROCESS_IDENTITY_RESULTS.PID_REUSED),
      graceMs: 10, log: nullLog,
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'process-identity-mismatch');
    assert.equal(
      stateOf(db, tuple.queueRowId),
      OWNERSHIP_STATES.INCIDENT,
      'a REUSED pid is proof the record is contradicted — it must still quarantine',
    );
    db.close();
  });

  it('a dead process is still settled, not quarantined', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, IDENTITY);

    const result = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'liveness-watchdog', policy: 'test',
      killImpl: makeKiller(),
      verifyImpl: sequenceVerifier(PROCESS_IDENTITY_RESULTS.DEAD),
      graceMs: 10, log: nullLog,
    });

    assert.equal(result.alreadyGone, true, 'a dead process is a settled outcome, not an incident');
    assert.notEqual(stateOf(db, tuple.queueRowId), OWNERSHIP_STATES.INCIDENT);
    db.close();
  });
});
