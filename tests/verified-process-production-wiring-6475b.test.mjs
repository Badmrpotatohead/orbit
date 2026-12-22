import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { ensureProcessOwnershipSchema, OWNERSHIP_STATES } from '../src/verified-process-ownership.js';
import {
  prepareVerifiedRunnerLaunch,
  reconcileVerifiedRunnerProcesses,
  registerVerifiedRunnerProcess,
  releaseVerifiedRunnerProcess,
  terminateVerifiedRunnerEntry,
} from '../src/verified-process-runtime.js';

function database() {
  const db = new DatabaseSync(':memory:');
  ensureProcessOwnershipSchema(db);
  return db;
}

function identity(overrides = {}) {
  return {
    queueRowId: 6475,
    project: 'orbit',
    runToken: 'run-6475b',
    launchAttemptId: 'attempt-6475b',
    sessionId: 'orbit--q6475',
    runnerType: 'codex',
    serverInstanceId: 'server-current',
    ...overrides,
  };
}

test('production defaults use the exported server instance ID value without calling it', async () => {
  const db = database();
  const launch = identity();
  delete launch.serverInstanceId;
  const prepared = prepareVerifiedRunnerLaunch(db, launch);
  assert.equal(prepared.ok, true);
  assert.equal(typeof prepared.identity.serverInstanceId, 'string');
  const reconciled = await reconcileVerifiedRunnerProcesses(db, { log: () => {} });
  assert.deepEqual(reconciled, { reconciled: 0, terminated: 0, adopted: 0, incidents: 0 });
  db.close();
});

test('process ownership coexists with the real worktree lifecycle schema and supports non-isolated rows', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE worktree_run_lifecycle (
      queue_row_id INTEGER PRIMARY KEY,
      slug TEXT NOT NULL,
      state TEXT NOT NULL,
      ownership_json TEXT NOT NULL,
      owner_pid INTEGER,
      owner_process_started_at TEXT,
      cleanup_error TEXT,
      cleanup_observation_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  ensureProcessOwnershipSchema(db);
  const prepared = prepareVerifiedRunnerLaunch(db, identity());
  assert.equal(prepared.ok, true);
  assert.equal(db.prepare('SELECT 1 FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(6475), undefined);
  assert.ok(db.prepare('SELECT 1 FROM runner_process_ownership WHERE queue_row_id = ?').get(6475));
  db.close();
});

async function registered(db, overrides = {}) {
  const prepared = prepareVerifiedRunnerLaunch(db, identity(overrides));
  assert.equal(prepared.ok, true);
  const result = await registerVerifiedRunnerProcess(db, prepared, {
    pid: 4242,
    inspectIdentity: async () => '4242:exact-start',
    registrationEvidence: { source: 'production-test' },
  });
  assert.equal(result.ok, true);
  return { prepared, ownership: result.ownership, entry: { pid: 4242, _verifiedOwnership: result.ownership } };
}

test('production launch gateway persists intent then exact process identity', async () => {
  const db = database();
  const prepared = prepareVerifiedRunnerLaunch(db, identity());
  assert.equal(prepared.ok, true);
  let row = db.prepare('SELECT * FROM runner_process_ownership WHERE queue_row_id = ?').get(6475);
  assert.equal(row.ownership_state, OWNERSHIP_STATES.INTENT);
  assert.equal(row.pid, null);

  const result = await registerVerifiedRunnerProcess(db, prepared, {
    pid: 4242,
    inspectIdentity: async () => '4242:exact-start',
  });
  assert.equal(result.ok, true);
  row = db.prepare('SELECT * FROM runner_process_ownership WHERE queue_row_id = ?').get(6475);
  assert.equal(row.ownership_state, OWNERSHIP_STATES.REGISTERED);
  assert.equal(row.process_start_identity, '4242:exact-start');
  assert.equal(row.run_token, 'run-6475b');
  db.close();
});

test('launch intent token prevents a stale spawn from attaching to a replacement attempt', async () => {
  const db = database();
  const prepared = prepareVerifiedRunnerLaunch(db, identity());
  assert.equal(prepared.ok, true);
  prepared.intentToken = 'stale-intent-token';
  const attached = await registerVerifiedRunnerProcess(db, prepared, {
    pid: 4242,
    inspectIdentity: async () => '4242:exact-start',
  });
  assert.equal(attached.ok, false);
  assert.equal(attached.reason, 'launch-intent-not-found-or-invalid-state');
  const row = db.prepare('SELECT ownership_state, pid FROM runner_process_ownership WHERE queue_row_id = ?').get(6475);
  assert.equal(row.ownership_state, OWNERSHIP_STATES.INTENT);
  assert.equal(row.pid, null);
  db.close();
});

test('a retry cannot overwrite an active durable process owner', async () => {
  const db = database();
  await registered(db);
  const replacement = prepareVerifiedRunnerLaunch(db, identity({
    runToken: 'replacement-run',
    launchAttemptId: 'replacement-attempt',
    isProcessLive: () => true,
  }));
  assert.equal(replacement.ok, false);
  assert.equal(replacement.reason, 'active-ownership-record-exists');
  const row = db.prepare('SELECT run_token, pid, ownership_state FROM runner_process_ownership WHERE queue_row_id = ?').get(6475);
  assert.equal(row.run_token, 'run-6475b');
  assert.equal(row.pid, 4242);
  assert.equal(row.ownership_state, OWNERSHIP_STATES.REGISTERED);
  db.close();
});

test('same-row retries retain one cumulative budget while inactive wall-clock deadlines are replaceable', async () => {
  const db = database();
  const firstAt = Date.parse('2026-08-25T00:00:00.000Z');
  const first = prepareVerifiedRunnerLaunch(db, { ...identity(), maxDurationMs: 600_000, now: firstAt });
  assert.equal(first.ok, true);
  assert.equal(releaseVerifiedRunnerProcess(db, first, 'pre-spawn-retry', { now: firstAt + 8 * 3600_000 }).ok, true);
  const retryAt = firstAt + 8 * 3600_000;
  const retry = prepareVerifiedRunnerLaunch(db, {
    ...identity({ runToken: 'retry-run', launchAttemptId: 'retry-attempt' }),
    maxDurationMs: 600_000,
    now: retryAt,
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.lease.absoluteDeadline, new Date(retryAt + 600_000).toISOString());
  const registration = await registerVerifiedRunnerProcess(db, retry, {
    pid: 4242,
    inspectIdentity: async () => '4242:exact-start',
    registrationEvidence: { source: 'cumulative-retry-test' },
    now: retryAt,
  });
  assert.equal(registration.ok, true);
  assert.equal(releaseVerifiedRunnerProcess(db, registration.ownership, 'productive-retry-exit', { now: retryAt + 60_000 }).ok, true);
  db.prepare("UPDATE runner_process_ownership SET lease_deadline = '2000-01-01T00:00:00.000Z', max_attempt_deadline = '2000-01-01T00:00:00.000Z'").run();
  const finalAt = retryAt + 4 * 3600_000;
  const finalRetry = prepareVerifiedRunnerLaunch(db, {
    ...identity({ runToken: 'final-retry-run', launchAttemptId: 'final-retry-attempt' }),
    maxDurationMs: 600_000,
    now: finalAt,
  });
  assert.equal(finalRetry.ok, true);
  assert.equal(finalRetry.lease.absoluteDeadline, new Date(finalAt + 540_000).toISOString());
  db.close();
});

test('production termination gateway signals only an exact live tuple', async () => {
  const db = database();
  const { entry } = await registered(db);
  const signals = [];
  let identityChecks = 0;
  const result = await terminateVerifiedRunnerEntry(db, entry, {
    reason: 'test-shutdown',
    policy: 'server-shutdown',
    graceMs: 0,
    verifyImpl: async () => (++identityChecks === 1
      ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS
      : PROCESS_IDENTITY_RESULTS.DEAD),
    killImpl: (pid, signal) => { signals.push([pid, signal]); return true; },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(signals, [[4242, 'SIGTERM']]);

  const secondDb = database();
  const mismatch = await registered(secondDb);
  mismatch.entry._verifiedOwnership = { ...mismatch.ownership, sessionId: 'external-session' };
  const refusedSignals = [];
  const refused = await terminateVerifiedRunnerEntry(secondDb, mismatch.entry, {
    reason: 'test-shutdown',
    policy: 'server-shutdown',
    graceMs: 0,
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    killImpl: (pid, signal) => { refusedSignals.push([pid, signal]); return true; },
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'ownership-tuple-mismatch');
  assert.deepEqual(refusedSignals, []);
  db.close();
  secondDb.close();
});

test('production termination gateway records and refuses an unaccepted signal', async () => {
  const db = database();
  const { entry } = await registered(db);
  const result = await terminateVerifiedRunnerEntry(db, entry, {
    reason: 'test-shutdown',
    policy: 'server-shutdown',
    graceMs: 0,
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    killImpl: () => false,
    forceKillImpl: () => false,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'force-signal-not-accepted');
  const row = db.prepare('SELECT ownership_state FROM runner_process_ownership WHERE queue_row_id = ?').get(6475);
  assert.notEqual(row.ownership_state, OWNERSHIP_STATES.TERMINATED);
  // q11143: the refusal is recorded as evidence, NOT as a quarantine. `incident`
  // is a sink no later state gate re-admits; a signal Windows refused on the
  // normal path is not proof the ownership tuple is contradicted, and putting it
  // in the sink is what made a finished runner permanently unkillable.
  const refusal = db.prepare('SELECT ownership_state, termination_reason FROM runner_process_ownership WHERE queue_row_id = ?').get(6475);
  assert.notEqual(refusal.ownership_state, OWNERSHIP_STATES.INCIDENT);
  assert.equal(refusal.termination_reason, 'force-signal-not-accepted');
  db.close();
});

test('entries without durable child ownership never reach the signal implementation', async () => {
  const db = database();
  let signaled = false;
  const result = await terminateVerifiedRunnerEntry(db, { pid: process.pid }, {
    reason: 'test-shutdown',
    policy: 'server-shutdown',
    killImpl: () => { signaled = true; return true; },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'live-verified-ownership-required');
  assert.equal(signaled, false);
  db.close();
});

test('released ownership never becomes permission to signal a process', async () => {
  const db = database();
  const { entry, ownership } = await registered(db);
  assert.equal(releaseVerifiedRunnerProcess(db, ownership, 'normal-exit').ok, true);
  let signaled = false;
  const result = await terminateVerifiedRunnerEntry(db, entry, {
    reason: 'late-shutdown',
    policy: 'server-shutdown',
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    killImpl: () => { signaled = true; return true; },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ownership-not-active');
  assert.equal(signaled, false);
  const row = db.prepare('SELECT ownership_state FROM runner_process_ownership WHERE queue_row_id = ?').get(6475);
  assert.equal(row.ownership_state, OWNERSHIP_STATES.RELEASED);
  db.close();
});

test('a process already gone settles without sending a signal or creating an incident', async () => {
  const db = database();
  const { entry } = await registered(db);
  let signaled = false;
  const result = await terminateVerifiedRunnerEntry(db, entry, {
    reason: 'late-monitor',
    policy: 'live-monitor',
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.DEAD,
    killImpl: () => { signaled = true; return true; },
  });
  assert.equal(result.ok, true);
  assert.equal(result.alreadyGone, true);
  assert.equal(result.signalEvidence, false);
  assert.equal(signaled, false);
  const row = db.prepare('SELECT ownership_state, termination_reason FROM runner_process_ownership WHERE queue_row_id = ?').get(6475);
  assert.equal(row.ownership_state, OWNERSHIP_STATES.RELEASED);
  assert.equal(row.termination_reason, 'observed_gone_without_signal_evidence');
  db.close();
});

test('startup terminates verified prior runners that cannot be fully monitored', async () => {
  const db = database();
  await registered(db, { serverInstanceId: 'server-prior' });
  const signals = [];
  const result = await reconcileVerifiedRunnerProcesses(db, {
    serverInstanceId: 'server-new',
    canAdopt: () => false,
    graceMs: 0,
    verifyImpl: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    killImpl: (pid, signal) => { signals.push([pid, signal]); return true; },
    forceKillImpl: (pid) => { signals.push([pid, 'SIGKILL']); return true; },
    log: () => {},
  });
  assert.equal(result.adopted, 0);
  assert.equal(result.terminated, 1);
  assert.deepEqual(signals, [[4242, 'SIGTERM'], [4242, 'SIGKILL']]);
  db.close();
});

test('ordinary exit releases the exact ownership record', async () => {
  const db = database();
  const { ownership } = await registered(db);
  const released = releaseVerifiedRunnerProcess(db, ownership, 'normal-exit');
  assert.equal(released.ok, true);
  const row = db.prepare('SELECT ownership_state FROM runner_process_ownership WHERE queue_row_id = ?').get(6475);
  assert.equal(row.ownership_state, OWNERSHIP_STATES.RELEASED);
  db.close();
});

test('a stale exit cannot release a replacement ownership tuple', async () => {
  const db = database();
  const { ownership } = await registered(db);
  const staleRelease = releaseVerifiedRunnerProcess(db, {
    ...ownership,
    runToken: 'stale-run-token',
  }, 'stale-exit');
  assert.equal(staleRelease.ok, false);
  const row = db.prepare('SELECT ownership_state FROM runner_process_ownership WHERE queue_row_id = ?').get(6475);
  assert.equal(row.ownership_state, OWNERSHIP_STATES.REGISTERED);
  db.close();
});

test('real spawn, monitor, shutdown, and startup paths call the production gateway', () => {
  const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.ok(spawnSource.indexOf('prepareVerifiedRunnerLaunch(getDb()') < spawnSource.indexOf("_runLaunchStage('process_spawn'"));
  assert.ok(spawnSource.indexOf('registerVerifiedRunnerProcess(getDb()') < spawnSource.indexOf('activeCodeProcesses.set(sessionId, { slug, pid: child.pid'));
  assert.ok(
    spawnSource.indexOf('await child._installVerifiedTerminationGrant(_verifiedRegistration.ownership)')
      < spawnSource.indexOf('_spawnedEntry._verifiedOwnership = _verifiedRegistration.ownership'),
    'a PTY must accept its durable ownership/review grant before the live entry routes explicit kills through verified authority',
  );
  assert.match(serverSource, /terminate:\s*async \(\) => \{[\s\S]{0,180}const terminationResult = await _terminateVerifiedRunner\(/);
  assert.match(serverSource, /request\.terminationResult = terminationResult;[\s\S]{0,80}return terminationResult\.ok/);
  const shutdownStart = serverSource.indexOf('app._verifiedRunnerCleanup = async function');
  const shutdownEnd = serverSource.indexOf('app._shutdownMemtraceProxy', shutdownStart);
  assert.ok(shutdownStart >= 0 && shutdownEnd > shutdownStart);
  assert.match(serverSource.slice(shutdownStart, shutdownEnd), /_terminateVerifiedRunner\(/);
  assert.doesNotMatch(serverSource.slice(shutdownStart, shutdownEnd), /taskkill|process\.kill|child\.kill/);
  assert.match(serverSource, /await reconcileVerifiedRunnerProcesses\(getDb\(\)/);
  const legacyReaperStart = serverSource.indexOf('async function _terminateExpectedAgentCliProcess');
  const legacyReaperEnd = serverSource.indexOf('function _hasLiveOwnerForPid', legacyReaperStart);
  assert.ok(legacyReaperStart >= 0 && legacyReaperEnd > legacyReaperStart);
  assert.match(serverSource.slice(legacyReaperStart, legacyReaperEnd), /terminateVerifiedRunnerIdentity\(getDb\(\)/);
  const abandonStart = spawnSource.indexOf('const _abandonCodexPtyLaunchAcceptance = async');
  const abandonEnd = spawnSource.indexOf('const _tryAcceptCodexPtyLaunch =', abandonStart);
  assert.ok(abandonStart >= 0 && abandonEnd > abandonStart);
  assert.ok(
    spawnSource.slice(abandonStart, abandonEnd).indexOf('terminateVerifiedRunnerEntry(getDb()')
      < spawnSource.slice(abandonStart, abandonEnd).indexOf('killProcessTree(pid, child'),
  );
});
