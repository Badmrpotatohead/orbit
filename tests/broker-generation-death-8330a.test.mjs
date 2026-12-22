import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { openBrokerControlDatabase } from '../src/broker-control-ledger.js';
import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import { recordRunnerGeneration } from '../src/runner-transport.js';
import { BROKER_EXIT_CONTRACT, ensureBrokerExitSchema, recordBrokerProcessOwner, acceptBrokerExit,
  pendingBrokerExits, brokerExitReleaseReceipt, completeBrokerExitResources } from '../src/broker-exit-delivery.js';
import { verifyProcessIdentity } from '../src/process-identity-authority.js';

function fixture(t, { brokerStatus = 'dead', holderStatus = 'dead', missingRecord = false } = {}) {
  mkdirSync('.orbit/tmp', { recursive: true });
  const root = mkdtempSync(resolve('.orbit/tmp/generation-death-'));
  const db = openBrokerControlDatabase(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, launch_attempt_id TEXT, owner_pid INTEGER, owner_session_id TEXT, metadata TEXT);
    CREATE TABLE prompt_launch_attempts (id INTEGER PRIMARY KEY, queue_row_id INTEGER, launch_attempt_id TEXT, broker_session_id TEXT, broker_generation INTEGER, runner_pid INTEGER)`);
  ensureBrokerExitSchema(db);
  const grant = { queueRowId: 1, project: 'orbit', launchAttemptId: 'attempt', sessionId: 'server-session', runToken: 'run', pid: 9001 };
  const event = { eventId: 'exit:77:session', brokerGeneration: 77, sessionId: 'session', contract: BROKER_EXIT_CONTRACT, grant,
    description: { queueRowId: 1, serverSessionId: grant.sessionId, pid: grant.pid,
      processTree: { runKey: 'job', holderPid: 9002, holderIdentity: '9002:100' } } };
  db.prepare('INSERT INTO prompts VALUES (1, ?, ?, ?, ?, ?, ?)').run('orbit', 'running', grant.launchAttemptId, grant.pid, grant.sessionId, '{}');
  db.prepare('INSERT INTO prompt_launch_attempts VALUES (1,1,?,?,?, ?,NULL,NULL,0,0,NULL)').run(grant.launchAttemptId, event.sessionId, event.brokerGeneration, grant.pid);
  recordBrokerProcessOwner(db, { grant, brokerSessionId: event.sessionId, brokerGeneration: event.brokerGeneration, contract: BROKER_EXIT_CONTRACT });
  assert.equal(acceptBrokerExit(db, event).accepted, true);
  db.prepare("UPDATE prompts SET status='completed'").run();
  if (!missingRecord) recordRunnerGeneration({ generation: 77, helperPid: 9003, helperIdentity: '9003:100' }, root);
  const checks = []; const logs = []; const brokers = [];
  const boot = () => {
    const broker = createAgentPtyBroker({ controlDb: db, registryRoot: root, log: line => logs.push(line),
      verifyExitProcess: async proof => {
        checks.push(proof.pid);
        const status = proof.pid === 9003 ? brokerStatus : holderStatus;
        // Exercise the real identity authority with deterministic OS observations.
        return verifyProcessIdentity({ ...proof, platform: 'linux',
          killImpl(pid, signal) { assert.equal(signal, 0, 'no destructive signal'); if (status === 'dead') throw Object.assign(new Error('absent'), { code: 'ESRCH' }); },
          inspectImpl: async () => status === 'unknown' ? { ok: false, reason: 'unavailable' }
            : { ok: true, startedAt: status === 'pid_reused' ? '200' : '100' } });
      } });
    brokers.push(broker); return broker;
  };
  t.after(() => { for (const broker of brokers) broker.shutdown(); db.close(); });
  return { db, event, boot, checks, logs };
}

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const start = server.indexOf('  async function hydrateAgentProcessInventory(');
const end = server.indexOf('\n    return hydrated;\n  }', start) + '\n    return hydrated;\n  }'.length;
function hydrator(f, adoption) {
  const sandbox = { config: { projects: {}, startupBrokerAdoption: adoption }, activeCodeProcesses: new Map(),
    _readActivePidsFile: () => ({}), queueGetById: () => ({ id: 1, status: 'completed', launch_attempt_id: 'attempt' }),
    queueIsTerminalStatus: status => status === 'completed', BROKER_EXIT_CONTRACT, log: () => {} };
  vm.runInNewContext(`${server.slice(start, end)}\nthis.hydrate=hydrateAgentProcessInventory;`, sandbox);
  return sandbox.hydrate;
}

test('dead broker and holder settle once with durable generation/holder/check evidence', async t => {
  const f = fixture(t); const broker = f.boot();
  const adoption = broker.replayAcceptedExits(f.db, { sessions: [], failures: [] });
  const result = await adoption.sessions[0].acknowledgeExit();
  assert.equal(result.reason, 'broker-generation-dead');
  assert.equal(pendingBrokerExits(f.db).length, 0);
  const evidence = brokerExitReleaseReceipt(f.db, f.event).evidence;
  assert.equal(evidence.brokerGeneration, 77); assert.equal(evidence.holderPid, 9002);
  assert.equal(evidence.brokerPid, 9003); assert.ok(Number.isFinite(Date.parse(evidence.checkedAt)));
  assert.deepEqual(f.checks, [9003, 9002]);
  assert.equal(completeBrokerExitResources(f.db, f.event, result), true);
  const restarted = f.boot();
  assert.equal(restarted.replayAcceptedExits(f.db, { sessions: [], failures: [] }).sessions.length, 0);
});

for (const [name, options, expectedChecks] of [
  ['live holder', { holderStatus: 'live_same_process' }, [9003, 9002]],
  ['unknown holder', { holderStatus: 'unknown' }, [9003, 9002]],
  ['live generation', { brokerStatus: 'live_same_process' }, [9003]],
  ['present broker PID with a different start time', { brokerStatus: 'pid_reused' }, [9003]],
  ['unknown generation', { brokerStatus: 'unknown' }, [9003]],
  ['missing generation record', { missingRecord: true }, []],
]) {
  test(`${name} stays pending across 252 hydrates; two boots each replay once`, async t => {
    const f = fixture(t, options);
    for (let boot = 0; boot < 2; boot++) {
      const broker = f.boot();
      const adoption = broker.replayAcceptedExits(f.db, { sessions: [], failures: [] });
      const hydrate = hydrator(f, adoption);
      await hydrate(null, { startupAdoptions: [] });
      for (let i = 0; i < 252; i++) await hydrate();
      await Promise.all([adoption.sessions[0].acknowledgeExit(), adoption.sessions[0].proxy.closeProcessTreeJob()]);
      assert.equal(broker.replayAcceptedExits(f.db, { sessions: [], failures: [] }).sessions.length, 0);
      assert.equal(pendingBrokerExits(f.db).length, 1);
      assert.equal(brokerExitReleaseReceipt(f.db, f.event), null);
      assert.equal(f.logs.filter(line => line.includes('pending cleanup')).length, boot + 1);
    }
    assert.deepEqual(f.checks, [...expectedChecks, ...expectedChecks]);
  });
}

test('dead generation and a reused holder PID settle only after start-time mismatch proof', async t => {
  const f = fixture(t, { holderStatus: 'pid_reused' });
  await f.boot().replayAcceptedExits(f.db, { sessions: [], failures: [] }).sessions[0].acknowledgeExit();
  assert.equal(pendingBrokerExits(f.db).length, 0);
  assert.equal(brokerExitReleaseReceipt(f.db, f.event).evidence.holderStatus, 'pid_reused');
});

test('generation death cannot replace missing canonical settlement of an old attempt', async t => {
  const f = fixture(t);
  f.db.prepare("UPDATE prompts SET launch_attempt_id='replacement'").run();
  await f.boot().replayAcceptedExits(f.db, { sessions: [], failures: [] }).sessions[0].acknowledgeExit();
  assert.equal(pendingBrokerExits(f.db).length, 1); assert.deepEqual(f.checks, []);
});

test('self-reported native holder start identity is retained and matches the OS', { skip: process.platform !== 'win32' }, async () => {
  const { createProcessTreeAuthority } = await import('../src/process-tree-job-owner.js');
  const authority = createProcessTreeAuthority();
  const acquired = await authority.acquire({ runKey: 'generation-death-holder-identity' });
  assert.equal(acquired.ok, true);
  try {
    assert.ok(acquired.job.holderIdentity?.startsWith(`${acquired.job.holderPid}:`));
    assert.equal(await verifyProcessIdentity({ pid: acquired.job.holderPid, expectedStartedAt: acquired.job.holderIdentity }), 'live_same_process');
  } finally { assert.equal((await acquired.job.releaseEmpty()).closed, true); }
});

test('recorded exit broker PID proves absence after its generation registry file is removed', async t => {
  const f = fixture(t, { missingRecord: true });
  // Re-record the immutable fixture before acceptance, as a newly emitted exit does.
  f.db.prepare('UPDATE prompt_launch_attempts SET broker_exit_json=NULL').run();
  f.event.description.brokerPid = 9003;
  assert.equal(acceptBrokerExit(f.db, f.event).accepted, true);
  await f.boot().replayAcceptedExits(f.db, { sessions: [], failures: [] }).sessions[0].acknowledgeExit();
  assert.equal(pendingBrokerExits(f.db).length, 0);
  assert.deepEqual(f.checks, [9003, 9002]);
});
