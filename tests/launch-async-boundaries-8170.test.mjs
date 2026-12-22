import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { parse } from 'acorn';
import { provisionRunCommitRecorder } from '../src/run-commit-record.js';
import { runGitInWorker, resetGitExecutorForTests } from '../src/git-executor.js';
import { withoutServerThreadSubprocesses, serverThreadTripwireDiagnostics } from '../src/server-thread-subprocess-tripwire.js';
import { createEventLoopHoldProbe } from '../src/launch-stage-deadline.js';
import { writeVaultFileAtomic } from '../src/vault-file-integrity.js';
import { encryptVault, decryptVault } from '../src/vault-cipher.js';
import { updateVaultSessionReason } from '../src/startup-auth.js';
import { regenerateMobileUploadToken } from '../src/routes/captures.js';
import Database from 'better-sqlite3';
import { recordSuccessfulLaunchStageDuration, recordInvalidatedLaunchStageDuration,
  recordLaunchStageTimeoutObservation, resolveLaunchStageHistoryBudget } from '../src/launch-stage-history.js';

const scratch = resolve('.orbit/tmp');
fs.mkdirSync(scratch, { recursive: true });
function fixture(t) {
  const root = fs.mkdtempSync(join(scratch, 'launch-8170-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const turn = () => new Promise(resolve => setImmediate(resolve));
function nodes(source) {
  const values = [];
  function walk(node) {
    if (!node?.type) return;
    values.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value?.type) walk(value);
    }
  }
  walk(parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
  return values;
}
function cleanGitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) if (/^GIT_(?:CONFIG|INDEX|WORK_TREE|DIR)/.test(key)) delete env[key];
  return env;
}
const recorderOptions = root => ({ queueRowId: 8170, project: 'fixture', worktreePath: root,
  baselineCommit: 'a'.repeat(40), runToken: 'run-8170', queueDbPath: join(root, 'queue.db'),
  recordsRoot: join(root, 'records') });

test('cold real recorder discovers hooks through the async Git executor under instrumentation', async t => {
  const root = fixture(t), env = cleanGitEnv();
  t.after(resetGitExecutorForTests);
  assert.equal((await runGitInWorker(root, ['init'], { env })).status, 0);
  fs.writeFileSync(join(root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const before = serverThreadTripwireDiagnostics().violationCount;
  const calls = [];
  const recorder = await withoutServerThreadSubprocesses('recorder-8170', () => provisionRunCommitRecorder({
    ...recorderOptions(root), runGit: async (cwd, args, options) => {
      calls.push({ args, options });
      return await runGitInWorker(cwd, args, { ...options, env });
    },
  }));
  assert.deepEqual(calls.map(call => call.args), [
    ['config', '--path', '--get', 'core.hooksPath'], ['rev-parse', '--git-path', 'hooks'],
    ['rev-parse', '--absolute-git-dir'],
  ]);
  assert.ok(calls.every(call => call.options.timeout === 10_000));
  assert.equal(serverThreadTripwireDiagnostics().violationCount, before);
  assert.match(fs.readFileSync(join(recorder.hooksDir, 'pre-commit'), 'utf8'), /pre-commit/);
  assert.equal(recorder.env.GIT_CONFIG_VALUE_0, recorder.hooksDir);
  assert.ok(fs.existsSync(join(recorder.runDir, 'request.json')));
});

const launchSource = fs.readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
const launchNodes = nodes(launchSource);
const recorderCall = launchNodes.find(node => node.type === 'CallExpression' && node.callee.name === 'provisionRunCommitRecorder');
const recorderTry = launchNodes.filter(node => node.type === 'TryStatement' && node.start < recorderCall.start && node.end > recorderCall.end)
  .sort((a, b) => a.end - a.start - (b.end - b.start))[0];
const identity = launchNodes.find(node => node.type === 'VariableDeclaration' && node.declarations.some(item => item.id.name === '_commitRecordIdentity'));
function launchRecorder(root, gate, observed) {
  const context = vm.createContext({
    row: { id: 8170 }, slug: 'fixture', sessionId: 'fixture', rowMetadata: {}, _commitRecorder: null,
    _isoRegistrationOwnership: { baselineCommit: 'a'.repeat(40), runToken: 'run-8170' },
    _antigravityClaim: null, _chainCtx: null, provisioned: {}, _hashBefore: null,
    _executionRoot: root, _protectedRunEnv: {}, queueDb: join(root, 'queue.db'),
    provisionRunCommitRecorder: options => provisionRunCommitRecorder({ ...options, recordsRoot: join(root, 'records'),
      runGit: async (_cwd, args) => args[0] === 'config' ? await gate.promise : { status: 0, stdout: '.git/hooks' } }),
    queueMergeMetadata() {}, log() {}, _schedulePromptFleetIntent() {},
    _isFatalLaunchStageError: () => false,
    snapshotFailureOutcome: () => 'snapshot-failed', snapshotFailureEvidence: error => error.message,
    repositoryOverlapReason: (_outcome, evidence) => ({ headline: evidence.failureEvidence }),
    failLaunchSetup: diagnostic => { observed.failure = diagnostic; },
    queueSetTerminalReason() {}, releaseLock: () => { observed.released = true; },
    _exitPreRegistration: () => 'failed',
    taskStart: () => { observed.started = true; return 'started'; },
  });
  // Execute the real launch sequencing and its existing catch handler. Only
  // unrelated snapshot acquisition before this section and task work are stubbed.
  return vm.runInContext(`(async () => { try {
    ${launchSource.slice(identity.start, recorderTry.block.end - 1)}
    return taskStart();
  } ${launchSource.slice(recorderTry.handler.start, recorderTry.handler.end)} })()`, context);
}
test('task start waits for recorder provisioning and rejected Git work reaches the existing launch handler', async t => {
  for (const reject of [false, true]) {
    const root = fixture(t), gate = deferred(), observed = {};
    const pending = launchRecorder(root, gate, observed);
    await turn();
    assert.equal(observed.started, undefined);
    assert.equal(observed.failure, undefined);
    assert.equal(fs.existsSync(join(root, 'records', 'q8170-run-8170', 'request.json')), false);
    if (reject) gate.reject(new Error('injected Git executor failure'));
    else gate.resolve({ status: 1, stdout: '' });
    assert.equal(await pending, reject ? 'failed' : 'started');
    if (reject) {
      assert.match(observed.failure, /injected Git executor failure/);
      assert.equal(observed.released, true);
      assert.equal(observed.started, undefined);
    } else assert.equal(observed.started, true);
  }
});

const vaultSource = fs.readFileSync(new URL('../src/vault.js', import.meta.url), 'utf8');
const vaultNodes = nodes(vaultSource);
function vaultFunction(name) {
  const node = vaultNodes.find(node => node.type === 'FunctionDeclaration' && node.id.name === name);
  assert.ok(node, name);
  return vaultSource.slice(node.start, node.end);
}
function vaultContext(root, gate, observed) {
  const password = 'isolated-permission-fixture';
  const data = { schemaVersion: 2, secretIndex: { fields: ['service', 'project_id'] }, secrets: {} };
  const vaultPath = join(root, 'vault.json');
  const previous = JSON.stringify(encryptVault(data, password));
  fs.writeFileSync(vaultPath, previous);
  const context = vm.createContext({ ...fs, VAULT_PATH: vaultPath, orbitDir: root, _vaultCache: null,
    encryptVault, writeVaultFileAtomic, updateVaultSessionReason,
    process: { env: { USERNAME: 'fixture-user' } }, platform: () => 'win32',
    execFileAsync: async (command, args, options) => {
      observed.command = { command, args, options };
      return await gate.promise;
    },
    log: message => { observed.warning = message; },
    acquireVaultSecretCreateLock: async () => ({ release: () => { observed.released = true; } }),
    loadVaultAsync: async () => structuredClone(data), ensureVaultFileForOperation: async () => ({}),
    ensureOrbitDir() {}, assertVaultWritable() {}, getMasterPassword: () => password,
    scheduleVaultBackup: async () => {},
  });
  for (const name of ['normalizeProjectId', 'scopedSecretKey', 'normalizeVaultLabel', 'restrictKeyFile',
    'restrictVaultFile', 'writeEncryptedVaultFile', 'saveVault', 'setSecret']) vm.runInContext(vaultFunction(name), context);
  return { context, vaultPath, previous, password };
}
test('real vault mutation holds publication and success until injected icacls finishes, and retains hardening failure', async t => {
  for (const reject of [false, true]) {
    const root = fixture(t), gate = deferred(), observed = {};
    const f = vaultContext(root, gate, observed);
    let done = false;
    const pending = withoutServerThreadSubprocesses('vault-8170', () => vm.runInContext("setSecret('fixture', 'fixture-secret', 'Fixture')", f.context))
      .then(value => { done = true; return value; });
    await turn();
    assert.equal(done, false);
    assert.equal(fs.readFileSync(f.vaultPath, 'utf8'), f.previous);
    assert.equal(observed.command.command, 'icacls');
    assert.deepEqual(Array.from(observed.command.args).slice(1), ['/inheritance:r', '/grant:r', 'fixture-user:F']);
    assert.equal(observed.command.options.windowsHide, true);
    if (reject) {
      gate.reject(new Error('injected permission failure'));
      await assert.rejects(pending, /Unable to secure temporary vault file permissions/);
      assert.match(observed.warning, /injected permission failure/);
      assert.equal(fs.readFileSync(f.vaultPath, 'utf8'), f.previous);
      assert.deepEqual(fs.readdirSync(root), ['vault.json']);
      assert.equal(done, false);
    } else {
      gate.resolve({ stdout: '', stderr: '' });
      assert.equal((await pending).ok, true);
      assert.equal(decryptVault(JSON.parse(fs.readFileSync(f.vaultPath, 'utf8')), f.password).secrets.fixture.key, 'fixture-secret');
    }
    assert.equal(observed.released, true);
  }
});
test('best-effort legacy key hardening still waits and reports failure before finishing', async t => {
  const gate = deferred(), observed = {}, f = vaultContext(fixture(t), gate, observed);
  let done = false;
  const pending = vm.runInContext("restrictKeyFile('fixture-key')", f.context).then(() => { done = true; });
  await turn();
  assert.equal(done, false);
  gate.reject(new Error('injected legacy permission failure'));
  await pending;
  assert.match(observed.warning, /injected legacy permission failure/);
  assert.equal(done, true);
});

test('vault readiness callers share the pending initialization and its failure', async () => {
  const gate = deferred();
  let reads = 0;
  const context = vm.createContext({ _vaultInitResult: null, _vaultInitSingleton: null,
    VAULT_PATH: 'isolated-fixture', VAULT_SCHEMA_VERSION: 2, ensureOrbitDir() {}, existsSync: () => true,
    getMasterPassword: () => 'fixture-password', setCachedMasterPassword() {}, log() {},
    loadVaultAsync: () => { reads++; return gate.promise; },
  });
  vm.runInContext(vaultFunction('ensureVaultReadyForWrites'), context);
  const first = context.ensureVaultReadyForWrites(), second = context.ensureVaultReadyForWrites();
  await turn();
  assert.equal(reads, 1);
  assert.equal(typeof context._vaultInitSingleton.then, 'function');
  gate.reject(new Error('injected readiness hardening failure'));
  for (const result of await Promise.all([first, second])) {
    assert.equal(result.ok, false);
    assert.match(result.reason, /injected readiness hardening failure/);
  }
  assert.equal(context._vaultInitSingleton, null);
});
test('mobile token regeneration exposes no token before persistence, and propagates rejection', async () => {
  const gate = deferred();
  let exposed = false;
  const pending = regenerateMobileUploadToken({ setSecret: () => gate.promise, loadConfig: () => ({}) })
    .then(() => { exposed = true; });
  await turn();
  assert.equal(exposed, false);
  gate.reject(new Error('injected write failure'));
  await assert.rejects(pending, /injected write failure/);
  assert.equal(exposed, false);
});
test('Windows timer-sized gaps produce only the max observed delay, with no cumulative or derived figure', () => {
  let now = 0, tick;
  const probe = createEventLoopHoldProbe({ nowMs: () => now, setIntervalFn: callback => { tick = callback; return {}; }, clearIntervalFn() {} });
  for (let i = 0; i < 10; i++) { now += 15.6; tick(); }
  assert.deepEqual(probe.stopDetailed(), { eventLoopHoldMs: 15.6 });
  assert.equal(probe.stop(), 15.6);
});
test('retired storage columns remain uncollected and do not change budget resolution', () => {
  const db = new Database(':memory:');
  try {
    const sample = { nodeId: 'fixture', projectId: 'fixture', projectRoot: scratch, stage: 'fixture',
      queueRowId: 8170, launchAttemptId: 'fixture-attempt', durationMs: 100, eventLoopHoldMs: 15.6,
      eventLoopStarvedMs: 70, workTimeMs: 30, observationId: 'success' };
    assert.equal(recordSuccessfulLaunchStageDuration(db, sample).changed, true);
    assert.equal(recordInvalidatedLaunchStageDuration(db, { ...sample, observationId: 'invalidated' }).changed, true);
    for (const row of db.prepare('SELECT * FROM launch_stage_latency_samples').all()) {
      assert.equal(row.event_loop_starved_ms, 0);
      assert.equal(row.work_time_ms, 0);
      assert.equal(row.event_loop_hold_ms, 15.6);
    }
    assert.equal(recordLaunchStageTimeoutObservation(db, { ...sample, observationId: 'timeout',
      budgetMs: 100, hardCapMs: 100, elapsedMs: 101 }).changed, true);
    const timeout = db.prepare('SELECT * FROM launch_stage_timeout_observations').get();
    assert.equal(timeout.event_loop_starved_ms, null);
    assert.equal(timeout.work_time_ms, null);
    assert.deepEqual(resolveLaunchStageHistoryBudget(db, { ...sample, baseMs: 100 }), { timeoutMs: 100, source: 'fixed-base' });
  } finally { db.close(); }
});

test('slot wait details describe the max observed delay without attributing its cause', () => {
  const context = vm.createContext({ document: { readyState: 'loading', addEventListener() {} } });
  vm.runInContext(fs.readFileSync(new URL('../src/modules/slot-capacity.js', import.meta.url), 'utf8'), context);
  const presentation = context.OrbitSlotCapacity.waitPresentation({ status: 'retrying',
    launchStage: 'repository_snapshot', launchStageEventLoopHoldMs: 15.6 });
  assert.match(presentation.detail, /Max observed event-loop delay: 15\.600ms/);
  assert.doesNotMatch(presentation.detail, /starved|work time|Event-loop hold:/);
});
