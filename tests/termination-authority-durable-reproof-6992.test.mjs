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
import { planLivenessWatchdogDurableReproof } from '../src/live-monitor-termination.js';
import { buildNeedsYouEntries } from '../src/needs-you.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { getTerminationPathById } from '../src/termination-path-inventory.js';
import {
  attachProcessIdentity,
  ensureProcessOwnershipSchema,
  establishLaunchIntent,
} from '../src/verified-process-ownership.js';
import { terminateVerifiedRunnerEntry } from '../src/verified-process-runtime.js';
import { DatabaseSync } from './helpers/sqlite.mjs';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
const fakePtyEntry = join(process.cwd(), 'tests', 'fixtures', 'fake-node-pty-6760.cjs');
mkdirSync(scratchRoot, { recursive: true });

const INCIDENT_FIXTURES = Object.freeze({
  gracefulShutdown: { queueRowId: 879, pid: 81_772, reason: 'shutdown-survivor-preserved' },
  watchdogFirst: { queueRowId: 883, pid: 88_709, quietMinutes: 488 },
  measuredWaste: { queueRowId: 885, pid: 90_001, quietMinutes: 517 },
  watchdogSecond: { queueRowId: 886, pid: 91_081, quietMinutes: 488 },
});

function grantFor(pid, queueRowId = INCIDENT_FIXTURES.gracefulShutdown.queueRowId, overrides = {}) {
  const deadline = new Date(Date.now() + 60_000).toISOString();
  return {
    queueRowId,
    project: 'orbit',
    runToken: `run-token-${queueRowId}-never-persist-raw`,
    intentToken: `intent-token-${queueRowId}-never-persist-raw`,
    launchAttemptId: `attempt-${queueRowId}`,
    sessionId: `orbit--q${queueRowId}`,
    runnerType: 'codex',
    pid,
    processStartIdentity: `start-${pid}`,
    serverInstanceId: 'server-6992',
    leaseDeadline: deadline,
    maxAttemptDeadline: deadline,
    ...overrides,
  };
}

function watchdogRequest(fixture) {
  return {
    kind: 'liveness-watchdog',
    queueRowId: fixture.queueRowId,
    project: 'orbit',
    sessionId: `orbit--q${fixture.queueRowId}`,
    launchAttemptId: `attempt-${fixture.queueRowId}`,
    originalPid: fixture.pid,
    event: {
      evidence: {
        allActivitySignalsQuiet: true,
        worktreeObservationComplete: true,
        activeSignalCount: 0,
        livenessAgeMinutes: fixture.quietMinutes,
        livenessWindowMinutes: 90,
        quietSignalSources: ['pty-output', 'worktree-write', 'child-process-spawn'],
      },
    },
  };
}

function brokerRefusal(reason) {
  return {
    ok: false,
    reason: 'force-signal-not-accepted',
    evidence: {
      signalAttempts: [{
        signal: 'SIGKILL',
        accepted: false,
        brokerEvidence: { accepted: false, reason },
      }],
    },
  };
}

test('broker records exact sanitized tuple differences and distinguishes a missing grant', { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(scratchRoot, 'termination-authority-6992-'));
  const dbPath = join(root, 'queue.db');
  const broker = createAgentPtyBroker({ controlDbPath: dbPath, controlTimeoutMs: 1_000 });
  let owned;
  let ungranted;
  let grant;
  try {
    owned = await broker.spawn({
      nodePtyEntry: fakePtyEntry,
      command: 'termination-authority-6992-owned',
      args: [],
      cwd: process.cwd(),
      env: { ...process.env },
      cols: 80,
      rows: 24,
    });
    grant = grantFor(owned.pid);
    assert.equal((await owned.installTerminationGrant(grant)).accepted, true);

    const supplied = {
      ...grant,
      runToken: 'different-run-token-never-persist-raw',
      leaseDeadline: new Date(Date.now() + 120_000).toISOString(),
    };
    const mismatch = await owned.terminateVerified(supplied, 'SIGTERM', 'q879-graceful-shutdown-fixture');
    assert.equal(mismatch.accepted, false);
    assert.equal(mismatch.reason, 'termination-grant-mismatched');
    assert.deepEqual(mismatch.mismatches, ['runToken', 'leaseDeadline']);
    assert.equal(mismatch.suppliedOwnership.runToken, undefined);
    assert.equal(mismatch.brokerOwnership.intentToken, undefined);
    assert.match(mismatch.suppliedOwnership.runTokenFingerprint, /^run:/);

    const db = openBrokerControlDatabase(dbPath);
    ensureBrokerControlLedgerSchema(db);
    const persisted = readBrokerControlOutcome(db, mismatch.requestId);
    const payload = JSON.parse(persisted.result_payload);
    assert.deepEqual(payload.mismatches, ['runToken', 'leaseDeadline']);
    assert.equal(payload.suppliedOwnership.pid, owned.pid);
    assert.equal(payload.brokerOwnership.pid, owned.pid);
    assert.equal(persisted.result_payload.includes(grant.runToken), false);
    assert.equal(persisted.result_payload.includes(grant.intentToken), false);
    assert.equal(persisted.result_payload.includes(supplied.runToken), false);
    db.close();

    ungranted = await broker.spawn({
      nodePtyEntry: fakePtyEntry,
      command: 'termination-authority-6992-ungranted',
      args: [],
      cwd: process.cwd(),
      env: { ...process.env },
      cols: 80,
      rows: 24,
    });
    const missing = await ungranted.terminateVerified(
      grantFor(ungranted.pid, 880),
      'SIGTERM',
      'missing-grant-fixture',
    );
    assert.equal(missing.accepted, false);
    assert.equal(missing.reason, 'termination-grant-missing');
    assert.equal(missing.brokerOwnership, null);
    assert.equal(missing.mismatches.length, 12);
  } finally {
    if (ungranted) await ungranted.kill('SIGTERM').catch(() => {});
    if (owned && grant) await owned.terminateVerified(grant, 'SIGTERM', 'fixture-cleanup').catch(() => {});
    await broker.shutdownAndWait();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('q883 and q885 quiet incidents admit durable re-proof only for broker grant refusals', () => {
  for (const fixture of [INCIDENT_FIXTURES.watchdogFirst, INCIDENT_FIXTURES.measuredWaste]) {
    const plan = planLivenessWatchdogDurableReproof({
      request: watchdogRequest(fixture),
      terminationResult: brokerRefusal('termination-grant-mismatched'),
    });
    assert.equal(plan.action, 'durable-reproof');
    assert.deepEqual(plan.brokerRefusals, ['termination-grant-mismatched']);
  }

  const incomplete = watchdogRequest(INCIDENT_FIXTURES.watchdogFirst);
  incomplete.event.evidence.quietSignalSources = ['pty-output', 'worktree-write'];
  assert.equal(planLivenessWatchdogDurableReproof({
    request: incomplete,
    terminationResult: brokerRefusal('termination-grant-mismatched'),
  }).reason, 'watchdog-quiet-proof-incomplete');
  assert.equal(planLivenessWatchdogDurableReproof({
    request: watchdogRequest(INCIDENT_FIXTURES.watchdogFirst),
    terminationResult: { ...brokerRefusal('permission-denied') },
  }).reason, 'broker-grant-refusal-not-proven');
});

test('q886 durable re-proof terminates its exact row PID and refuses a foreign PID', async () => {
  const db = new DatabaseSync(':memory:');
  ensureProcessOwnershipSchema(db);
  const fixture = INCIDENT_FIXTURES.watchdogSecond;
  const ownership = grantFor(fixture.pid, fixture.queueRowId);
  const intent = establishLaunchIntent(db, ownership);
  assert.equal(intent.ok, true);
  assert.equal(attachProcessIdentity(db, {
    queueRowId: ownership.queueRowId,
    intentToken: intent.intentToken,
    pid: ownership.pid,
    processStartIdentity: ownership.processStartIdentity,
    registrationEvidence: { test: true },
  }).ok, true);

  const entry = {
    queueRowId: fixture.queueRowId,
    pid: fixture.pid,
    _verifiedOwnership: { ...ownership, intentToken: intent.intentToken },
  };
  const foreignOwnership = grantFor(fixture.pid + 100, fixture.queueRowId + 1);
  const foreignIntent = establishLaunchIntent(db, foreignOwnership);
  assert.equal(foreignIntent.ok, true);
  assert.equal(attachProcessIdentity(db, {
    queueRowId: foreignOwnership.queueRowId,
    intentToken: foreignIntent.intentToken,
    pid: foreignOwnership.pid,
    processStartIdentity: foreignOwnership.processStartIdentity,
    registrationEvidence: { test: true },
  }).ok, true);
  let foreignSignalAttempted = false;
  const refused = await terminateVerifiedRunnerEntry(db, {
    queueRowId: foreignOwnership.queueRowId,
    pid: foreignOwnership.pid + 1,
    _verifiedOwnership: {
      ...foreignOwnership,
      intentToken: foreignIntent.intentToken,
      pid: foreignOwnership.pid + 1,
    },
  }, {
    reason: 'foreign-pid-must-not-die',
    policy: 'test',
    graceMs: 0,
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    killImpl: async () => { foreignSignalAttempted = true; return true; },
    log: () => {},
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'pid-mismatch');
  assert.equal(foreignSignalAttempted, false);

  const signals = [];
  let probes = 0;
  const terminated = await terminateVerifiedRunnerEntry(db, entry, {
    reason: 'q886-watchdog-durable-reproof-fixture',
    policy: 'test',
    graceMs: 0,
    verifyImpl: async () => (++probes === 1
      ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS
      : PROCESS_IDENTITY_RESULTS.DEAD),
    killImpl: async (pid, signal) => { signals.push({ pid, signal }); return true; },
    forceKillImpl: async () => { throw new Error('dead after graceful signal'); },
    log: () => {},
  });
  assert.equal(terminated.ok, true);
  assert.deepEqual(signals, [{ pid: fixture.pid, signal: 'SIGTERM' }]);
  db.close();
});

test('a watchdog-dead termination refusal produces an admitted Needs You row', () => {
  const fixture = INCIDENT_FIXTURES.watchdogFirst;
  const [entry] = buildNeedsYouEntries({
    rows: [{
      id: fixture.queueRowId,
      project: 'orbit',
      prompt_number: '560',
      content: '[Orbit] Prompt #560 — incident fixture',
      status: 'running',
      created_at: '2026-09-01 00:00:00',
      metadata: JSON.stringify({
        watchdogTerminationRefusal: {
          actionRequired: true,
          kind: 'liveness-watchdog',
          queueRowId: fixture.queueRowId,
          pid: fixture.pid,
          primaryReason: 'force-signal-not-accepted',
          brokerRefusalReasons: ['termination-grant-mismatched'],
          quietEvidence: watchdogRequest(fixture).event.evidence,
        },
      }),
    }],
  });
  assert.ok(entry);
  assert.equal(entry.kind, 'watchdog_termination_refused');
  assert.equal(entry.admission.admitted, true);
  assert.equal(entry.actions[0].type, 'ask-apollo');
  assert.equal(entry.primaryAction, null);
  assert.match(entry.reason, /PID 88709/);
});

test('every audited termination caller defines its refusal behavior', () => {
  for (const id of [
    'server-shutdown-active-children',
    'server-live-monitor-termination',
    'server-adopted-evidence-teardown',
    'server-delivered-report-verified-close',
    'server-persisted-agent-reaper',
  ]) {
    const path = getTerminationPathById(id);
    assert.ok(path, `${id} must remain in the termination inventory`);
    assert.ok(path.refusalBehavior, `${id} must define how a refusal is handled`);
  }
});
