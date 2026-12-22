import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import {
  brokerControlPayloadHash,
  ensureBrokerControlLedgerSchema,
  issueBrokerControlRequest,
  openBrokerControlDatabase,
  readBrokerControlOutcome,
} from '../src/broker-control-ledger.js';
import {
  ensureLaunchAttemptSchema,
  insertClaimedLaunchAttempt,
  transitionLaunchAttemptAuthority,
} from '../src/launch-attempt-settlement.js';
import { establishPtyGrantAuthority } from '../src/pty-grant-authority.js';
import {
  authoritativeLaunchGrant,
  prepareVerifiedRunnerLaunch,
} from '../src/verified-process-runtime.js';
import { ensureProcessOwnershipSchema } from '../src/verified-process-ownership.js';

const fakePtyEntry = join(process.cwd(), 'tests', 'fixtures', 'fake-node-pty-6760.cjs');
const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });

function grantFor(proxy, overrides = {}) {
  return {
    queueRowId: 6760,
    project: 'orbit-fixture',
    runToken: 'fixture-run-token-never-persist-raw',
    intentToken: 'fixture-intent-token-never-persist-raw',
    launchAttemptId: 'attempt-6760-a',
    sessionId: 'runner-session-6760',
    runnerType: 'fixture',
    pid: proxy.pid,
    processStartIdentity: `fixture-start-${proxy.pid}`,
    serverInstanceId: 'fixture-server-6760',
    leaseDeadline: new Date(Date.now() + 60_000).toISOString(),
    maxAttemptDeadline: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  };
}

async function spawnFixture(broker, command = 'fast') {
  return broker.spawn({
    nodePtyEntry: fakePtyEntry,
    command,
    args: [],
    cwd: process.cwd(),
    env: { ...process.env },
    cols: 80,
    rows: 24,
  });
}

test('real shared broker durably reconciles a grant acknowledged after the parent deadline', { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(scratchRoot, 'orbit-pty-authority-6760-'));
  const dbPath = join(root, 'queue.db');
  const broker = createAgentPtyBroker({ controlDbPath: dbPath, controlTimeoutMs: 40 });
  try {
    const owned = await spawnFixture(broker);
    const blockedSpawn = spawnFixture(broker, 'delay-300');
    await new Promise(resolve => setTimeout(resolve, 10));
    const grant = grantFor(owned);
    const deadline = await owned.installTerminationGrant(grant);
    assert.equal(deadline.accepted, null);
    assert.equal(deadline.reconciliationRequired, true);
    assert.equal(deadline.reason, 'broker-control-deadline');

    const contending = await blockedSpawn;
    let settled = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      settled = await owned.queryControlResult(deadline.requestId, deadline.payloadHash, 500);
      if (settled.accepted === true) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(settled.accepted, true);
    assert.match(settled.reason, /durable-termination-grant/);

    const db = openBrokerControlDatabase(dbPath);
    ensureBrokerControlLedgerSchema(db);
    const row = readBrokerControlOutcome(db, deadline.requestId);
    assert.equal(row.terminal_state, 'ACCEPTED');
    assert.equal(row.settlement_count, 1);
    assert.equal(row.canonical_payload_hash, deadline.payloadHash);
    assert.equal(JSON.stringify(row).includes(grant.runToken), false, 'raw run token leaked to durable ledger');

    const replay = await owned.installTerminationGrant(grant, { requestId: deadline.requestId });
    assert.equal(replay.accepted, true);
    assert.equal(readBrokerControlOutcome(db, deadline.requestId).settlement_count, 1);

    const corruption = await owned.installTerminationGrant({ ...grant, launchAttemptId: 'attempt-corrupt' }, { requestId: deadline.requestId });
    assert.equal(corruption.accepted, false);
    assert.equal(corruption.protocolCorruption, true);
    assert.equal(corruption.reason, 'request-id-payload-mismatch');

    const duplicateGrant = await owned.installTerminationGrant(grant);
    assert.equal(duplicateGrant.accepted, true);
    assert.equal(duplicateGrant.reason, 'durable-termination-grant-already-installed-exact');

    for (const stale of [
      { launchAttemptId: 'attempt-stale' },
      { sessionId: 'runner-session-stale' },
      { pid: grant.pid + 99 },
      { runToken: 'stale-run-token' },
    ]) {
      const rejected = await owned.installTerminationGrant({ ...grant, ...stale });
      assert.equal(rejected.accepted, false);
      assert.match(rejected.reason, /invalid|mismatched/);
    }

    const lateAbort = await owned.kill('SIGTERM', {
      queueRowId: grant.queueRowId,
      launchAttemptId: grant.launchAttemptId,
    });
    assert.equal(lateAbort.accepted, false);
    assert.equal(lateAbort.grantAccepted, true);
    assert.equal(lateAbort.reason, 'accepted-grant-requires-verified-termination');

    const terminated = await owned.terminateVerified(grant, 'SIGTERM', 'fixture-verified-termination');
    assert.equal(terminated.accepted, true);
    const terminatedAgain = await owned.terminateVerified(grant, 'SIGTERM', 'fixture-verified-termination');
    assert.equal(terminatedAgain.accepted, true);
    assert.equal(terminatedAgain.alreadyTerminated, true);
    assert.match(terminatedAgain.reason, /already-terminated|termination-replayed/);
    const contendingAbort = await contending.kill('SIGTERM');
    assert.equal(contendingAbort.accepted, true);
    const abortFirst = await spawnFixture(broker);
    const abortFirstGrant = grantFor(abortFirst, { launchAttemptId: 'attempt-abort-first' });
    assert.equal((await abortFirst.kill('SIGTERM')).accepted, true);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal((await abortFirst.installTerminationGrant(abortFirstGrant)).accepted, false);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(broker.snapshot().pendingControlRequests, 0);
    db.close();
  } finally {
    await broker.shutdownAndWait();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('broker restart preserves completed and issued exact request evidence', { timeout: 20_000 }, async () => {
  const root = mkdtempSync(join(scratchRoot, 'orbit-pty-restart-6760-'));
  const dbPath = join(root, 'queue.db');
  const broker = createAgentPtyBroker({ controlDbPath: dbPath, controlTimeoutMs: 200 });
  try {
    const child = await spawnFixture(broker);
    const grant = grantFor(child, { launchAttemptId: 'attempt-restart-complete' });
    const completed = await child.installTerminationGrant(grant);
    assert.equal(completed.accepted, true);
    const stopped = await child.terminateVerified(grant, 'SIGTERM', 'restart-fixture-cleanup');
    assert.equal(stopped.accepted, true);
    broker.shutdown();
    const afterRestart = await child.queryControlResult(completed.requestId, completed.payloadHash, 500);
    assert.equal(afterRestart.accepted, true);

    const db = openBrokerControlDatabase(dbPath);
    ensureBrokerControlLedgerSchema(db);
    const issuedPayload = { grant: { ...grant, launchAttemptId: 'attempt-issued-only' } };
    const issuedHash = brokerControlPayloadHash('install-termination-grant', 'missing-session', 99, issuedPayload);
    issueBrokerControlRequest(db, {
      requestId: 'issued-only-6760',
      queueRowId: grant.queueRowId,
      launchAttemptId: 'attempt-issued-only',
      brokerSessionId: 'missing-session',
      brokerGeneration: 99,
      controlMessageType: 'install-termination-grant',
      canonicalPayloadHash: issuedHash,
      pid: grant.pid,
    });
    const issued = readBrokerControlOutcome(db, 'issued-only-6760');
    assert.equal(issued.issued_state, 'ISSUED');
    assert.equal(issued.terminal_state, null, 'restart must not guess an issued request was never executed');
    db.close();
  } finally {
    await broker.shutdownAndWait();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('authoritative state machine rejects duplicates and settles late accepted live/dead identities exactly', async () => {
  const db = openBrokerControlDatabase(':memory:');
  ensureLaunchAttemptSchema(db);
  ensureProcessOwnershipSchema(db);
  insertClaimedLaunchAttempt(db, { queueRowId: 6760, launchAttemptId: 'attempt-state-live' });

  // The grant is minted against a real durable launch intent: the authority now
  // persists it before the broker sees it, so a hand-built `prepared` with no
  // ownership row could never install one.
  const prepared = prepareVerifiedRunnerLaunch(db, {
    queueRowId: 6760,
    project: 'orbit-fixture',
    runToken: 'run-secret',
    launchAttemptId: 'attempt-state-live',
    sessionId: 'session-live',
    runnerType: 'fixture',
    serverInstanceId: 'server-live',
    maxDurationMs: 60_000,
  });
  assert.equal(prepared.ok, true);
  let issued;
  const pty = {
    _brokerSessionId: 'broker-session-live',
    _brokerGeneration: 7,
    async installTerminationGrant(grant, options) {
      issued = { requestId: 'request-live', payloadHash: 'a'.repeat(64), brokerSessionId: this._brokerSessionId, brokerGeneration: 7, pid: grant.pid, runTokenFingerprint: 'run:fixture', grantFingerprint: 'grant:fixture' };
      options.onIssued(issued);
      return { accepted: null, reconciliationRequired: true, reason: 'broker-control-deadline', requestId: issued.requestId, payloadHash: issued.payloadHash };
    },
    async queryControlResult() { return { accepted: true, reason: 'durable-termination-grant-installed' }; },
    async kill() { throw new Error('accepted grant must not use abort'); },
  };
  const inspected = {
    ok: true,
    proof: { pid: 7001, processStartIdentity: 'start-live' },
    grant: authoritativeLaunchGrant(prepared, { pid: 7001, processStartIdentity: 'start-live' }),
  };
  let commits = 0;
  const result = await establishPtyGrantAuthority({
    db,
    queueRowId: 6760,
    launchAttemptId: 'attempt-state-live',
    pty,
    prepared,
    pid: 7001,
    inspectProcess: async () => inspected,
    verifyExactIdentity: async () => ({ ok: true, live: true, reason: 'exact-process-identity-live' }),
    commitRegistration: () => { commits += 1; return { ok: true, ownership: inspected.grant }; },
    reconciliationTimeoutMs: 1_000,
    reconciliationPollMs: 1,
    emit: () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.attempt.authority_state, 'RUNNING_REGISTERED');
  assert.equal(commits, 1);

  const duplicate = transitionLaunchAttemptAuthority(db, {
    queueRowId: 6760,
    launchAttemptId: 'attempt-state-live',
    expectedState: 'CLAIMED',
    nextState: 'SPAWNED_UNGRANTED',
    reasonCode: 'duplicate-runner-attempt',
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, 'authority-transition-race');
  db.close();
});

test('late accepted dead/PID-reused children become retryable while unknown identity remains blocked', async () => {
  for (const scenario of ['pid-reused', 'unknown']) {
    const db = openBrokerControlDatabase(':memory:');
    ensureLaunchAttemptSchema(db);
    ensureProcessOwnershipSchema(db);
    const attemptId = `attempt-${scenario}`;
    insertClaimedLaunchAttempt(db, { queueRowId: 6761, launchAttemptId: attemptId });
    const prepared = prepareVerifiedRunnerLaunch(db, {
      queueRowId: 6761,
      project: 'orbit-fixture',
      runToken: 'run-secret',
      launchAttemptId: attemptId,
      sessionId: `session-${scenario}`,
      runnerType: 'fixture',
      serverInstanceId: 'server-dead',
      maxDurationMs: 60_000,
    });
    assert.equal(prepared.ok, true);
    const proof = { pid: 7010, processStartIdentity: 'original-start' };
    const grant = authoritativeLaunchGrant(prepared, proof);
    const pty = {
      _brokerSessionId: `broker-${scenario}`,
      _brokerGeneration: 8,
      async installTerminationGrant(_grant, options) {
        options.onIssued({
          requestId: `request-${scenario}`,
          payloadHash: 'b'.repeat(64),
          brokerSessionId: this._brokerSessionId,
          brokerGeneration: 8,
          pid: proof.pid,
          runTokenFingerprint: 'run:fixture',
          grantFingerprint: 'grant:fixture',
        });
        return { accepted: true, reason: 'durable-termination-grant-installed' };
      },
      async queryControlResult() { throw new Error('accepted outcome should not query'); },
      async kill() { throw new Error('accepted grant must never use abort'); },
    };
    let commits = 0;
    const result = await establishPtyGrantAuthority({
      db,
      queueRowId: 6761,
      launchAttemptId: attemptId,
      pty,
      prepared,
      pid: proof.pid,
      inspectProcess: async () => ({ ok: true, proof, grant }),
      verifyExactIdentity: async () => scenario === 'pid-reused'
        ? { ok: true, live: false, conclusivelyDead: true, pidReused: true, reason: 'process-start-identity-mismatch' }
        : { ok: false, live: null, reason: 'process-start-identity-unknown' },
      commitRegistration: () => { commits += 1; return { ok: true, ownership: grant }; },
      reconciliationTimeoutMs: 10,
      reconciliationPollMs: 1,
      emit: () => {},
    });
    assert.equal(commits, 0);
    if (scenario === 'pid-reused') {
      assert.equal(result.retryable, true);
      assert.equal(result.attempt.authority_state, 'DEAD_RETRYABLE');
    } else {
      assert.equal(result.blocked, true);
      assert.equal(result.attempt.authority_state, 'RECONCILING');
      assert.equal(result.attempt.reconciliation_condition, 'RECONCILING_BLOCKED');
    }
    db.close();
  }
});

test('broker reconciliation accounting is isolated from ordinary deferral and failure counters', () => {
  const queueSource = readFileSync(join(process.cwd(), 'src', 'queue.js'), 'utf8');
  const start = queueSource.indexOf('export function recordBrokerReconciliationOutcome');
  const end = queueSource.indexOf('\nexport function ', start + 20);
  const block = queueSource.slice(start, end < 0 ? queueSource.length : end);
  assert.ok(start >= 0);
  assert.doesNotMatch(block, /recordLaunchDeferral|launch_failure_count\s*=|hard_provisioning_failure_streak\s*=/);
  assert.match(block, /failureCounterApplied:\s*false/);
  assert.match(block, /attempt\.authority_state !== 'DEAD_RETRYABLE'/);
});
