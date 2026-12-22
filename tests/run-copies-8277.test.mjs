import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { EventEmitter } from 'node:events';
import {
  provisionDependencyPool, provisionDependencyPoolAsync, makeIsolationClaimHook, provisionRunWorktree,
  retireUnregisteredRunOwnership, clearRunOwnerProcess, getRunLifecycle,
  provisionRunDependenciesAsync,
} from '../src/worktree-run-isolation.js';
import { insertClaimedLaunchAttempt, recordLaunchAttemptOutcome, attachLaunchAttemptHistory } from '../src/launch-attempt-settlement.js';
import { plainWorktreeFallbackContext } from '../src/isolated-fallback-contract.js';
import { terminateSpawnOrphanAndWait } from '../src/spawn-failure-guards.js';
import { managedWorktreeBaseDirectories, managedWorktreeRoot, registerManagedWorktreeLocation } from '../src/managed-worktree-locations.js';

function git(cwd, args) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete env.GIT_INDEX_FILE;
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true });
  return { ok: r.status === 0, stdout: String(r.stdout || '').trim(), stderr: String(r.stderr || '').trim() };
}
function checkedGit(cwd, args) {
  const r = git(cwd, args); assert.equal(r.ok, true, r.stderr); return r.stdout;
}
function fixture(t, { fileBacked = false } = {}) {
  const scratch = resolve('.orbit/tmp'); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'run-copies-8277-'));
  const repo = join(root, 'repo'); mkdirSync(repo);
  checkedGit(repo, ['init', '-b', 'master']);
  checkedGit(repo, ['config', 'user.name', 'Orbit Test']);
  checkedGit(repo, ['config', 'user.email', 'test@orbit.invalid']);
  writeFileSync(join(repo, 'package.json'), '{"name":"copies-fixture","version":"1.0.0","type":"module"}\n');
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(repo, 'install.cjs'), "const fs=require('fs');fs.mkdirSync('node_modules/fixture',{recursive:true});fs.writeFileSync('node_modules/fixture/index.js','module.exports=1;');fs.appendFileSync(process.argv[2],'install\\n');");
  checkedGit(repo, ['add', '.']); checkedGit(repo, ['commit', '-m', 'fixture']);
  // This nested repository lives under Orbit's own .orbit/tmp. Before #8511,
  // implicit registration therefore escaped to the real R:\.orbit-worktrees
  // base on Windows and leaked one UUID root per fixture. Give it an owned,
  // disposable external base before any path/provisioning helper runs.
  const realManagedBase = managedWorktreeBaseDirectories(repo)[0];
  const realManagedEntriesBefore = existsSync(realManagedBase) ? readdirSync(realManagedBase).sort() : [];
  const externalRoot = mkdtempSync(join(tmpdir(), 'orbit-run-copies-worktrees-'));
  registerManagedWorktreeLocation(repo, { projectId: 'run-copies-8277-fixture', externalRoot });
  const realManagedEntriesAfter = existsSync(realManagedBase) ? readdirSync(realManagedBase).sort() : [];
  const baselineCommit = checkedGit(repo, ['rev-parse', 'HEAD']);
  const dbPath = join(root, 'queue.sqlite');
  const db = new DatabaseSync(fileBacked ? dbPath : ':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
    launch_attempt_id TEXT, sandbox_session_id INTEGER, coordinator_id INTEGER, cwd_override TEXT, owner_pid INTEGER)`);
  db.prepare("INSERT INTO prompts(id,project,status,metadata) VALUES (1,'fixture','pending','{}')").run();
  const worktreeConfig = { isolation: 'required', dependencyMode: 'pool', canarySlots: 5,
    provision: { command: process.execPath, args: ['install.cjs', join(root, 'installs.txt')], timeoutMs: 30000 } };
  t.after(() => { db.close(); rmSync(externalRoot, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  return { db, dbPath, slug: 'fixture', projectRoot: repo, repo, root, baselineCommit, worktreeConfig, runGit: git, log() {},
    realManagedBase, realManagedEntriesBefore, realManagedEntriesAfter };
}
const noProcesses = async () => ({ processes: [], diagnostics: [] });
function counts(f) {
  const dirs = path => existsSync(path) ? readdirSync(path, { withFileTypes: true }).filter(e => e.isDirectory()).length : 0;
  const managedRoot = managedWorktreeRoot(f.repo);
  return {
    poolRecords: f.db.prepare('SELECT COUNT(*) n FROM worktree_dependency_pool').get().n,
    owners: f.db.prepare('SELECT COUNT(*) n FROM worktree_dependency_pool WHERE owner_queue_row_id IS NOT NULL').get().n,
    promptOwners: f.db.prepare('SELECT metadata FROM prompts').all().filter(row => JSON.parse(row.metadata || '{}').worktreeRunOwnership).length,
    lifecycleRecords: f.db.prepare('SELECT COUNT(*) n FROM worktree_run_lifecycle').get().n,
    activeLifecycles: f.db.prepare("SELECT COUNT(*) n FROM worktree_run_lifecycle WHERE state <> 'cleaned'").get().n,
    poolDirectories: dirs(join(managedRoot, 'dependency-pool')),
    plainDirectories: existsSync(managedRoot) ? readdirSync(managedRoot).filter(n => n.startsWith('run-q')).length : 0,
    sessionDirectories: dirs(join(managedRoot, 'sessions')),
    registrations: checkedGit(f.repo, ['worktree', 'list', '--porcelain']).split('\n').filter(l => l.startsWith('worktree ')).length - 1,
    installs: existsSync(join(f.root, 'installs.txt')) ? readFileSync(join(f.root, 'installs.txt'), 'utf8').trim().split('\n').length : 0,
  };
}
async function retire(f, ownership, extra = {}) {
  clearRunOwnerProcess(f.db, 1);
  return retireUnregisteredRunOwnership({ ...f, queueRowId: 1, expectedOwnership: ownership,
    nullOwnerGraceMs: 0, detectWorktreeProcesses: noProcesses, detectPersistentServices: noProcesses, ...extra });
}
function claim(f, attempt, mode = 'pool') {
  f.db.prepare("UPDATE prompts SET status='launching',launch_attempt_id=? WHERE id=1").run(attempt);
  insertClaimedLaunchAttempt(f.db, { queueRowId: 1, launchAttemptId: attempt });
  const ownership = makeIsolationClaimHook({ ...f, canonicalRef: 'refs/heads/master', dependencyMode: mode, poolSlotLimit: 5 })(f.db, 1);
  provisionRunWorktree({ ...f, ownership });
  return ownership;
}
test('first launch through the real provisioning worker produces exactly one verified slot', async t => {
  const f = fixture(t, { fileBacked: true });
  assert.deepEqual(f.realManagedEntriesAfter, f.realManagedEntriesBefore,
    `the nested fixture must not create a folder under the real managed root ${f.realManagedBase}`);
  const result = await provisionDependencyPoolAsync({ ...f, queueRowId: 1 });
  assert.equal(result.provisioned, 1);
  const slot = f.db.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id=1').get();
  assert.equal(slot.state, 'available'); assert.ok(slot.native_verification_json);
  assert.equal(counts(f).poolRecords, 1); assert.equal(counts(f).poolDirectories, 1);
  assert.equal(counts(f).registrations, 1); assert.equal(counts(f).installs, 1);
});
test('five pre-work crashes then success count durable records, directories, registrations and installs', async t => {
  const f = fixture(t); const trace = [];
  for (let n = 1; n <= 6; n++) {
    provisionDependencyPool(f);
    assert.ok(f.db.prepare('SELECT native_verification_json FROM worktree_dependency_pool WHERE slot_id=1').get().native_verification_json);
    const ownership = claim(f, `attempt-${n}`);
    trace.push({ attempt: n, phase: 'claimed', ...counts(f) });
    if (n <= 5) {
      assert.equal((await retire(f, ownership)).ok, true);
      recordLaunchAttemptOutcome(f.db, { queueRowId: 1, launchAttemptId: `attempt-${n}`, outcome: 'launch_released', failureReason: 'simulated preload crash before task work' });
      f.db.prepare("UPDATE prompts SET status='retrying',launch_attempt_id=NULL WHERE id=1").run();
      trace.push({ attempt: n, phase: 'released', ...counts(f) });
      assert.equal(counts(f).promptOwners, 0);
      assert.equal(existsSync(join(ownership.worktreePath, '.orbit-pool-owner.json')), false);
    } else {
      recordLaunchAttemptOutcome(f.db, { queueRowId: 1, launchAttemptId: `attempt-${n}`, outcome: 'launch_succeeded' });
    }
  }
  console.log('RUN_COPIES_TRACE ' + JSON.stringify(trace));
  const expected = process.env.ORBIT_REPRO_EAGER_POOL === '1' ? 5 : 1;
  assert.deepEqual(counts(f), { poolRecords: expected, owners: 1, promptOwners: 1, lifecycleRecords: 1, activeLifecycles: 1,
    poolDirectories: expected, plainDirectories: 0, sessionDirectories: 0, registrations: expected, installs: expected });
  const [row] = attachLaunchAttemptHistory(f.db, [{ id: 1 }]);
  assert.equal(row.launchAttempts.length, 6);
  assert.equal(row.launchAttempts.filter(a => a.reason === 'simulated preload crash before task work').length, 5);
  assert.equal(row.launchAttempts[5].state, 'launch_succeeded');
});

function retirementAdapter(f, overrides = {}) {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('  async function _retireUnregisteredIsolationOwnership(');
  const end = source.indexOf('  function _launchFailureRecoveryDecision(', start);
  const dependencies = {
    queueGetById: () => f.db.prepare('SELECT * FROM prompts WHERE id=1').get(),
    _isoGetRunLifecycle: getRunLifecycle, getDb: () => f.db,
    config: { projects: { fixture: { path: f.repo } } }, log() {}, resolve,
    _isoClearRunOwnerProcess: clearRunOwnerProcess,
    _isoRetireUnregisteredRunOwnership: options => retireUnregisteredRunOwnership({ ...options,
      detectWorktreeProcesses: noProcesses, detectPersistentServices: noProcesses }),
    _isoWorktreeConfigForProject: () => f.worktreeConfig, _emitIsolationTelemetry() {},
    _verifyProcessIdentity: async () => 'dead', _PROCESS_IDENTITY_RESULTS: { DEAD: 'dead', PID_REUSED: 'pid_reused' },
    terminateSpawnOrphanAndWait, isProcessAlive: () => false, killProcessTree() {}, ...overrides,
  };
  return new Function(...Object.keys(dependencies), `${source.slice(start, end)}\nreturn _retireUnregisteredIsolationOwnership;`)(...Object.values(dependencies));
}

test('real launch retirement waits for delayed child exit and fences the late callback from a new attempt', async t => {
  const f = fixture(t); provisionDependencyPool(f);
  const ownership = claim(f, 'delayed-child');
  let alive = true; let signalled = false;
  const child = Object.assign(new EventEmitter(), { pid: 424242 });
  const adapter = retirementAdapter(f, { isProcessAlive: () => alive, killProcessTree: () => { signalled = true; } });
  const claimRecord = { rowId: 1, slug: f.slug, launchAttemptId: ownership.launchAttemptId, child, runGit: git };
  let settled = false;
  const retirement = adapter(claimRecord).then(result => { settled = true; return result; });
  await Promise.resolve();
  assert.equal(signalled, true); assert.equal(settled, false);
  assert.equal(counts(f).owners, 1);
  assert.throws(() => provisionDependencyPool({ ...f, queueRowId: 1 }), { code: 'POOL_OWNERSHIP_PENDING' });
  for (const dependencyMode of ['pool', 'install']) {
    assert.throws(() => makeIsolationClaimHook({ ...f, canonicalRef: 'refs/heads/master', dependencyMode })(f.db, 1), /settle cleanup/);
  }
  alive = false; child.emit('exit'); assert.equal(await retirement, true);
  recordLaunchAttemptOutcome(f.db, { queueRowId: 1, launchAttemptId: ownership.launchAttemptId, outcome: 'launch_released', failureReason: 'preload crashed' });
  const next = claim(f, 'after-delayed-child');
  assert.equal(await adapter(claimRecord), true, 'old server callback is a no-op');
  assert.equal((await retireUnregisteredRunOwnership({ ...f, queueRowId: 1, expectedOwnership: ownership })).reason, 'ownership-superseded');
  assert.equal(getRunLifecycle(f.db, 1).ownership.runToken, next.runToken);
  assert.equal(counts(f).owners, 1); assert.equal(counts(f).installs, 1);
});

test('launch deadline and live installer repair token retain ownership without allocating fallback copies', async t => {
  const f = fixture(t); provisionDependencyPool(f);
  const ownership = claim(f, 'installer-held');
  f.db.prepare("UPDATE worktree_dependency_pool SET repair_token='installer',repair_owner_pid=?,repair_expires_at='expired' WHERE slot_id=1").run(process.pid);
  const adapter = retirementAdapter(f);
  const pending = { rowId: 1, slug: f.slug, launchAttemptId: ownership.launchAttemptId,
    runGit: git,
    launchStageController: { deadlineFired: true, operationInFlight: true } };
  assert.equal(await adapter(pending), false);
  pending.launchStageController.operationInFlight = false;
  assert.equal(await adapter(pending), false, 'installer authority survives the launch deadline');
  assert.equal(pending.isolationRetirementBlock.blocking, true);
  assert.equal(getRunLifecycle(f.db, 1).owner_pid, process.pid);
  assert.throws(() => provisionDependencyPool({ ...f, queueRowId: 1 }), { code: 'POOL_OWNERSHIP_PENDING' });
  assert.equal(counts(f).poolDirectories, 1); assert.equal(counts(f).plainDirectories, 0); assert.equal(counts(f).sessionDirectories, 0);
  f.db.prepare('UPDATE worktree_dependency_pool SET repair_token=NULL,repair_owner_pid=NULL WHERE slot_id=1').run();
  assert.equal(await adapter(pending), true);
  assert.equal(counts(f).owners, 0); assert.equal(counts(f).installs, 1);
});

test('a cleanup already awaiting process evidence cannot mutate a replacement attempt', async t => {
  const f = fixture(t); provisionDependencyPool(f); const old = claim(f, 'old-cleanup');
  let finishProbe; let entered;
  const ready = new Promise(resolveReady => { entered = resolveReady; });
  clearRunOwnerProcess(f.db, 1);
  const flight = retireUnregisteredRunOwnership({ ...f, queueRowId: 1, expectedOwnership: old, nullOwnerGraceMs: 0,
    detectPersistentServices: noProcesses, detectWorktreeProcesses: () => { entered(); return new Promise(resolveProbe => { finishProbe = resolveProbe; }); } });
  await ready;
  // Simulate a separate authority replacing ownership while the old scan is pending.
  const next = { ...old, runToken: 'replacement-token', launchAttemptId: 'replacement-attempt' };
  f.db.prepare("UPDATE worktree_run_lifecycle SET state='ready',ownership_json=? WHERE queue_row_id=1").run(JSON.stringify(next));
  f.db.prepare("UPDATE prompts SET launch_attempt_id=?,metadata=? WHERE id=1").run(next.launchAttemptId, JSON.stringify({ worktreeRunOwnership: next }));
  f.db.prepare('UPDATE worktree_dependency_pool SET owner_run_token=? WHERE slot_id=1').run(next.runToken);
  finishProbe({ processes: [], diagnostics: [] });
  await assert.rejects(flight, { code: 'POOL_OWNERSHIP_SUPERSEDED' });
  assert.equal(getRunLifecycle(f.db, 1).ownership.runToken, next.runToken);
  assert.equal(f.db.prepare('SELECT owner_run_token FROM worktree_dependency_pool WHERE slot_id=1').get().owner_run_token, next.runToken);
  assert.equal(counts(f).registrations, 1); assert.equal(counts(f).installs, 1);
});

test('settled pool failure fallback removes each disposable plain run before retry', async t => {
  const f = fixture(t);
  const fallback = plainWorktreeFallbackContext({ enabled: true, canonicalRef: 'refs/heads/master', ...f }, 'settled native failure', 'pool-slot-assignment');
  assert.equal(fallback.worktreeConfig.dependencyMode, 'install');
  for (let n = 1; n <= 5; n++) {
    const ownership = claim(f, `fallback-${n}`, fallback.worktreeConfig.dependencyMode);
    const installed = await provisionRunDependenciesAsync({ ...f, worktreePath: ownership.worktreePath, worktreeConfig: fallback.worktreeConfig });
    assert.equal(installed.ran, true);
    const metadata = JSON.parse(f.db.prepare('SELECT metadata FROM prompts WHERE id=1').get().metadata);
    f.db.prepare('UPDATE prompts SET metadata=? WHERE id=1').run(JSON.stringify({ ...metadata, ...installed.metadata }));
    const retired = await retire(f, ownership);
    assert.equal(retired.ok, true, JSON.stringify(retired));
    recordLaunchAttemptOutcome(f.db, { queueRowId: 1, launchAttemptId: `fallback-${n}`, outcome: 'launch_released', failureReason: 'simulated preload crash' });
    f.db.prepare("UPDATE prompts SET status='retrying',launch_attempt_id=NULL WHERE id=1").run();
    assert.equal(counts(f).plainDirectories, 0); assert.equal(counts(f).sessionDirectories, 0);
    assert.equal(counts(f).registrations, 0);
    assert.equal(counts(f).promptOwners, 0);
  }
});
