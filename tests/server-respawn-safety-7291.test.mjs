import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { assessServerRespawn as assess, readRespawnRunSafety } from '../src/server-respawn-safety.js';
import { settleManagedServerBeforeStart } from '../src/server-manager.js';
import { createServerMemoryGuard } from '../src/server-memory-guard.js';
import { processStartIdentity } from '../src/process-identity-authority.js';

// These ownership cases assume an already-observed continuous 20-second outage.
const assessServerRespawn = options => assess({ unresponsiveSince: 0, now: () => 20_000, ...options });

async function fixtureServer(t, hung = false) {
  const child = spawn(process.execPath, ['-e', `
    const server = require('http').createServer((req, res) => {
      if (${hung}) return;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({status:'degraded', pressure:{dominantFactor:'RSS growth'}, responsiveness:'within-budget'}));
    });
    server.listen(0, '127.0.0.1', () => process.send(server.address().port));
  `], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  t.after(() => child.kill());
  const [port] = await once(child, 'message');
  return { child, port, origin: `http://127.0.0.1:${port}` };
}

function database(t) {
  mkdirSync('.orbit/tmp', { recursive: true });
  const dir = mkdtempSync('.orbit/tmp/respawn-7291-');
  const databasePath = join(dir, 'queue.db');
  const db = new Database(databasePath);
  db.exec(`
    CREATE TABLE prompts (id INTEGER, project TEXT, owner_pid INTEGER, owner_session_id TEXT,
      launch_attempt_id TEXT, status TEXT, run_commit_hash TEXT);
    CREATE TABLE runner_process_ownership (queue_row_id INTEGER, project TEXT, pid INTEGER,
      process_start_identity TEXT, run_token TEXT, intent_token TEXT, launch_attempt_id TEXT,
      session_id TEXT, runner_type TEXT, server_instance_id TEXT, lease_deadline TEXT,
      max_attempt_deadline TEXT, registration_evidence_json TEXT, ownership_state TEXT);
    CREATE TABLE agent_cli_processes (queue_row_id INTEGER, pid INTEGER, reaped_at TEXT);
    CREATE TABLE prompt_commit_ownership (queue_row_id INTEGER, commit_hash TEXT);
  `);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { db, databasePath, readRuns: (options = {}) => readRespawnRunSafety({ databasePath,
    listBrokerSessions: async () => ({ sessions: [] }), ...options }) };
}

function insertOwner(db, queueRowId, {
  pid = process.pid, identity = processStartIdentity(), state = 'verified',
  project = 'orbit', session = `session-${queueRowId}`, attempt = `attempt-${queueRowId}`,
  runToken = `run-${queueRowId}`, intentToken = `intent-${queueRowId}`,
  registration = JSON.stringify({ intentToken }),
} = {}) {
  db.prepare(`INSERT INTO runner_process_ownership VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(queueRowId, project, pid, identity, runToken, intentToken, attempt, session,
      'codex', 'server-generation', '2099-01-01T00:00:00.000Z',
      '2099-01-01T00:00:00.000Z', registration, state);
}

function insertActive(db, queueRowId, { pid = process.pid, status = 'running' } = {}) {
  db.prepare('INSERT INTO prompts VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(queueRowId, 'orbit', pid, `session-${queueRowId}`, `attempt-${queueRowId}`, status, `commit-${queueRowId}`);
}

test('RSS rises through critical thresholds while HTTP stays responsive: no replacement', async t => {
  const server = await fixtureServer(t);
  const { readRuns } = database(t);
  let rss = 100;
  const guard = createServerMemoryGuard({ snapshotDir: 'unused', diagnosticsPath: null,
    memoryUsage: () => ({ rss: rss * 1024 * 1024, heapUsed: 20 * 1024 * 1024 }),
    warningRssMb: 150, criticalRssMb: 200, canRestart: () => true,
    writeHeapSnapshot: () => assert.fail('pressure must not force a blocking snapshot'),
  });
  for (let i = 0; i < 30; i++) { rss += 50; guard.sample(); }
  assert.equal(guard.snapshot().level, 'critical');
  assert.equal(guard.snapshot().restartRequested, false);
  const decision = await assessServerRespawn({ origin: server.origin, readRuns });
  assert.equal(decision.allowed, false);
  assert.equal(decision.dominantSignal, 'RSS growth');
  assert.equal(decision.responsiveness.reported, 'within-budget');
});

test('hung managed server with no live runs is killed and a replacement answers; log states evidence', async t => {
  const server = await fixtureServer(t, true);
  const { readRuns } = database(t);
  const logs = [];
  const sequence = [];
  const result = await settleManagedServerBeforeStart({
    readPidState: () => ({ pid: server.child.pid, port: server.port, generation: 'server-generation-7291' }),
    managedPid: server.child.pid, pidAlive: () => true, removePidFile: () => {},
    assessRespawn: () => assessServerRespawn({ origin: server.origin, readRuns, timeoutMs: 30 }),
    log: line => logs.push(line),
    killExact: async () => {
      sequence.push('kill');
      const exited = once(server.child, 'exit');
      server.child.kill();
      await exited;
      return { ok: true };
    },
  });
  assert.equal(result.settled, true);
  assert.deepEqual(sequence, ['kill']);
  assert.match(logs[0], /forced-respawn.*dominantSignal.*HTTP health probe failed.*responsiveness.*timeout:30ms.*liveRunCount.*0/);
  assert.equal(logs.some(line => /interruption-checkpoint|respawn-deferred/.test(line)), false);
  const replacement = await fixtureServer(t);
  assert.equal((await fetch(`${replacement.origin}/api/health`)).status, 200);
});

test('managed server generation is passed into the child ownership runtime', () => {
  const managerSource = readFileSync(new URL('../src/server-manager.js', import.meta.url), 'utf8');
  const ledgerSource = readFileSync(new URL('../src/job-lifecycle-ledger.js', import.meta.url), 'utf8');
  assert.match(managerSource, /ORBIT_SERVER_INSTANCE_ID:\s*_serverGeneration/);
  assert.match(ledgerSource, /process\.env\.ORBIT_SERVER_INSTANCE_ID/);
});

test('live durable owner survives exact server replacement with rows and commit attribution retained', async t => {
  const server = await fixtureServer(t, true);
  const { db, readRuns } = database(t);
  insertActive(db, 1);
  insertOwner(db, 1);
  db.exec("INSERT INTO prompt_commit_ownership VALUES (1, 'commit-7291')");
  const before = db.serialize();
  const result = await settleManagedServerBeforeStart({
    readPidState: () => ({ pid: server.child.pid, port: server.port }), managedPid: server.child.pid,
    pidAlive: () => true, removePidFile: () => {}, log: () => {},
    assessRespawn: () => assessServerRespawn({ origin: server.origin, readRuns, timeoutMs: 30 }),
    killExact: async pid => { assert.equal(pid, server.child.pid); server.child.kill(); return { ok: true }; },
  });
  assert.equal(result.settled, true);
  assert.equal(result.decision.liveRunCount, 1);
  assert.equal(result.decision.ownershipEvidence.currentLiveOwners[0].queueRowId, 1);
  assert.deepEqual(db.serialize(), before);
});

test('unknown ownership allows sustained outage recovery while HTTP errors preserve the server', async () => {
  const readRuns = async () => ({ safe: false, liveRunCount: null });
  assert.equal((await assessServerRespawn({ readRuns, fetchImpl: async () => { throw Error('offline'); } })).allowed, true);
  const decision = await assessServerRespawn({ readRuns: async () => ({ safe: true, liveRunCount: 0 }),
    fetchImpl: async () => ({ status: 503, json: async () => ({}) }) });
  assert.equal(decision.allowed, false);
});

test('historical incidents, released owners and terminated owners do not block an unresponsive server', async t => {
  const { db, readRuns } = database(t);
  insertOwner(db, 1, { pid: null, identity: null, state: 'incident' });
  insertOwner(db, 2, { pid: 99999999, identity: '99999999:2000-01-01T00:00:00.000Z', state: 'incident' });
  insertOwner(db, 3, { state: 'released' });
  insertOwner(db, 4, { state: 'terminated' });
  const before = db.serialize();
  const decision = await assessServerRespawn({ readRuns,
    fetchImpl: async () => { throw Error('unresponsive'); } });
  assert.equal(decision.allowed, true);
  assert.equal(decision.liveRunCount, 0);
  assert.equal(decision.ownershipEvidence.staleIncidents.length, 2);
  assert.equal(decision.ownershipEvidence.releasedOwners, 1);
  assert.equal(decision.ownershipEvidence.terminatedOwners, 1);
  assert.deepEqual(db.serialize(), before);
});

test('PID reuse is an identity mismatch, not a live owner', async t => {
  const { db, readRuns } = database(t);
  insertActive(db, 5);
  insertOwner(db, 5, { identity: `${process.pid}:2000-01-01T00:00:00.000Z` });
  const decision = await assessServerRespawn({ readRuns,
    fetchImpl: async () => { throw Error('unresponsive'); } });
  assert.equal(decision.allowed, true);
  assert.equal(decision.liveRunCount, 0);
  assert.deepEqual(decision.ownershipEvidence.identityMismatches,
    [{ queueRowId: 5, reason: 'process-start-identity-mismatch' }]);
});

test('active input-blocked rows with incomplete ownership do not defer recovery', async t => {
  const { db, readRuns } = database(t);
  insertActive(db, 6, { status: 'awaiting_input' });
  insertOwner(db, 6, { registration: '{}' });
  insertActive(db, 7, { status: 'needs_input' });
  const decision = await assessServerRespawn({ readRuns,
    fetchImpl: async () => { throw Error('unresponsive'); } });
  assert.equal(decision.allowed, true);
  assert.equal(decision.unknownOwners, 2);
  assert.deepEqual(decision.ownershipEvidence.currentUnknownOwners.map(row => row.reason).sort(),
    ['missing-ownership-record', 'registration-evidence-mismatch']);
});

test('an inconclusive identity probe on an active owner fails closed', async t => {
  const { db, readRuns } = database(t);
  insertActive(db, 10);
  insertOwner(db, 10);
  const runs = await readRuns({ verifyIdentity: async () => { throw Error('inspector unavailable'); } });
  assert.equal(runs.safe, false);
  assert.deepEqual(runs.ownershipEvidence.currentUnknownOwners,
    [{ queueRowId: 10, reason: 'process-identity-unknown' }]);
});

test('an authenticated broker holding the exact grant is owned during an unavailable OS probe; respawn is allowed', async t => {
  const { db, readRuns } = database(t);
  insertActive(db, 8034);
  insertOwner(db, 8034);
  const owner = db.prepare('SELECT * FROM runner_process_ownership WHERE queue_row_id = ?').get(8034);
  const session = { pid: owner.pid, serverSessionId: owner.session_id, brokerGeneration: 99,
    grant: owner, exitResult: null };
  const read = () => readRuns({ verifyIdentity: async () => 'UNKNOWN',
    listBrokerSessions: async () => ({ sessions: [session] }) });
  const runs = await read();
  assert.equal(runs.unknownOwners, 0);
  assert.equal(runs.liveRunCount, 1);
  assert.equal(runs.ownershipEvidence.currentLiveOwners[0].authority, 'authenticated-runner-pipe');
  assert.equal((await assessServerRespawn({ readRuns: read, fetchImpl: async () => { throw Error('unresponsive'); } })).allowed, true);
  session.grant = { ...owner, run_token: 'other-token' };
  assert.equal((await read()).unknownOwners, 1);
});

test('exact live owner does not block when its queue row has left active status', async t => {
  const { db, readRuns } = database(t);
  insertOwner(db, 8, { state: 'incident' });
  const decision = await assessServerRespawn({ readRuns,
    fetchImpl: async () => { throw Error('unresponsive'); } });
  assert.equal(decision.allowed, true);
  assert.equal(decision.liveRunCount, 1);
  assert.equal(decision.ownershipEvidence.currentLiveOwners[0].queueRowId, 8);
});

test('unreadable ownership store fails closed', async t => {
  const { databasePath } = database(t);
  const decision = await readRespawnRunSafety({ databasePath: `${databasePath}.missing` });
  assert.equal(decision.safe, false);
  assert.match(decision.reason, /^run-ownership-unavailable:/);
});

test('repeated failed health probes ignore many stale incidents but preserve an exact live owner', async t => {
  const { db, readRuns } = database(t);
  for (let queueRowId = 100; queueRowId < 148; queueRowId++) {
    insertOwner(db, queueRowId, { pid: null, identity: null, state: 'incident' });
  }
  const fetchImpl = async () => { throw Error('unresponsive'); };
  for (let attempt = 0; attempt < 4; attempt++) {
    const decision = await assessServerRespawn({ readRuns, fetchImpl });
    assert.equal(decision.allowed, true);
    assert.equal(decision.ownershipEvidence.staleIncidents.length, 48);
  }
  insertActive(db, 9);
  insertOwner(db, 9);
  for (let attempt = 0; attempt < 4; attempt++) {
    const decision = await assessServerRespawn({ readRuns, fetchImpl });
    assert.equal(decision.allowed, true);
    assert.equal(decision.liveRunCount, 1);
    assert.equal(decision.ownershipEvidence.staleIncidents.length, 48);
  }
});
