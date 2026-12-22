// #8332: required timeout, physical release and retry regression coverage.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'acorn';

const historyFreeExport = existsSync('open-source-manifest.json') && !existsSync('.git');
const scratch = resolve(historyFreeExport ? tmpdir() : '.orbit/tmp');
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(scratch, 'timeout-leftover-'));
// Managed copies must also escape the *containing* repository of nested fixtures.
const external = mkdtempSync(join(tmpdir(), 'orbit-timeout-leftover-'));
const previousConfig = process.env.ORBIT_CONFIG_DIR;
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR);
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({ projectsRoot: root, projects: {}, settings: {} }));
// Orbit modules resolve config/database locations at import time.
const { registerManagedWorktreeLocation } = await import('../../src/managed-worktree-locations.js');
const isolation = await import('../../src/worktree-run-isolation.js');
const { createLaunchStageDeadlineController, LaunchStageTimeoutError,
  LaunchAttemptOwnershipError, PRE_REGISTRATION_STAGE_TIMEOUT_MS } = await import('../../src/launch-stage-deadline.js');
const { PROCESS_IDENTITY_RESULTS: ID } = await import('../../src/process-identity-authority.js');
const { recordLaunchAttemptOutcome } = await import('../../src/launch-attempt-settlement.js');
const { releaseDependencyPoolSlotToAvailable } = await import('../../src/dependency-pool-slot-release.js');
const { terminateSpawnOrphanAndWait } = await import('../../src/spawn-failure-guards.js');
const { beginRowCleanup } = await import('../../src/row-cleanup-gate.js');
const queue = await import('../../src/queue.js');
const { createNativeApprovalService } = await import('../../src/native-approval-authority.js');
const { mutateConfig } = await import('../../src/config.js');
const { registerSpawnedProcess } = await import('../../src/spawn/spawn-claude-code.js');
const scan = await import('../../src/scan-executor.js');
const { runLaunchWorkerTask, withLaunchWorkerSignal, createLaunchScanCapacityObserver } = await import('../../src/launch-worker-tasks.js');
const { createOrbitSessionBootstrap } = await import('../../src/orbit-session-bootstrap.js');
const { plainWorktreeFallbackContext } = await import('../../src/isolated-fallback-contract.js');
const { discoverCli, resetCliDiscoveryForTests } = await import('../../src/cli-discovery.js');
const { removeRunOrPoolTreeAsync } = await import('../../src/worktree-delete-containment.js');
const { getLogPath, log } = await import('../../src/logger.js');
assert.equal(getLogPath(), join(process.env.ORBIT_CONFIG_DIR, 'orbit.log'));
log('[timeout-stress-fixture] temporary logger configured');
assert.match(readFileSync(getLogPath(), 'utf8'), /temporary logger configured/);
await queue.initQueue();
const db = queue.getDb();
// The native service's node:test seam issues real row receipts without taking
// a desktop config snapshot lock; this suite never changes dispatch policy.
const native = createNativeApprovalService({ db, confirmNative: async () => true });

// server.js is an application entry point, not an importable test library.
// Compile its actual function declarations (as the approval harness does), so
// settlement and the server-to-isolation adapter cannot drift into test copies.
// No recovery, slot-release, outcome writer or deadline implementation is mocked.
const server = readFileSync(new URL('../../src/server.js', import.meta.url), 'utf8');
function declarations(source, names) {
  const found = new Map();
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'FunctionDeclaration' && names.includes(node.id?.name)) found.set(node.id.name, source.slice(node.start, node.end));
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') walk(value);
    }
  }
  walk(parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
  for (const name of names) assert.ok(found.has(name), `production function ${name} must exist`);
  return names.map(name => found.get(name)).join('\n');
}
const settlementSource = declarations(server, ['_retireUnregisteredIsolationOwnership', '_settleTimedOutLaunchClaim']);
const launchSource = readFileSync(new URL('../../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
const launchNodes = [];
function visitLaunch(node) {
  if (!node?.type) return;
  launchNodes.push(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach(visitLaunch);
    else if (value?.type) visitLaunch(value);
  }
}
visitLaunch(parse(launchSource, { ecmaVersion: 'latest', sourceType: 'module' }));
const controllerCall = launchNodes.find(node => node.type === 'CallExpression' && node.callee.name === 'createLaunchStageDeadlineController');
const timeoutCallback = controllerCall.arguments[0].properties.find(node => node.key.name === 'onTimeout').value;
const runnerEntry = launchNodes.find(node => node.type === 'ExpressionStatement'
  && launchSource.slice(node.start, node.end) === "await _enterLaunchStage('runner_selected');");
const bootstrap = launchNodes.find(node => node.type === 'VariableDeclaration' && node.declarations.some(item => item.id.name === '_codexBootstrap'));
assert.ok(runnerEntry && bootstrap, 'production runner and bootstrap launch boundaries must exist');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const enterRunner = new AsyncFunction('_enterLaunchStage', launchSource.slice(runnerEntry.start, runnerEntry.end));
const bootstrapRunner = new AsyncFunction('_runLaunchStage', 'orbitSessionBootstrap', 'slug',
  `${launchSource.slice(bootstrap.start, bootstrap.end)}\nreturn _codexBootstrap;`);
const config = { projects: {}, settings: {} };
const table = [];
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', ELECTRON_RUN_AS_NODE: '1' };
for (const key of Object.keys(gitEnv)) if (/^GIT_(?:CONFIG|INDEX|WORK_TREE|DIR)/.test(key)) delete gitEnv[key];
function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}
const turn = () => new Promise(resolve => setImmediate(resolve));

function fixture(mode, label, slots = 1) {
  const repo = join(root, label);
  mkdirSync(repo);
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.name', 'Orbit fixture']);
  git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  writeFileSync(join(repo, 'package.json'), '{"name":"timeout-fixture","version":"1.0.0"}\n');
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n.orbit*\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'baseline']);
  const baselineCommit = git(repo, ['rev-parse', 'HEAD']);
  registerManagedWorktreeLocation(repo, { projectId: label, externalRoot: external });
  const worktreeConfig = { enabled: true, isolation: 'required', dependencyMode: mode, nativeModules: [],
    ...(mode === 'pool' ? { canarySlots: slots } : {}),
    provision: { command: process.execPath, args: ['-e', "require('fs').mkdirSync('node_modules', { recursive: true })"], timeoutMs: 30000 } };
  config.projects[label] = { id: label, path: repo, settings: { worktree: worktreeConfig } };
  mutateConfig(current => { current.projects[label] = config.projects[label]; });
  const logs = [];
  const dependencies = {
    config, process, resolve, getDb: () => db, queueGetById: queue.getById,
    _isoGetRunLifecycle: isolation.getRunLifecycle,
    _isoClearRunOwnerProcess: isolation.clearRunOwnerProcess,
    _isoRetireUnregisteredRunOwnership: isolation.retireUnregisteredRunOwnership,
    _isoWorktreeConfigForProject: isolation.worktreeConfigForProject,
    _emitIsolationTelemetry() {},
    terminateSpawnOrphanAndWait, beginRowCleanup,
    isProcessAlive: pid => { try { process.kill(pid, 0); return true; } catch { return false; } },
    killProcessTree() { assert.fail('no real runner child should need termination'); },
    _verifyProcessIdentity() { assert.fail('pre-registration owner must be this server'); },
    _PROCESS_IDENTITY_RESULTS: {},
    activeCodeProcesses: new Map(), invalidateWindowsProcess() {},
    releaseFinalizationLock() {}, unregisterActivePid() {}, releaseLock() {},
    _launchFailureRecoveryDecision: () => ({ approvalAuthority: 'approved',
      dependencyDecision: { nextStatus: 'retrying', reason: 'dependencies-satisfied', waitingFor: [], evaluations: [] } }),
    queueRecordLaunchAttemptFailure: queue.recordLaunchAttemptFailure,
    LaunchStageTimeoutError, log: message => logs.push(message),
  };
  const settle = new Function(...Object.keys(dependencies), `${settlementSource}\nreturn _settleTimedOutLaunchClaim;`)(...Object.values(dependencies));
  return { repo, slug: label, baselineCommit, worktreeConfig, logs, settle, tips: [] };
}

async function claimAndProvision(f, id, absent = false) {
  // This is the launch pre-claim recovery authority, including its physical
  // checked-out-branch rejection and the real pool lease release fallback.
  const prior = isolation.getRunLifecycle(db, id)?.ownership;
  const recovered = await isolation.recoverStaleRunBranchAsync({ db, projectRoot: f.repo, queueRowId: id,
    ownership: prior || { slug: f.slug, runBranch: `run/q${id}`, baselineCommit: f.baselineCommit },
    worktreeConfig: f.worktreeConfig, log: message => f.logs.push(message) });
  if (!recovered.ok || recovered.action === 'untouched-active') return { blocked: recovered.reason || recovered.action };
  if (f.worktreeConfig.dependencyMode === 'pool') isolation.provisionDependencyPool({ db, slug: f.slug,
    projectRoot: f.repo, baselineCommit: f.baselineCommit, worktreeConfig: f.worktreeConfig });
  const claimed = queue.claimPromptForRunner(id, { source: 'timeout-stress', maxParallel: 4,
    // Advance eligibility to the writer's exact scheduled recheck, without a
    // real sleep or a test-only update that bypasses retry admission.
    ...(queue.getById(id).next_recheck_at ? { now: new Date(queue.getById(id).next_recheck_at) } : {}),
    isolationClaimHook: isolation.makeIsolationClaimHook({ slug: f.slug, projectRoot: f.repo,
      canonicalRef: 'refs/heads/master', baselineCommit: f.baselineCommit,
      dependencyMode: f.worktreeConfig.dependencyMode, expectedQueueRowId: id }) });
  if (!claimed.ok) return { blocked: claimed.reason };
  const ownership = isolation.getRunLifecycle(db, id).ownership;
  if (!absent) await isolation.provisionRunWorktreeAsync({ db, projectRoot: f.repo, ownership, worktreeConfig: f.worktreeConfig });
  else if (existsSync(ownership.worktreePath)) git(f.repo, ['worktree', 'remove', '--force', ownership.worktreePath]);
  return { claim: { rowId: id, slug: f.slug, launchAttemptId: claimed.row.launch_attempt_id,
    dispatchSource: 'queue', spawned: false }, ownership };
}

function clockController(claim, durations, f = null) {
  let now = 0;
  const timers = new Map();
  const onTimeout = f ? new Function('claim', 'row', 'slug', 'log', '_settleTimedOutLaunchClaim', '_orbitWrittenAbort',
    `return (${launchSource.slice(timeoutCallback.start, timeoutCallback.end)});`)(claim, { id: claim.rowId }, f.slug,
    message => f.logs.push(message), f.settle, null) : null;
  const controller = createLaunchStageDeadlineController({ rowId: claim.rowId, launchAttemptId: claim.launchAttemptId,
    onTimeout,
    nowMs: () => now,
    setTimer: (callback, ms) => { const handle = { callback, at: now + ms, unref() {} }; timers.set(handle, handle); return handle; },
    clearTimer: handle => timers.delete(handle),
    createHoldProbe: () => { const start = now; return { stop: () => now - start }; },
    persistStage: ({ rowId, ...info }) => queue.setLaunchStage(rowId, info),
    persistTimeout: ({ rowId, ...info }) => queue.markLaunchStageTimedOut(rowId, info),
    onStageMeasured: info => durations.push({ stage: info.stage, ms: info.durationMs, outcome: info.outcome }),
  });
  claim.launchStageController = controller;
  return { controller, advance(ms) {
    now += ms;
    for (const handle of [...timers.keys()]) if (handle.at <= now) { timers.delete(handle); handle.callback(); }
  } };
}

async function timeout(f, started, stage, conflict, durations) {
  const { claim, ownership } = started;
  // Every attempt has actual committed work beyond its pinned baseline. A
  // cleanup that merely deletes run/qN will fail preservation independently.
  if (existsSync(ownership.worktreePath)) {
  writeFileSync(join(ownership.worktreePath, `work-${f.tips.length}.txt`), 'preserve this commit\n');
  git(ownership.worktreePath, ['add', '.']);
  git(ownership.worktreePath, ['commit', '-m', 'work beyond baseline']);
  f.tips.push(git(ownership.worktreePath, ['rev-parse', 'HEAD']));
  // Exercise the actual ignored-scratch refusal, as well as material salvage.
  mkdirSync(join(ownership.worktreePath, '.orbit/tmp'), { recursive: true });
  writeFileSync(join(ownership.worktreePath, '.orbit/tmp/ignored.txt'), 'disposable scratch');
  writeFileSync(join(ownership.worktreePath, 'dirty.txt'), 'preserve dirty material');
  }
  const clock = clockController(claim, durations, f);
  const { controller } = clock;
  let finish;
  const runner = { select: () => new Promise(resolve => { finish = resolve; }),
    bootstrap: () => new Promise(resolve => { finish = resolve; }) };
  // runner_selected is enter-only in the production launch; session_bootstrap
  // is run()-guarded. Keep both shapes, including the immediate onTimeout
  // settlement race for the enter-only boundary.
  let result;
  if (stage === 'runner_selected') {
    await enterRunner((...args) => controller.enter(...args));
    result = runner.select();
  } else {
    await enterRunner((...args) => controller.enter(...args));
    controller.assertActive('runner_selected');
    result = bootstrapRunner((...args) => controller.run(...args), { ensure: runner.bootstrap }, f.slug).catch(error => error);
    await turn();
  }
  if (conflict) {
    // Inject a competing durable outcome through the real outcome authority,
    // never by replacing settlement's return value or editing the table.
    const recorded = recordLaunchAttemptOutcome(db, { queueRowId: claim.rowId,
      launchAttemptId: claim.launchAttemptId, outcome: 'launch_abandoned', failureReason: 'competing recovery before timeout settlement' });
    assert.equal(recorded.ok, true);
  }
  clock.advance(PRE_REGISTRATION_STAGE_TIMEOUT_MS[stage]);
  finish({ ok: true });
  let error;
  if (stage === 'runner_selected') {
    await result;
    try { controller.assertActive(stage); } catch (value) { error = value; }
    // Finishes the real enter-only measurement before its owner settles it.
    await controller.enter('process_spawn').catch(() => {});
  } else error = await result;
  assert.ok(error instanceof LaunchStageTimeoutError);
  assert.equal(error.operationSettled, true);
  assert.equal(error.elapsedMs, PRE_REGISTRATION_STAGE_TIMEOUT_MS[stage]);
  const settled = await (claim.stageTimeoutSettlementPromise || f.settle(claim, error));
  assert.equal(f.logs.some(message => /immediate .* timeout settlement failed/.test(message)), false,
    `settlement infrastructure must not be hidden by TODO: ${f.logs.join('\n')}`);
  if (conflict) assert.ok(db.prepare('SELECT 1 FROM prompt_launch_attempt_conflicts WHERE queue_row_id = ?').get(claim.rowId),
    'the real conflicting-attempt-outcome path must execute');
  const attempt = db.prepare('SELECT * FROM prompt_launch_attempts WHERE queue_row_id = ? AND launch_attempt_id = ?')
    .get(claim.rowId, claim.launchAttemptId);
  assert.equal(attempt.state, conflict ? 'launch_abandoned' : 'launch_released');
  if (!conflict) {
    assert.equal(JSON.parse(attempt.application_payload).childExitConfirmed, true);
    const before = JSON.stringify(attempt);
    assert.equal(await f.settle(claim, error), true, 'same-attempt settlement replay');
    assert.equal(JSON.stringify(db.prepare('SELECT * FROM prompt_launch_attempts WHERE queue_row_id = ? AND launch_attempt_id = ?')
      .get(claim.rowId, claim.launchAttemptId)), before, 'outcome and application are idempotent');
  }
  return { settled, claim, ownership };
}

function inspect(f, id, ownership) {
  const listing = git(f.repo, ['worktree', 'list', '--porcelain']);
  const checkedOut = listing.split(/\r?\n/).includes(`branch refs/heads/run/q${id}`);
  const serverMarkers = [isolation.RUN_OWNER_MARKER, isolation.POOL_OWNER_MARKER].filter(name => {
    const path = join(ownership.worktreePath, name);
    return existsSync(path) && Number(JSON.parse(readFileSync(path, 'utf8')).ownerPid) === process.pid;
  });
  if (!checkedOut) {
    for (const name of [isolation.RUN_OWNER_MARKER, isolation.POOL_OWNER_MARKER]) {
      assert.equal(existsSync(join(ownership.worktreePath, name)), false, 'released checkout has no stale owner marker');
    }
    if (ownership.slotId) {
      const slot = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?').get(f.slug, ownership.slotId);
      assert.equal(slot.state, 'available');
      assert.equal(slot.owner_queue_row_id, null);
      assert.equal(slot.owner_run_token, null);
    }
  }
  // Object existence alone is insufficient: require a durable ref containing
  // every tip, so eventual GC cannot erase work after cleanup.
  for (const tip of f.tips) assert.ok(git(f.repo, ['for-each-ref', `--contains=${tip}`, '--format=%(refname)']), `lost committed work ${tip}`);
  return { checkedOut, serverMarkers };
}

async function registerRetry(f, started, durations) {
  const { claim, ownership } = started;
  const { controller } = clockController(claim, durations);
  let registered = false;
  await registerSpawnedProcess({ child: { pid: 999999 }, launchAttemptId: claim.launchAttemptId,
    getRegistration: () => ({ queueRowId: claim.rowId, slug: f.slug, sessionId: `fake-${claim.rowId}`, runToken: ownership.runToken }),
    registerAgentCliProcess: () => { registered = true; }, setAgentCliRegistered() {},
    assertLaunchStageActive: stage => controller.assertActive(stage),
    runLaunchStage: (stage, operation) => controller.run(stage, operation),
    completeLaunchStage: () => controller.complete(), setClaimSpawned: () => { claim.spawned = true; },
    markLaunchRunning: queue.markLaunchRunning,
    markLaunchRunningArgs: { queueRowId: claim.rowId, pid: 999999, runner: 'fake', cwd: ownership.worktreePath },
    LaunchAttemptOwnershipError });
  assert.equal(queue.getById(claim.rowId).status, 'running');
  return registered;
}

test.after(() => {
  console.log('\ncase | expected outcome | actual outcome | why | observed stage durations (injected ms)');
  for (const row of table) console.log(row.join(' | '));
  try { db.close(); } finally {
    if (previousConfig == null) delete process.env.ORBIT_CONFIG_DIR;
    else process.env.ORBIT_CONFIG_DIR = previousConfig;
    // Verify absolute scratch roots before recursive removal, including the
    // external managed-copy registration created solely by these fixtures.
    assert.ok(root.startsWith(`${scratch}\\`) || root.startsWith(`${scratch}/`));
    assert.ok(external.startsWith(join(tmpdir(), 'orbit-timeout-leftover-')));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(external, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

export function registerSettlementTests() {
test('q13007: cancelled session_bootstrap capacity wait settles before immutable evidence and releases the pool for retry', async () => {
  const f = fixture('pool', 'q13007-capacity-timeout');
  const id = queue.enqueue(f.slug, '[Orbit] Prompt #8349b — capacity timeout reproduction\ncomplexity: high\naudit: false', null, 'pending');
  await native.execute(native.prepare({ action: 'approve', project: f.slug, rowIds: [id] }));
  const { claim, ownership } = await claimAndProvision(f, id);
  writeFileSync(join(ownership.worktreePath, 'material.txt'), 'material beyond baseline');
  git(ownership.worktreePath, ['add', 'material.txt']);
  git(ownership.worktreePath, ['commit', '-m', 'preserve timeout work']);
  f.tips.push(git(ownership.worktreePath, ['rev-parse', 'HEAD']));
  writeFileSync(join(ownership.worktreePath, 'dirty.txt'), 'preserve uncommitted material');
  mkdirSync(join(ownership.worktreePath, '.orbit/tmp'), { recursive: true });
  writeFileSync(join(ownership.worktreePath, '.orbit/tmp/ignored.txt'), 'scratch');
  class BarrierWorker extends EventEmitter {
    jobs = new Map(); ref() {} unref() {} async terminate() {}
    postMessage(message) { if (message.task) this.jobs.set(message.id, message.task); }
    finish(id) { this.jobs.delete(id); this.emit('message', { id, result: { ok: true } }); }
  }
  let worker;
  await scan.resetScanExecutorForTests();
  scan.configureScanExecutorWorkerFactoryForTests(() => (worker = new BarrierWorker()));
  const blockers = Array.from({ length: scan.scanExecutorDiagnostics().maxInFlight }, () => scan.runScanTaskInWorker('canonical-dependency-inspect'));
  try {
    const clock = clockController(claim, [], f);
    let waiting;
    const capacityEntered = new Promise(resolve => { waiting = resolve; });
    // Retain the cancelled-capacity settlement regression on the background
    // admission path. Reviewed bootstrap-write now bypasses that path (#8370).
    // The barrier accepts this deliberately unreviewed fixture task; a mere
    // launch-* prefix must not grant it the reserved worker.
    const writer = () => runLaunchWorkerTask('fixture-background-bootstrap', { kind: 'codex', args: [] });
    const bootstrap = createOrbitSessionBootstrap({ loadConfig: () => ({ projects: { [f.slug]: {
      path: f.repo, settings: { orbitMcp: 'enabled' } } } }),
      codexWriter: writer, claudeWriter: writer, antigravityWriter: writer,
      selfReferentialDelegates: {}, logger: line => f.logs.push(line) });
    const result = bootstrapRunner((stage, operation) => clock.controller.run(stage, signal =>
      withLaunchWorkerSignal(signal, operation, { onCapacityWait: capacity => { createLaunchScanCapacityObserver({
        rowId: id, launchAttemptId: claim.launchAttemptId, stage,
        getRow: queue.getById, mergeMetadata: queue.mergeMetadata, log: line => f.logs.push(line),
      })(capacity); if (capacity.waiting) waiting(); } })), bootstrap, f.slug).catch(error => error);
    await capacityEntered;
    assert.equal(queue.getById(id).metadata.prelaunchDeferral.waiting, true);
    assert.equal(clock.controller.operationSettled, false);
    clock.advance(PRE_REGISTRATION_STAGE_TIMEOUT_MS.session_bootstrap);
    const before = db.prepare('SELECT * FROM prompt_launch_attempts WHERE launch_attempt_id = ?').get(claim.launchAttemptId);
    assert.equal(before.outcome_recorded_at, null, 'a running operation cannot authorize physical cleanup');
    assert.equal(await f.settle(claim, clock.controller.error), false, 'unsettled operations continue holding ownership');
    const error = await result;
    assert.ok(error instanceof LaunchStageTimeoutError);
    assert.equal(error.operationSettled, true, 'cancelled admission has actually returned');
    assert.ok(f.logs.some(line => line.includes('writer failed')), 'same writer-failure sequence as q13007');
    [...worker.jobs.keys()].forEach(id => worker.finish(id));
    await Promise.all(blockers);
    await scan.resetScanExecutorForTests();
    scan.configureScanExecutorWorkerFactoryForTests();
    assert.equal(await f.settle(claim, error), true);
    const attempt = db.prepare('SELECT * FROM prompt_launch_attempts WHERE launch_attempt_id = ?').get(claim.launchAttemptId);
    assert.equal(attempt.state, 'launch_released');
    assert.equal(attempt.row_application_state, 'applied');
    assert.equal(JSON.parse(attempt.application_payload).operationSettled, true,
      'scan-wait bookkeeping must not falsify completed operation evidence');
    assert.equal(JSON.parse(attempt.application_payload).childExitConfirmed, true);
    assert.equal(queue.getById(id).metadata.prelaunchDeferral.waiting, false);
    assert.equal(queue.getById(id).metadata.prelaunchDeferral.cancelled, true);
    const timing = f.logs.filter(line => line.startsWith('[orbit-mcp-bootstrap-timing]'));
    assert.equal(timing.length, 1, 'a cancelled writer still emits its bootstrap duration breakdown');
    assert.ok(JSON.parse(timing[0].split(' ms=')[1]).scanCapacityWait >= 0);
    assert.deepEqual(inspect(f, id, ownership), { checkedOut: false, serverMarkers: [] });
    const admissions = new Map([[id, claim]]);
    const releaseSource = server.match(/claim\.releaseLaunchAdmission = \(\) => \{[\s\S]*?\n    \};/);
    assert.ok(releaseSource, 'the production same-row admission release must exist');
    new Function('claim', 'ownedRowKey', '_queueLaunchClaimsByRowId', releaseSource[0])(claim, id, admissions);
    claim.retainLaunchOwnership = true;
    assert.equal(await f.settle(claim, error), true, 'settled replay can clear a stale local handle');
    assert.equal(admissions.has(id), false, 'watchdog no longer coalesces behind the settled launch');
    assert.equal(claim.retainLaunchOwnership, false);
    const successor = {};
    admissions.set(id, successor);
    assert.equal(await f.settle(claim, error), true);
    assert.equal(admissions.get(id), successor, 'old settlement cannot remove a newer local owner');
    assert.equal(queue.getById(id).hard_provisioning_failure_streak, 0);
    const retry = await claimAndProvision(f, id);
    assert.ok(retry.claim, `automatic retry must not hit branch checked out: ${retry.blocked}`);
    assert.equal(await registerRetry(f, retry, []), true);
  } finally {
    [...worker.jobs.keys()].forEach(id => worker.finish(id));
    await Promise.all(blockers);
    await scan.resetScanExecutorForTests();
    scan.configureScanExecutorWorkerFactoryForTests();
  }
});

}

export function registerBurstTest({ realWorkingCopy = false } = {}) {
test('three-row install fallback burst measures real scan holders and stage capacity waits', async () => {
  const f = fixture('pool', 'burst-8363', 2);
  const ids = Array.from({ length: 5 }, () => queue.enqueue(f.slug,
    '[Orbit] Prompt #8363 — disposable contention launch\ncomplexity: high\naudit: false', null, 'pending'));
  await native.execute(native.prepare({ action: 'approve', project: f.slug, rowIds: ids }));
  const hook = mode => isolation.makeIsolationClaimHook({ slug: f.slug, projectRoot: f.repo,
    canonicalRef: 'refs/heads/master', baselineCommit: f.baselineCommit, dependencyMode: mode, poolSlotLimit: 2 });
  for (const id of ids.slice(0, 2)) {
    isolation.provisionDependencyPool({ db, slug: f.slug, projectRoot: f.repo,
      baselineCommit: f.baselineCommit, worktreeConfig: f.worktreeConfig, queueRowId: id });
    const claimed = queue.claimPromptForRunner(id, { source: 'burst-fixture', maxParallel: 8, isolationClaimHook: hook('pool') });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
  }
  const launches = ids.slice(2).map(id => {
    const exhausted = queue.claimPromptForRunner(id, { source: 'burst-fixture', maxParallel: 8, isolationClaimHook: hook('pool') });
    assert.equal(exhausted.ok, false);
    const reason = String(exhausted.detail || exhausted.reason || exhausted.error || '');
    assert.match(reason, /capacity exhausted/);
    const fallback = plainWorktreeFallbackContext({ enabled: true, canonicalRef: 'refs/heads/master',
      baselineCommit: f.baselineCommit, worktreeConfig: f.worktreeConfig }, reason, 'pool-slot-assignment');
    assert.equal(fallback.worktreeConfig.dependencyMode, 'install');
    const claimed = queue.claimPromptForRunner(id, { source: 'burst-fixture', maxParallel: 8, isolationClaimHook: hook('install') });
    assert.equal(claimed.ok, true, String(claimed.reason));
    return { id, fallback, ownership: isolation.getRunLifecycle(db, id).ownership,
      attempt: claimed.row.launch_attempt_id, stages: [], waits: [] };
  });
  // Real deletion helpers operating only on disposable fixture content. Their
  // entry count is a workload input, not a new production threshold.
  const sweepPaths = Array.from({ length: 3 }, (_, index) => join(root, `burst-sweep-${index}`));
  for (const path of sweepPaths) {
    mkdirSync(path);
    for (let index = 0; index < (realWorkingCopy ? 2000 : 4); index++) writeFileSync(join(path, `entry-${index}`), 'fixture\n');
  }
  await scan.resetScanExecutorForTests(); resetCliDiscoveryForTests();
  const events = [], holding = new Map(), began = performance.now();
  // Hold the actual background worker at a latch until launch has finished.
  // This makes contention deterministic without thousands of files or a host-sized walk.
  // On release it executes every queued production scan/delete task normally.
  const latch = new Int32Array(new SharedArrayBuffer(4));
  scan.configureScanExecutorWorkerFactoryForTests(({ lane }) => {
    const workerUrl = new URL('../../src/scan-executor-worker.js', import.meta.url);
    const worker = !realWorkingCopy && lane === 'background'
      ? new Worker(`const { workerData } = require('node:worker_threads');
          Atomics.wait(new Int32Array(workerData.latch), 0, 0);
          import(workerData.url);`, { eval: true, execArgv: [], workerData: { latch: latch.buffer, url: workerUrl.href } })
      : new Worker(workerUrl, { execArgv: [] });
    const snapshot = () => [...holding].map(([id, job]) => ({ id, taskName: job.name, ageMs: performance.now() - job.start }));
    const post = worker.postMessage.bind(worker);
    worker.postMessage = message => {
      if (message.task) {
        holding.set(message.id, { name: message.task.name, start: performance.now() });
        events.push({ phase: 'submit', ms: performance.now() - began, id: message.id, taskName: message.task.name, jobs: snapshot() });
      }
      post(message);
    };
    worker.on('message', message => {
      if (!Number.isInteger(message.id) || message.started) return;
      const job = holding.get(message.id);
      events.push({ phase: 'reply', ms: performance.now() - began, id: message.id, taskName: job?.name,
        durationMs: performance.now() - job?.start });
      holding.delete(message.id);
    });
    return worker;
  });
  const background = [scan.runScanTaskInWorker('working-copy-space', { paths: [realWorkingCopy ? process.cwd() : f.repo] }),
    ...sweepPaths.map(path => removeRunOrPoolTreeAsync(path, f.repo, { recursive: true, force: true }, 'worktree-content-sweep'))];
  const backgroundSettled = Promise.allSettled(background);
  await turn(); // Let the existing async delete API submit all three helpers.
  let outcomes;
  try {
    outcomes = await Promise.allSettled(launches.map(async launch => {
      const controller = createLaunchStageDeadlineController({ rowId: launch.id, launchAttemptId: launch.attempt,
        persistStage: ({ rowId, ...info }) => queue.setLaunchStage(rowId, info),
        persistTimeout: ({ rowId, ...info }) => queue.markLaunchStageTimedOut(rowId, info),
        onStageMeasured: value => launch.stages.push({ stage: value.stage, durationMs: value.durationMs, outcome: value.outcome }) });
      const run = (stage, operation) => controller.run(stage, signal => withLaunchWorkerSignal(signal, () => operation(signal), {
        onCapacityWait: capacity => {
          launch.waits.push({ ms: performance.now() - began, stage, ...capacity });
          createLaunchScanCapacityObserver({ rowId: launch.id, launchAttemptId: launch.attempt, stage,
            getRow: queue.getById, mergeMetadata: queue.mergeMetadata, log: message => f.logs.push(message) })(capacity);
        },
      }));
      try {
        launch.discovery = await run('runner_selected', signal => discoverCli('codex', { signal,
          providerCliAction: { kind: 'provider-specific-explicit', provider: 'codex', label: 'Fixture will contact codex for local --version only' } }));
        assert.equal(launch.discovery.state, 'available');
        await isolation.provisionRunWorktreeAsync({ db, projectRoot: f.repo, ownership: launch.ownership,
          worktreeConfig: launch.fallback.worktreeConfig });
        const writer = options => runLaunchWorkerTask('bootstrap-write', { kind: 'codex', args: [options] });
        const bootstrap = createOrbitSessionBootstrap({ loadConfig: () => ({ projects: { [f.slug]: {
          path: launch.ownership.worktreePath, settings: { orbitMcp: 'disabled' } } } }),
          codexWriter: writer, claudeWriter: writer, antigravityWriter: writer, selfReferentialDelegates: {},
          logger: message => f.logs.push(message) });
        launch.bootstrap = await run('session_bootstrap', () => bootstrap.ensure({ projectSlug: f.slug, provider: 'codex' }));
        assert.equal(launch.bootstrap.ok, true);
      } finally { controller.complete(); }
    }));
    if (!realWorkingCopy) {
      const holders = scan.scanExecutorDiagnostics().jobs.filter(job => job.lane === 'background');
      console.log('bounded burst holders:', JSON.stringify(holders));
      assert.equal(holders.length, 4, 'non-launch holders must remain occupied through both launch stages');
      assert.deepEqual(holders.map(job => job.taskName), ['working-copy-space', ...Array(3).fill('run-or-pool-tree-remove')]);
      assert.ok(holders.every(job => job.ageMs >= 0));
    }
    Atomics.store(latch, 0, 1); Atomics.notify(latch, 0);
    const backgroundResults = await backgroundSettled;
    const measurement = { baseline: historyFreeExport ? null : git(process.cwd(), ['rev-parse', 'HEAD']),
      scope: realWorkingCopy ? 'Real-working-copy allocation walk and three 2000-file sweeps; two consumed pool slots and three real install-fallback launches.'
        : 'Bounded synthetic allocation walk and three four-file sweeps held on a background-worker latch; two consumed pool slots and three real install-fallback launches.',
      events, launches: launches.map(({ id, stages, waits, discovery, bootstrap }) => ({ id, stages, waits, discovery, bootstrap })),
      outcomes: outcomes.map(value => ({ status: value.status, error: value.reason?.message })), logs: f.logs,
      background: backgroundResults.map(value => ({ status: value.status, error: value.reason?.message })),
      final: scan.scanExecutorDiagnostics() };
    writeFileSync(join(scratch, realWorkingCopy ? '8372-burst-probe.json' : '8372-burst-gate.json'), JSON.stringify(measurement, null, 2));
    console.log('burst measurement:', JSON.stringify({ outcomes: measurement.outcomes,
      stages: launches.map(launch => launch.stages), waits: launches.map(launch => launch.waits), final: measurement.final }));
    assert.ok(outcomes.every(value => value.status === 'fulfilled'), 'Measured contention exceeded a stage budget or failed; inspect holders, do not change admission here');
    assert.ok(backgroundResults.every(value => value.status === 'fulfilled'), 'all pending content sweeps must execute');
    assert.equal(measurement.final.inFlight, 0);
  } finally {
    Atomics.store(latch, 0, 1); Atomics.notify(latch, 0);
    await Promise.allSettled(background);
    await scan.resetScanExecutorForTests(); scan.configureScanExecutorWorkerFactoryForTests(); resetCliDiscoveryForTests();
  }
});

}

export function registerMatrixTests({ absent, mode, stage: selectedStage }) {
for (const absentCase of [absent]) for (const stage of (selectedStage ? [selectedStage] : ['runner_selected', 'session_bootstrap'])) {
  const absent = absentCase;
  for (const conflict of [false, true]) for (const concurrent of [false, true]) {
    const label = `${absent ? 'absent' : 'provisioned'}-${mode}-${stage}-${conflict ? 'conflict' : 'accepted'}-${concurrent ? 'concurrent' : 'serial'}`;
    test(label, async t => {
      const f = fixture(mode, label, concurrent ? 2 : 1), durations = [], violations = [];
      const ids = Array.from({ length: concurrent ? 2 : 1 }, () => {
        const id = queue.enqueue(f.slug, '[Orbit] Prompt #8327a — scratch launch timeout\ncomplexity: medium\naudit: false', null, 'pending');
        return id;
      });
      await native.execute(native.prepare({ action: 'approve', project: f.slug, rowIds: ids }));
      let starts = await Promise.all(ids.map(id => claimAndProvision(f, id, absent)));
      for (const start of starts) assert.ok(start.claim, `initial launch setup: ${start.blocked}`);
      for (let round = 0; round < 2; round++) {
        const outcomes = await Promise.all(starts.map(start => timeout(f, start, stage, conflict, durations)));
        if (conflict) {
          for (let i = 0; i < outcomes.length; i++) {
            assert.equal(outcomes[i].settled, false, 'genuine conflict stays rejected');
            if (!absent) assert.equal(inspect(f, ids[i], outcomes[i].ownership).checkedOut, true,
              'conflicting outcome must retain the checkout');
            assert.match((await claimAndProvision(f, ids[i], absent)).blocked, /status-not-claimable|branch checked out/);
          }
          break;
        }
        for (let i = 0; i < outcomes.length; i++) {
          const state = inspect(f, ids[i], outcomes[i].ownership);
          if (state.checkedOut) violations.push(`q${ids[i]} round ${round + 1}: run branch still checked out`);
          if (state.serverMarkers.length) violations.push(`q${ids[i]} round ${round + 1}: server PID in ${state.serverMarkers.join(',')}`);
          if (!outcomes[i].settled) violations.push(`q${ids[i]} round ${round + 1}: settlement rejected (${f.logs.at(-1)})`);
        }
        starts = await Promise.all(ids.map(id => claimAndProvision(f, id, absent)));
        for (let i = 0; i < starts.length; i++) if (starts[i].blocked) violations.push(`q${ids[i]} retry: ${starts[i].blocked}`);
        if (starts.some(start => start.blocked)) break; // Never repair residue to manufacture a second attempt.
        if (round === 1) for (const start of starts) assert.equal(await registerRetry(f, start, durations), true);
      }
      table.push([label, conflict ? 'protect genuine conflict' : 'two clean timeouts and registered retry',
        violations.length ? 'fail' : 'pass', violations.join('; ') || 'required invariants held',
        durations.map(value => `${value.stage}=${value.ms}(${value.outcome})`).join(', ')]);
      assert.deepEqual(violations, []);
    });
  }
}

}

// Production post-run return and the #8317 pre-claim release authority share
// the same durable attempt evidence, including legacy server-only markers.
async function endedFixture(label, succeeded = false, legacyOutcome = false) {
  const f = fixture('pool', label);
  const id = queue.enqueue(f.slug, '[Orbit] Prompt #8332 — exact cleanup fixture\ncomplexity: medium\naudit: false', null, 'pending');
  await native.execute(native.prepare({ action: 'approve', project: f.slug, rowIds: [id] }));
  const started = await claimAndProvision(f, id);
  assert.ok(started.claim, started.blocked);
  const { ownership, claim } = started;
  mkdirSync(join(ownership.worktreePath, '.orbit/tmp'), { recursive: true });
  writeFileSync(join(ownership.worktreePath, '.orbit/tmp/ignored.txt'), 'disposable');
  writeFileSync(join(ownership.worktreePath, 'kept.txt'), 'committed work');
  git(ownership.worktreePath, ['add', 'kept.txt']);
  git(ownership.worktreePath, ['commit', '-m', 'preserve run tip']);
  f.tips.push(git(ownership.worktreePath, ['rev-parse', 'HEAD']));
  if (succeeded) {
    await registerRetry(f, started, []);
    isolation.bindRunOwnerProcess(db, id, 99999999, 'exited-runner');
    db.prepare("UPDATE prompts SET status = 'finalizing', owner_pid = NULL WHERE id = ?").run(id);
  } else {
    if (legacyOutcome) assert.equal(recordLaunchAttemptOutcome(db, { queueRowId: id,
      launchAttemptId: claim.launchAttemptId, outcome: 'launch_released', failureStage: 'runner_selected',
      applicationPayload: { operationSettled: true, failureClass: 'stage_timeout' } }).ok, true);
    assert.equal(queue.recordLaunchAttemptFailure(id, 'confirmed ended operation', {
      launchAttemptId: claim.launchAttemptId, failureClass: 'stage_timeout', operationSettled: true,
      childExitConfirmed: true, approvalAuthority: 'approved',
      dependencyDecision: { nextStatus: 'retrying', reason: 'dependencies-satisfied', waitingFor: [], evaluations: [] }
    }).changed, true);
    isolation.clearRunOwnerProcess(db, id);
    writeFileSync(join(ownership.worktreePath, 'dirty.txt'), 'retain dirty material');
  }
  const markerPath = join(ownership.worktreePath, isolation.POOL_OWNER_MARKER);
  const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
  delete marker.ownerRole; delete marker.launchAttemptId; // Existing installations.
  writeFileSync(markerPath, JSON.stringify(marker));
  return { f, id, ownership, claim, marker, markerPath };
}

export function registerPostRunTests() {
test('successful post-run return retires the legacy server marker while the card is finalizing', async () => {
  const { f, id, ownership } = await endedFixture('post-run-server-marker', true);
  const result = await isolation.returnDependencyPoolSlot({ db, projectRoot: f.repo, queueRowId: id,
    baselineCommit: f.baselineCommit, worktreeConfig: f.worktreeConfig,
    verifyOwner: async () => ID.DEAD, detectPersistentServices: async () => ({ services: [], diagnostics: [] }),
    log: line => f.logs.push(line) });
  assert.equal(result.returned, true, JSON.stringify(result));
  assert.deepEqual(inspect(f, id, ownership), { checkedOut: false, serverMarkers: [] });
  assert.equal(db.prepare('SELECT state FROM worktree_dependency_pool WHERE owner_queue_row_id = ?').get(id), undefined);
});

test('post-run return preserves a newer owner arriving during scratch inventory', async () => {
  const { f, id, ownership, marker, markerPath } = await endedFixture('post-run-newer-marker', true);
  let replaced = false;
  const result = await isolation.returnDependencyPoolSlot({ db, projectRoot: f.repo, queueRowId: id,
    baselineCommit: f.baselineCommit, worktreeConfig: f.worktreeConfig,
    verifyOwner: async () => ID.DEAD, detectPersistentServices: async () => ({ services: [], diagnostics: [] }),
    runGit: async (cwd, args, options) => {
      const value = await isolation.defaultRunGitAsync(cwd, args, options);
      if (!replaced && args[0] === 'ls-files' && args.includes('.orbit/tmp')) {
        replaced = true;
        writeFileSync(markerPath, JSON.stringify({ ...marker, runToken: 'newer-run' }));
        db.prepare('UPDATE worktree_dependency_pool SET owner_run_token = ? WHERE slug = ? AND slot_id = ?')
          .run('newer-run', f.slug, ownership.slotId);
      }
      return value;
    }, log: line => f.logs.push(line) });
  assert.equal(replaced, true, 'race must cross the production scratch inventory');
  assert.equal(result.returned, false);
  assert.equal(existsSync(join(ownership.worktreePath, '.orbit/tmp/ignored.txt')), true);
  assert.equal(inspect(f, id, ownership).checkedOut, true);
  const slot = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?').get(f.slug, ownership.slotId);
  assert.equal(slot.owner_run_token, 'newer-run');
  assert.equal(slot.state, 'owned', 'old cleanup must not quarantine the newer owner');
});

for (const kind of ['provisional', 'live', 'unknown', 'newer']) {
  test(`pre-claim physical release protects ${kind} ownership`, async () => {
    const { f, id, ownership, marker, markerPath } = await endedFixture(`recovery-${kind}`, false, kind === 'provisional');
    if (kind === 'live' || kind === 'unknown') {
      marker.ownerPid = 12345678; marker.ownerProcessStartedAt = 'foreign';
      writeFileSync(markerPath, JSON.stringify(marker));
    }
    if (kind === 'newer') db.prepare('UPDATE prompts SET launch_attempt_id = ? WHERE id = ?').run('newer-attempt', id);
    if (kind === 'provisional') {
      // Reproduce the incident's DB-available/cleaned flags with an old physical
      // checkout. A replay must still use lease recovery and preserve the work.
      releaseDependencyPoolSlotToAvailable(db, { slug: f.slug, slotId: ownership.slotId,
        ownerQueueRowId: id, ownerRunToken: ownership.runToken });
      isolation.transitionRunLifecycle(db, id, 'cleaned', { force: true });
      const metadata = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(id).metadata);
      delete metadata.worktreeRunOwnership; delete metadata.worktreeRunIsolation;
      db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), id);
    }
    const recover = kind === 'provisional' ? isolation.retireUnregisteredRunOwnership : isolation.recoverStaleRunBranchAsync;
    const result = await recover({ db, projectRoot: f.repo, queueRowId: id, ownership, expectedOwnership: ownership,
      worktreeConfig: f.worktreeConfig,
      verifyOwner: async () => kind === 'unknown' ? ID.UNKNOWN : ID.LIVE_SAME_PROCESS,
      detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
      detectPersistentServices: async () => ({ services: [], diagnostics: [] }), log: line => f.logs.push(line) });
    if (kind === 'provisional') {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.deepEqual(inspect(f, id, ownership), { checkedOut: false, serverMarkers: [] });
      const refs = git(f.repo, ['for-each-ref', '--format=%(refname)', 'refs/salvage/']);
      assert.ok(refs, 'committed and dirty material must be held by durable salvage refs');
      assert.ok(refs.split(/\r?\n/).some(ref => git(f.repo, ['show', `${ref}:dirty.txt`]) === 'retain dirty material'));
    } else {
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(inspect(f, id, ownership).checkedOut, true);
      assert.equal(readFileSync(markerPath, 'utf8'), JSON.stringify(marker));
    }
  });
}

}
