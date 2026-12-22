import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runLaunchWorkerTask } from '../src/launch-worker-tasks.js';
import { consumeTerminalAgentProcessCandidates, readTerminalAgentProcessCandidates,
  revalidateTerminalAgentProcessCandidate } from '../src/terminal-agent-process-cleanup.js';
import { ensureProcessOwnershipSchema, establishLaunchIntent, attachProcessIdentity,
  terminateVerifiedOrbitProcess } from '../src/verified-process-ownership.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { terminateVerifiedRunnerIdentity } from '../src/verified-process-runtime.js';

const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function fixture(t) {
  const dir = mkdtempSync(join(process.cwd(), '.orbit/tmp/cleanup-8210-'));
  const db = new Database(join(dir, 'queue.db'));
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT,
    launch_attempt_id TEXT, owner_pid INTEGER, owner_session_id TEXT, state_entered_at TEXT);
    CREATE TABLE agent_cli_processes (id INTEGER PRIMARY KEY, queue_row_id INTEGER,
    session_id TEXT, project TEXT, runner TEXT, pid INTEGER, started_at_ms INTEGER,
    os_start_identity TEXT, exited_at TEXT, reaped_at TEXT);
    CREATE TABLE runner_process_ownership (queue_row_id INTEGER PRIMARY KEY,
    ownership_state TEXT, project TEXT, run_token TEXT, intent_token TEXT,
    launch_attempt_id TEXT, session_id TEXT, runner_type TEXT, pid INTEGER,
    process_start_identity TEXT, server_instance_id TEXT, lease_deadline TEXT, max_attempt_deadline TEXT);
    INSERT INTO prompts VALUES (1, 'fixture', 'running', 'attempt', 9001, 'session', 'entry');
    INSERT INTO agent_cli_processes VALUES (1, 1, 'session', 'fixture', 'codex', 9001, 1, 'identity', NULL, NULL);
    INSERT INTO runner_process_ownership VALUES (1, 'verified', 'fixture', 'run', 'intent', 'attempt',
    'session', 'codex', 9001, 'identity', 'server', 'lease', 'deadline');`);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return db;
}

// Execute the actual server registration seam with real worker discovery and
// the real consumer, substituting only termination so this suite signals no PID.
function wire(db, { afterScan = () => {}, terminate = async () => {} } = {}) {
  const start = source.indexOf('  function requestTerminalAgentProcessCleanup(');
  const end = source.indexOf('// ', source.indexOf('  requestTerminalAgentProcessCleanup();', start));
  assert.ok(start > 0 && end > start);
  const block = source.slice(start, end);
  const jobs = [];
  let listener;
  const errors = [];
  Function('_ioGovernor', 'runLaunchWorkerTask', 'getDb', 'consumeTerminalAgentProcessCandidates',
    '_terminateExpectedAgentCliProcess', '_hasLiveOwnerForPid', 'BACKGROUND_MAINTENANCE_IO_LANE',
    'addProjectionInvalidationListener', 'log', block)(
    { run(_label, operation) { const job = operation(); jobs.push(job); return job; } },
    async (...args) => { const result = await runLaunchWorkerTask(...args); afterScan(result); return result; },
    () => db, consumeTerminalAgentProcessCandidates, terminate, () => false, 'background',
    fn => { listener = fn; }, message => errors.push(message),
  );
  const drain = async () => {
    await new Promise(resolve => setImmediate(resolve));
    await Promise.all(jobs.splice(0));
    assert.deepEqual(errors, []);
  };
  return { listener: descriptor => listener(descriptor), drain };
}

test('terminal failure first created after startup triggers worker discovery and server cleanup', async t => {
  const db = fixture(t);
  const terminated = [];
  const observer = wire(db, { terminate: async (row, options) => {
    assert.equal(options.revalidate(), true);
    terminated.push([row.id, options.reason]);
  } });
  await observer.drain();
  assert.deepEqual(terminated, []);
  db.prepare("UPDATE prompts SET status = 'failed' WHERE id = 1").run();
  observer.listener({ rowIds: [1], changedFields: ['status'] });
  await observer.drain();
  assert.deepEqual(terminated, [[1, 'terminal-owner-failed']]);
});

test('owner deletion after startup is observed; interrupted cleanup replays on startup', async t => {
  const db = fixture(t);
  const terminated = [];
  const observer = wire(db, { terminate: async row => terminated.push(row.id) });
  await observer.drain();
  db.prepare('DELETE FROM prompts WHERE id = 1').run();
  observer.listener({ rowIds: [1], deleted: true });
  await observer.drain();
  assert.deepEqual(terminated, [1]);
  // No reap receipt was written: a new consumer must still discover it.
  const replay = wire(db, { terminate: async row => terminated.push(row.id) });
  await replay.drain();
  assert.deepEqual(terminated, [1, 1]);
});

test('answer/resume during the worker scan discards the stale finding', async t => {
  const db = fixture(t);
  db.prepare("UPDATE prompts SET status = 'failed' WHERE id = 1").run();
  let calls = 0;
  const observer = wire(db, {
    afterScan: () => db.prepare("UPDATE prompts SET status = 'running', launch_attempt_id = 'resumed' WHERE id = 1").run(),
    terminate: async () => calls++,
  });
  await observer.drain();
  assert.equal(calls, 0);
  assert.equal(db.prepare('SELECT reaped_at FROM agent_cli_processes').get().reaped_at, null);
});

test('adoption during scanning or asynchronous verification invalidates the exact ownership grant', async t => {
  const db = fixture(t);
  db.prepare("UPDATE prompts SET status = 'failed' WHERE id = 1").run();
  const [candidate] = await runLaunchWorkerTask('terminal-agent-process-candidates', { dbPath: db.name });
  assert.equal(revalidateTerminalAgentProcessCandidate(db, candidate), true);
  await consumeTerminalAgentProcessCandidates(db, [candidate], { terminate: async (_row, options) => {
    await Promise.resolve();
    db.prepare("UPDATE runner_process_ownership SET server_instance_id = 'adopter' WHERE queue_row_id = 1").run();
    assert.equal(options.revalidate(), false);
    assert.equal(options.revalidate({ afterTermination: true }), false);
  } });
  let calls = 0;
  await consumeTerminalAgentProcessCandidates(db, [candidate], { terminate: async () => calls++ });
  assert.equal(calls, 0);
});

test('stored headless question survives process exit, startup replay and later invalidation', async t => {
  const db = fixture(t);
  db.prepare("UPDATE prompts SET status = 'needs_input' WHERE id = 1").run();
  db.prepare("UPDATE agent_cli_processes SET exited_at = 'exited' WHERE id = 1").run();
  let calls = 0;
  const observer = wire(db, { terminate: async () => calls++ });
  await observer.drain();
  observer.listener({ rowIds: [1], changedFields: ['status'] });
  await observer.drain();
  assert.equal(calls, 0);
  assert.equal(db.prepare('SELECT status FROM prompts').get().status, 'needs_input');
  // Even an unexited mapping is not orphan evidence for a stored question.
  db.prepare('UPDATE agent_cli_processes SET exited_at = NULL').run();
  assert.deepEqual(readTerminalAgentProcessCandidates(db), []);
});

test('removed heuristics and timer are absent; covering authorities and signal fence remain', () => {
  assert.doesNotMatch(source, /runZombieSweep|runGovernedZombieSweep|zombie-sweep-\$|OWNERLESS_AGENT_CLI_MIN_AGE_MS|_discoverOrbitAgentCliProcesses/);
  assert.match(source, /getActiveCoordinators\(\['executing', 'running'\]\)/);
  assert.match(source, /await handleSubtaskQueueCompletion\(row.id/);
  assert.match(source, /_replayStalledRunSettlementCleanup\(\)/);
  const cleanup = source.slice(source.indexOf('  function requestTerminalAgentProcessCleanup('), source.indexOf('  // â', source.indexOf('  requestTerminalAgentProcessCleanup();')));
  assert.doesNotMatch(cleanup, /setInterval|setTimeout|\.prepare\(/);
  const terminate = source.slice(source.indexOf('  async function _terminateExpectedAgentCliProcess'), source.indexOf('  function _hasLiveOwnerForPid'));
  assert.match(terminate, /killImpl: async \(ownedPid, signal\) => \{\s*if \(revalidate && !revalidate\(\)\) return false;/);
  assert.match(terminate, /revalidate\(\{ afterTermination: true \}\)/);
});

function authorityFixture(t) {
  const db = fixture(t);
  db.exec('DROP TABLE runner_process_ownership');
  ensureProcessOwnershipSchema(db);
  const tuple = { queueRowId: 1, project: 'fixture', runToken: 'run', launchAttemptId: 'attempt',
    sessionId: 'session', runnerType: 'codex', serverInstanceId: 'server',
    leaseDeadline: '2099-01-01T00:00:00.000Z', maxAttemptDeadline: '2099-01-01T00:00:00.000Z' };
  const intent = establishLaunchIntent(db, tuple);
  attachProcessIdentity(db, { queueRowId: 1, intentToken: intent.intentToken, pid: 9001,
    processStartIdentity: 'identity', registrationEvidence: { test: true } });
  db.prepare("UPDATE prompts SET status = 'failed' WHERE id = 1").run();
  return db;
}

for (const identityResult of [PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS, PROCESS_IDENTITY_RESULTS.DEAD]) {
  test(`adoption during authority inspection prevents signals and process-state writes (${identityResult})`, async t => {
    const db = authorityFixture(t);
    const [candidate] = readTerminalAgentProcessCandidates(db);
    let signals = 0;
    const result = await terminateVerifiedOrbitProcess(db, {
      queueRowId: 1, pid: 9001, reason: 'terminal-owner-failed', policy: 'legacy-agent-reaper',
      revalidate: () => revalidateTerminalAgentProcessCandidate(db, candidate),
      verifyImpl: async () => {
        db.prepare("UPDATE runner_process_ownership SET server_instance_id = 'adopter' WHERE queue_row_id = 1").run();
        return identityResult;
      },
      killImpl: async () => { signals++; return true; }, log: () => {},
    });
    assert.equal(result.reason, 'stale-maintenance-candidate');
    assert.equal(signals, 0);
    const owner = db.prepare('SELECT * FROM runner_process_ownership').get();
    assert.equal(owner.server_instance_id, 'adopter');
    assert.equal(owner.ownership_state, 'registered');
    assert.equal(db.prepare('SELECT reaped_at FROM agent_cli_processes').get().reaped_at, null);
  });
}

test('adoption during grace prevents Windows force escalation and final authority writes', async t => {
  const db = authorityFixture(t);
  const [candidate] = readTerminalAgentProcessCandidates(db);
  let inspections = 0;
  const signals = [];
  const result = await terminateVerifiedOrbitProcess(db, {
    queueRowId: 1, pid: 9001, reason: 'terminal-owner-failed', policy: 'legacy-agent-reaper',
    platform: 'win32', graceMs: 0,
    revalidate: () => revalidateTerminalAgentProcessCandidate(db, candidate),
    verifyImpl: async () => {
      if (++inspections === 2) db.prepare("UPDATE runner_process_ownership SET server_instance_id = 'adopter' WHERE queue_row_id = 1").run();
      return PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS;
    },
    killImpl: async (_pid, signal) => { signals.push(signal); return true; },
    forceKillImpl: async () => { signals.push('force'); return true; }, log: () => {},
  });
  assert.equal(result.reason, 'stale-maintenance-candidate');
  assert.deepEqual(signals, ['SIGTERM']);
  const owner = db.prepare('SELECT * FROM runner_process_ownership').get();
  assert.equal(owner.server_instance_id, 'adopter');
  assert.equal(owner.ownership_state, 'verified');
});

test('unchanged candidate reaches existing server termination and exact reap authority', async t => {
  const db = authorityFixture(t);
  const [candidate] = readTerminalAgentProcessCandidates(db);
  const start = source.indexOf('  async function _terminateExpectedAgentCliProcess(');
  const end = source.indexOf('  function _hasLiveOwnerForPid', start);
  const signals = [];
  let reaps = 0;
  let inspections = 0;
  const terminate = Function('getDb', 'terminateVerifiedRunnerIdentity', '_forceKillPidTree',
    '_markAgentCliProcessReaped', 'AGENT_CLI_TERM_GRACE_MS', 'log', 'process',
    `${source.slice(start, end)}; return _terminateExpectedAgentCliProcess;`)(
    () => db,
    (database, identity, options) => terminateVerifiedRunnerIdentity(database, identity, {
      ...options, verifyImpl: async () => ++inspections === 1
        ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS : PROCESS_IDENTITY_RESULTS.DEAD,
    }),
    async () => signals.push('force'),
    ({ processRow }) => { assert.equal(processRow.id, candidate.processRow.id); reaps++; return true; },
    0, () => {}, { kill: (_pid, signal) => signals.push(signal) },
  );
  await consumeTerminalAgentProcessCandidates(db, [candidate], { terminate });
  assert.deepEqual(signals, ['SIGTERM']);
  assert.equal(reaps, 1);
  assert.equal(db.prepare('SELECT ownership_state FROM runner_process_ownership').get().ownership_state, 'terminated');
});
