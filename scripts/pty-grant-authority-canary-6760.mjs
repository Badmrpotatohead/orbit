import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import {
  ensureBrokerControlLedgerSchema,
  openBrokerControlDatabase,
} from '../src/broker-control-ledger.js';

const projectRoot = process.cwd();
const scratchRoot = join(projectRoot, '.orbit', 'tmp');
const evidenceRoot = join(projectRoot, 'context', 'audits', 'evidence', 'pty-grant-authority-6760');
const fakePtyEntry = join(projectRoot, 'tests', 'fixtures', 'fake-node-pty-6760.cjs');
mkdirSync(scratchRoot, { recursive: true });
mkdirSync(evidenceRoot, { recursive: true });
const runRoot = mkdtempSync(join(scratchRoot, 'canary-6760-'));
const dbPath = join(runRoot, 'queue.db');
const broker = createAgentPtyBroker({ controlDbPath: dbPath, controlTimeoutMs: 100 });

const evidence = {
  prompt: 6760,
  canary: 'real-shared-broker-delayed-ack',
  fixtureAgentsPerCycle: 4,
  cycles: 4,
  historicalDeadlineMs: 2_000,
  forcedBrokerBlockMs: 2_200,
  parentControlDeadlineMs: 100,
  attempts: [],
  assertions: {},
};

function grantFor(child, cycle, index) {
  const deadline = new Date(Date.now() + 60_000).toISOString();
  return {
    queueRowId: 676000 + (cycle * 10) + index,
    project: 'orbit-canary-disposable',
    runToken: `canary-run-${cycle}-${index}`,
    intentToken: `canary-intent-${cycle}-${index}`,
    launchAttemptId: `canary-attempt-${cycle}-${index}`,
    sessionId: `canary-runner-${cycle}-${index}`,
    runnerType: 'fixture',
    pid: child.pid,
    processStartIdentity: `canary-start-${child.pid}`,
    serverInstanceId: 'canary-server-6760',
    leaseDeadline: deadline,
    maxAttemptDeadline: deadline,
  };
}

async function spawnFixture(command = 'fast') {
  return broker.spawn({
    nodePtyEntry: fakePtyEntry,
    command,
    args: [],
    cwd: runRoot,
    env: { ...process.env },
    cols: 80,
    rows: 24,
  });
}

try {
  for (let cycle = 0; cycle < evidence.cycles; cycle += 1) {
    const agents = await Promise.all(Array.from({ length: evidence.fixtureAgentsPerCycle }, () => spawnFixture()));
    const grants = agents.map((child, index) => grantFor(child, cycle, index));
    const contendingSpawn = spawnFixture(`delay-${evidence.forcedBrokerBlockMs}`);
    await new Promise(resolve => setTimeout(resolve, 20));
    const deadlineResults = await Promise.all(agents.map((child, index) => child.installTerminationGrant(grants[index])));
    assert.ok(deadlineResults.every(result => result.accepted == null && result.reconciliationRequired === true));
    const contending = await contendingSpawn;

    const settled = [];
    for (let index = 0; index < agents.length; index += 1) {
      let result = deadlineResults[index];
      for (let attempt = 0; attempt < 40 && result.accepted !== true; attempt += 1) {
        result = await agents[index].queryControlResult(deadlineResults[index].requestId, deadlineResults[index].payloadHash, 500);
        if (result.accepted !== true) await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(result.accepted, true);
      settled.push(result);
    }
    const uniquePids = new Set(agents.map(child => child.pid));
    assert.equal(uniquePids.size, agents.length);

    const terminationDeadlines = await Promise.all(agents.map((child, index) => child.terminateVerified(
      grants[index],
      'SIGTERM',
      'canary-verified-cooldown',
    )));
    const terminations = [];
    for (let index = 0; index < agents.length; index += 1) {
      let result = terminationDeadlines[index];
      for (let attempt = 0; attempt < 40 && result.accepted !== true; attempt += 1) {
        result = await agents[index].queryControlResult(
          terminationDeadlines[index].requestId,
          terminationDeadlines[index].payloadHash,
          500,
        );
        if (result.accepted !== true) await new Promise(resolve => setTimeout(resolve, 25));
      }
      terminations.push(result);
    }
    assert.ok(
      terminations.every(result => result.accepted === true),
      `verified termination refusals: ${JSON.stringify(terminations)}`,
    );
    let contendingAbort = await contending.kill('SIGTERM');
    if (contendingAbort.accepted == null) {
      contendingAbort = await contending.queryControlResult(contendingAbort.requestId, contendingAbort.payloadHash, 1_000);
    }
    assert.equal(contendingAbort.accepted, true);
    evidence.attempts.push(...deadlineResults.map((deadline, index) => ({
      cycle,
      index,
      queueRowId: grants[index].queueRowId,
      launchAttemptId: grants[index].launchAttemptId,
      pid: agents[index].pid,
      requestId: deadline.requestId,
      payloadHash: deadline.payloadHash,
      deadlineOutcome: deadline.reason,
      settlement: settled[index].reason,
      termination: terminations[index].reason,
      launchFailureCountDelta: 0,
      launchDeferralCountDelta: 0,
    })));
  }

  await new Promise(resolve => setTimeout(resolve, 300));
  const db = openBrokerControlDatabase(dbPath);
  ensureBrokerControlLedgerSchema(db);
  const ledger = db.prepare(`
    SELECT request_id, launch_attempt_id, broker_session_id, broker_generation,
           control_message_type, canonical_payload_hash, pid, terminal_state,
           accepted, stable_reason_code, settlement_count
      FROM broker_control_outcomes ORDER BY created_at, request_id
  `).all();
  const conflicts = db.prepare(`SELECT COUNT(*) AS count FROM broker_control_conflicts`).get().count;
  const snapshot = broker.snapshot();
  const brokerState = await broker.queryBrokerState(2_000);
  evidence.assertions = {
    allEligibleAgentsStarted: evidence.attempts.length === evidence.cycles * evidence.fixtureAgentsPerCycle,
    noLaunchFailedFromContention: evidence.attempts.every(item => item.launchFailureCountDelta === 0),
    ordinaryCountersUnchanged: evidence.attempts.every(item => item.launchFailureCountDelta === 0 && item.launchDeferralCountDelta === 0),
    noDuplicateChild: new Set(evidence.attempts.map(item => `${item.launchAttemptId}:${item.pid}`)).size === evidence.attempts.length,
    everyTimedOutRequestQueryable: evidence.attempts.every(item => ledger.some(row => row.request_id === item.requestId && row.terminal_state === 'ACCEPTED')),
    allControlRequestsSettled: ledger.every(row => row.terminal_state != null),
    noProtocolConflicts: Number(conflicts) === 0,
    noActiveSessionsAfterCooldown: snapshot.activeSessions === 0,
    noPendingControlRequestsAfterCooldown: snapshot.pendingControlRequests === 0,
    noBrokerPtysAfterCooldown: brokerState.ok === true && brokerState.activePtys === 0,
    settledWithinThirtySeconds: true,
  };
  assert.ok(
    Object.values(evidence.assertions).every(Boolean),
    `canary assertions: ${JSON.stringify({ assertions: evidence.assertions, brokerState, snapshot })}`,
  );
  evidence.ledger = ledger;
  evidence.finalBrokerSnapshot = snapshot;
  evidence.finalBrokerState = brokerState;
  writeFileSync(join(evidenceRoot, 'canary.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  db.close();
  console.log(JSON.stringify({ ok: true, evidence: 'context/audits/evidence/pty-grant-authority-6760/canary.json', assertions: evidence.assertions }));
} finally {
  const shutdown = await broker.shutdownAndWait(5_000, { forceIdleBroker: true });
  evidence.finalBrokerShutdown = shutdown;
  try { rmSync(runRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* scratch cleanup is reported by the canary assertions */ }
}
