// tests/termination-escalates-on-refused-graceful.test.mjs
// Regression for the Windows escalation-ladder bug: `terminateVerifiedOrbitProcess`
// used to RETURN as soon as the graceful SIGTERM was refused (killImpl returned
// false), which is exactly what happens on Windows when process.kill(pid,
// 'SIGTERM') throws against the pwsh PTY wrapper process. That made the bounded
// grace wait, the exact-identity re-verify, and the SIGKILL/taskkill escalation
// below it unreachable, and completed sessions zombied forever holding their
// queue slot.
//
// Hostile fixture: killImpl('SIGTERM') always returns false (refused) while
// verify() reports LIVE_SAME_PROCESS both before and after the grace wait; the
// injected forceKillImpl records that it was called and reports the process
// as gone.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
// Runtime-selecting DatabaseSync: `node:sqlite` does not exist under Electron's
// bundled Node 20, and scripts/run-electron-node-test.mjs is the only sanctioned
// runner. See tests/helpers/sqlite.mjs.
import { DatabaseSync } from './helpers/sqlite.mjs';
import { randomUUID } from 'node:crypto';

import {
  ensureProcessOwnershipSchema,
  OWNERSHIP_STATES,
  establishLaunchIntent,
  attachProcessIdentity,
  terminateVerifiedOrbitProcess,
} from '../src/verified-process-ownership.js';

import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';

// ─── Test harness (mirrors tests/verified-process-ownership.test.js) ──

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
    queueRowId: overrides.queueRowId ?? 1,
    project: overrides.project ?? 'test-project',
    runToken: overrides.runToken ?? randomUUID(),
    launchAttemptId: overrides.launchAttemptId ?? randomUUID(),
    sessionId: overrides.sessionId ?? randomUUID(),
    runnerType: overrides.runnerType ?? 'claude-code',
    serverInstanceId: overrides.serverInstanceId ?? randomUUID(),
    leaseDeadline: overrides.leaseDeadline ?? new Date(Date.now() + 4 * 3600 * 1000).toISOString(),
    maxAttemptDeadline: overrides.maxAttemptDeadline ?? new Date(Date.now() + 8 * 3600 * 1000).toISOString(),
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

// recordOwnershipIncident() and the final "record termination outcome" write
// both go through `UPDATE runner_process_ownership SET ownership_state = ?,
// termination_reason = ?, ...` — same SQL text, different bound ownership_state
// (INCIDENT vs TERMINATED). There is no separate incidents table to query
// after the fact (the incident row is a snapshot, later overwritten by the
// final TERMINATED write), so this wraps db.prepare to record every bound
// `run()` call against runner_process_ownership so the intermediate incident
// write can be asserted even though it gets superseded in the row itself.
function spyOnOwnershipWrites(db) {
  const writes = [];
  const originalPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const stmt = originalPrepare(sql);
    if (/UPDATE runner_process_ownership SET/.test(sql)) {
      const originalRun = stmt.run.bind(stmt);
      stmt.run = (...args) => {
        writes.push({ sql, args });
        return originalRun(...args);
      };
    }
    return stmt;
  };
  return writes;
}

// killImpl that always refuses the graceful SIGTERM (mirrors defaultKillImpl
// throwing against a pwsh PTY wrapper on Windows: process.kill throws, so
// defaultKillImpl's catch returns false).
function makeRefusingKiller() {
  const calls = [];
  const fn = (pid, signal) => { calls.push({ pid, signal }); return false; };
  fn.calls = calls;
  return fn;
}

// forceKillImpl that records invocation and reports success (process now gone).
function makeForceKiller({ accept = true } = {}) {
  const calls = [];
  const fn = async (pid) => { calls.push({ pid }); return accept; };
  fn.calls = calls;
  return fn;
}

// verify() that reports LIVE_SAME_PROCESS for every call (both the initial
// ownership verification and the post-grace re-verify) until told to flip to
// DEAD, so the test can assert force-kill fires only against a still-live
// same-process identity.
function makeLiveThenDeadVerifier() {
  let calls = 0;
  const fn = async () => {
    calls += 1;
    return PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS;
  };
  fn.callCount = () => calls;
  return fn;
}

const nullLog = () => {};

describe('Termination escalates past a refused graceful signal (Windows SIGTERM-refusal fix)', () => {

  it('records the ownership incident for the refused graceful signal AND still escalates to force-kill', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');
    const ownershipWrites = spyOnOwnershipWrites(db);

    const killer = makeRefusingKiller();
    const forceKiller = makeForceKiller({ accept: true });
    const verifier = makeLiveThenDeadVerifier();

    const result = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'refused-graceful-escalation-test', policy: 'test',
      killImpl: killer,
      forceKillImpl: forceKiller,
      verifyImpl: verifier,
      graceMs: 10, log: nullLog,
    });

    // (a) the graceful-signal-not-accepted refusal was recorded, not skipped.
    // It is written as EVIDENCE (reason + detail, no state change), so assert it
    // happened via the captured sequence of bound writes rather than the final
    // row state — the final TERMINATED write supersedes the reason column.
    //
    // q11143 changed WHAT this write is. It used to flip ownership_state to
    // INCIDENT, which is a sink no later state gate re-admits. Windows refuses
    // the graceful signal on essentially every termination, so that put the
    // record in the sink on the NORMAL path and relied on the rest of the
    // procedure reaching the TERMINATED write to dig it back out. When an
    // unanswered post-signal probe returned early instead, the record stayed
    // quarantined and the runner became permanently unkillable. Quarantining a
    // record and then force-killing the process it describes — as this very test
    // asserts happens next — was incoherent regardless.
    const refusalWrite = ownershipWrites.find(w => w.args.includes('graceful-signal-not-accepted'));
    assert.ok(refusalWrite, 'must record the graceful-signal-not-accepted refusal even though escalation continues');
    assert.ok(
      !refusalWrite.args.includes(OWNERSHIP_STATES.INCIDENT),
      'a refused signal is an operational fact, not proof the ownership tuple is contradicted; it must not quarantine'
    );

    // The graceful SIGTERM was attempted (and refused) exactly once.
    assert.deepEqual(killer.calls.map(c => c.signal), ['SIGTERM']);

    // (b) the force path WAS invoked — this is the crux of the bug: the old
    // code returned before ever reaching here.
    assert.equal(forceKiller.calls.length, 1, 'force-kill must be invoked after refused graceful signal');
    assert.equal(forceKiller.calls[0].pid, 12345);

    // (c) result ok:true with ownership_state TERMINATED.
    assert.equal(result.ok, true);
    assert.equal(result.terminated, true);
    const row = db.prepare(`SELECT * FROM runner_process_ownership WHERE queue_row_id = ?`).get(tuple.queueRowId);
    assert.equal(row.ownership_state, OWNERSHIP_STATES.TERMINATED);

    // (d) evidence records signalAccepted:false with forceKilled:true — the
    // refusal must be recorded honestly, not fabricated as an acceptance.
    assert.equal(result.evidence.signalAccepted, false);
    assert.equal(result.evidence.forceKilled, true);
    assert.equal(result.evidence.finalIdentityResult, PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS);

    const persistedEvidence = JSON.parse(row.termination_evidence_json);
    assert.equal(persistedEvidence.signalAccepted, false);
    assert.equal(persistedEvidence.forceKilled, true);

    db.close();
  });

  it('still fails closed on UNKNOWN post-signal identity, even after a refused graceful signal, and never force-kills', async () => {
    const db = createTestDb();
    const tuple = baseTuple();
    registerProcess(db, tuple, 12345, '12345:2026-08-17T00:00:00Z');

    const killer = makeRefusingKiller();
    const forceKiller = makeForceKiller({ accept: true });
    let calls = 0;
    const verifier = async () => {
      calls += 1;
      // First call is the initial ownership verification (must be LIVE so we
      // reach the graceful-signal step); second call is the post-grace
      // re-verify, which reports UNKNOWN — the inspector could not answer.
      return calls <= 1 ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS : PROCESS_IDENTITY_RESULTS.UNKNOWN;
    };

    const result = await terminateVerifiedOrbitProcess(db, {
      queueRowId: tuple.queueRowId, pid: 12345,
      reason: 'refused-graceful-unknown-identity-test', policy: 'test',
      killImpl: killer,
      forceKillImpl: forceKiller,
      verifyImpl: verifier,
      graceMs: 10, log: nullLog,
    });

    assert.equal(result.ok, false, 'must fail closed on unproven post-signal identity');
    assert.equal(result.reason, 'post-signal-identity-unknown');
    assert.equal(forceKiller.calls.length, 0, 'must NOT force-kill on unproven identity');

    db.close();
  });
});
