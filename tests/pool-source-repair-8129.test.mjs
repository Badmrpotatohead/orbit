import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from '../src/managed-child-process.js';
import { spawnGit } from './helpers/git.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  ensureRunLifecycleSchema, dependencySourceFingerprintAtCommit,
  dependencyTreeFingerprint, reserviceClearedUnavailablePoolSlots,
  makeIsolationClaimHook, provisionRunWorktreeAsync,
  repairDependencyPoolSlotAsync, claimPoolSlotRepair,
} from '../src/worktree-run-isolation.js';
import { LaunchAttemptOwnershipError, createLaunchStageDeadlineController } from '../src/launch-stage-deadline.js';
import { releaseDependencyPoolSlotToAvailable } from '../src/dependency-pool-slot-release.js';

function git(cwd, args, options = {}) {
  const r = spawnGit(cwd, args, { extraEnv: options.env || {}, spawnOpts: { input: options.input } });
  return { ok: r.status === 0, status: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') };
}
function fixture(t) {
  const scratch = resolve('.orbit/tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'pool-source-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const run = (args) => { const r = git(repo, args); assert.equal(r.ok, true, r.stderr); return r.stdout.trim(); };
  run(['init', '-b', 'master']);
  mkdirSync(join(root, 'fixture-hooks'));
  run(['config', 'core.hooksPath', join(root, 'fixture-hooks')]);
  run(['config', 'user.email', 'test@example.invalid']);
  run(['config', 'user.name', 'Pool Test']);
  writeFileSync(join(repo, '.gitignore'), '.orbit/\n.worktrees/\nnode_modules/\n');
  writeFileSync(join(repo, 'package.json'), '{"name":"pool-test"}\n');
  run(['add', '.']); run(['commit', '-m', 'old baseline']);
  const old = run(['rev-parse', 'HEAD']);
  const slotPath = join(repo, '.worktrees/dependency-pool/slot-1');
  run(['worktree', 'add', '--detach', slotPath, old]);
  mkdirSync(join(slotPath, 'node_modules'), { recursive: true });
  writeFileSync(join(slotPath, 'node_modules/fixture'), 'old');
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n');
  run(['add', '.']); run(['commit', '-m', 'required baseline']);
  const baselineCommit = run(['rev-parse', 'HEAD']);
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
    sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER, owner_pid INTEGER)`);
  ensureRunLifecycleSchema(db);
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, dependency_fingerprint, dependency_source_fingerprint, created_at, updated_at)
    VALUES ('orbit', 1, ?, 'unavailable', ?, ?, 'fixture', 'fixture')`)
    .run(slotPath, dependencyTreeFingerprint(slotPath), dependencySourceFingerprintAtCommit(repo, old, git));
  let installs = 0;
  const execFileImpl = (command, args, options, callback) => {
    if (!args.includes('fixture-install')) return execFile(command, args, options, callback);
    installs++;
    mkdirSync(join(options.cwd, 'node_modules'), { recursive: true });
    writeFileSync(join(options.cwd, 'node_modules/fixture'), readFileSync(join(options.cwd, 'package.json')));
    queueMicrotask(() => callback(null, '', ''));
  };
  const worktreeConfig = { dependencyMode: 'pool', nativeModules: [], provision: { command: process.execPath, args: ['fixture-install'] } };
  const options = { db, projectRoot: repo, baselineCommit, worktreeConfig, runGit: async (...a) => git(...a),
    execFileImpl, verifyNative: async () => ({ verified: true }), log: () => {},
    detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }) };
  const slot = () => db.prepare("SELECT * FROM worktree_dependency_pool WHERE slug = 'orbit' AND slot_id = 1").get();
  const claim = (id, baseline = baselineCommit) => {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'orbit', 'launching', '{}')").run(id);
    return makeIsolationClaimHook({ slug: 'orbit', projectRoot: repo, canonicalRef: 'refs/heads/master',
      baselineCommit: baseline, dependencyMode: 'pool', poolSlotLimit: 1 })(db, id);
  };
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  return { ...options, options, repo, old, baselineCommit, slotPath, slot, claim, run, installs: () => installs };
}

function barrier() {
  let resolvePromise;
  const promise = new Promise(resolve => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
}

function heldInstaller(f, { fail = false } = {}) {
  const entered = barrier(); const finish = barrier();
  return { entered, finish, execFileImpl(command, args, options, callback) {
    if (!args.includes('fixture-install')) return f.execFileImpl(command, args, options, callback);
    entered.resolve();
    finish.promise.then(() => {
      if (fail) callback(new Error('installer interrupted'), '', 'fixture failure');
      else f.execFileImpl(command, args, options, callback);
    });
  } };
}

test('stale slot repair publishes the required source fingerprint so the next acquisition reuses it', async t => {
  const f = fixture(t);
  let scheduled;
  reserviceClearedUnavailablePoolSlots({ ...f.options, eligible: [{ slug: 'orbit', slotId: 1 }], schedule: fn => { scheduled = fn; } });
  await scheduled();
  assert.equal(f.slot().state, 'available', f.slot().last_error);
  const ownership = f.claim(1);
  await provisionRunWorktreeAsync({ ...f.options, ownership });
  assert.equal(f.slot().dependency_source_fingerprint, dependencySourceFingerprintAtCommit(f.repo, f.baselineCommit, git));
  assert.equal(f.installs(), 1);
});

test('same required fingerprint concurrent repair callers coalesce, including different commits with identical manifests', async t => {
  const f = fixture(t);
  writeFileSync(join(f.repo, 'readme.txt'), 'another commit, same dependencies');
  f.run(['add', 'readme.txt']); f.run(['commit', '-m', 'same manifests']);
  const sameManifests = f.run(['rev-parse', 'HEAD']);
  const held = heldInstaller(f);
  const first = repairDependencyPoolSlotAsync({ ...f.options, ...held, slot: f.slot() });
  await held.entered.promise;
  const second = repairDependencyPoolSlotAsync({ ...f.options, ...held, slot: f.slot(), baselineCommit: sameManifests });
  held.finish.resolve();
  assert.deepEqual(await first, await second);
  assert.equal(f.installs(), 1);
  assert.equal(f.slot().state, 'available');
});

test('different fingerprints serialize and publish only their own pinned baseline', async t => {
  const f = fixture(t); const held = heldInstaller(f);
  const first = repairDependencyPoolSlotAsync({ ...f.options, ...held, slot: f.slot() });
  await held.entered.promise;
  const second = repairDependencyPoolSlotAsync({ ...f.options, slot: f.slot(), baselineCommit: f.old });
  assert.equal(f.slot().state, 'preparing');
  held.finish.resolve();
  const newer = await first; const older = await second;
  assert.equal(newer.dependencySourceFingerprint, dependencySourceFingerprintAtCommit(f.repo, f.baselineCommit, git));
  assert.equal(older.dependencySourceFingerprint, dependencySourceFingerprintAtCommit(f.repo, f.old, git));
  assert.equal(f.slot().dependency_source_fingerprint, older.dependencySourceFingerprint);
  assert.equal(git(f.slotPath, ['rev-parse', 'HEAD']).stdout.trim(), f.old);
  assert.equal(f.installs(), 2);
});

test('first stale acquisition repairs once and second compatible acquisition installs nothing', async t => {
  const f = fixture(t);
  f.db.prepare("UPDATE worktree_dependency_pool SET state = 'available'").run();
  const ownership = f.claim(2);
  await provisionRunWorktreeAsync({ ...f.options, ownership });
  assert.equal(f.installs(), 1);
  assert.equal(f.slot().owner_run_token, ownership.runToken);
  assert.equal(f.slot().state, 'owned');
  assert.ok(f.slot().native_verification_json);
  f.db.prepare("UPDATE prompts SET status = 'completed' WHERE id = 2").run();
  f.db.prepare("UPDATE worktree_dependency_pool SET state = 'available', owner_queue_row_id = NULL, owner_run_token = NULL").run();
  await provisionRunWorktreeAsync({ ...f.options, ownership: f.claim(3) });
  assert.equal(f.installs(), 1);
});

test('a demonstrated installer failure leaves the slot unavailable and carries the actual fallback reason', async t => {
  const f = fixture(t); const held = heldInstaller(f, { fail: true });
  const repair = repairDependencyPoolSlotAsync({ ...f.options, ...held, slot: f.slot() });
  const rejected = assert.rejects(repair, error => error.code === 'POOL_REPAIR_FAILED' && /installer interrupted/.test(error.message));
  await held.entered.promise;
  assert.equal(f.slot().state, 'preparing');
  assert.ok(f.slot().repair_token);
  held.finish.resolve(); await rejected;
  assert.equal(f.slot().state, 'unavailable');
  assert.equal(f.slot().repair_token, null);
});

test('repair finishing after generation and ownership changed cannot publish either fingerprint or readiness', async t => {
  const f = fixture(t); const held = heldInstaller(f);
  const repair = repairDependencyPoolSlotAsync({ ...f.options, ...held, slot: f.slot() });
  const rejected = assert.rejects(repair, LaunchAttemptOwnershipError);
  await held.entered.promise;
  f.db.prepare(`UPDATE worktree_dependency_pool SET state = 'owned', repair_generation = repair_generation + 1,
    repair_token = 'new-repair', owner_queue_row_id = 99, owner_run_token = 'new-owner',
    dependency_source_fingerprint = 'new-source', dependency_fingerprint = 'new-tree'`).run();
  held.finish.resolve(); await rejected;
  assert.equal(f.slot().state, 'owned');
  assert.equal(f.slot().dependency_source_fingerprint, 'new-source');
  assert.equal(f.slot().dependency_fingerprint, 'new-tree');
  assert.equal(f.slot().repair_token, 'new-repair');
});

test('deadline interruption retains the slot and operation until installer settles without converting waiting to repair failure', async t => {
  const f = fixture(t); const held = heldInstaller(f); const abort = new AbortController();
  const repair = repairDependencyPoolSlotAsync({ ...f.options, ...held, slot: f.slot(), signal: abort.signal });
  let settled = false;
  const rejected = assert.rejects(repair, LaunchAttemptOwnershipError).then(() => { settled = true; });
  await held.entered.promise;
  abort.abort(new LaunchAttemptOwnershipError('worktree_preparation'));
  await Promise.resolve();
  assert.equal(settled, false);
  assert.ok(f.slot().repair_token);
  assert.equal(f.slot().state, 'preparing');
  held.finish.resolve(); await rejected;
  assert.equal(f.slot().state, 'unavailable');
  assert.equal(f.slot().repair_token, null);
});

test('an owner change alone fences an old repair even when its generation/token were left behind', async t => {
  const f = fixture(t); const held = heldInstaller(f);
  const repair = repairDependencyPoolSlotAsync({ ...f.options, ...held, slot: f.slot() });
  const rejected = assert.rejects(repair, LaunchAttemptOwnershipError);
  await held.entered.promise;
  const token = f.slot().repair_token;
  f.db.prepare("UPDATE worktree_dependency_pool SET state = 'owned', owner_queue_row_id = 99, owner_run_token = 'different-owner'").run();
  held.finish.resolve(); await rejected;
  assert.equal(f.slot().state, 'owned');
  assert.equal(f.slot().owner_run_token, 'different-owner');
  assert.equal(f.slot().repair_token, token);
  assert.equal(f.slot().dependency_source_fingerprint, dependencySourceFingerprintAtCommit(f.repo, f.old, git));
});

test('expired repair lease cannot permit another install while its process is live', t => {
  const f = fixture(t);
  assert.throws(() => releaseDependencyPoolSlotToAvailable(f.db), /ownership fence/);
  const first = claimPoolSlotRepair(f.db, { slug: 'orbit', slotId: 1 });
  assert.equal(first.ok, true);
  f.db.prepare("UPDATE worktree_dependency_pool SET repair_expires_at = '2000-01-01'").run();
  const next = claimPoolSlotRepair(f.db, { slug: 'orbit', slotId: 1 });
  assert.equal(next.ok, false);
  assert.equal(next.coalesced, true);
  assert.equal(f.slot().repair_generation, first.generation);
  assert.equal(releaseDependencyPoolSlotToAvailable(f.db, { slug: 'orbit', slotId: 1, requireRepairIdle: true }), 0);
});

test('supported launch deadline waits for repair settlement and records an unsettled wait rather than a task failure', async t => {
  const f = fixture(t); const held = heldInstaller(f);
  f.db.prepare("UPDATE worktree_dependency_pool SET state = 'available'").run();
  const ownership = f.claim(10);
  let expire; let timeoutEvidence; let stageSettled = false;
  const controller = createLaunchStageDeadlineController({ rowId: 10, launchAttemptId: 'repair-wait',
    persistStage: () => ({ changed: true }), persistTimeout: () => ({ changed: true }),
    setTimer: fn => { expire = fn; return { unref() {} }; }, clearTimer: () => {},
    onTimeout: evidence => { timeoutEvidence = evidence; } });
  const launch = controller.run('worktree_preparation', signal => provisionRunWorktreeAsync({ ...f.options, ...held, ownership, signal }));
  const rejected = assert.rejects(launch, error => error.code === 'LAUNCH_STAGE_TIMEOUT' && error.operationSettled === true)
    .then(() => { stageSettled = true; });
  await held.entered.promise;
  expire();
  assert.equal(timeoutEvidence.error.operationSettled, false);
  assert.equal(controller.operationSettled, false);
  assert.equal(stageSettled, false);
  assert.equal(f.slot().owner_run_token, ownership.runToken);
  assert.ok(f.slot().repair_token);
  assert.equal(releaseDependencyPoolSlotToAvailable(f.db, { slug: 'orbit', slotId: 1 }), 0);
  held.finish.resolve(); await rejected;
  assert.equal(controller.operationSettled, true);
  assert.equal(f.slot().state, 'unavailable');
  controller.complete();
});

test('native load verification refusal is a demonstrated repair failure and never publishes readiness', async t => {
  const f = fixture(t);
  await assert.rejects(repairDependencyPoolSlotAsync({ ...f.options, slot: f.slot(),
    verifyNative: async () => { throw new Error('native load refused'); } }),
    error => error.code === 'POOL_REPAIR_FAILED' && /native load refused/.test(error.message));
  assert.equal(f.slot().state, 'unavailable');
  assert.equal(f.slot().native_verification_json, null);
});

test('repair refuses mutation while a previous rooted installer remains or its termination is unproven', async t => {
  const f = fixture(t);
  await assert.rejects(repairDependencyPoolSlotAsync({ ...f.options, slot: f.slot(),
    detectWorktreeProcesses: async () => ({ processes: [{ pid: 123 }], diagnostics: [] }) }), LaunchAttemptOwnershipError);
  assert.equal(f.installs(), 0);
  assert.equal(f.slot().state, 'unavailable');
});

test('unresolvable HEAD repair preserves task bytes before provisioning the pinned baseline', async t => {
  const f = fixture(t);
  writeFileSync(join(f.slotPath, 'task-work.txt'), 'preserve this task work');
  const gitDir = git(f.slotPath, ['rev-parse', '--absolute-git-dir']).stdout.trim();
  writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/missing-task-branch\n');
  await repairDependencyPoolSlotAsync({ ...f.options, slot: f.slot() });
  assert.equal(f.slot().state, 'available');
  assert.equal(git(f.slotPath, ['rev-parse', 'HEAD']).stdout.trim(), f.baselineCommit);
  const refs = f.run(['for-each-ref', '--format=%(refname)', 'refs/salvage/']).split('\n');
  assert.ok(refs.some(ref => git(f.repo, ['show', `${ref}:task-work.txt`]).stdout === 'preserve this task work'));
});

for (const message of ['scan executor is saturated (4 in flight)', 'scan executor is busy']) {
  test(`repair capacity refusal (${message}) returns an ownerless slot to retryable availability`, async t => {
    const f = fixture(t);
    await assert.rejects(repairDependencyPoolSlotAsync({ ...f.options, slot: f.slot(),
      verifyNative: async () => { throw new Error(message); } }), error => error.message === message);
    assert.equal(f.slot().state, 'available');
    assert.equal(f.slot().last_error, null);
    assert.equal(f.slot().repair_token, null);
    await repairDependencyPoolSlotAsync({ ...f.options, slot: f.slot() });
    assert.equal(f.slot().state, 'available');
  });
}
