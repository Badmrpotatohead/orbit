// ============================================================================
// Orbit — handle-based process proof takes the Windows inspector off the
// launch and kill paths, WITHOUT weakening fail-closed (#6802)
// ----------------------------------------------------------------------------
// Two defects, both live on 2026-08-29:
//
//   A. verifyOwnership never passed `expectedRegistrationToken`, so tier 1 of
//      verifyProcessIdentity (the live OS child handle Orbit itself holds) could
//      never match and EVERY termination fell through to signal-zero plus a WMI
//      probe — the `[process-kill] ... INSPECTOR_REQUEST_TIMEOUT` class.
//   B. Registration blocked on that same out-of-process inspector while Orbit
//      was already holding the child handle, refusing launches across six
//      projects whose agents were doing real work.
//
// The rule #6475b installed is "a launch may only register against proof that
// this pid is the process Orbit just created". The OS start timestamp was ONE
// WAY to obtain that proof, not the proof itself. These tests pin that the
// substitute is strictly stronger, not weaker: pid reuse, a stale token and a
// dead handle must all still refuse, and a registered-but-unstamped row must
// refuse the moment tier 1 cannot answer.
//
// Run with:
//   node scripts/run-electron-node-test-globs.mjs --test-force-exit \
//     tests/handle-proof-registration-6802.test.mjs
// ============================================================================

import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  PROCESS_IDENTITY_RESULTS,
  _resetProcessIdentityCacheForTests,
  liveRegisteredProcessHandle,
  registerLiveProcessHandle,
  verifyProcessIdentity,
} from '../src/process-identity-authority.js';
import {
  attachProcessStartIdentity,
  ensureProcessOwnershipSchema,
  readProcessRuntimeBudget,
  verifyOwnership,
} from '../src/verified-process-ownership.js';
import {
  commitVerifiedRunnerProcess,
  inspectVerifiedRunnerProcess,
  prepareVerifiedRunnerLaunch,
  stampVerifiedRunnerProcessIdentity,
  verifyExactRunnerProcessIdentity,
} from '../src/verified-process-runtime.js';

const PID = 424_242;
const RUN_TOKEN = 'run-token-6802';
const STAMP = `${PID}:2026-08-29T20:01:54.000Z`;

function liveChild() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  return child;
}

function freshDb() {
  const db = new DatabaseSync(':memory:');
  ensureProcessOwnershipSchema(db);
  return db;
}

function prepare(db, { queueRowId = 9001, runToken = RUN_TOKEN } = {}) {
  return prepareVerifiedRunnerLaunch(db, {
    queueRowId,
    project: 'orbit',
    runToken,
    launchAttemptId: `attempt-${queueRowId}`,
    sessionId: `session-${queueRowId}`,
    runnerType: 'claude',
    maxDurationMs: 600_000,
    serverInstanceId: 'server-6802',
  });
}

const neverProbe = async () => { throw new Error('the inspector must not be reached on this path'); };

function reset() { _resetProcessIdentityCacheForTests(); }

// ── HOSTILE: pid reuse cannot authorize anything ─────────────────────────────

test('HOSTILE: a stale token, a dead handle, and a recycled pid all refuse handle proof', () => {
  reset();
  const child = liveChild();
  registerLiveProcessHandle({ pid: PID, registrationToken: RUN_TOKEN, child });

  // 1. Stale token — the pid is genuinely ours, the token is from an earlier run.
  assert.equal(
    liveRegisteredProcessHandle({ pid: PID, registrationToken: 'run-token-from-a-previous-launch' }),
    false,
    'a token mismatch must refuse even when the handle is live',
  );

  // 2. Dead handle — same token, but the child has exited, so the OS is free to
  //    recycle this pid and the handle proves nothing about whoever holds it now.
  child.exitCode = 0;
  assert.equal(
    liveRegisteredProcessHandle({ pid: PID, registrationToken: RUN_TOKEN }),
    false,
    'a dead handle must refuse: the pid may already belong to someone else',
  );

  // 3. Recycled pid — a NEW process now holds the pid. The dead entry was
  //    evicted above and must not be resurrected by a matching token.
  assert.equal(
    liveRegisteredProcessHandle({ pid: PID, registrationToken: RUN_TOKEN }),
    false,
    'an evicted entry must never come back',
  );
  assert.equal(
    liveRegisteredProcessHandle({ pid: PID, registrationToken: null }),
    false,
    'a missing token can never match',
  );
  reset();
});

test('HOSTILE: a recycled pid cannot authorize a kill through tier 1', async () => {
  reset();
  const child = liveChild();
  registerLiveProcessHandle({ pid: PID, registrationToken: RUN_TOKEN, child });
  child.exitCode = 0; // our process is gone; the pid is now free to be reused

  const verdict = await verifyProcessIdentity({
    pid: PID,
    expectedStartedAt: null,
    expectedRegistrationToken: RUN_TOKEN,
    // The recycled occupant is alive and answers signal zero, exactly as a
    // reused pid does. Without a stored identity there is nothing to compare.
    killImpl: () => true,
    inspectImpl: neverProbe,
  });
  assert.equal(verdict, PROCESS_IDENTITY_RESULTS.UNKNOWN, 'an unproven pid must never read as LIVE_SAME_PROCESS');
  reset();
});

test('HOSTILE: a recycled pid cannot authorize a registration', async () => {
  reset();
  const db = freshDb();
  const prepared = prepare(db);
  const child = liveChild();
  registerLiveProcessHandle({ pid: PID, registrationToken: RUN_TOKEN, child });
  child.exitCode = 0;

  const inspected = await inspectVerifiedRunnerProcess(prepared, {
    pid: PID,
    isPidAlive: () => true,
    inspectIdentity: async () => ({ identity: null, reason: 'INSPECTOR_REQUEST_TIMEOUT' }),
  });
  assert.equal(inspected.ok, false, 'a dead handle must fall through to the inspector, not register');
  assert.equal(inspected.reason, 'process-start-identity-unavailable');

  // And a forged proof naming a token this launch does not own is refused too.
  const forged = commitVerifiedRunnerProcess(db, prepared, {
    pid: PID,
    processStartIdentity: null,
    handleRegistrationToken: 'some-other-launches-token',
  }, { stampProcessStartIdentity: false });
  assert.equal(forged.ok, false);
  assert.equal(forged.reason, 'exact-process-proof-required');
  db.close();
  reset();
});

// ── CHANGE B: registration commits on pid + live handle + run token ──────────

test('CHANGE B: a live handle registers the launch without ever reaching the inspector', async () => {
  reset();
  const db = freshDb();
  const prepared = prepare(db);
  registerLiveProcessHandle({ pid: PID, registrationToken: RUN_TOKEN, child: liveChild() });

  const inspected = await inspectVerifiedRunnerProcess(prepared, { pid: PID, inspectIdentity: neverProbe });
  assert.equal(inspected.ok, true, 'the handle Orbit already holds is proof enough');
  assert.equal(inspected.proof.evidence, 'live-child-handle');
  assert.equal(inspected.proof.processStartIdentity, null, 'an OS identity is never fabricated');
  assert.equal(inspected.grant.processStartIdentity, '', 'the grant carries no invented identity either');

  const committed = commitVerifiedRunnerProcess(db, prepared, inspected.proof, { stampProcessStartIdentity: false });
  assert.equal(committed.ok, true);

  const row = db.prepare('SELECT * FROM runner_process_ownership WHERE queue_row_id = ?').get(9001);
  assert.equal(row.ownership_state, 'registered');
  assert.equal(row.process_start_identity, null, 'the row is registered but not yet stamped');
  assert.equal(JSON.parse(row.registration_evidence_json).processHandleProof, true);
  db.close();
  reset();
});

test('CHANGE B: the post-grant liveness check is answered by the handle, not the inspector', async () => {
  reset();
  registerLiveProcessHandle({ pid: PID, registrationToken: RUN_TOKEN, child: liveChild() });
  const live = await verifyExactRunnerProcessIdentity(
    { pid: PID, processStartIdentity: null, handleRegistrationToken: RUN_TOKEN },
    { inspectIdentity: neverProbe, isPidAlive: () => { throw new Error('not even signal zero is needed'); } },
  );
  assert.equal(live.live, true);
  assert.equal(live.reason, 'exact-process-handle-live');
  reset();
});

test('CHANGE B: an unstamped row is verifiable ONLY through tier 1', async () => {
  reset();
  const db = freshDb();
  const prepared = prepare(db);
  registerLiveProcessHandle({ pid: PID, registrationToken: RUN_TOKEN, child: liveChild() });
  const inspected = await inspectVerifiedRunnerProcess(prepared, { pid: PID, inspectIdentity: neverProbe });
  commitVerifiedRunnerProcess(db, prepared, inspected.proof, { stampProcessStartIdentity: false });

  const sameBoot = await verifyOwnership(db, { queueRowId: 9001, pid: PID });
  assert.equal(sameBoot.verified, true, 'the handle Orbit holds answers on this boot');

  // A different boot: the registry is gone, the pid is alive and answers signal
  // zero, and the row was never stamped. There is nothing left to compare.
  const otherBoot = await verifyOwnership(db, {
    queueRowId: 9001,
    pid: PID,
    verifyImpl: async ({ expectedStartedAt, expectedRegistrationToken }) => {
      assert.equal(expectedRegistrationToken, RUN_TOKEN, 'the run token must be offered to the authority');
      assert.equal(expectedStartedAt, null);
      return PROCESS_IDENTITY_RESULTS.UNKNOWN;
    },
  });
  assert.equal(otherBoot.verified, false, 'FAIL-CLOSED (#6475b) is satisfied by better evidence, never relaxed');
  assert.equal(otherBoot.reason, 'missing-process-start-identity');
  db.close();
  reset();
});

test('CHANGE B: the OS start identity is stamped lazily, once, with no retry behind it', async () => {
  reset();
  const db = freshDb();
  const prepared = prepare(db);
  registerLiveProcessHandle({ pid: PID, registrationToken: RUN_TOKEN, child: liveChild() });
  const inspected = await inspectVerifiedRunnerProcess(prepared, { pid: PID, inspectIdentity: neverProbe });
  const committed = commitVerifiedRunnerProcess(db, prepared, inspected.proof, { stampProcessStartIdentity: false });

  // A stamp that cannot be obtained simply does not land. Nothing retries it:
  // the honest consequence is that a process from a dead boot cannot be proven
  // and is left alone, which is already what happens today.
  let probes = 0;
  const failed = await stampVerifiedRunnerProcessIdentity(db, committed.ownership, {
    inspectIdentity: async () => { probes += 1; return { identity: null, reason: 'INSPECTOR_REQUEST_TIMEOUT' }; },
  });
  assert.equal(failed.ok, false);
  assert.equal(probes, 1, 'one probe, no retry loop, no watcher, no sweep (Constitution 1.2)');

  const stamped = await stampVerifiedRunnerProcessIdentity(db, committed.ownership, {
    inspectIdentity: async () => ({ identity: STAMP, reason: null }),
  });
  assert.equal(stamped.ok, true);
  const row = db.prepare('SELECT * FROM runner_process_ownership WHERE queue_row_id = ?').get(9001);
  assert.equal(row.process_start_identity, STAMP);

  // The stamp can only ever fill a hole.
  const second = attachProcessStartIdentity(db, {
    queueRowId: 9001,
    intentToken: prepared.intentToken,
    pid: PID,
    processStartIdentity: `${PID}:1999-01-01T00:00:00.000Z`,
  });
  assert.equal(second.ok, false, 'an existing identity must never be overwritten');
  assert.equal(
    db.prepare('SELECT process_start_identity AS id FROM runner_process_ownership WHERE queue_row_id = ?').get(9001).id,
    STAMP,
  );
  db.close();
  reset();
});

test('CHANGE B: a stamp landing after the grant was issued must not refuse an ownership check', async () => {
  reset();
  const db = freshDb();
  const prepared = prepare(db);
  registerLiveProcessHandle({ pid: PID, registrationToken: RUN_TOKEN, child: liveChild() });
  const inspected = await inspectVerifiedRunnerProcess(prepared, { pid: PID, inspectIdentity: neverProbe });
  const committed = commitVerifiedRunnerProcess(db, prepared, inspected.proof, { stampProcessStartIdentity: false });
  await stampVerifiedRunnerProcessIdentity(db, committed.ownership, {
    inspectIdentity: async () => ({ identity: STAMP, reason: null }),
  });

  const budget = readProcessRuntimeBudget(db, {
    queueRowId: 9001,
    pid: PID,
    expectedOwnership: committed.ownership,
  });
  assert.equal(
    budget.ok, true,
    'the in-memory grant never carried an identity; comparing it to the lazy stamp would refuse Orbit’s own kill',
  );
  db.close();
  reset();
});

test('CHANGE B: an unstamped row still consumes its runtime budget', async () => {
  reset();
  const db = freshDb();
  const prepared = prepare(db);
  registerLiveProcessHandle({ pid: PID, registrationToken: RUN_TOKEN, child: liveChild() });
  const inspected = await inspectVerifiedRunnerProcess(prepared, { pid: PID, inspectIdentity: neverProbe });
  const committed = commitVerifiedRunnerProcess(db, prepared, inspected.proof, { stampProcessStartIdentity: false });

  const budget = readProcessRuntimeBudget(db, {
    queueRowId: 9001,
    pid: PID,
    expectedOwnership: committed.ownership,
    now: Date.now() + 300_000,
  });
  assert.equal(budget.ok, true);
  assert.ok(
    budget.remainingRuntimeMs < 400_000,
    'handle proof IS ownership evidence; without it the live interval is discarded and the lease never expires',
  );
  db.close();
  reset();
});

// ── CHANGE A: the kill path uses the handle it already holds ─────────────────

test('CHANGE A: verifyOwnership hands the stored run token to the identity authority', async () => {
  reset();
  const db = freshDb();
  const prepared = prepare(db, { queueRowId: 9002 });
  commitVerifiedRunnerProcess(db, prepared, { pid: PID, processStartIdentity: STAMP }, {});

  const seen = [];
  await verifyOwnership(db, {
    queueRowId: 9002,
    pid: PID,
    verifyImpl: async (args) => { seen.push(args); return PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS; },
  });
  assert.equal(seen.length, 1);
  assert.equal(
    seen[0].expectedRegistrationToken, RUN_TOKEN,
    'the ownership row already carried run_token; not passing it is what forced every kill through the WMI probe',
  );
  assert.equal(seen[0].expectedStartedAt, STAMP, 'the stored identity is still offered — this only ADDS a fast path');
  db.close();
  reset();
});

test('CHANGE A: a same-boot kill is authorized by the handle with the inspector unreachable', async () => {
  reset();
  const db = freshDb();
  const prepared = prepare(db, { queueRowId: 9003 });
  commitVerifiedRunnerProcess(db, prepared, { pid: PID, processStartIdentity: STAMP }, {});
  registerLiveProcessHandle({ pid: PID, registrationToken: RUN_TOKEN, child: liveChild() });

  const verified = await verifyOwnership(db, {
    queueRowId: 9003,
    pid: PID,
    verifyImpl: async ({ pid, expectedStartedAt, expectedRegistrationToken }) => verifyProcessIdentity({
      pid,
      expectedStartedAt,
      expectedRegistrationToken,
      killImpl: () => { throw new Error('tier 1 must answer before signal zero'); },
      inspectImpl: neverProbe,
    }),
  });
  assert.equal(verified.verified, true, 'tier 1 answers locally; the inspector is never asked');
  db.close();
  reset();
});

test('CHANGE A: a token mismatch falls through to exactly the old behaviour', async () => {
  reset();
  const db = freshDb();
  const prepared = prepare(db, { queueRowId: 9004 });
  commitVerifiedRunnerProcess(db, prepared, { pid: PID, processStartIdentity: STAMP }, {});
  // A handle for the same pid, owned by a DIFFERENT run.
  registerLiveProcessHandle({ pid: PID, registrationToken: 'a-different-runs-token', child: liveChild() });

  const refused = await verifyOwnership(db, {
    queueRowId: 9004,
    pid: PID,
    verifyImpl: async ({ pid, expectedStartedAt, expectedRegistrationToken }) => verifyProcessIdentity({
      pid,
      expectedStartedAt,
      expectedRegistrationToken,
      killImpl: () => true,
      inspectImpl: async () => ({ ok: false, reason: 'INSPECTOR_REQUEST_TIMEOUT' }),
    }),
  });
  assert.equal(refused.verified, false);
  assert.equal(refused.reason, 'process-identity-unknown', 'unchanged: an unanswered probe still refuses');
  db.close();
  reset();
});
