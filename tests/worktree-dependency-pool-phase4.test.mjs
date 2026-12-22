// Worktree isolation Phase 4 — fixed warm dependency pool.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  DEPENDENCY_POOL_SIZE,
  DEPENDENCY_POOL_MAX_SLOTS,
  DEFAULT_LINK_MAX_RUN_WORKTREES,
  bindRunOwnerProcess,
  buildCapacityPauseReason,
  cleanupRunWorktree,
  clearRunOwnerProcess,
  countAvailableDependencyPoolSlots,
  getRunLifecycle,
  listDependencyPoolSlots,
  listIsolationTelemetry,
  makeIsolationClaimHook,
  maxRunWorktreesFor,
  provisionDependencyPool,
  provisionRunWorktree,
  retireUnregisteredRunOwnership,
  transitionRunLifecycle,
} from '../src/worktree-run-isolation.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import { poolWorkerRuntime } from '../src/worktree-isolation-prerequisites.js';
import { recoverQueueRowBeforeClaim, runSettlementJanitor } from '../src/worktree-recovery-spine.js';

const TEST_ROOT = join(resolve('.'), '.orbit-tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function git(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_INDEX_FILE;
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function gitResult(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_INDEX_FILE;
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: String(result.stdout || '').trim(),
    stderr: String(result.stderr || '').trim(),
    error: result.error || null,
  };
}

function fixture() {
  const root = mkdtempSync(join(TEST_ROOT, 'wt-pool-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'package.json'), '{"name":"pool-fixture","version":"1.0.0","type":"module"}\n');
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n');
  writeFileSync(join(repo, 'provision.mjs'), `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    for (const name of ['better-sqlite3', 'node-pty']) {
      const dir = join(process.cwd(), 'node_modules', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'native-binding.node'), name + ':' + process.cwd());
      writeFileSync(join(dir, 'index.js'), 'module.exports = { healthy: true };\\n');
    }
  `);
  git(repo, ['add', '--', 'package.json', 'package-lock.json', 'provision.mjs']);
  git(repo, ['commit', '-m', 'pool fixture']);
  const baselineCommit = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
    sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER, owner_pid INTEGER
  )`);
  const worktreeConfig = {
    isolation: 'required', dependencyMode: 'pool',
    provision: { command: process.execPath, args: ['provision.mjs'], timeoutMs: 30_000 },
    prepare: null,
  };
  const close = () => { try { db.close(); } catch {} rmSync(root, { recursive: true, force: true }); };
  return { root, repo, projectRoot: repo, slug: 'orbit', db, baselineCommit, worktreeConfig, close };
}

function claimSlot(f, id) {
  provisionDependencyPool(f);
  f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'orbit', 'running', '{}')").run(id);
  const hook = makeIsolationClaimHook({
    slug: 'orbit', projectRoot: f.repo, canonicalRef: 'refs/heads/master',
    baselineCommit: f.baselineCommit, dependencyMode: 'pool',
  });
  const ownership = hook(f.db, id);
  const provisioned = provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
  transitionRunLifecycle(f.db, id, RUN_LIFECYCLE_STATES.RUNNING);
  return { ownership, provisioned };
}

const NO_ROOTED_PROCESSES = async () => ({ processes: [], diagnostics: [] });
const TEST_WORKER_RUNTIME = poolWorkerRuntime().type;

test('pool capacity is a ceiling and first demand provisions one private verified dependency tree', () => {
  const f = fixture();
  try {
    assert.ok(DEPENDENCY_POOL_SIZE <= DEPENDENCY_POOL_MAX_SLOTS);
    assert.equal(maxRunWorktreesFor({ settings: { worktree: { dependencyMode: 'pool', canarySlots: 2 } } }), 2);
    assert.equal(maxRunWorktreesFor({ settings: { worktree: { dependencyMode: 'link' } } }), DEFAULT_LINK_MAX_RUN_WORKTREES);
    assert.equal(maxRunWorktreesFor({ settings: { worktree: { dependencyMode: 'link', maxWorktrees: 99 } } }), 99);
    assert.throws(
      () => maxRunWorktreesFor({ settings: { worktree: { dependencyMode: 'pool', maxWorktrees: 99 } } }),
      /only valid for dependencyMode 'link'/,
    );
    assert.throws(
      () => maxRunWorktreesFor({ settings: { worktree: { dependencyMode: 'link', maxWorktrees: 0 } } }),
      /positive integer/,
    );
    assert.throws(
      () => maxRunWorktreesFor({ settings: { worktree: { dependencyMode: 'pool', canarySlots: DEPENDENCY_POOL_MAX_SLOTS + 1 } } }),
      /1 through/,
    );
    const result = provisionDependencyPool(f);
    assert.equal(result.provisioned, 1);
    const slots = listDependencyPoolSlots(f.db, 'orbit');
    assert.equal(slots.length, 1);
    assert.equal(new Set(slots.map(slot => slot.worktree_path)).size, 1);
    for (const slot of slots) {
      assert.equal(slot.state, 'available');
      assert.ok(existsSync(join(slot.worktree_path, 'node_modules', 'better-sqlite3', 'native-binding.node')));
      assert.ok(existsSync(join(slot.worktree_path, 'node_modules', 'node-pty', 'native-binding.node')));
      assert.match(readFileSync(join(slot.worktree_path, 'node_modules', 'better-sqlite3', 'native-binding.node'), 'utf8'), new RegExp(slot.worktree_path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
  } finally { f.close(); }
});

test('a one-slot canary never assigns a second warm slot', () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (55151, 'orbit', 'running', '{}')").run();
    const hook = makeIsolationClaimHook({
      slug: 'orbit',
      projectRoot: f.repo,
      canonicalRef: 'refs/heads/master',
      baselineCommit: f.baselineCommit,
      dependencyMode: 'pool',
      poolSlotLimit: 1,
    });
    const first = hook(f.db, 55151);
    assert.equal(first.slotId, 1);
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (55152, 'orbit', 'pending', '{}')").run();
    assert.throws(() => hook(f.db, 55152), /all 1 enabled slots/);
    assert.equal(listDependencyPoolSlots(f.db, 'orbit').filter(slot => slot.state === 'available').length, 0);
  } finally { f.close(); }
});

test('a moved project rehomes and reprovisions unowned dependency-pool slots', () => {
  const f = fixture();
  try {
    const worktreeConfig = { ...f.worktreeConfig, canarySlots: 1 };
    provisionDependencyPool({ ...f, worktreeConfig });
    const expectedPath = join(f.repo, '.worktrees', 'dependency-pool', 'slot-1');
    const stalePath = join(f.root, 'old-marketing-root', '.worktrees', 'dependency-pool', 'slot-1');
    f.db.prepare(`UPDATE worktree_dependency_pool SET worktree_path = ?, state = 'available'
      WHERE slug = 'orbit' AND slot_id = 1`).run(stalePath);

    provisionDependencyPool({ ...f, worktreeConfig });

    const slot = listDependencyPoolSlots(f.db, 'orbit')[0];
    assert.equal(resolve(slot.worktree_path), resolve(expectedPath));
    assert.equal(slot.state, 'available');
    assert.ok(existsSync(join(slot.worktree_path, 'node_modules', 'better-sqlite3', 'native-binding.node')));
  } finally { f.close(); }
});

test('the same queue row cannot reserve a second pool slot before stale ownership is retired', () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (55153, 'orbit', 'pending', '{}')").run();
    const hook = makeIsolationClaimHook({
      slug: 'orbit',
      projectRoot: f.repo,
      canonicalRef: 'refs/heads/master',
      baselineCommit: f.baselineCommit,
      dependencyMode: 'pool',
    });

    const first = hook(f.db, 55153);
    assert.equal(first.slotId, 1);
    assert.throws(() => hook(f.db, 55153), /already owns dependency-pool slot\(s\) 1/);
    const owned = listDependencyPoolSlots(f.db, 'orbit').filter(slot => slot.owner_queue_row_id === 55153);
    assert.equal(owned.length, 1);
    assert.equal(owned[0].slot_id, 1);
  } finally { f.close(); }
});

test('pool availability is gated by native verification evidence', () => {
  const f = fixture();
  try {
    const states = [];
    f.worktreeConfig.nativeRuntime = TEST_WORKER_RUNTIME;
    f.worktreeConfig.nativeModules = [{ name: 'better-sqlite3', verifier: 'better-sqlite3' }];
    const result = provisionDependencyPool({
      ...f,
      worktreeConfig: { ...f.worktreeConfig, canarySlots: 1 },
      verifyNative: ({ worktreePath }) => {
        const slot = f.db.prepare('SELECT state FROM worktree_dependency_pool WHERE slug = ? AND slot_id = 1').get('orbit');
        states.push(slot.state);
        return { result: { passed: true }, fingerprint: { worktreePath } };
      },
    });
    assert.equal(result.slotLimit, 1);
    assert.deepEqual(states, ['native_verifying']);
    const slot = listDependencyPoolSlots(f.db, 'orbit')[0];
    assert.equal(slot.state, 'available');
    assert.equal(JSON.parse(slot.native_verification_json).result.passed, true);
  } finally { f.close(); }
});

test('a failed native verifier quarantines the slot before it can become available', () => {
  const f = fixture();
  try {
    const worktreeConfig = {
      ...f.worktreeConfig,
      canarySlots: 1,
      nativeRuntime: TEST_WORKER_RUNTIME,
      nativeModules: [{ name: 'better-sqlite3', verifier: 'better-sqlite3' }],
    };
    assert.throws(() => provisionDependencyPool({
      ...f,
      worktreeConfig,
      verifyNative: () => { throw new Error('ABI mismatch 130 != 127'); },
    }), /ABI mismatch/);
    const slot = listDependencyPoolSlots(f.db, 'orbit')[0];
    assert.equal(slot.state, 'unavailable');
    assert.match(slot.last_error, /ABI mismatch/);
    assert.equal(countAvailableDependencyPoolSlots(f.db, 'orbit'), 0);
  } finally { f.close(); }
});

// An install killed partway leaves node_modules PRESENT but incomplete. If
// re-provision skips the install whenever that directory exists, the slot can
// never recover: native verification keeps failing against the same broken
// tree and the slot stays `unavailable` forever. This is how canary slot-1
// died after a run was SIGKILLed mid-`npm ci`.
test('an unavailable slot re-runs provision instead of trusting its existing node_modules', () => {
  const f = fixture();
  try {
    const worktreeConfig = {
      ...f.worktreeConfig,
      canarySlots: 1,
      nativeRuntime: TEST_WORKER_RUNTIME,
      nativeModules: [{ name: 'better-sqlite3', verifier: 'better-sqlite3' }],
    };

    // First pass: provision runs and creates node_modules, then native
    // verification fails — exactly the mid-install-kill shape.
    let provisionRuns = 0;
    const countingSpawn = (command, args, options) => {
      provisionRuns += 1;
      return spawnSync(command, args, options);
    };
    assert.throws(() => provisionDependencyPool({
      ...f,
      worktreeConfig,
      spawnImpl: countingSpawn,
      verifyNative: () => { throw new Error('slot-local Electron executable is missing'); },
    }), /Electron executable is missing/);

    assert.equal(provisionRuns, 1);
    assert.equal(listDependencyPoolSlots(f.db, 'orbit')[0].state, 'unavailable');
    // The broken-but-present tree is the trap.
    assert.equal(existsSync(join(f.repo, '.worktrees', 'dependency-pool', 'slot-1', 'node_modules')), true);

    // Second pass: the slot must rebuild, not re-verify the same tree.
    provisionDependencyPool({
      ...f,
      worktreeConfig,
      spawnImpl: countingSpawn,
      verifyNative: () => ({ ok: true, verified: ['better-sqlite3'] }),
    });

    assert.equal(provisionRuns, 2, 'provision must re-run for a slot that latched unavailable');
    assert.equal(listDependencyPoolSlots(f.db, 'orbit')[0].state, 'available');
    assert.equal(countAvailableDependencyPoolSlots(f.db, 'orbit'), 1);
  } finally { f.close(); }
});

test('an interrupted preparing slot also re-runs provision instead of trusting a half-install', () => {
  const f = fixture();
  try {
    const worktreeConfig = {
      ...f.worktreeConfig,
      canarySlots: 1,
      nativeRuntime: TEST_WORKER_RUNTIME,
      nativeModules: [{ name: 'better-sqlite3', verifier: 'better-sqlite3' }],
    };
    let provisionRuns = 0;
    const countingSpawn = (command, args, options) => {
      provisionRuns += 1;
      return spawnSync(command, args, options);
    };
    provisionDependencyPool({
      ...f,
      worktreeConfig,
      spawnImpl: countingSpawn,
      verifyNative: () => ({ ok: true }),
    });
    assert.equal(provisionRuns, 1);
    f.db.prepare(`UPDATE worktree_dependency_pool
      SET state = 'preparing', native_verification_json = NULL
      WHERE slug = 'orbit' AND slot_id = 1`).run();

    provisionDependencyPool({
      ...f,
      worktreeConfig,
      spawnImpl: countingSpawn,
      verifyNative: () => ({ ok: true }),
    });
    assert.equal(provisionRuns, 2);
    assert.equal(listDependencyPoolSlots(f.db, 'orbit')[0].state, 'available');
  } finally { f.close(); }
});

test('a lockfile change rebuilds an otherwise unchanged available dependency-pool slot', () => {
  const f = fixture();
  try {
    const worktreeConfig = { ...f.worktreeConfig, canarySlots: 1 };
    let provisionRuns = 0;
    const countingSpawn = (command, args, options) => {
      provisionRuns += 1;
      return spawnSync(command, args, options);
    };

    provisionDependencyPool({ ...f, worktreeConfig, spawnImpl: countingSpawn });
    const before = listDependencyPoolSlots(f.db, 'orbit')[0];
    assert.equal(provisionRuns, 1);
    assert.ok(before.dependency_source_fingerprint);

    writeFileSync(join(f.repo, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"node_modules/new-dependency":{}}}\n');
    git(f.repo, ['add', '--', 'package-lock.json']);
    git(f.repo, ['commit', '-m', 'change dependency lockfile']);
    const baselineCommit = git(f.repo, ['rev-parse', 'HEAD']).toLowerCase();

    provisionDependencyPool({
      ...f,
      baselineCommit,
      worktreeConfig,
      spawnImpl: countingSpawn,
    });

    const after = listDependencyPoolSlots(f.db, 'orbit')[0];
    assert.equal(provisionRuns, 2, 'a new dependency source identity must force npm provisioning');
    assert.equal(after.state, 'available');
    assert.notEqual(after.dependency_source_fingerprint, before.dependency_source_fingerprint);
  } finally { f.close(); }
});

test('acceptance 15: three concurrent runs own distinct writable node_modules; fourth pauses for capacity', () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const runs = [claimSlot(f, 55161), claimSlot(f, 55162), claimSlot(f, 55163)];
    assert.equal(new Set(runs.map(run => join(run.provisioned.worktreePath, 'node_modules'))).size, 3);
    const untouched = runs.slice(1).map(run => readFileSync(join(run.provisioned.worktreePath, 'node_modules', 'better-sqlite3', 'native-binding.node'), 'utf8'));
    writeFileSync(join(runs[0].provisioned.worktreePath, 'package-lock.json'), '{"changed":true}\n');
    writeFileSync(join(runs[0].provisioned.worktreePath, 'node_modules', 'installed-by-run.txt'), 'private');
    assert.deepEqual(runs.slice(1).map(run => readFileSync(join(run.provisioned.worktreePath, 'node_modules', 'better-sqlite3', 'native-binding.node'), 'utf8')), untouched);
    assert.equal(countAvailableDependencyPoolSlots(f.db, 'orbit'), 0);
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (55164, 'orbit', 'pending', '{}')").run();
    const hook = makeIsolationClaimHook({ slug: 'orbit', projectRoot: f.repo, canonicalRef: 'refs/heads/master', baselineCommit: f.baselineCommit, dependencyMode: 'pool' });
    assert.throws(() => hook(f.db, 55164), /capacity exhausted/);
    const reason = buildCapacityPauseReason({ slug: 'orbit', capCount: 3, maxWorktrees: 3 });
    assert.equal(reason.state, 'WORKTREE_CAPACITY_EXHAUSTED');
    assert.match(reason.headline, /paused/i);
  } finally { f.close(); }
});

test('dirty returned slot is quarantined and cannot be assigned until its asynchronous rebuild finishes', async () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const run = claimSlot(f, 55165);
    writeFileSync(join(run.provisioned.worktreePath, 'node_modules', 'dirty.txt'), 'mutation');
    clearRunOwnerProcess(f.db, 55165);
    let scheduled = null;
    const returned = await cleanupRunWorktree({
      db: f.db, projectRoot: f.repo, queueRowId: 55165, worktreeConfig: f.worktreeConfig,
      ownerIsLive: () => false, schedule: fn => { scheduled = fn; },
    });
    assert.equal(returned.rebuildScheduled, true);
    assert.equal(listDependencyPoolSlots(f.db, 'orbit').find(slot => slot.slot_id === run.ownership.slotId).state, 'rebuilding');
    assert.equal(countAvailableDependencyPoolSlots(f.db, 'orbit'), 2, 'dirty slot is not available to another run');
    assert.equal(typeof scheduled, 'function');
    await scheduled();
    assert.equal(listDependencyPoolSlots(f.db, 'orbit').find(slot => slot.slot_id === run.ownership.slotId).state, 'available');
    assert.equal(existsSync(join(run.provisioned.worktreePath, 'node_modules', 'dirty.txt')), false);
  } finally { f.close(); }
});

test('pre-registration failure returns a healthy pool slot and deletes only the empty run branch', async () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const run = claimSlot(f, 55167);
    const retired = await retireUnregisteredRunOwnership({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 55167,
      worktreeConfig: f.worktreeConfig,
      ownerIsLive: () => false,
      detectWorktreeProcesses: NO_ROOTED_PROCESSES,
    });
    assert.equal(retired.ok, true);
    assert.equal(retired.branchDeleted, true);
    assert.equal(git(f.repo, ['branch', '--list', run.ownership.runBranch]), '');
    const slot = listDependencyPoolSlots(f.db, 'orbit').find(entry => entry.slot_id === run.ownership.slotId);
    assert.equal(slot.state, 'available');
    assert.equal(slot.owner_queue_row_id, null);
    assert.equal(slot.owner_run_token, null);
    assert.equal(countAvailableDependencyPoolSlots(f.db, 'orbit'), 3);
    const metadata = JSON.parse(f.db.prepare('SELECT metadata FROM prompts WHERE id = 55167').get().metadata);
    assert.equal(metadata.worktreeRunOwnership, undefined);
    assert.equal(metadata.worktreeRunIsolation, undefined);
  } finally { f.close(); }
});

test('pre-registration recovery follows the row actual pool owner when lifecycle slot metadata is stale', async () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const run = claimSlot(f, 55168);
    const staleOwnership = {
      ...run.ownership,
      runToken: 'run-stale-lifecycle-token',
      slotId: 3,
      worktreePath: join(f.repo, '.worktrees', 'dependency-pool', 'slot-3'),
    };
    f.db.prepare(`UPDATE worktree_run_lifecycle
      SET ownership_json = ?, state = ?, owner_pid = NULL,
          owner_process_started_at = NULL
      WHERE queue_row_id = ?`)
      .run(JSON.stringify(staleOwnership), RUN_LIFECYCLE_STATES.CLEANUP_PENDING, 55168);
    const retired = await retireUnregisteredRunOwnership({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 55168,
      worktreeConfig: f.worktreeConfig,
      ownerIsLive: () => false,
      detectWorktreeProcesses: NO_ROOTED_PROCESSES,
    });
    assert.equal(retired.ok, true);
    assert.equal(retired.branchDeleted, true);
    assert.equal(git(f.repo, ['branch', '--list', run.ownership.runBranch]), '');
    const actualSlot = listDependencyPoolSlots(f.db, 'orbit').find(entry => entry.slot_id === run.ownership.slotId);
    assert.equal(actualSlot.state, 'available');
    assert.equal(actualSlot.owner_queue_row_id, null);
    assert.equal(actualSlot.owner_run_token, null);
    assert.equal(getRunLifecycle(f.db, 55168).state, RUN_LIFECYCLE_STATES.CLEANED);
    assert.equal(JSON.parse(f.db.prepare('SELECT metadata FROM prompts WHERE id = 55168').get().metadata).worktreeRunOwnership, undefined);
  } finally { f.close(); }
});

test('killed-run cleanup waits for liveness evidence and never force-removes its pool slot', async () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const run = claimSlot(f, 55166);
    bindRunOwnerProcess(f.db, 55166, process.pid);
    const live = await cleanupRunWorktree({ db: f.db, projectRoot: f.repo, queueRowId: 55166, worktreeConfig: f.worktreeConfig, ownerIsLive: () => true });
    assert.equal(live.liveOwner, true);
    assert.ok(existsSync(run.provisioned.worktreePath));
    assert.equal(listDependencyPoolSlots(f.db, 'orbit').find(slot => slot.slot_id === run.ownership.slotId).state, 'owned');
    assert.equal(listIsolationTelemetry(f.db, { slug: 'orbit' })[0].eventType, 'cleanup-failure');
    clearRunOwnerProcess(f.db, 55166);
    const dead = await cleanupRunWorktree({ db: f.db, projectRoot: f.repo, queueRowId: 55166, worktreeConfig: f.worktreeConfig, ownerIsLive: () => false });
    assert.equal(dead.ok, true);
    assert.ok(existsSync(run.provisioned.worktreePath), 'warm slot remains provisioned; it is never force-deleted');
  } finally { f.close(); }
});

test('terminal cleanup ignores a stale provisioning PID after lifecycle ownership is cleared', async () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const run = claimSlot(f, 55169);
    bindRunOwnerProcess(f.db, 55169, process.pid);
    f.db.prepare(`UPDATE worktree_run_lifecycle
      SET owner_pid = NULL, owner_process_started_at = NULL
      WHERE queue_row_id = ?`).run(55169);

    const cleaned = await cleanupRunWorktree({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 55169,
      worktreeConfig: f.worktreeConfig,
      ownerIsLive: pid => Number(pid) === process.pid,
    });

    assert.equal(cleaned.ok, true);
    assert.equal(getRunLifecycle(f.db, 55169).state, RUN_LIFECYCLE_STATES.CLEANED);
    const slot = listDependencyPoolSlots(f.db, 'orbit')
      .find(entry => entry.slot_id === run.ownership.slotId);
    assert.equal(slot.state, 'available');
    assert.equal(slot.owner_queue_row_id, null);
    assert.equal(slot.owner_pid, null);
  } finally { f.close(); }
});

test('persistent service rooted in a dependency-pool slot blocks reset and slot reuse', async () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const run = claimSlot(f, 55170);
    clearRunOwnerProcess(f.db, 55170);
    const sentinel = join(run.provisioned.worktreePath, 'service-sentinel.txt');
    writeFileSync(sentinel, 'must survive blocked cleanup');
    const service = {
      manager: 'pm2',
      name: 'slot-service',
      cwd: run.provisioned.worktreePath,
      execPath: join(run.provisioned.worktreePath, 'server.js'),
      sources: ['live'],
    };

    const blocked = await cleanupRunWorktree({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 55170,
      worktreeConfig: f.worktreeConfig,
      ownerIsLive: () => false,
      detectPersistentServices: async () => ({ services: [service], diagnostics: [] }),
      log: () => {},
    });

    assert.equal(blocked.ok, false);
    assert.equal(blocked.persistentService, true);
    assert.equal(existsSync(sentinel), true, 'the pool slot must not be reset while a service references it');
    const held = listDependencyPoolSlots(f.db, 'orbit').find(slot => slot.slot_id === run.ownership.slotId);
    assert.equal(held.state, 'cleanup-pending');
    assert.equal(held.owner_queue_row_id, 55170);

    const released = await cleanupRunWorktree({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 55170,
      worktreeConfig: f.worktreeConfig,
      ownerIsLive: () => false,
      detectPersistentServices: async () => ({ services: [], diagnostics: [] }),
      log: () => {},
    });
    assert.equal(released.ok, true);
    assert.equal(existsSync(sentinel), false, 'ordinary slot reset resumes after the external service is gone');
  } finally { f.close(); }
});

test('terminal finalization quarantines instead of releasing while a service is rooted there', async () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const run = claimSlot(f, 55171);
    clearRunOwnerProcess(f.db, 55171);
    f.db.prepare("UPDATE prompts SET status = 'completed' WHERE id = 55171").run();
    const service = {
      manager: 'pm2',
      name: 'orbit-desktop',
      cwd: run.provisioned.worktreePath,
      execPath: join(run.provisioned.worktreePath, 'src', 'server.js'),
      sources: ['live'],
    };
    const returned = await cleanupRunWorktree({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 55171,
      worktreeConfig: f.worktreeConfig,
      ownerIsLive: () => false,
      detectPersistentServices: async () => ({ services: [service], diagnostics: [] }),
      log: () => {},
    });
    assert.equal(returned.ok, false, JSON.stringify(returned));
    assert.equal(returned.persistentService, true);
    const slot = listDependencyPoolSlots(f.db, 'orbit').find(item => item.slot_id === run.ownership.slotId);
    assert.equal(slot.state, 'cleanup-pending');
    assert.equal(slot.owner_queue_row_id, 55171);
    assert.equal(getRunLifecycle(f.db, 55171).state, RUN_LIFECYCLE_STATES.CLEANUP_PENDING);
    assert.ok(git(f.repo, ['show-ref', '--verify', `refs/heads/${run.ownership.runBranch}`]), 'run branch remains preserved');
  } finally { f.close(); }
});

test('terminal-owner wedge self-repairs and the queued prompt claims a released slot without operator action', async () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const finished = [55172, 55173, 55174].map(id => claimSlot(f, id));
    for (const id of [55172, 55173, 55174]) {
      clearRunOwnerProcess(f.db, id);
      f.db.prepare("UPDATE prompts SET status = 'completed' WHERE id = ?").run(id);
    }
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (55175, 'orbit', 'pending', '{}')").run();
    assert.equal(countAvailableDependencyPoolSlots(f.db, 'orbit'), 0);

    const sweep = await runSettlementJanitor({
      db: f.db,
      projectRootsBySlug: { orbit: f.repo },
      projectsBySlug: { orbit: { slug: 'orbit' } },
      worktreeConfigsBySlug: { orbit: f.worktreeConfig },
      checkCompletedIntegrationReachability: false,
      detectWorktreeProcesses: NO_ROOTED_PROCESSES,
      inspectSlotProtection: async () => ({
        rootedService: false,
        processes: [],
        unintegrated: false,
        diagnostics: [],
      }),
    });
    assert.equal(sweep.slotOwnershipReconciliation.repaired.length, 3, JSON.stringify(sweep));
    assert.equal(countAvailableDependencyPoolSlots(f.db, 'orbit'), 3);

    const hook = makeIsolationClaimHook({
      slug: 'orbit', projectRoot: f.repo, canonicalRef: 'refs/heads/master',
      baselineCommit: f.baselineCommit, dependencyMode: 'pool',
    });
    const queuedOwnership = hook(f.db, 55175);
    const launched = provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership: queuedOwnership });
    assert.equal(launched.pooled, true);
    assert.equal(listDependencyPoolSlots(f.db, 'orbit').filter(slot => slot.owner_queue_row_id === 55175).length, 1);
  } finally { f.close(); }
});

function makePoolSlotReusable(f, ownership) {
  f.db.prepare(`UPDATE worktree_dependency_pool SET state = 'available',
    owner_queue_row_id = NULL, owner_run_token = NULL, owner_pid = NULL,
    owner_process_started_at = NULL WHERE slug = 'orbit' AND slot_id = ?`)
    .run(ownership.slotId);
}

test('Prompt #6835: an unresolvable pooled HEAD is refused once at acquisition instead of retried', () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (68351, 'orbit', 'running', '{}')").run();
    const hook = makeIsolationClaimHook({
      slug: 'orbit', projectRoot: f.repo, canonicalRef: 'refs/heads/master',
      baselineCommit: f.baselineCommit, dependencyMode: 'pool',
    });
    const ownership = hook(f.db, 68351);
    git(ownership.worktreePath, ['symbolic-ref', 'HEAD', 'refs/heads/run/q6835-missing']);
    const calls = [];
    const runGit = (cwd, args, options) => {
      calls.push({ cwd, args: [...args], options });
      return gitResult(cwd, args);
    };

    assert.throws(
      () => provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership, runGit }),
      /unresolvable HEAD.*refusing acquisition until the pool slot is repaired/i,
    );

    assert.deepEqual(calls.map(call => call.args), [['rev-parse', '--verify', 'HEAD^{commit}']]);
    const slot = listDependencyPoolSlots(f.db, 'orbit').find(item => item.slot_id === ownership.slotId);
    assert.equal(slot.state, 'unavailable');
    assert.equal(slot.owner_queue_row_id, null);
    assert.equal(getRunLifecycle(f.db, 68351).state, RUN_LIFECYCLE_STATES.CLEANED);
  } finally { f.close(); }
});

test('Prompt #6835: terminal cleanup quarantines an unresolvable pooled HEAD without a retry loop', async () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const run = claimSlot(f, 68352);
    clearRunOwnerProcess(f.db, 68352);
    f.db.prepare("UPDATE prompts SET status = 'completed' WHERE id = 68352").run();
    git(run.provisioned.worktreePath, ['symbolic-ref', 'HEAD', 'refs/heads/run/q6835-missing']);
    const calls = [];
    const runGit = async (cwd, args, options) => {
      calls.push({ cwd, args: [...args], options });
      return gitResult(cwd, args);
    };

    const result = await cleanupRunWorktree({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 68352,
      worktreeConfig: f.worktreeConfig,
      ownerIsLive: () => false,
      runGit,
      detectPersistentServices: NO_ROOTED_PROCESSES,
      log: () => {},
    });

    assert.equal(result.ok, true);
    assert.equal(result.unresolvableHead, true);
    assert.equal(result.refusedUntilRepair, true);
    assert.deepEqual(calls.map(call => call.args), [['rev-parse', '--verify', 'HEAD^{commit}']]);
    const slot = listDependencyPoolSlots(f.db, 'orbit').find(item => item.slot_id === run.ownership.slotId);
    assert.equal(slot.state, 'unavailable');
    assert.equal(slot.owner_queue_row_id, null);
    assert.equal(getRunLifecycle(f.db, 68352).state, RUN_LIFECYCLE_STATES.CLEANED);
  } finally { f.close(); }
});

test('slot reuse salvages staged tracked content and records its ref on the previous row', () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const first = claimSlot(f, 55171);
    writeFileSync(join(first.provisioned.worktreePath, 'package-lock.json'), '{"staged":"pool-work"}\n');
    git(first.provisioned.worktreePath, ['add', '--', 'package-lock.json']);
    makePoolSlotReusable(f, first.ownership);

    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (55172, 'orbit', 'running', '{}')").run();
    const hook = makeIsolationClaimHook({ slug: 'orbit', projectRoot: f.repo, canonicalRef: 'refs/heads/master', baselineCommit: f.baselineCommit, dependencyMode: 'pool' });
    const secondOwnership = hook(f.db, 55172);
    const logs = [];
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership: secondOwnership, log: message => logs.push(message) });

    const previous = JSON.parse(f.db.prepare('SELECT metadata FROM prompts WHERE id = 55171').get().metadata);
    const salvage = previous.worktreePoolSalvage;
    assert.match(salvage.ref, /^refs\/salvage\/slot-1-q55171-/);
    assert.equal(git(f.repo, ['show', `${salvage.ref}:package-lock.json`]), '{"staged":"pool-work"}');
    assert.deepEqual(salvage.changedFiles, ['package-lock.json']);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /slot=1 previousQueueRowId=55171.*package-lock\.json/);
  } finally { f.close(); }
});

test('slot reuse salvages unstaged tracked modifications', () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const first = claimSlot(f, 55173);
    writeFileSync(join(first.provisioned.worktreePath, 'package.json'), '{"name":"pool-fixture","unstaged":true}\n');
    makePoolSlotReusable(f, first.ownership);

    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (55174, 'orbit', 'running', '{}')").run();
    const hook = makeIsolationClaimHook({ slug: 'orbit', projectRoot: f.repo, canonicalRef: 'refs/heads/master', baselineCommit: f.baselineCommit, dependencyMode: 'pool' });
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership: hook(f.db, 55174), log: () => {} });

    const salvage = JSON.parse(f.db.prepare('SELECT metadata FROM prompts WHERE id = 55173').get().metadata).worktreePoolSalvage;
    assert.equal(git(f.repo, ['show', `${salvage.ref}:package.json`]), '{"name":"pool-fixture","unstaged":true}');
  } finally { f.close(); }
});

test('clean pool slot reuse creates neither salvage ref nor log noise', () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const first = claimSlot(f, 55175);
    makePoolSlotReusable(f, first.ownership);
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (55176, 'orbit', 'running', '{}')").run();
    const hook = makeIsolationClaimHook({ slug: 'orbit', projectRoot: f.repo, canonicalRef: 'refs/heads/master', baselineCommit: f.baselineCommit, dependencyMode: 'pool' });
    const before = git(f.repo, ['for-each-ref', '--format=%(refname)', 'refs/salvage/slot-']);
    const logs = [];
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership: hook(f.db, 55176), log: message => logs.push(message) });
    assert.equal(git(f.repo, ['for-each-ref', '--format=%(refname)', 'refs/salvage/slot-']), before);
    assert.deepEqual(logs, []);
    assert.equal(JSON.parse(f.db.prepare('SELECT metadata FROM prompts WHERE id = 55175').get().metadata).worktreePoolSalvage, undefined);
  } finally { f.close(); }
});

test('recoverQueueRowBeforeClaim releases orphaned pool slot when lifecycle is CLEANED', async () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const claimed = claimSlot(f, 55177);
    // Simulate post-claim exit where lifecycle became CLEANED but slot remained owned
    transitionRunLifecycle(f.db, 55177, RUN_LIFECYCLE_STATES.CLEANED, { force: true });
    const slotBefore = f.db.prepare("SELECT state FROM worktree_dependency_pool WHERE owner_queue_row_id = 55177").get();
    assert.equal(slotBefore.state, 'owned');

    const result = await recoverQueueRowBeforeClaim({
      db: f.db, projectRoot: f.repo, queueRowId: 55177, worktreeConfig: f.worktreeConfig,
      detectWorktreeProcesses: NO_ROOTED_PROCESSES,
    });
    assert.equal(result.ok, true);

    const slotAfter = f.db.prepare("SELECT state, owner_queue_row_id FROM worktree_dependency_pool WHERE slot_id = ?").get(claimed.ownership.slotId);
    assert.equal(slotAfter.state, 'available');
    assert.equal(slotAfter.owner_queue_row_id, null);
  } finally { f.close(); }
});

test('runSettlementJanitor cleans non-advancing lifecycle lease for pending row', async () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (55178, 'orbit', 'pending', '{}')").run();
    const hook = makeIsolationClaimHook({ slug: 'orbit', projectRoot: f.repo, canonicalRef: 'refs/heads/master', baselineCommit: f.baselineCommit, dependencyMode: 'pool' });
    const ownership = hook(f.db, 55178);

    const slotBefore = f.db.prepare("SELECT state FROM worktree_dependency_pool WHERE owner_queue_row_id = 55178").get();
    assert.equal(slotBefore.state, 'owned');

    await runSettlementJanitor({
      db: f.db,
      projectRootsBySlug: { orbit: f.repo },
      projectsBySlug: { orbit: { slug: 'orbit' } },
      worktreeConfigsBySlug: { orbit: f.worktreeConfig },
      detectWorktreeProcesses: NO_ROOTED_PROCESSES,
    });

    const slotAfter = f.db.prepare("SELECT state FROM worktree_dependency_pool WHERE slot_id = ?").get(ownership.slotId);
    assert.equal(slotAfter.state, 'available');
  } finally { f.close(); }
});

test('post-claim pending fallback releases the slot and clears ownership (q10464/q10466 shape)', async () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const run = claimSlot(f, 10464);
    f.db.prepare("UPDATE prompts SET status = 'pending' WHERE id = 10464").run();
    clearRunOwnerProcess(f.db, 10464);

    const result = await recoverQueueRowBeforeClaim({
      db: f.db, projectRoot: f.repo, queueRowId: 10464,
      worktreeConfig: f.worktreeConfig,
      detectWorktreeProcesses: NO_ROOTED_PROCESSES,
    });

    assert.equal(result.ok, true);
    const slot = listDependencyPoolSlots(f.db, 'orbit').find(entry => entry.slot_id === run.ownership.slotId);
    assert.equal(slot.state, 'available');
    assert.equal(slot.owner_queue_row_id, null);
    assert.equal(slot.owner_run_token, null);
    assert.equal(JSON.parse(f.db.prepare('SELECT metadata FROM prompts WHERE id = 10464').get().metadata).worktreeRunOwnership, undefined);
  } finally { f.close(); }
});

test('post-claim retirement is idempotent and emits cleanup success once', async () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const run = claimSlot(f, 55179);
    clearRunOwnerProcess(f.db, 55179);
    const emitted = [];
    const args = {
      db: f.db, projectRoot: f.repo, queueRowId: 55179,
      worktreeConfig: f.worktreeConfig, ownerIsLive: false,
      detectWorktreeProcesses: NO_ROOTED_PROCESSES,
      emitTelemetry: event => emitted.push(event),
    };

    const first = await retireUnregisteredRunOwnership(args);
    const second = await retireUnregisteredRunOwnership(args);

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(second.alreadyRetired, true);
    const slot = listDependencyPoolSlots(f.db, 'orbit').find(entry => entry.slot_id === run.ownership.slotId);
    assert.equal(slot.state, 'available');
    assert.equal(slot.owner_queue_row_id, null);
    assert.equal(emitted.filter(event => event?.eventType === 'cleanup-success').length, 1);
  } finally { f.close(); }
});

test('concurrent duplicate post-claim retirements converge on one safe release', async () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const run = claimSlot(f, 55182);
    clearRunOwnerProcess(f.db, 55182);
    const emitted = [];
    let scans = 0;
    let releaseScan;
    const scanGate = new Promise(resolve => { releaseScan = resolve; });
    const detectWorktreeProcesses = async () => {
      scans += 1;
      await scanGate;
      return { processes: [], diagnostics: [] };
    };
    const args = {
      db: f.db, projectRoot: f.repo, queueRowId: 55182,
      worktreeConfig: f.worktreeConfig, ownerIsLive: false,
      detectWorktreeProcesses,
      emitTelemetry: event => emitted.push(event),
    };

    const first = retireUnregisteredRunOwnership(args);
    const second = retireUnregisteredRunOwnership(args);
    releaseScan();
    const results = await Promise.all([first, second]);

    assert.equal(results.every(result => result.ok), true, JSON.stringify(results));
    assert.equal(scans, 1, 'the duplicate caller joins the existing row-scoped retirement flight');
    const slot = listDependencyPoolSlots(f.db, 'orbit').find(entry => entry.slot_id === run.ownership.slotId);
    assert.equal(slot.state, 'available');
    assert.equal(slot.owner_queue_row_id, null);
    assert.equal(getRunLifecycle(f.db, 55182).state, RUN_LIFECYCLE_STATES.CLEANED);
    assert.equal(emitted.filter(event => event?.eventType === 'cleanup-success').length, 1);
  } finally { f.close(); }
});

test('post-claim retirement quarantines and escalates when a live process is rooted in the slot', async () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const run = claimSlot(f, 55180);
    clearRunOwnerProcess(f.db, 55180);
    const result = await retireUnregisteredRunOwnership({
      db: f.db, projectRoot: f.repo, queueRowId: 55180,
      worktreeConfig: f.worktreeConfig, ownerIsLive: false,
      detectWorktreeProcesses: async () => ({
        processes: [{ pid: 4242, command: 'node', cwd: run.provisioned.worktreePath }],
        diagnostics: [],
      }),
    });

    assert.equal(result.ok, false);
    assert.equal(result.quarantined, true);
    const slot = listDependencyPoolSlots(f.db, 'orbit').find(entry => entry.slot_id === run.ownership.slotId);
    assert.equal(slot.state, 'cleanup-pending');
    assert.equal(slot.owner_queue_row_id, 55180);
    assert.match(slot.last_error, /live process rooted/i);
    assert.equal(getRunLifecycle(f.db, 55180).state, RUN_LIFECYCLE_STATES.CLEANUP_PENDING);
    assert.equal(listIsolationTelemetry(f.db, { slug: 'orbit' }).filter(event => event.queueRowId === 55180 && event.eventType === 'cleanup-failure').length, 1);
  } finally { f.close(); }
});

test('post-claim retirement quarantines and escalates an unintegrated run branch', async () => {
  const f = fixture();
  try {
    provisionDependencyPool(f);
    const run = claimSlot(f, 55181);
    writeFileSync(join(run.provisioned.worktreePath, 'unintegrated.txt'), 'preserve me');
    git(run.provisioned.worktreePath, ['add', '--', 'unintegrated.txt']);
    git(run.provisioned.worktreePath, ['commit', '-m', 'unintegrated run work']);
    clearRunOwnerProcess(f.db, 55181);

    const result = await retireUnregisteredRunOwnership({
      db: f.db, projectRoot: f.repo, queueRowId: 55181,
      worktreeConfig: f.worktreeConfig, ownerIsLive: false,
      detectWorktreeProcesses: NO_ROOTED_PROCESSES,
    });

    assert.equal(result.ok, false);
    assert.equal(result.unintegratedRunBranch, true);
    const slot = listDependencyPoolSlots(f.db, 'orbit').find(entry => entry.slot_id === run.ownership.slotId);
    assert.equal(slot.state, 'cleanup-pending');
    assert.equal(slot.owner_queue_row_id, 55181);
    assert.match(slot.last_error, /never integrated/i);
    assert.notEqual(git(f.repo, ['branch', '--list', run.ownership.runBranch]), '');
  } finally { f.close(); }
});
