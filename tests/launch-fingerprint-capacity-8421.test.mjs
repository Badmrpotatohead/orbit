import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFile } from '../src/managed-child-process.js';
import { spawnGit } from './helpers/git.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { DEPENDENCY_FINGERPRINT_RESULT_MARKER } from '../src/worktree-dependency-fingerprint.js';
import {
  configureScanExecutorWorkerFactoryForTests,
  resetScanExecutorForTests,
  runScanTaskInWorker,
} from '../src/scan-executor.js';
import {
  ensureRunLifecycleSchema,
  dependencySourceFingerprintAtCommit,
  dependencyTreeFingerprint,
  dependencyTreeFingerprintAsync,
  makeIsolationClaimHook,
  provisionRunWorktreeAsync,
} from '../src/worktree-run-isolation.js';

function git(cwd, args) {
  const result = spawnGit(cwd, args);
  return { ok: result.status === 0, status: result.status, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
}

function fixture(t) {
  const scratch = resolve('.orbit/tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'launch-fingerprint-8421-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const run = (args) => {
    const result = git(repo, args);
    assert.equal(result.ok, true, result.stderr);
    return result.stdout.trim();
  };
  run(['init', '-b', 'master']);
  mkdirSync(join(root, 'fixture-hooks'));
  run(['config', 'core.hooksPath', join(root, 'fixture-hooks')]);
  run(['config', 'user.email', 'test@example.invalid']);
  run(['config', 'user.name', 'Pool Test']);
  writeFileSync(join(repo, '.gitignore'), '.orbit/\n.worktrees/\nnode_modules/\n');
  writeFileSync(join(repo, 'package.json'), '{"name":"pool-test"}\n');
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n');
  run(['add', '.']);
  run(['commit', '-m', 'baseline']);
  const baselineCommit = run(['rev-parse', 'HEAD']);
  const slotPath = join(repo, '.worktrees/dependency-pool/slot-1');
  run(['worktree', 'add', '--detach', slotPath, baselineCommit]);
  mkdirSync(join(slotPath, 'node_modules'), { recursive: true });
  writeFileSync(join(slotPath, 'node_modules/fixture'), 'kept');
  const treeFingerprint = dependencyTreeFingerprint(slotPath);
  assert.equal(typeof treeFingerprint, 'string');
  const sourceFingerprint = dependencySourceFingerprintAtCommit(repo, baselineCommit, git);
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
    sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER, owner_pid INTEGER)`);
  ensureRunLifecycleSchema(db);
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, dependency_fingerprint, dependency_source_fingerprint, created_at, updated_at)
    VALUES ('orbit', 1, ?, 'available', ?, ?, 'fixture', 'fixture')`)
    .run(slotPath, treeFingerprint, sourceFingerprint);
  let installs = 0;
  const execFileImpl = (command, args, options, callback) => {
    if (!args.includes('fixture-install')) return execFile(command, args, options, callback);
    installs += 1;
    mkdirSync(join(options.cwd, 'node_modules'), { recursive: true });
    writeFileSync(join(options.cwd, 'node_modules/fixture'), readFileSync(join(options.cwd, 'package.json')));
    queueMicrotask(() => callback(null, '', ''));
  };
  const worktreeConfig = {
    dependencyMode: 'pool',
    nativeModules: [],
    provision: { command: process.execPath, args: ['fixture-install'] },
  };
  const options = {
    db, projectRoot: repo, worktreeConfig, runGit: async (...args) => git(...args),
    execFileImpl, verifyNative: async () => ({ verified: true }), log: () => {},
    detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
  };
  const slot = () => db.prepare("SELECT * FROM worktree_dependency_pool WHERE slug = 'orbit' AND slot_id = 1").get();
  const claim = (id) => {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'orbit', 'launching', '{}')").run(id);
    return makeIsolationClaimHook({
      slug: 'orbit', projectRoot: repo, canonicalRef: 'refs/heads/master',
      baselineCommit, dependencyMode: 'pool', poolSlotLimit: 1,
    })(db, id);
  };
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  return { ...options, treeFingerprint, slot, claim, installs: () => installs };
}

function capacityError() {
  const error = new Error('scan executor is saturated (4 in flight)');
  error.code = 'SCAN_EXECUTOR_BUSY';
  return error;
}

class BarrierWorker extends EventEmitter {
  jobs = new Map();
  ref() {}
  unref() {}
  async terminate() {}
  postMessage(message) {
    if (message?.task) this.jobs.set(message.id, message.task);
  }
  finish(id, result) {
    this.jobs.delete(id);
    this.emit('message', { id, result });
  }
}

async function until(predicate) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('timed out waiting for scan-executor fixture state');
}

test.describe('launch fingerprint capacity #8421', { concurrency: false }, () => {
test('a busy launch fingerprint is not tree damage and never repairs the slot', async (t) => {
  const f = fixture(t);
  const ownership = f.claim(1);
  const before = f.slot().repair_generation;
  const signal = new AbortController().signal;
  let seen = null;
  await assert.rejects(provisionRunWorktreeAsync({
    ...f,
    ownership,
    signal,
    fingerprint: async (_path, options) => {
      seen = options;
      throw capacityError();
    },
  }), error => error.code === 'SCAN_EXECUTOR_BUSY');
  assert.equal(seen.waitForCapacity, true);
  assert.equal(seen.signal, signal);
  assert.equal(f.installs(), 0);
  assert.equal(f.slot().repair_generation, before);
  assert.equal(f.slot().repair_token, null);
  assert.equal(f.slot().state, 'owned');
  assert.equal(f.slot().dependency_fingerprint, f.treeFingerprint);
});

test('a fingerprint that is busy and then matches keeps the existing slot', async (t) => {
  const f = fixture(t);
  const ownership = f.claim(2);
  const before = f.slot().repair_generation;
  let release;
  const busy = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const launch = provisionRunWorktreeAsync({
    ...f,
    ownership,
    signal: new AbortController().signal,
    fingerprint: async (_path, options) => {
      calls += 1;
      assert.equal(options.waitForCapacity, true);
      if (calls === 1) await busy;
      return f.treeFingerprint;
    },
  });
  await until(() => calls === 1);
  assert.equal(f.installs(), 0);
  assert.equal(f.slot().repair_generation, before);
  assert.equal(f.slot().state, 'owned');
  release();
  const provisioned = await launch;
  assert.equal(provisioned.pooled, true);
  assert.equal(provisioned.slotId, ownership.slotId);
  assert.equal(calls, 1);
  assert.equal(f.installs(), 0);
  assert.equal(f.slot().repair_generation, before);
  assert.equal(f.slot().state, 'owned');
  assert.equal(f.slot().dependency_fingerprint, f.treeFingerprint);
});

test('a linked tree still enters repair; an unrelated fingerprint error does not', async (t) => {
  const damaged = fixture(t);
  const damagedOwnership = damaged.claim(3);
  let damageChecks = 0;
  await provisionRunWorktreeAsync({
    ...damaged,
    ownership: damagedOwnership,
    fingerprint: async (path) => {
      damageChecks += 1;
      if (damageChecks === 1) {
        throw new Error('dependency fingerprint helper failed: dependency pool node_modules must be a real private directory (no junction/symlink)');
      }
      return dependencyTreeFingerprint(path);
    },
  });
  assert.equal(damageChecks, 2);
  assert.equal(damaged.installs(), 1);
  assert.equal(damaged.slot().state, 'owned');

  const unrelated = fixture(t);
  const unrelatedOwnership = unrelated.claim(4);
  const before = unrelated.slot().repair_generation;
  await assert.rejects(provisionRunWorktreeAsync({
    ...unrelated,
    ownership: unrelatedOwnership,
    fingerprint: async () => { throw new Error('dependency fingerprint helper emitted no result'); },
  }), /emitted no result/);
  assert.equal(unrelated.installs(), 0);
  assert.equal(unrelated.slot().repair_generation, before);
});

function fingerprintResult(value) {
  return {
    status: 0,
    stdout: `${DEPENDENCY_FINGERPRINT_RESULT_MARKER}${JSON.stringify({ fingerprint: value })}\n`,
    stderr: '',
    error: null,
  };
}

test('the launch fingerprint waits for background capacity and aborts with the launch signal', async (t) => {
  await resetScanExecutorForTests();
  const workers = {};
  configureScanExecutorWorkerFactoryForTests(({ lane }) => (workers[lane] = new BarrierWorker()));
  t.after(async () => {
    await resetScanExecutorForTests();
    configureScanExecutorWorkerFactoryForTests();
  });
  // The first call proves the runtime and caches that identity. The saturated
  // call below then reaches admission without another spawn, so "not submitted"
  // means it is waiting rather than still starting.
  const warm = dependencyTreeFingerprintAsync(process.cwd(), { waitForCapacity: true });
  await until(() => workers.background?.jobs.size === 1);
  workers.background.finish([...workers.background.jobs.keys()][0], fingerprintResult('warm'));
  assert.equal(await warm, 'warm');

  const blockers = Array.from({ length: 4 }, () => runScanTaskInWorker('pool-scratch-inventory'));
  await until(() => workers.background.jobs.size === 4);
  const abort = new AbortController();
  let settled = false;
  const waiting = dependencyTreeFingerprintAsync(process.cwd(), {
    waitForCapacity: true,
    signal: abort.signal,
  }).then(value => {
    settled = true;
    return value;
  }, error => {
    settled = true;
    throw error;
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal([...workers.background.jobs.values()].some(task => task.name === 'dependency-tree-fingerprint'), false);
  const released = [...workers.background.jobs.keys()][0];
  workers.background.finish(released, { present: false, registrations: [] });
  await until(() => [...workers.background.jobs.values()].some(task => task.name === 'dependency-tree-fingerprint'));
  assert.equal(settled, false);
  const fingerprintId = [...workers.background.jobs.entries()]
    .find(([, task]) => task.name === 'dependency-tree-fingerprint')[0];
  workers.background.finish(fingerprintId, fingerprintResult('kept-tree'));
  assert.equal(await waiting, 'kept-tree');
  while (workers.background.jobs.size) {
    workers.background.finish([...workers.background.jobs.keys()][0], { present: false, registrations: [] });
  }
  await Promise.all(blockers);

  const again = {};
  await resetScanExecutorForTests();
  configureScanExecutorWorkerFactoryForTests(({ lane }) => (again[lane] = new BarrierWorker()));
  const held = Array.from({ length: 4 }, () => runScanTaskInWorker('pool-scratch-inventory'));
  const cancel = new AbortController();
  const cancelled = dependencyTreeFingerprintAsync(process.cwd(), {
    waitForCapacity: true,
    signal: cancel.signal,
  });
  await until(() => again.background?.jobs.size === 4);
  const reason = new Error('launch stage aborted');
  reason.code = 'LAUNCH_STAGE_TIMEOUT';
  cancel.abort(reason);
  await assert.rejects(cancelled, error => error.code === 'LAUNCH_STAGE_TIMEOUT');
  assert.equal([...again.background.jobs.values()].some(task => task.name === 'dependency-tree-fingerprint'), false);
  for (const id of [...again.background.jobs.keys()]) again.background.finish(id, { present: false, registrations: [] });
  await Promise.all(held);
});
});
