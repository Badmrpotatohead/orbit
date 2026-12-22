// q11143 — the termination deadlock: an INDETERMINATE probe must never be
// recorded as a terminal identity failure.
//
// MEASURED 2026-08-29, parity round 4 (13 concurrent agents, CPU pinned). The
// agent finished at 08:13:24 and reported Shipped. Orbit then tried to stop the
// session and refused its own request nine times, once a minute, for 37 minutes:
//
//   08:17:04  termination refused (process-identity-unknown)      <- pre-signal
//   08:44:15  termination refused (post-signal-identity-unknown)  <- THE DOOR
//   08:45-08:50 termination refused (ownership-state-invalid) x6
//
// #6535 already taught the PRE-signal gate that `process-identity-unknown`
// proves nothing — the Windows inspector's fixed 5s budget simply expired under
// load. That fix held here: the 08:17 refusal left the record verifiable and the
// caller kept retrying. But the SAME probe runs a second time AFTER the grace
// wait, at the escalation gate, and that site was never swept. When it timed out
// at 08:44 it called recordOwnershipIncident, and `incident` is a one-way door:
//
//   - verifyOwnership's state gate admits only registered|verified
//   - releaseProcessOwnership's UPDATE lists only intent|registered|verified
//   - reconcilePriorInstanceProcesses queries only intent|registered|verified
//
// From that moment termination could never succeed again. The row only closed
// when the process was killed by hand.
//
// The same unswept sibling exists in startup reconciliation, which collapses
// PID_REUSED (proof the record is contradicted) and UNKNOWN (the inspector could
// not answer) into one `exact_identity_mismatch` incident.
//
// The distinction, stated once: an incident is a PROOF. A timeout is a silence.
// The signal stays refused either way — nothing is killed on unproven identity,
// so the protection these guards exist for is unchanged. The record simply stays
// verifiable so the next attempt re-probes instead of reading a frozen verdict.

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
  reconcilePriorInstanceProcesses,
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

function baseTuple(overrides = {}) {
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
    ...overrides,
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

// Returns each queued result in turn, so the pre-signal probe can answer and the
// post-signal reverify can time out — exactly the q11143 shape.
function sequenceVerifier(...results) {
  let i = 0;
  return async () => results[Math.min(i++, results.length - 1)];
}

const nullLog = () => {};
const IDENTITY = '12345:2026-08-17T00:00:00Z';

describe('q11143 — an indeterminate probe must not close the termination door', () => {
  it('a post-signal probe timeout refuses escalation WITHOUT quarantining the record', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, IDENTITY);
    const killer = makeKiller();

    const result = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'liveness-watchdog', policy: 'test',
      killImpl: killer,
      // pre-signal: answers. post-signal reverify: inspector times out.
      verifyImpl: sequenceVerifier(
        PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
        PROCESS_IDENTITY_RESULTS.UNKNOWN,
      ),
      graceMs: 10, log: nullLog,
    });

    // Escalation is still refused — nothing may be force-killed on unproven identity.
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'post-signal-identity-unknown');
    assert.deepEqual(
      killer.calls.map(c => c.signal),
      ['SIGTERM'],
      'the graceful signal was sent; escalation must not fire on an unanswered probe',
    );

    // ...but the record must remain verifiable. THIS IS THE ASSERTION THAT FAILS TODAY.
    assert.notEqual(
      stateOf(db, tuple.queueRowId),
      OWNERSHIP_STATES.INCIDENT,
      'an inspector that could not answer is not proof of contradiction; quarantining here made q11143 permanently unkillable',
    );
    db.close();
  });

  it('a later attempt can still terminate after a transient post-signal probe failure', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, IDENTITY);
    const killer = makeKiller();

    // Attempt 1: pre-signal answers, post-signal times out.
    // Attempt 2 (~60s later in production): both answer, process still live.
    const verifier = sequenceVerifier(
      PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
      PROCESS_IDENTITY_RESULTS.UNKNOWN,
      PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
      PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    );
    const first = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'liveness-watchdog', policy: 'test',
      killImpl: killer, forceKillImpl: async () => true,
      verifyImpl: verifier, graceMs: 10, log: nullLog,
    });
    assert.equal(first.ok, false);
    assert.equal(first.reason, 'post-signal-identity-unknown');

    const second = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'liveness-watchdog', policy: 'test',
      killImpl: killer, forceKillImpl: async () => true,
      verifyImpl: verifier, graceMs: 10, log: nullLog,
    });
    assert.equal(second.ok, true, 'the runner must still be killable after a transient post-signal probe failure');
    assert.equal(stateOf(db, tuple.queueRowId), OWNERSHIP_STATES.TERMINATED);
    db.close();
  });

  // The actual q11143 platform shape. On Windows `process.kill(pid,'SIGTERM')`
  // throws against the pwsh PTY wrapper, so the graceful signal is "refused" on
  // every single Windows termination — that is why the escalation ladder exists
  // and why the refusal deliberately does NOT abort. But the refusal ALSO wrote
  // ownership_state = 'incident' before falling through, so any early return
  // further down (here: the unanswered post-signal probe) leaves the record
  // quarantined even though the probe path itself no longer quarantines.
  // Quarantining a record and then force-killing the process it describes three
  // lines later is incoherent: a refused signal is an operational fact, not
  // proof the ownership tuple is contradicted.
  it('a refused graceful signal followed by a probe timeout still leaves the record killable', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, IDENTITY);
    const refusingKiller = (pid, signal) => { refusingKiller.calls.push({ pid, signal }); return false; };
    refusingKiller.calls = [];

    const verifier = sequenceVerifier(
      PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
      PROCESS_IDENTITY_RESULTS.UNKNOWN,
      PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
      PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    );

    const first = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'liveness-watchdog', policy: 'test',
      killImpl: refusingKiller, forceKillImpl: async () => true,
      verifyImpl: verifier, graceMs: 10, log: nullLog,
    });
    assert.equal(first.ok, false);
    assert.equal(first.reason, 'post-signal-identity-unknown');
    assert.notEqual(
      stateOf(db, tuple.queueRowId),
      OWNERSHIP_STATES.INCIDENT,
      'a refused SIGTERM is an operational fact, not proof the ownership tuple is contradicted',
    );

    const second = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'liveness-watchdog', policy: 'test',
      killImpl: refusingKiller, forceKillImpl: async () => true,
      verifyImpl: verifier, graceMs: 10, log: nullLog,
    });
    assert.equal(second.ok, true, 'this is q11143: the finished agent must still be killable on the next attempt');
    assert.equal(stateOf(db, tuple.queueRowId), OWNERSHIP_STATES.TERMINATED);
    db.close();
  });

  // A force-kill that is itself refused proves Orbit could not kill the process
  // right now — not that the record describes the wrong process. Quarantining
  // there is the same one-way door one rung further up the ladder.
  it('a refused force-kill does not quarantine the record either', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, IDENTITY);

    const result = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'liveness-watchdog', policy: 'test',
      killImpl: makeKiller(), forceKillImpl: async () => false,
      verifyImpl: sequenceVerifier(PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS),
      graceMs: 10, log: nullLog,
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'force-signal-not-accepted');
    assert.notEqual(
      stateOf(db, tuple.queueRowId),
      OWNERSHIP_STATES.INCIDENT,
      'a refused kill is a transient operational fact; quarantining means never trying again',
    );
    db.close();
  });

  it('startup reconciliation does not quarantine a record whose identity probe timed out', async () => {
    const db = createTestDb();
    const tuple = baseTuple({ serverInstanceId: randomUUID() });
    registerProcess(db, tuple, 12345, IDENTITY);
    const killer = makeKiller();

    const result = await reconcilePriorInstanceProcesses(db, {
      serverInstanceId: randomUUID(),
      verifyImpl: async () => PROCESS_IDENTITY_RESULTS.UNKNOWN,
      killImpl: killer, log: nullLog,
    });

    assert.equal(result.adopted, 0, 'an unverified record must never be adopted');
    assert.equal(killer.calls.length, 0, 'an unverified record must never be signalled');
    assert.notEqual(
      stateOf(db, tuple.queueRowId),
      OWNERSHIP_STATES.INCIDENT,
      'a cold-start inspector timeout is not proof the record is contradicted',
    );
    db.close();
  });

  // ─── Guardrails: PROVEN contradictions must still quarantine ───

  it('startup reconciliation still quarantines a REUSED pid', async () => {
    const db = createTestDb();
    const tuple = baseTuple({ serverInstanceId: randomUUID() });
    registerProcess(db, tuple, 12345, IDENTITY);
    const killer = makeKiller();

    const result = await reconcilePriorInstanceProcesses(db, {
      serverInstanceId: randomUUID(),
      verifyImpl: async () => PROCESS_IDENTITY_RESULTS.PID_REUSED,
      killImpl: killer, log: nullLog,
    });

    assert.equal(result.incidents, 1);
    assert.equal(killer.calls.length, 0);
    assert.equal(
      stateOf(db, tuple.queueRowId),
      OWNERSHIP_STATES.INCIDENT,
      'a REUSED pid is proof the record is contradicted — it must still quarantine',
    );
    db.close();
  });

  it('a post-signal REUSED pid still settles the record as terminated', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, IDENTITY);

    const result = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'liveness-watchdog', policy: 'test',
      killImpl: makeKiller(),
      verifyImpl: sequenceVerifier(
        PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
        PROCESS_IDENTITY_RESULTS.PID_REUSED,
      ),
      graceMs: 10, log: nullLog,
    });

    assert.equal(result.ok, true);
    assert.equal(result.terminated, true);
    assert.equal(stateOf(db, tuple.queueRowId), OWNERSHIP_STATES.TERMINATED);
    db.close();
  });
});
