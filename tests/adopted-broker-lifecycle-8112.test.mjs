import test from 'node:test';
import assert from 'node:assert/strict';
import { readExitComparisons } from '../src/exit-shadow-store.js';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, appendFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import vm from 'node:vm';
import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import { openBrokerControlDatabase } from '../src/broker-control-ledger.js';
import { BROKER_EXIT_CONTRACT, ensureBrokerExitSchema, recordBrokerProcessOwner, completeBrokerExitResources, settleObservedProcessExit, runnerAdoptionReceipt } from '../src/broker-exit-delivery.js';
import { createAdoptedProcessExitContext } from '../src/adopted-process-exit-context.js';
import { createLiveAgentMessageService } from '../src/live-agent-messages.js';
import { createPtyMainThreadBatcher } from '../src/pty-main-thread-batcher.js';
import { createPtyScreenMirror } from '../src/pty-screen-mirror.js';
import { log as orbitLog, getLogPath } from '../src/logger.js';

const require = createRequire(import.meta.url);
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const fixtureRoots = new Set();
process.on('exit', () => {
  for (const root of fixtureRoots) {
    try {
      const pids = readFileSync(join(root, 'broker-pids.txt'), 'utf8').split(/\r?\n/).map(Number).filter(Number.isSafeInteger);
      for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* already stopped */ } }
    } catch { /* no worker was started for this fixture */ }
  }
});
async function until(predicate, timeoutMs = 15000) {
  // Same fixture ceiling as broker-job-ownership-8049; no production budget changes.
  const started = performance.now();
  while (!await predicate()) {
    assert.ok(performance.now() - started < timeoutMs, 'fixture condition did not become true');
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
}
function fixture(t) {
  mkdirSync('.orbit/tmp', { recursive: true });
  const root = resolve(mkdtempSync('.orbit/tmp/adopted-8112-'));
  fixtureRoots.add(root);
  const db = openBrokerControlDatabase(join(root, 'queue.db'));
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, launch_attempt_id TEXT, owner_pid INTEGER, owner_session_id TEXT, metadata TEXT, log_path TEXT);
    CREATE TABLE prompt_launch_attempts (id INTEGER PRIMARY KEY, queue_row_id INTEGER, launch_attempt_id TEXT, broker_session_id TEXT, broker_generation INTEGER, runner_pid INTEGER)`);
  ensureBrokerExitSchema(db);
  const brokers = [];
  const makeBroker = () => {
    const broker = createAgentPtyBroker({ registryRoot: root,
      workerPath: resolve('tests/helpers/adopted-broker-test-worker-8180.mjs'),
      workerEnv: { ORBIT_TEST_BROKER_OWNER_PID: String(process.pid), ORBIT_TEST_BROKER_PID_FILE: join(root, 'broker-pids.txt') },
      controlDb: db, controlDbPath: join(root, 'queue.db'),
      resolveHelperIdentity: async () => null, log: orbitLog });
    brokers.push(broker); return broker;
  };
  t.after(async () => {
    const pids = new Set();
    for (const broker of brokers) {
      const pid = broker.snapshot().workerPid;
      if (pid) pids.add(pid);
      const result = await broker.shutdownAndWait(1_000, { forceIdleBroker: true });
      if (result.workerPid) pids.add(result.workerPid);
    }
    for (const pid of pids) {
      if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* concurrent exit */ } }
      await until(() => !alive(pid));
    }
    db.close();
    rmSync(root, { recursive: true, force: true });
    fixtureRoots.delete(root);
  });
  return { root, db, makeBroker };
}

test('a killed fixture owner cannot leave its detached broker alive or its root locked', { timeout: 15000 }, async t => {
  const child = spawn(process.execPath, [resolve('tests/helpers/adopted-broker-abrupt-8180.mjs')], {
    cwd: resolve('.'), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const childExit = once(child, 'exit');
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  let details = null;
  child.stdout.on('data', () => {
    for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
      try { details = { ...details, ...JSON.parse(line) }; } catch { /* incomplete line */ }
    }
  });
  t.after(async () => {
    if (alive(child.pid)) { try { process.kill(child.pid, 'SIGKILL'); } catch { /* already stopped */ } }
    await childExit;
    if (details?.brokerPid) await until(() => !alive(details.brokerPid), 5000);
    if (details?.root) rmSync(details.root, { recursive: true, force: true });
  });
  await until(() => details?.brokerPid || !alive(child.pid));
  assert.ok(details?.brokerPid, `abrupt fixture helper exited before reporting broker identity: ${stderr}`);
  assert.ok(alive(details.brokerPid), 'broker is live before its owner is killed');
  try { process.kill(child.pid, 'SIGKILL'); } catch { /* process may have exited concurrently */ }
  await childExit;
  await until(() => !alive(details.brokerPid), 5000);
  assert.equal(alive(details.brokerPid), false, 'owner death retires its detached broker');
  rmSync(details.root, { recursive: true, force: true });
  assert.equal(existsSync(details.root), false, 'fixture root is removed after broker exit');
});
async function register(f, proxy) {
  const grant = { queueRowId: 1, project: 'orbit', launchAttemptId: 'attempt-8112', sessionId: 'orbit--q1',
    runToken: 'run-8112', intentToken: 'intent-8112', runnerType: 'codex', pid: proxy.pid,
    processStartIdentity: '', serverInstanceId: 'fixture-8112',
    leaseDeadline: new Date(Date.now() + 3600000).toISOString(), maxAttemptDeadline: new Date(Date.now() + 7200000).toISOString() };
  assert.equal((await proxy.installTerminationGrant(grant)).accepted, true);
  const logPath = join(f.root, 'prompt.log'); writeFileSync(logPath, '');
  f.db.prepare('INSERT INTO prompts VALUES (1, ?, ?, ?, ?, ?, ?, ?)').run('orbit', 'running', grant.launchAttemptId, grant.pid, grant.sessionId, '{}', logPath);
  f.db.prepare('INSERT INTO prompt_launch_attempts (id, queue_row_id, launch_attempt_id, broker_session_id, broker_generation, runner_pid) VALUES (1, 1, ?, ?, ?, ?)')
    .run(grant.launchAttemptId, proxy._brokerSessionId, proxy._brokerGeneration, proxy.pid);
  recordBrokerProcessOwner(f.db, { grant, brokerSessionId: proxy._brokerSessionId, brokerGeneration: proxy._brokerGeneration, contract: BROKER_EXIT_CONTRACT });
  return grant;
}
function hydration(f, broker, adoption, grant) {
  const entries = new Map(); let service;
  const row = () => f.db.prepare('SELECT * FROM prompts WHERE id=1').get();
  const terminal = status => status === 'evidence_incomplete';
  const sandbox = { Buffer, Date, process, Promise, console, setTimeout, clearTimeout,
    config: { projects: { orbit: { path: f.root } }, startupBrokerAdoption: adoption }, activeCodeProcesses: entries,
    _readActivePidsFile: () => ({}), queueGetById: row, queueIsTerminalStatus: terminal,
    _deleteActiveCodeProcess() {}, isProcessAlive: alive,
    recoverVerifiedRunnerOwnership: () => ({ ok: true, ownership: grant }),
    ownershipTuplesMatch: (a, b) => a.pid === b.pid && a.launchAttemptId === b.launchAttemptId,
    promptDescriptionFromContent: () => 'fixture', promptNumberDisplayFromRow: () => '8112',
    compactAgentPromptReference: text => text,
    resolveAuthoritativeLivenessComplexity: () => ({ complexity: 'high' }),
    resolveLivenessExecutionRoot: () => ({ executionRoot: f.root }), normalizePTYAgentsFlagForSpawn: () => true,
    _persistLifecycleOwnerWriteAhead() {}, hasRunningQueueSession: () => false,
    _registerLiveProcessHandle() {}, _isoGetRunLifecycle: () => null, _isoWorktreeConfigForProject: () => ({}),
    createPromptLogWriter: () => null, _isoClearRunOwnerProcess() {}, getDb: () => f.db,
    createAdoptedProcessExitContext, settleObservedProcessExit, completeBrokerExitResources, BROKER_EXIT_CONTRACT, log: orbitLog,
    attachRunReport() {}, queueMarkStreamActivity() {}, queueMergeMetadata() {}, _terminateVerifiedRunner() {},
    _touchRunningRowOutput(entry, id, at, evidence) { service.observeAgentOutput({ entry, queueRowId: id, at, output: evidence.output }); },
    _livePtyHandles: new Set(), createPtyMainThreadBatcher, createPtyScreenMirror,
    bindPtyScrollback() {}, captureAndDisposePtyFinalScreen: async () => {},
    _handleProcessExitUnsafe: async ctx => {
      // Model the owning coordinator's documented retirement of the entry.
      ctx._spawnedEntry._child = null;
      ctx._spawnedEntry.pid = null; ctx._spawnedEntry.exitCode = 0;
      f.db.prepare("UPDATE prompts SET status='evidence_incomplete' WHERE id=1").run();
    },
    getProcessTreeAuthority: () => ({ get: key => broker.getProcessTreeJob(key) }),
  };
  const wrapperStart = server.indexOf('  function wrapPtyAsChild(ptyChild, opts = {})');
  const wrapperEnd = server.indexOf('\n  }\n', wrapperStart) + 5;
  const hydrateStart = server.indexOf('  async function hydrateAgentProcessInventory(');
  const hydrateEnd = server.indexOf('\n  /** Get all active', hydrateStart);
  const exitStart = server.indexOf('  async function handleProcessExit(exitCtx, observedCode, observedSignal)');
  const exitEnd = server.indexOf('\n  async function _handleProcessExitUnsafe', exitStart);
  vm.createContext(sandbox);
  vm.runInContext(`${server.slice(wrapperStart, wrapperEnd)}\n${server.slice(exitStart, exitEnd)}\n${server.slice(hydrateStart, hydrateEnd)}\nthis.hydrate=hydrateAgentProcessInventory;`, sandbox);
  service = createLiveAgentMessageService({ sessions: entries, getQueueRow: row, storageRoot: join(f.root, 'messages'),
    persistAmendment: async (_id, record, { onRecorded }) => { await onRecorded({ block: record.text, content: record.text }); return { ok: true }; },
    appendTranscript: (entry, text) => { if (!entry.logPath) throw new Error('transcript unavailable'); appendFileSync(entry.logPath, text); },
    schedule: () => ({ unref() {} }), cancelSchedule() {} });
  return { hydrate: () => sandbox.hydrate(null, { startupAdoptions: [] }), entries, service,
    wrap: sandbox.wrapPtyAsChild, settle: sandbox.handleProcessExit };
}

test('runner-pipe adoption restores live messages, empty-holder release, receipt counts and four persistent exit lines', { timeout: 90000 }, async t => {
  const f = fixture(t); const original = f.makeBroker();
  const runKey = 'orbit:1:orbit--q1';
  const acquired = await original.acquireProcessTreeJob({ runKey, queueRowId: 1, sessionId: 'orbit--q1' });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const proxy = await original.spawn({ processTreeRunKey: runKey, queueRowId: 1, serverSessionId: 'orbit--q1',
    command: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh', args: process.platform === 'win32' ? ['/q', '/k'] : [],
    cwd: f.root, env: { ...process.env }, nodePtyEntry: require.resolve('node-pty'), useConpty: process.platform === 'win32' });
  assert.equal((await acquired.job.assign(proxy.pid)).ok, true);
  const grant = await register(f, proxy);
  const adopter = f.makeBroker(); const adoption = await adopter.adopt();
  assert.equal(adoption.failures.length, 0); assert.equal(adoption.sessions.length, 1);
  const h = hydration(f, adopter, adoption, grant); t.after(() => h.service.dispose());
  assert.equal(await h.hydrate(), 1);
  const entry = h.entries.get(grant.sessionId);
  assert.equal(entry.logPath, f.db.prepare('SELECT log_path FROM prompts').get().log_path);
  assert.equal(typeof entry._child._ptyChild.write, 'function');
  const receipt = runnerAdoptionReceipt(adoption, { adopted: [{ queueRowId: 1, pid: proxy.pid, sessionId: grant.sessionId },
    { queueRowId: 2, pid: 99999, sessionId: 'legacy' }], protected: [{}, {}], dead: [] });
  assert.match(receipt, /brokerSessions=1 legacyAdopted=1 protected=2/);
  const message = await h.service.enqueueMessage({ queueRowId: 1, text: 'echo FINISH_ESCALATION_8112', actor: 'automatic finish escalation' });
  assert.equal(message.state, 'acknowledged_by_agent', message.reason);
  await until(() => entry._child._ptyScrollback().includes('FINISH_ESCALATION_8112'));
  assert.match(readFileSync(entry.logPath, 'utf8'), /FINISH_ESCALATION_8112/);
  if (process.platform === 'win32') {
    const refused = await adoption.sessions[0].proxy.closeProcessTreeJob();
    assert.equal(refused.closed, false); assert.equal(refused.code, 'job-still-live');
    assert.equal(alive(acquired.job.holderPid), true); assert.equal(alive(proxy.pid), true);
    assert.equal(f.db.prepare('SELECT broker_exit_settled FROM prompt_launch_attempts').get().broker_exit_settled, 0);
  }
  adoption.sessions[0].proxy.write('exit\r');
  await until(() => f.db.prepare('SELECT broker_exit_settled FROM prompt_launch_attempts').get().broker_exit_settled === 1);
  assert.equal(entry._child, null, 'release uses the retained child after canonical retirement');
  if (acquired.job.holderPid) await until(() => !alive(acquired.job.holderPid));
  const event = JSON.parse(f.db.prepare('SELECT broker_exit_json FROM prompt_launch_attempts').get().broker_exit_json);
  const logs = readFileSync(getLogPath(), 'utf8');
  for (const line of ['received', 'durably accepted', 'canonical settlement completed', 'resources released']) {
    assert.ok(logs.includes(`[runner-exit] ${line} event=${event.eventId}`), line);
  }
});

for (const terminalAtBoot of [false, true]) {
test(`runner-pipe adoption replays accepted no-job exits through the shared release chain (terminalAtBoot=${terminalAtBoot})`, { timeout: 30000 }, async t => {
  const f = fixture(t); const original = f.makeBroker();
  const proxy = await original.spawn({ command: 'fixture', args: [], cwd: f.root, env: { ...process.env },
    queueRowId: 1, serverSessionId: 'orbit--q1', nodePtyEntry: resolve('tests/fixtures/fake-node-pty-exit-8093.cjs') });
  const grant = await register(f, proxy);
  proxy.write('EXIT:0');
  await until(() => f.db.prepare('SELECT broker_exit_json FROM prompt_launch_attempts').get().broker_exit_json);
  const adopter = f.makeBroker(); const adoption = await adopter.adopt(); adopter.replayAcceptedExits(f.db, adoption);
  assert.equal(adoption.sessions.length, 1); assert.equal(adoption.sessions[0].exitResult.description.processTree, null);
  const h = hydration(f, adopter, adoption, grant); t.after(() => h.service.dispose());
  if (terminalAtBoot) f.db.prepare("UPDATE prompts SET status='evidence_incomplete' WHERE id=1").run();
  await h.hydrate();
  await until(() => f.db.prepare('SELECT broker_exit_settled FROM prompt_launch_attempts').get().broker_exit_settled === 1);
  await until(() => {
    const state = readExitComparisons(f.db, 1)[0]?.state;
    return state?.received && state.acknowledged && state.released && state.terminal === 'evidence_incomplete';
  });
  assert.deepEqual(readExitComparisons(f.db, 1)[0].state.issues, []);
  const event = adoption.sessions[0].exitResult;
  const logs = readFileSync(getLogPath(), 'utf8');
  for (const line of ['received', 'durably accepted', 'canonical settlement completed', 'resources released']) {
    assert.ok(logs.includes(`[runner-exit] ${line} event=${event.eventId}`), line);
  }
});
}

test('spawn and adoption use the same settlement/release helper and the default broker uses Orbit logging', () => {
  const spawned = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.match(spawned, /settleObservedProcessExit\(\{ child, settle:/);
  assert.match(server, /settleObservedProcessExit\(\{\s+child: exitContext.child/);
  const client = readFileSync(new URL('../src/agent-pty-broker-client.js', import.meta.url), 'utf8');
  assert.match(client, /defaultAgentPtyBroker = createAgentPtyBroker\(\{ log: orbitLog \}\)/);
});

test('spawned sessions persist all four exit lines through the same child release chain', { timeout: 30000 }, async t => {
  const f = fixture(t); const broker = f.makeBroker();
  const proxy = await broker.spawn({ command: 'fixture', args: [], cwd: f.root, env: { ...process.env },
    queueRowId: 1, serverSessionId: 'orbit--q1', nodePtyEntry: resolve('tests/fixtures/fake-node-pty-exit-8093.cjs') });
  const grant = await register(f, proxy);
  const h = hydration(f, broker, { sessions: [], failures: [] }, grant); t.after(() => h.service.dispose());
  const child = h.wrap(proxy);
  const entry = { _child: child, exitCode: null, pid: proxy.pid };
  child.on('exit', () => settleObservedProcessExit({ child,
    settle: () => h.settle({ child, _spawnedEntry: entry }), closeJob: reason => proxy.closeProcessTreeJob(reason) }));
  proxy.write('EXIT:0');
  await until(() => f.db.prepare('SELECT broker_exit_settled FROM prompt_launch_attempts').get().broker_exit_settled === 1);
  const event = JSON.parse(f.db.prepare('SELECT broker_exit_json FROM prompt_launch_attempts').get().broker_exit_json);
  const logs = readFileSync(getLogPath(), 'utf8');
  for (const line of ['received', 'durably accepted', 'canonical settlement completed', 'resources released']) {
    assert.ok(logs.includes(`[runner-exit] ${line} event=${event.eventId}`), line);
  }
});
