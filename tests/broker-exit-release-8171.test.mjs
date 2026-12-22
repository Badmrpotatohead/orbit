import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import { createProcessTreeAuthority } from '../src/process-tree-job-owner.js';
import { openBrokerControlDatabase, settleBrokerControlRequest } from '../src/broker-control-ledger.js';
import { BROKER_EXIT_CONTRACT, ensureBrokerExitSchema, recordBrokerProcessOwner, completeBrokerExitResources,
  releaseBrokerExitJob, pendingBrokerExits, settleObservedProcessExit } from '../src/broker-exit-delivery.js';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const start = server.indexOf('  async function handleProcessExit(exitCtx, observedCode, observedSignal)');
const end = server.indexOf('\n  async function _handleProcessExitUnsafe', start);

async function fixture(t, { loseAnswer = false, doNotRelease = false } = {}) {
  const db = openBrokerControlDatabase(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, launch_attempt_id TEXT, owner_pid INTEGER, owner_session_id TEXT, metadata TEXT);
    CREATE TABLE prompt_launch_attempts (id INTEGER PRIMARY KEY, queue_row_id INTEGER, launch_attempt_id TEXT, broker_session_id TEXT, broker_generation INTEGER, runner_pid INTEGER)`);
  ensureBrokerExitSchema(db);
  const worker = new EventEmitter(); worker.pid = 4321; worker.connected = true; worker.stderr = new EventEmitter();
  let event; let members = []; let releases = 0; let requests = 0; let job; let originalJob;
  const authority = { get: () => job };
  worker.send = (message, callback) => {
    callback?.();
    if (message.type === 'spawn') queueMicrotask(() => worker.emit('message', {
      type: 'spawned', sessionId: message.sessionId, pid: 9001, exitDeliveryContract: BROKER_EXIT_CONTRACT,
    }));
    if (message.type === 'release-exit') {
      requests++;
      if (doNotRelease) return;
      void releaseBrokerExitJob(db, message.event, event.brokerGeneration, authority, originalJob).then(result => {
        if (result.released) settleBrokerControlRequest(db, { requestId: message.requestId,
          canonicalPayloadHash: message.payloadHash, terminalState: 'COMPLETED', accepted: true,
          reasonCode: result.reason, result });
        if (!loseAnswer) worker.emit('message', { type: 'termination-evidence', requestId: message.requestId, ...result });
      });
    }
  };
  // A fixture-only deadline makes the lost-answer case deterministic; no
  // production deadline is changed or added by this task.
  const broker = createAgentPtyBroker({ spawnWorker: () => worker, workerPath: 'fake', controlDb: db,
    controlTimeoutMs: 25, log: () => {} });
  t.after(() => { broker.shutdown(); db.close(); });
  const proxy = await broker.spawn({ command: 'fixture' });
  const grant = { queueRowId: 1, project: 'orbit', launchAttemptId: 'old-attempt', sessionId: 'server-session', runToken: 'run', pid: 9001 };
  db.prepare('INSERT INTO prompts VALUES (1, ?, ?, ?, ?, ?, ?)').run('orbit', 'running', grant.launchAttemptId, grant.pid, grant.sessionId, '{}');
  db.prepare('INSERT INTO prompt_launch_attempts (id, queue_row_id, launch_attempt_id, broker_session_id, broker_generation, runner_pid) VALUES (1,1,?,?,?,?)')
    .run(grant.launchAttemptId, proxy._brokerSessionId, proxy._brokerGeneration, grant.pid);
  recordBrokerProcessOwner(db, { grant, brokerSessionId: proxy._brokerSessionId, brokerGeneration: proxy._brokerGeneration, contract: BROKER_EXIT_CONTRACT });
  const identity = { runKey: 'orbit:1:server-session', jobId: 'job-old', holderPid: 9002, queueRowId: 1, sessionId: grant.sessionId };
  job = { ...identity, releaseEmpty: async () => {
    if (members.length) return { closed: false, code: 'job-still-live', pids: members };
    releases++; return { closed: true };
  } };
  originalJob = job;
  event = { eventId: `broker-exit:${proxy._brokerGeneration}:${proxy._brokerSessionId}`,
    sessionId: proxy._brokerSessionId, brokerGeneration: proxy._brokerGeneration, contract: BROKER_EXIT_CONTRACT,
    grant, exitCode: 0, signal: null, description: { queueRowId: 1, serverSessionId: grant.sessionId, processTree: identity } };
  worker.emit('message', { type: 'exit', ...event });
  const logs = [];
  const complete = result => completeBrokerExitResources(db, event, result, message => logs.push(message));
  const terminal = () => db.prepare("UPDATE prompts SET status='completed' WHERE id=1").run();
  return { db, proxy, broker, event, terminal, complete, logs, setMembers: value => { members = value; },
    originalJob, setJob: value => { job = value; }, releases: () => releases, requests: () => requests };
}

test('settlement finishing after the first release attempt: duplicates wait for the owning coordinator', async t => {
  const f = await fixture(t); let finish; let settlements = 0;
  // The obsolete first attempt is refused, and cannot remove the obligation.
  assert.equal(f.complete(await f.proxy.closeProcessTreeJob()), false);
  const child = { _brokerExitEvent: () => f.event, _completeBrokerExit: f.complete };
  const context = { child };
  const sandbox = { Promise, queueGetById: () => f.db.prepare('SELECT * FROM prompts WHERE id=1').get(),
    queueIsTerminalStatus: status => status === 'completed', log: () => {},
    _handleProcessExitUnsafe: async () => { settlements++; await new Promise(resolve => { finish = resolve; }); f.terminal(); } };
  vm.runInNewContext(`${server.slice(start, end)}\nthis.settle=handleProcessExit;`, sandbox);
  const options = { child, settle: () => sandbox.settle(context, 0, null), closeJob: () => f.proxy.closeProcessTreeJob() };
  const first = settleObservedProcessExit(options);
  const duplicate = settleObservedProcessExit(options);
  assert.equal(first, duplicate);
  await new Promise(resolve => setImmediate(resolve));
  const coordinatorDuplicate = sandbox.settle(context, 0, null);
  assert.equal(settlements, 1); assert.equal(f.releases(), 0); assert.equal(f.requests(), 0);
  finish(); assert.equal(await first, true); await coordinatorDuplicate;
  assert.equal(f.releases(), 1); assert.equal(f.requests(), 1);
  assert.equal(await settleObservedProcessExit(options), true);
  assert.equal(f.complete(await f.proxy.closeProcessTreeJob()), true, 'later callbacks succeed without another effective release');
  assert.equal(f.releases(), 1); assert.equal(pendingBrokerExits(f.db).length, 0);
  assert.equal(f.logs.filter(line => line.includes('resources released')).length, 1);
});

test('refused, incomplete and failed settlement never enter the release success branch', async t => {
  for (const settlement of [{ rejected: true }, { brokerExitSettled: false }, { contained: true }]) {
    const f = await fixture(t); f.terminal();
    const child = { _brokerExitEvent: () => f.event, _completeBrokerExit: f.complete };
    assert.equal(await settleObservedProcessExit({ child, settle: () => settlement, closeJob: () => f.proxy.closeProcessTreeJob() }), false);
    assert.equal(f.requests(), 0); assert.equal(pendingBrokerExits(f.db).length, 1);
  }
});

test('non-empty job that empties later stays pending until startup replay; no member-empty notification exists', async t => {
  const f = await fixture(t); f.terminal(); f.setMembers([9003]);
  const result = await f.proxy.closeProcessTreeJob();
  assert.equal(result.reason, 'job-still-live'); assert.equal(f.complete(result), false);
  assert.equal(f.releases(), 0); assert.equal(pendingBrokerExits(f.db).length, 1);
  f.setMembers([]);
  const adoption = f.broker.replayAcceptedExits(f.db, { sessions: [], failures: [] });
  await adoption.sessions[0].acknowledgeExit();
  assert.equal(f.releases(), 1); assert.equal(pendingBrokerExits(f.db).length, 0);
});

test('lost broker answer remains pending even if release happened; replay uses its durable exact receipt', async t => {
  const f = await fixture(t, { loseAnswer: true }); f.terminal();
  // requestControl uses an unref'd existing deadline; keep only this fixture
  // alive until it resolves, without a production retry or sweep.
  const keepAlive = setTimeout(() => {}, 1000); t.after(() => clearTimeout(keepAlive));
  const result = await f.proxy.closeProcessTreeJob();
  assert.equal(result.accepted, null); assert.equal(f.complete(result), false);
  assert.equal(f.releases(), 1); assert.equal(pendingBrokerExits(f.db).length, 1);
  const restarted = createAgentPtyBroker({ controlDb: f.db, log: () => {} }); t.after(() => restarted.shutdown());
  await restarted.replayAcceptedExits(f.db, { sessions: [], failures: [] }).sessions[0].acknowledgeExit();
  assert.equal(pendingBrokerExits(f.db).length, 0); assert.equal(f.releases(), 1);
});

test('unavailable broker answer is never mistaken for a missing/released job', async t => {
  const f = await fixture(t, { doNotRelease: true }); f.terminal();
  const keepAlive = setTimeout(() => {}, 1000); t.after(() => clearTimeout(keepAlive));
  assert.equal(f.complete(await f.proxy.closeProcessTreeJob()), false);
  assert.equal(f.complete({ missing: true }), false); assert.equal(f.complete({ closed: true }), false);
  assert.equal(f.releases(), 0); assert.equal(pendingBrokerExits(f.db).length, 1);
});

test('broker released but database bookkeeping was lost: terminal startup replay performs no settlement/publication', async t => {
  const f = await fixture(t); f.terminal();
  const result = await f.proxy.closeProcessTreeJob(); assert.equal(result.released, true);
  const prepare = f.db.prepare.bind(f.db);
  f.db.prepare = sql => {
    if (sql.startsWith('UPDATE prompt_launch_attempts SET broker_exit_settled')) throw new Error('simulated lost database write');
    return prepare(sql);
  };
  assert.throws(() => f.complete(result), /lost database write/); f.db.prepare = prepare;
  assert.equal(pendingBrokerExits(f.db).length, 1);
  const restarted = createAgentPtyBroker({ controlDb: f.db, log: () => {} }); t.after(() => restarted.shutdown());
  const replay = restarted.replayAcceptedExits(f.db, { sessions: [], failures: [] });
  await replay.sessions[0].acknowledgeExit();
  assert.equal(pendingBrokerExits(f.db).length, 0); assert.equal(f.requests(), 1); assert.equal(f.releases(), 1);
});

test('old exit alongside a newer attempt cannot close a reused runKey; exact old resource alone can be released', async t => {
  const f = await fixture(t); f.terminal();
  f.setMembers([9003]);
  assert.equal(f.complete(await f.proxy.closeProcessTreeJob()), false, 'persist old settlement before replacement, while cleanup is pending');
  f.setMembers([]);
  f.db.prepare("UPDATE prompts SET status='running',launch_attempt_id='new-attempt',owner_pid=9010 WHERE id=1").run();
  f.db.prepare("INSERT INTO prompt_launch_attempts (id,queue_row_id,launch_attempt_id) VALUES (2,1,'new-attempt')").run();
  let newerCloses = 0;
  f.setJob({ ...f.event.description.processTree, jobId: 'job-new', holderPid: 9011,
    releaseEmpty: () => { newerCloses++; return { closed: true }; } });
  assert.equal(f.complete(await f.proxy.closeProcessTreeJob()), false); assert.equal(newerCloses, 0);
  f.setJob(f.originalJob);
  assert.equal(f.complete(await f.proxy.closeProcessTreeJob()), true);
  assert.equal(newerCloses, 0);
  assert.equal(f.db.prepare('SELECT broker_exit_settled FROM prompt_launch_attempts WHERE id=2').get().broker_exit_settled, 0);
  assert.equal(f.db.prepare('SELECT launch_attempt_id FROM prompts WHERE id=1').get().launch_attempt_id, 'new-attempt');
});

test('a newer terminal row cannot stand in for missing settlement evidence of an old attempt', async t => {
  const f = await fixture(t);
  f.db.prepare("UPDATE prompts SET status='completed',launch_attempt_id='new-attempt' WHERE id=1").run();
  assert.equal(f.complete(await f.proxy.closeProcessTreeJob()), false);
  assert.equal(f.releases(), 0); assert.equal(pendingBrokerExits(f.db).length, 1);
});

test('settlement completed before native exit delivery still releases from the same coordinator receipt', async t => {
  const f = await fixture(t); let delivered = false;
  const child = { _brokerExitEvent: () => delivered ? f.event : null, _completeBrokerExit: f.complete };
  const context = { child, row: { id: 1, launch_attempt_id: f.event.grant.launchAttemptId } };
  const sandbox = { Promise, queueGetById: () => f.db.prepare('SELECT * FROM prompts WHERE id=1').get(),
    queueIsTerminalStatus: status => status === 'completed', log: () => {}, _handleProcessExitUnsafe: async () => f.terminal() };
  vm.runInNewContext(`${server.slice(start, end)}\nthis.settle=handleProcessExit;`, sandbox);
  assert.equal((await sandbox.settle(context, 0, null)).brokerExitSettled, true);
  delivered = true;
  assert.equal(await settleObservedProcessExit({ child, settle: () => sandbox.settle(context, 0, null),
    closeJob: () => f.proxy.closeProcessTreeJob() }), true);
  assert.equal(f.releases(), 1); assert.equal(pendingBrokerExits(f.db).length, 0);
});

test('release of a non-Windows inert resource retires its broker registry entry idempotently', async () => {
  const authority = createProcessTreeAuthority({ platform: 'linux' });
  const acquired = await authority.acquire({ runKey: 'inert-release' });
  assert.equal(acquired.job.owned, false); assert.equal(authority.openJobCount(), 1);
  assert.equal((await acquired.job.releaseEmpty()).closed, true);
  assert.equal(authority.openJobCount(), 0);
  assert.equal((await acquired.job.releaseEmpty()).closed, true);
  assert.equal(authority.openJobCount(), 0);
});

test('even reused native job/holder IDs cannot replace the original broker resource handle', async t => {
  const f = await fixture(t); f.terminal();
  let newerCloses = 0;
  f.setJob({ ...f.originalJob, releaseEmpty: () => { newerCloses++; return { closed: true }; } });
  assert.equal(f.complete(await f.proxy.closeProcessTreeJob()), false);
  assert.equal(newerCloses, 0); assert.equal(pendingBrokerExits(f.db).length, 1);
});
