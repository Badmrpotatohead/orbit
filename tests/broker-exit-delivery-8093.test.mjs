import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import vm from 'node:vm';
import { join, resolve } from 'node:path';
import { spawn } from '../src/managed-child-process.js';
import guard from '../src/test-process-termination-guard.cjs';
import { openBrokerControlDatabase } from '../src/broker-control-ledger.js';
import { RunnerConnection, readRunnerGenerations, runnerCredentials } from '../src/runner-transport.js';
import { BROKER_EXIT_CONTRACT, ensureBrokerExitSchema, recordBrokerProcessOwner, acceptBrokerExit, brokerExitAccepted, pendingBrokerExits, completeBrokerExit, brokerOwnsAttempt, recordBrokerExitSettlement } from '../src/broker-exit-delivery.js';
import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import { reconcileStartupPidRegistry } from '../src/startup-pid-registry-reconciliation.js';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('legacy null, absent and malformed metadata preserve legacy recovery selection', () => {
  for (const metadata of [null, undefined, 'null', '{}', '[]', 'broken']) {
    assert.equal(brokerOwnsAttempt({ metadata }), false);
  }
});

test('mixed recovery probes the legacy attempt and preserves the disconnected broker attempt', async () => {
  const f = fixture();
  const brokerRow = f.row();
  const legacy = { ...brokerRow, id: 2, metadata: '{}', owner_pid: 9002, owner_session_id: 'legacy' };
  const processRow = { id: 2, queue_row_id: 2, project: 'orbit', session_id: 'legacy', pid: 9002, started_at_ms: 20000, os_start_identity: '9002:birth' };
  const db = { prepare(sql) { return {
    get(id) { return sql.includes('runner_process_ownership') ? null : id === 1 ? brokerRow : legacy; },
    all(id) { return id === 2 ? [processRow] : []; },
  }; } };
  const probes = [];
  const result = await reconcileStartupPidRegistry({ db,
    registry: { session: { pid: 9001, queueId: 1, slug: 'orbit', startedAt: 20000 }, legacy: { pid: 9002, queueId: 2, slug: 'orbit', startedAt: 20000 } },
    runningRows: [brokerRow, legacy], compareProcess: async pid => { probes.push(pid); return { verdict: 'ended', reason: 'pid-absent' }; } });
  assert.deepEqual(probes, [9002]);
  assert.equal(result.dead[0].queueRowId, 2);
  assert.ok(result.protected.some(row => row.queueRowId === 1 && row.reason === 'broker-exit-authority'));
  f.db.close();
});

test('recorded-exit stall regression bypasses duplicate settlement; legacy recovery remains callable', async () => {
  const f = fixture();
  const start = server.indexOf('  async function _recoverStalledRunningRow(row, options = {})');
  const end = server.indexOf('\n  ', server.indexOf('\n  }', start) + 4);
  let recovered = 0;
  const sandbox = { brokerOwnsAttempt, _stalledRunRecoveryKey: () => null,
    _recoverStalledRunningRowUnshared: async () => { recovered++; return true; } };
  vm.runInNewContext(`${server.slice(start, end)}\nthis.recover = _recoverStalledRunningRow;`, sandbox);
  assert.equal(await sandbox.recover(f.row(), { liveness: { verdict: 'dead', reason: 'recorded-exit' } }), false);
  assert.equal(recovered, 0, 'the 10/6 recorded-exit loop must never enter the stalled settler');
  assert.equal(await sandbox.recover({ ...f.row(), metadata: '{}' }), true);
  assert.equal(recovered, 1);
  f.db.close();
});

test('broker live liveness uses the existing probe, while observed exit and disconnect never fall back to PID settlement', async () => {
  const f = fixture(); let probes = 0;
  const start = server.indexOf('  async function _probeRunningRowLiveness(row, entry, sessionId, {');
  const end = server.indexOf('\n  function _runningRowMetadata', start);
  const sandbox = { brokerOwnsAttempt, _entryExecutionLive: entry => !!entry?.live,
    _durableRunningRowLivenessProbe: { probe: async () => { probes++; return { verdict: 'alive' }; } },
    classifySavedReportProcessLiveness: ({ probeResult }) => probeResult, _queueSessionId: () => 'session' };
  vm.runInNewContext(`${server.slice(start, end)}\nthis.probe = _probeRunningRowLiveness;`, sandbox);
  assert.equal((await sandbox.probe(f.row(), { live: true, exitCode: null }, 'session')).verdict, 'alive');
  assert.equal(probes, 1);
  assert.equal((await sandbox.probe(f.row(), null, 'session')).reason, 'broker-exit-authority');
  assert.equal((await sandbox.probe(f.row(), { live: true, exitCode: 0, exitedPid: 9001 }, 'session')).reason, 'broker-exit-authority');
  assert.equal(probes, 1);
  f.db.close();
});

function fixture(path = ':memory:') {
  const db = openBrokerControlDatabase(path);
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, launch_attempt_id TEXT, owner_pid INTEGER, owner_session_id TEXT, metadata TEXT);
    CREATE TABLE prompt_launch_attempts (id INTEGER PRIMARY KEY, queue_row_id INTEGER, launch_attempt_id TEXT, broker_session_id TEXT, broker_generation INTEGER, runner_pid INTEGER)`);
  ensureBrokerExitSchema(db);
  const grant = { queueRowId: 1, project: 'orbit', launchAttemptId: 'attempt', sessionId: 'session', runToken: 'run', pid: 9001 };
  db.prepare('INSERT INTO prompts VALUES (1, ?, ?, ?, ?, ?, ?)').run('orbit', 'running', grant.launchAttemptId, grant.pid, grant.sessionId, '{}');
  db.prepare('INSERT INTO prompt_launch_attempts (id, queue_row_id, launch_attempt_id, broker_session_id, broker_generation, runner_pid) VALUES (1, 1, ?, ?, 1, ?)').run(grant.launchAttemptId, 'broker-session', grant.pid);
  recordBrokerProcessOwner(db, { grant, brokerSessionId: 'broker-session', brokerGeneration: 1, contract: BROKER_EXIT_CONTRACT });
  const event = { eventId: 'broker-exit:1:broker-session', sessionId: 'broker-session', brokerGeneration: 1, contract: BROKER_EXIT_CONTRACT,
    grant, exitCode: 0, signal: null, description: { transcriptPath: '/unused', queueRowId: 1, serverSessionId: grant.sessionId } };
  return { db, event, row: () => db.prepare('SELECT * FROM prompts WHERE id = 1').get() };
}

test('an unwritable shadow sidecar leaves receipt acceptance and settlement confirmation usable', t => {
  mkdirSync('.orbit/tmp', { recursive: true });
  const root = mkdtempSync(resolve('.orbit/tmp/exit-shadow-failure-'));
  const path = join(root, 'queue.db');
  const f = fixture(path);
  t.after(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(path + '.exit-shadow.db');
  assert.equal(acceptBrokerExit(f.db, f.event).accepted, true);
  assert.equal(f.row().status, 'running');
  f.db.prepare("UPDATE prompts SET status='partial' WHERE id=1").run();
  assert.equal(recordBrokerExitSettlement(f.db, f.event), true);
  assert.equal(acceptBrokerExit(f.db, f.event).replay, true);
  assert.equal(f.row().status, 'partial');
});

test('durable receipt is exact, idempotent, attempt fenced and independent of publication', () => {
  const f = fixture();
  assert.equal(brokerOwnsAttempt(f.row()), true);
  assert.equal(acceptBrokerExit(f.db, { ...f.event, brokerGeneration: 2 }).accepted, false);
  f.db.prepare('UPDATE prompts SET owner_pid = 9002').run();
  assert.equal(acceptBrokerExit(f.db, f.event).accepted, false);
  f.db.prepare('UPDATE prompts SET owner_pid = 9001').run();
  assert.equal(acceptBrokerExit(f.db, f.event).accepted, true);
  assert.equal(acceptBrokerExit(f.db, f.event).replay, true);
  assert.equal(acceptBrokerExit(f.db, { ...f.event, exitCode: 7 }).accepted, false);
  assert.equal(f.row().status, 'running', 'exit acceptance never ships or settles');
  assert.equal(brokerOwnsAttempt({ ...f.row(), owner_pid: null, owner_session_id: null }), true, 'post-exit PID cleanup cannot erase the recorded attempt owner');
  assert.equal(completeBrokerExit(f.db, f.event), false);
  f.db.prepare("UPDATE prompts SET status = 'blocked_usage'").run();
  assert.equal(completeBrokerExit(f.db, f.event), false);
  assert.equal(pendingBrokerExits(f.db).length, 1);
  f.db.prepare("UPDATE prompts SET status = 'evidence_incomplete'").run();
  assert.equal(completeBrokerExit(f.db, f.event), false, 'terminal settlement alone is not a release receipt');
  assert.equal(pendingBrokerExits(f.db).length, 1);
  f.db.prepare("UPDATE prompts SET launch_attempt_id = 'replacement'").run();
  assert.equal(brokerOwnsAttempt(f.row()), false);
  assert.equal(acceptBrokerExit(f.db, f.event).replay, true);
  f.db.close();
});

test('client records acceptance before ack and before invoking a pending async listener', async () => {
  const f = fixture(); const worker = new EventEmitter();
  worker.pid = 4321; worker.connected = true; worker.stderr = new EventEmitter();
  let ack = false;
  worker.send = (message, cb) => {
    if (message.type === 'spawn') setImmediate(() => worker.emit('message', { type: 'spawned', sessionId: message.sessionId, pid: 9001, exitDeliveryContract: BROKER_EXIT_CONTRACT }));
    if (message.type === 'ack-exit') { assert.equal(brokerExitAccepted(f.db, f.event), true); ack = true; }
    cb?.();
  };
  const broker = createAgentPtyBroker({ spawnWorker: () => worker, workerPath: 'fake', controlDb: f.db, log: () => {} });
  const proxy = await broker.spawn({ command: 'fixture' });
  f.event.sessionId = proxy._brokerSessionId; f.event.brokerGeneration = proxy._brokerGeneration;
  f.event.eventId = `broker-exit:${proxy._brokerGeneration}:${proxy._brokerSessionId}`;
  f.db.prepare('UPDATE prompt_launch_attempts SET broker_session_id = ?, broker_generation = ?').run(f.event.sessionId, f.event.brokerGeneration);
  recordBrokerProcessOwner(f.db, { grant: f.event.grant, brokerSessionId: f.event.sessionId, brokerGeneration: f.event.brokerGeneration, contract: BROKER_EXIT_CONTRACT });
  proxy.onExit(async () => { assert.equal(ack, true); await new Promise(() => {}); });
  worker.emit('message', { type: 'exit', ...f.event });
  assert.equal(ack, true); assert.equal(pendingBrokerExits(f.db).length, 1);
  broker.shutdown(); f.db.close();
});

test('accepted replay retains the resource obligation when its broker generation is unavailable', async () => {
  const f = fixture();
  f.event.description.processTree = { runKey: 'orbit:1:attempt' };
  acceptBrokerExit(f.db, f.event);
  f.db.prepare("UPDATE prompts SET status = 'evidence_incomplete'").run();
  const broker = createAgentPtyBroker({ controlDb: f.db, log: () => {} });
  const adoption = broker.replayAcceptedExits(f.db, { sessions: [], failures: [] });
  await adoption.sessions[0].acknowledgeExit();
  assert.equal(pendingBrokerExits(f.db).length, 1, 'missing remote authority is not proof of resource release');
  broker.shutdown(); f.db.close();
});

for (const crash of ['disconnected', 'before', 'after', 'acknowledged']) {
  test(`real broker replay after server crash: ${crash}`, { timeout: 30000 }, async t => {
    mkdirSync('.orbit/tmp', { recursive: true });
    const root = resolve(mkdtempSync('.orbit/tmp/broker-exit-8093-'));
    const children = []; const connections = [];
    t.after(() => {
      for (const connection of connections) connection.disconnect();
      for (const child of children) { try { child.kill(); } catch {} }
      for (const record of readRunnerGenerations(root)) { try { process.kill(record.helperPid); } catch {} }
    });
    const launch = adopt => {
      const child = spawn(process.execPath, ['tests/helpers/broker-exit-server-8093.mjs', ...(adopt ? ['--adopt'] : crash === 'acknowledged' ? ['--pending'] : crash === 'disconnected' ? [] : [`--crash=${crash}`])],
        { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORBIT_CONFIG_DIR: root }, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
      children.push(child);
      child.on('message', message => {
        if (message.type === 'diagnostic' && /refused|failed/.test(message.message)) t.diagnostic(message.message);
      });
      const wait = type => new Promise((yes, no) => {
        const listener = message => { if (message.type === type) { child.off('message', listener); yes(message); } };
        child.on('message', listener); child.once('exit', code => no(new Error(`fixture exited before ${type}: ${code}`)));
        child.stderr.on('data', bytes => { if (String(bytes).includes('Error:')) no(new Error(String(bytes))); });
      });
      return { child, ready: wait('ready'), wait };
    };
    const first = launch(false); const initial = await first.ready;
    // Capture descendant birth proof before its parent crashes; paths/PIDs
    // alone must never authorize test cleanup of a detached broker.
    guard.inspectPidOwnership(readRunnerGenerations(root)[0].helperPid);
    const ended = once(first.child, 'exit');
    if (crash === 'disconnected') {
      first.child.kill('SIGKILL'); await ended;
      const record = readRunnerGenerations(root)[0]; const credentials = await runnerCredentials(root);
      const connection = new RunnerConnection(record, credentials.token); connections.push(connection);
      await connection.connect(); connection.send({ type: 'write', sessionId: initial.sessions[0].sessionId, data: 'EXIT:7' });
      // A request response orders the broker's synchronous fixture exit before restart.
      const listed = new Promise(resolveList => connection.on('message', message => { if (message.type === 'broker-sessions') resolveList(message); }));
      connection.send({ type: 'list-sessions', queryId: 'test' });
      const completed = (await listed).sessions[0];
      assert.equal(completed.exitResult.exitCode, 7);
      connection.send({ type: 'ack-exit', sessionId: completed.sessionId, eventId: completed.exitResult.eventId });
      const retained = new Promise(resolveList => connection.on('message', message => { if (message.type === 'broker-sessions' && message.queryId === 'forged-ack') resolveList(message); }));
      connection.send({ type: 'list-sessions', queryId: 'forged-ack' });
      assert.equal((await retained).sessions.length, 1, 'broker refuses an exact ack without a durable receipt');
      connection.disconnect();
    } else if (crash === 'acknowledged') {
      const delivered = first.wait('exit'); first.child.send({ type: 'exit' }); await delivered;
      const record = readRunnerGenerations(root)[0]; const credentials = await runnerCredentials(root);
      const connection = new RunnerConnection(record, credentials.token); connections.push(connection);
      await connection.connect();
      const listed = new Promise(resolveList => connection.on('message', message => { if (message.type === 'broker-sessions') resolveList(message); }));
      connection.send({ type: 'list-sessions', queryId: 'ack-proof' });
      assert.equal((await listed).sessions.length, 1, 'ack retains the broker resource obligation until confirmed release');
      connection.disconnect(); first.child.kill('SIGKILL'); await ended;
    } else { first.child.send({ type: 'exit' }); await ended; }
    const db = openBrokerControlDatabase(join(root, 'queue.db'));
    assert.equal(pendingBrokerExits(db).length, ['after', 'acknowledged'].includes(crash) ? 1 : 0);
    const second = launch(true); const result = second.wait('exit'); await second.ready;
    assert.equal((await result).result.exitCode, crash === 'disconnected' ? 7 : 0, 'replay preserves the genuine process exit code');
    assert.equal(pendingBrokerExits(db).length, 0);
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 1').get().status, 'evidence_incomplete', 'missing publication remains truthful after restart');
    db.close(); second.child.send({ type: 'close' });
  });
}
