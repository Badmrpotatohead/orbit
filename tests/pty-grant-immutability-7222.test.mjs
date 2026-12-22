// Prompt #7222 — one immutable ownership grant for the broker and the database.
//
// Regression under test: `establishPtyGrantAuthority` installed a grant built
// from the launch-intent deadlines, then `attachProcessIdentity` recomputed
// `lease_deadline`/`max_attempt_deadline` from `Date.now()` at registration.
// The two disagreed by exactly the spawn-to-registration latency (541ms on
// q909, 440ms on q901), so every later termination request carried a tuple the
// broker had never accepted and came back `termination-grant-mismatched`.
//
// These tests deliberately use the REAL broker, the REAL grant installation and
// the REAL `commitVerifiedRunnerProcess`. Nothing about registration is stubbed:
// a mocked "unchanged grant" would prove nothing.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import {
  ensureBrokerControlLedgerSchema,
  openBrokerControlDatabase,
  readBrokerControlOutcome,
} from '../src/broker-control-ledger.js';
import {
  ensureLaunchAttemptSchema,
  getLaunchAttempt,
  insertClaimedLaunchAttempt,
} from '../src/launch-attempt-settlement.js';
import { establishPtyGrantAuthority } from '../src/pty-grant-authority.js';
import {
  authoritativeLaunchGrant,
  describeVerifiedTerminationRefusal,
  inspectVerifiedRunnerProcess,
  prepareVerifiedRunnerLaunch,
  releaseVerifiedRunnerProcess,
  stampVerifiedRunnerProcessIdentity,
  verifyExactRunnerProcessIdentity,
} from '../src/verified-process-runtime.js';
import {
  OWNERSHIP_STATES,
  attachProcessIdentity,
  ensureProcessOwnershipSchema,
  establishLaunchIntent,
  mintProcessOwnershipGrant,
  pauseProcessRuntimeBudget,
  releaseProcessOwnership,
  resumeProcessRuntimeBudget,
} from '../src/verified-process-ownership.js';
import { OWNERSHIP_GRANT_FIELDS, ownershipTupleMismatches } from '../src/ownership-grant-comparator.js';

const fakePtyEntry = join(process.cwd(), 'tests', 'fixtures', 'fake-node-pty-6760.cjs');
const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });

/**
 * Windows keeps the sqlite file handle briefly after the detached broker exits.
 * The scratch directory is disposable, so a lingering handle must not fail an
 * otherwise-passing assertion run.
 */
function removeScratch(root) {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  catch { /* .orbit/tmp is scratch; the next run reuses a fresh directory */ }
}

/** Disposable file-backed database carrying both authorities under test. */
function createDisposableDatabase(prefix) {
  const root = mkdtempSync(join(scratchRoot, prefix));
  const dbPath = join(root, 'queue.db');
  const db = openBrokerControlDatabase(dbPath);
  ensureBrokerControlLedgerSchema(db);
  ensureLaunchAttemptSchema(db);
  ensureProcessOwnershipSchema(db);
  return { root, dbPath, db };
}

/**
 * A controllable clock. The whole point of the fix is that identity does not
 * move when this advances, so the tests must be able to move it deliberately
 * rather than hoping the machine is slow.
 */
function installTestClock() {
  const realNow = Date.now;
  const state = { now: realNow.call(Date) };
  Date.now = () => state.now;
  return {
    advance(ms) { state.now += ms; return state.now; },
    get value() { return state.now; },
    restore() { Date.now = realNow; },
  };
}

function ownershipRow(db, queueRowId) {
  return db.prepare('SELECT * FROM runner_process_ownership WHERE queue_row_id = ?').get(queueRowId);
}

function launchIntent(db, { queueRowId, launchAttemptId, sessionId, maxDurationMs = 600_000 }) {
  insertClaimedLaunchAttempt(db, { queueRowId, launchAttemptId });
  const prepared = prepareVerifiedRunnerLaunch(db, {
    queueRowId,
    project: 'orbit-fixture',
    runToken: `run-token-${launchAttemptId}`,
    launchAttemptId,
    sessionId,
    runnerType: 'fixture',
    serverInstanceId: 'server-7222',
    maxDurationMs,
  });
  assert.equal(prepared.ok, true, prepared.reason);
  return prepared;
}

/**
 * The production PTY seam from spawn-claude-code.js, plus deliberate clock
 * advances at the three moments the old code minted a different deadline.
 */
function grantAuthorityPty(proxy, {
  clock,
  advanceBeforeInstall = 0,
  advanceAfterAcknowledgement = 0,
  onAccepted,
  // Drop the parent's answer the way a control deadline does. The broker still
  // installs the grant for real and still settles it durably; only the caller
  // stops waiting, which is the q909 shape.
  simulateParentDeadline = false,
} = {}) {
  const installed = [];
  return {
    installed,
    seam: {
      _brokerSessionId: proxy._brokerSessionId,
      _brokerGeneration: proxy._brokerGeneration,
      async installTerminationGrant(grant, options) {
        installed.push(grant);
        if (advanceBeforeInstall) clock.advance(advanceBeforeInstall);
        const result = await proxy.installTerminationGrant(grant, options);
        if (advanceAfterAcknowledgement) clock.advance(advanceAfterAcknowledgement);
        if (typeof onAccepted === 'function') await onAccepted(result);
        if (!simulateParentDeadline) return result;
        return {
          accepted: null,
          reconciliationRequired: true,
          reason: 'broker-control-deadline',
          requestId: result.requestId,
          payloadHash: result.payloadHash,
        };
      },
      queryControlResult: (requestId, payloadHash, timeoutMs) => proxy.queryControlResult(requestId, payloadHash, timeoutMs),
      kill: (signal, options) => proxy.kill(signal, options),
    },
  };
}

async function spawnFixture(broker) {
  return broker.spawn({
    nodePtyEntry: fakePtyEntry,
    command: 'fast',
    args: [],
    cwd: process.cwd(),
    env: { ...process.env },
    cols: 80,
    rows: 24,
  });
}

test('the grant the broker accepts is the grant registration persists and termination sends', { timeout: 30_000 }, async () => {
  const { root, dbPath, db } = createDisposableDatabase('orbit-grant-immutable-7222-');
  const clock = installTestClock();
  const broker = createAgentPtyBroker({ controlDbPath: dbPath, controlTimeoutMs: 5_000 });
  try {
    const queueRowId = 7222;
    const prepared = launchIntent(db, {
      queueRowId,
      launchAttemptId: 'attempt-7222-immutable',
      sessionId: 'orbit-fixture--q7222',
    });
    const intentRow = ownershipRow(db, queueRowId);
    const proxy = await spawnFixture(broker);

    // 1ms between launch intent and process inspection.
    clock.advance(1);
    const pty = grantAuthorityPty(proxy, {
      clock,
      // The exact Mac drift: 541ms between inspection and broker acknowledgement.
      advanceBeforeInstall: 541,
      // …then several seconds before registration lands.
      advanceAfterAcknowledgement: 7_000,
    });

    const exits = [];
    proxy.onExit(result => exits.push(result));

    const authority = await establishPtyGrantAuthority({
      db,
      queueRowId,
      launchAttemptId: prepared.identity.launchAttemptId,
      pid: proxy.pid,
      prepared,
      registrationEvidence: { project: 'orbit-fixture', source: 'test-7222' },
      pty: pty.seam,
      inspectProcess: (intent, options) => inspectVerifiedRunnerProcess(intent, {
        ...options,
        hasLiveHandle: () => true,
      }),
      verifyExactIdentity: proof => verifyExactRunnerProcessIdentity(proof, { hasLiveHandle: () => true }),
      reconciliationTimeoutMs: 20_000,
      reconciliationPollMs: 5,
      emit: () => {},
    });

    assert.equal(authority.ok, true, authority.reason);
    assert.equal(authority.attempt.authority_state, 'RUNNING_REGISTERED');

    const installedGrant = pty.installed.at(0);
    const ownership = authority.ownership;
    assert.equal(pty.installed.length, 1, 'exactly one grant may ever be installed');
    assert.deepEqual(ownershipTupleMismatches(ownership, installedGrant), []);

    // The clock moved 7542ms across the launch. Identity did not.
    assert.equal(installedGrant.leaseDeadline, intentRow.lease_deadline);
    assert.equal(installedGrant.maxAttemptDeadline, intentRow.max_attempt_deadline);
    const registeredRow = ownershipRow(db, queueRowId);
    assert.equal(registeredRow.ownership_state, OWNERSHIP_STATES.REGISTERED);
    assert.equal(registeredRow.lease_deadline, intentRow.lease_deadline);
    assert.equal(registeredRow.max_attempt_deadline, intentRow.max_attempt_deadline);
    assert.deepEqual(ownershipTupleMismatches(registeredRow, installedGrant), []);
    assert.ok(registeredRow.ownership_grant_fingerprint, 'the grant fingerprint is persisted before install');
    assert.equal(registeredRow.ownership_grant_version, 1);
    // Mutable accounting is live and deliberately NOT an identity field.
    assert.ok(registeredRow.active_interval_started_at);

    // A stale grant of exactly the shape the old code produced must still fail.
    const staleDeadline = new Date(Date.parse(installedGrant.maxAttemptDeadline) + 541).toISOString();
    const stale = await proxy.terminateVerified(
      { ...ownership, leaseDeadline: staleDeadline, maxAttemptDeadline: staleDeadline },
      'SIGTERM',
      'stale-recomputed-grant',
    );
    assert.equal(stale.accepted, false);
    assert.equal(stale.reason, 'termination-grant-mismatched');
    assert.deepEqual(stale.mismatches, ['leaseDeadline', 'maxAttemptDeadline']);

    for (const [field, value] of [
      ['pid', ownership.pid + 7],
      ['runToken', 'wrong-run-token'],
      ['launchAttemptId', 'attempt-wrong'],
      ['sessionId', 'session-wrong'],
      ['intentToken', 'intent-wrong'],
    ]) {
      const refused = await proxy.terminateVerified({ ...ownership, [field]: value }, 'SIGTERM', `wrong-${field}`);
      assert.equal(refused.accepted, false, `${field} must fail closed`);
      assert.match(refused.reason, /termination-grant-(mismatched|invalid)/);
    }

    // The authoritative grant, seven and a half seconds later, is accepted.
    const terminated = await proxy.terminateVerified(ownership, 'SIGTERM', 'verified-termination-7222');
    assert.equal(terminated.accepted, true, terminated.reason);

    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(exits.length, 1, 'process exit settles exactly once');

    // Ownership release is exactly-once too: the second call finds no active record.
    clock.advance(2_000);
    assert.equal(releaseVerifiedRunnerProcess(db, { ...prepared, ownership }, 'process-exited').ok, true);
    assert.equal(releaseVerifiedRunnerProcess(db, { ...prepared, ownership }, 'process-exited').ok, false);
    assert.equal(ownershipRow(db, queueRowId).ownership_state, OWNERSHIP_STATES.RELEASED);
    db.close();
  } finally {
    clock.restore();
    await broker.shutdownAndWait();
    removeScratch(root);
  }
});

test('a late acknowledgement reconciles the same request and payload and still registers the same grant', { timeout: 30_000 }, async () => {
  const { root, dbPath, db } = createDisposableDatabase('orbit-grant-late-7222-');
  const clock = installTestClock();
  const broker = createAgentPtyBroker({ controlDbPath: dbPath, controlTimeoutMs: 5_000 });
  try {
    const queueRowId = 7223;
    const prepared = launchIntent(db, {
      queueRowId,
      launchAttemptId: 'attempt-7222-late',
      sessionId: 'orbit-fixture--q7223',
    });
    const intentRow = ownershipRow(db, queueRowId);
    const proxy = await spawnFixture(broker);
    clock.advance(1);
    const pty = grantAuthorityPty(proxy, {
      clock,
      advanceAfterAcknowledgement: 541,
      simulateParentDeadline: true,
    });

    const authority = await establishPtyGrantAuthority({
      db,
      queueRowId,
      launchAttemptId: prepared.identity.launchAttemptId,
      pid: proxy.pid,
      prepared,
      pty: pty.seam,
      inspectProcess: (intent, options) => inspectVerifiedRunnerProcess(intent, { ...options, hasLiveHandle: () => true }),
      verifyExactIdentity: proof => verifyExactRunnerProcessIdentity(proof, { hasLiveHandle: () => true }),
      reconciliationTimeoutMs: 20_000,
      reconciliationPollMs: 5,
      emit: () => {},
    });

    assert.equal(authority.ok, true, authority.reason);
    assert.equal(authority.attempt.authority_state, 'RUNNING_REGISTERED');
    assert.equal(authority.attempt.authority_reason_code, 'late-grant-accepted-exact-runner-live');
    // The late answer came from the broker's own durable ledger, keyed by the
    // request id and canonical payload hash the parent issued.
    const settled = readBrokerControlOutcome(db, authority.attempt.control_request_id);
    assert.equal(settled.terminal_state, 'ACCEPTED');
    assert.equal(settled.canonical_payload_hash, authority.attempt.control_payload_hash);
    assert.equal(settled.settlement_count, 1);
    const installedGrant = pty.installed.at(0);
    assert.equal(installedGrant.maxAttemptDeadline, intentRow.max_attempt_deadline);
    assert.deepEqual(ownershipTupleMismatches(ownershipRow(db, queueRowId), installedGrant), []);

    // A duplicate install of the identical grant is a replay, not a second grant.
    const replay = await proxy.installTerminationGrant(installedGrant);
    assert.equal(replay.accepted, true);
    assert.equal(replay.reason, 'durable-termination-grant-already-installed-exact');
    const remint = mintProcessOwnershipGrant(db, {
      queueRowId,
      intentToken: prepared.intentToken,
      grant: installedGrant,
    });
    assert.equal(remint.ok, false, 'a registered row can no longer mint');
    assert.equal(remint.reason, 'launch-intent-not-found-or-invalid-state');

    assert.equal((await proxy.terminateVerified(authority.ownership, 'SIGTERM', 'late-ack-7222')).accepted, true);
    db.close();
  } finally {
    clock.restore();
    await broker.shutdownAndWait();
    removeScratch(root);
  }
});

test('registration failure after grant acceptance blocks reconciliation and keeps ownership', { timeout: 30_000 }, async () => {
  const { root, dbPath, db } = createDisposableDatabase('orbit-grant-regfail-7222-');
  const clock = installTestClock();
  const broker = createAgentPtyBroker({ controlDbPath: dbPath, controlTimeoutMs: 5_000 });
  try {
    const queueRowId = 7224;
    const prepared = launchIntent(db, {
      queueRowId,
      launchAttemptId: 'attempt-7222-regfail',
      sessionId: 'orbit-fixture--q7224',
    });
    const proxy = await spawnFixture(broker);
    clock.advance(1);
    const pty = grantAuthorityPty(proxy, {
      clock,
      advanceAfterAcknowledgement: 541,
      // The launch intent is retired between acceptance and registration, so the
      // REAL commitVerifiedRunnerProcess refuses. Nothing here is stubbed.
      onAccepted: () => {
        releaseProcessOwnership(db, {
          ...prepared.identity,
          intentToken: prepared.intentToken,
          pid: null,
          reason: 'concurrent-retirement',
        });
      },
    });

    const authority = await establishPtyGrantAuthority({
      db,
      queueRowId,
      launchAttemptId: prepared.identity.launchAttemptId,
      pid: proxy.pid,
      prepared,
      pty: pty.seam,
      inspectProcess: (intent, options) => inspectVerifiedRunnerProcess(intent, { ...options, hasLiveHandle: () => true }),
      verifyExactIdentity: proof => verifyExactRunnerProcessIdentity(proof, { hasLiveHandle: () => true }),
      reconciliationTimeoutMs: 5_000,
      reconciliationPollMs: 5,
      emit: () => {},
    });

    assert.equal(authority.ok, false);
    assert.equal(authority.blocked, true);
    assert.equal(authority.reason, 'launch-intent-not-found-or-invalid-state');
    assert.equal(prepared.registered, false, 'a failed registration must not claim the runner');
    const attempt = getLaunchAttempt(db, queueRowId, prepared.identity.launchAttemptId);
    assert.equal(attempt.authority_state, 'RECONCILING');
    assert.equal(attempt.reconciliation_condition, 'RECONCILING_BLOCKED');
    // The row is not REGISTERED and the exact child was never abandoned to a
    // bare-PID kill; the grant the broker holds is still the only one.
    assert.notEqual(ownershipRow(db, queueRowId).ownership_state, OWNERSHIP_STATES.REGISTERED);
    assert.equal((await proxy.kill('SIGTERM')).accepted, false, 'an accepted grant refuses the pre-registration abort');
    // Verified termination against the accepted grant is the only way out, and
    // it also stops this fixture leaking a detached broker holding a live PTY.
    assert.equal((await proxy.terminateVerified(pty.installed.at(0), 'SIGTERM', 'regfail-cleanup-7222')).accepted, true);
    db.close();
  } finally {
    clock.restore();
    await broker.shutdownAndWait();
    removeScratch(root);
  }
});

test('pause, resume and the delayed OS identity stamp never move the immutable grant', { timeout: 30_000 }, async () => {
  const { root, dbPath, db } = createDisposableDatabase('orbit-grant-accounting-7222-');
  const clock = installTestClock();
  const broker = createAgentPtyBroker({ controlDbPath: dbPath, controlTimeoutMs: 5_000 });
  try {
    const queueRowId = 7225;
    const prepared = launchIntent(db, {
      queueRowId,
      launchAttemptId: 'attempt-7222-accounting',
      sessionId: 'orbit-fixture--q7225',
    });
    const proxy = await spawnFixture(broker);
    clock.advance(1);
    const pty = grantAuthorityPty(proxy, { clock, advanceAfterAcknowledgement: 541 });
    const authority = await establishPtyGrantAuthority({
      db,
      queueRowId,
      launchAttemptId: prepared.identity.launchAttemptId,
      pid: proxy.pid,
      prepared,
      pty: pty.seam,
      inspectProcess: (intent, options) => inspectVerifiedRunnerProcess(intent, { ...options, hasLiveHandle: () => true }),
      verifyExactIdentity: proof => verifyExactRunnerProcessIdentity(proof, { hasLiveHandle: () => true }),
      reconciliationTimeoutMs: 20_000,
      reconciliationPollMs: 5,
      emit: () => {},
    });
    assert.equal(authority.ok, true, authority.reason);
    const grant = pty.installed.at(0);
    const beforeAccounting = ownershipRow(db, queueRowId);
    // Registration on live-handle proof carries no OS start identity yet.
    assert.equal(grant.processStartIdentity, '');
    assert.equal(beforeAccounting.process_start_identity, null);

    clock.advance(30_000);
    assert.equal(pauseProcessRuntimeBudget(db, { queueRowId }).ok, true);
    clock.advance(120_000);
    assert.equal(resumeProcessRuntimeBudget(db, { queueRowId }).ok, true);
    clock.advance(5_000);

    const parked = ownershipRow(db, queueRowId);
    assert.ok(parked.cumulative_parked_ms >= 120_000, 'parked time is durable audit data');
    assert.ok(parked.cumulative_consumed_ms >= 30_000, 'billable time still accrues before the park');
    assert.equal(parked.lease_deadline, beforeAccounting.lease_deadline);
    assert.equal(parked.max_attempt_deadline, beforeAccounting.max_attempt_deadline);
    assert.equal(parked.ownership_grant_fingerprint, beforeAccounting.ownership_grant_fingerprint);
    assert.deepEqual(ownershipTupleMismatches(parked, grant), []);

    // The lazy OS stamp lands on the row only. The grant still carries no
    // identity, and the comparator treats a one-sided identity as comparable.
    const stamped = await stampVerifiedRunnerProcessIdentity(db, authority.ownership, {
      inspectIdentity: async () => ({ identity: `${proxy.pid}:2026-09-06T09:45:54.640Z` }),
    });
    assert.equal(stamped.ok, true, stamped.reason);
    const afterStamp = ownershipRow(db, queueRowId);
    assert.equal(afterStamp.process_start_identity, `${proxy.pid}:2026-09-06T09:45:54.640Z`);
    assert.deepEqual(ownershipTupleMismatches(afterStamp, grant), []);
    assert.equal((await proxy.terminateVerified(authority.ownership, 'SIGTERM', 'post-stamp-7222')).accepted, true);
    db.close();
  } finally {
    clock.restore();
    await broker.shutdownAndWait();
    removeScratch(root);
  }
});

test('registration cannot mint a second grant and refuses one that does not match', () => {
  const { root, db } = createDisposableDatabase('orbit-grant-unit-7222-');
  const clock = installTestClock();
  try {
    const queueRowId = 7226;
    const tuple = {
      queueRowId,
      project: 'orbit-fixture',
      runToken: 'run-token-unit',
      launchAttemptId: 'attempt-7222-unit',
      sessionId: 'orbit-fixture--q7226',
      runnerType: 'fixture',
      serverInstanceId: 'server-7222',
      leaseDeadline: new Date(clock.value + 600_000).toISOString(),
      maxAttemptDeadline: new Date(clock.value + 600_000).toISOString(),
      maxDurationMs: 600_000,
    };
    const intent = establishLaunchIntent(db, tuple);
    assert.equal(intent.ok, true, intent.reason);
    const prepared = {
      ok: true,
      registered: false,
      identity: { ...tuple, leaseDeadline: undefined, maxAttemptDeadline: undefined, maxDurationMs: undefined },
      intentToken: intent.intentToken,
      lease: { absoluteDeadline: intent.leaseDeadline },
    };
    const grant = authoritativeLaunchGrant(prepared, { pid: 4242, processStartIdentity: 'unit-start' });
    assert.deepEqual(Object.keys(grant).sort(), [...OWNERSHIP_GRANT_FIELDS].sort());

    const minted = mintProcessOwnershipGrant(db, { queueRowId, intentToken: intent.intentToken, grant });
    assert.equal(minted.ok, true, minted.reason);
    assert.equal(minted.replayed, false);
    // Re-minting the identical grant is idempotent; a different one is refused.
    assert.equal(mintProcessOwnershipGrant(db, { queueRowId, intentToken: intent.intentToken, grant }).replayed, true);
    const drifted = { ...grant, maxAttemptDeadline: new Date(Date.parse(grant.maxAttemptDeadline) + 541).toISOString() };
    const replayed = mintProcessOwnershipGrant(db, { queueRowId, intentToken: intent.intentToken, grant: drifted });
    assert.equal(replayed.ok, false);
    assert.equal(replayed.reason, 'authoritative-ownership-grant-mismatch');

    // Registration without the authoritative grant, or with a drifted one, fails
    // closed rather than rewriting the deadlines the broker already holds.
    clock.advance(541);
    assert.equal(
      attachProcessIdentity(db, {
        queueRowId,
        intentToken: intent.intentToken,
        pid: 4242,
        processStartIdentity: 'unit-start',
        registrationEvidence: {},
      }).reason,
      'authoritative-ownership-grant-required',
    );
    assert.equal(
      attachProcessIdentity(db, {
        queueRowId,
        intentToken: intent.intentToken,
        pid: 4242,
        processStartIdentity: 'unit-start',
        registrationEvidence: {},
        authoritativeGrant: drifted,
      }).reason,
      'authoritative-ownership-grant-mismatch',
    );

    clock.advance(9_000);
    const attached = attachProcessIdentity(db, {
      queueRowId,
      intentToken: intent.intentToken,
      pid: 4242,
      processStartIdentity: 'unit-start',
      registrationEvidence: {},
      authoritativeGrant: grant,
    });
    assert.equal(attached.ok, true, attached.reason);
    assert.equal(attached.leaseDeadline, intent.leaseDeadline);
    assert.equal(attached.maxAttemptDeadline, intent.maxAttemptDeadline);
    // Accounting still starts at registration time; only identity is frozen.
    assert.equal(attached.runtimeBudget.activeIntervalStartedAt, new Date(clock.value).toISOString());
    assert.notEqual(attached.runtimeBudget.activeDeadline, attached.leaseDeadline);
    assert.deepEqual(ownershipTupleMismatches(ownershipRow(db, queueRowId), grant), []);
    db.close();
  } finally {
    clock.restore();
    removeScratch(root);
  }
});

test('a refused termination reports the exact mismatch and keeps the process owned', () => {
  const refusal = describeVerifiedTerminationRefusal({
    ok: false,
    reason: 'force-signal-not-accepted',
    evidence: {
      signalAttempts: [
        {
          signal: 'SIGTERM',
          accepted: false,
          brokerEvidence: {
            reason: 'termination-grant-mismatched',
            mismatches: ['leaseDeadline', 'maxAttemptDeadline'],
            suppliedOwnership: { leaseDeadline: '2026-09-06T09:45:55.181Z' },
            brokerOwnership: { leaseDeadline: '2026-09-06T09:45:54.640Z' },
          },
        },
      ],
    },
  });
  assert.deepEqual(refusal.mismatchedFields, ['leaseDeadline', 'maxAttemptDeadline']);
  assert.equal(refusal.ownershipRetained, true);
  assert.equal(refusal.processAssumedAlive, true);
  assert.match(refusal.action, /still owned and still assumed alive/);
  assert.match(refusal.action, /do not settle or free its slot/);
  assert.match(refusal.action, /leaseDeadline, maxAttemptDeadline/);
  assert.equal(describeVerifiedTerminationRefusal({ ok: true }), null);
});
