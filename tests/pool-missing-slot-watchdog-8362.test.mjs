// #8362 — two defects that fed each other on tellsafe q13010.
//
// 1. Dependency-pool slot 1 read `available` with no owner, but its folder (the
//    whole dependency-pool directory) was gone. Every launch claimed it, the
//    repair's parking inventory failed on the missing folder ("dirty-inventory-
//    failed ... refusing the destructive reset"), and the launch fell back to a
//    slow per-run install. A missing folder holds no work; an idle, unowned
//    slot in that state is absent capacity and is recorded `reclaimed` where
//    assignment/repair discovers it, so on-demand provisioning rebuilds it.
//
// 2. That fallback released the claimed slot through the absent-worktree
//    retirement, which settled the STILL-LIVE launch attempt as
//    `launch_abandoned`. The next queue poll applied it, the row went back to
//    pending mid worktree_preparation, the live attempt died entering
//    git_identity_acl, and the watchdogs re-dispatched the "stale" row forever
//    with launch_failure_count 0. A continuing attempt now keeps its claim, so
//    the watchdogs only ever see it as live; a settled attempt is still stale.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { registerManagedWorktreeLocation } from '../src/managed-worktree-locations.js';
import { inspectWorkingCopies } from '../src/working-copy-space.js';
import {
  DEPENDENCY_POOL_WORKER_RESULT_MARKER,
  ensureRunLifecycleSchema,
  makeIsolationClaimHook,
  provisionDependencyPool,
  provisionDependencyPoolAsync,
  reclaimAbsentPoolSlotAsync,
  repairDependencyPoolSlotAsync,
  retireUnregisteredRunOwnership,
  _immediateTransaction,
} from '../src/worktree-run-isolation.js';
import {
  ensureLaunchAttemptSchema,
  getLaunchAttempt,
  hasUnsettledLaunchAttempt,
  insertClaimedLaunchAttempt,
  listPendingLaunchAttemptApplications,
  recordLaunchAttemptOutcome,
} from '../src/launch-attempt-settlement.js';
import { selectStaleWatchdogEntries } from '../src/queue-spawn-watchdog.js';
import { DEFAULT_SYNC_SUBPROCESS_TIMEOUT_MS } from '../src/instrumented-child-process.js';

function gitResult(cwd, args, options = {}) {
  const child = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: DEFAULT_SYNC_SUBPROCESS_TIMEOUT_MS,
    env: { ...process.env, ORBIT_TEST_DISABLE_GIT_HOOKS: '1' },
  });
  return { ok: child.status === 0, status: child.status,
    stdout: options.trimOutput === false ? String(child.stdout || '') : String(child.stdout || '').trim(),
    stderr: String(child.stderr || child.error?.message || '') };
}
const runGitAsync = async (...args) => gitResult(...args);
function git(cwd, args) {
  const result = gitResult(cwd, args);
  assert.equal(result.ok, true, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}
const registered = (projectRoot, path) => git(projectRoot, ['worktree', 'list', '--porcelain'])
  .split(/\r?\n/).some(line => line.startsWith('worktree ')
    && resolve(line.slice(9)).toLowerCase() === resolve(path).toLowerCase());

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-pool-missing-8362-'));
  const projectRoot = join(directory, 'project');
  mkdirSync(projectRoot);
  git(projectRoot, ['init', '-b', 'master']);
  git(projectRoot, ['config', 'user.name', 'Orbit Test']);
  git(projectRoot, ['config', 'user.email', 'orbit-test@example.invalid']);
  writeFileSync(join(projectRoot, '.gitignore'), 'node_modules/\n.orbit/\n.worktrees/\n');
  writeFileSync(join(projectRoot, 'source.txt'), 'original\n');
  writeFileSync(join(projectRoot, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(projectRoot, 'package-lock.json'), '{"lockfileVersion":3}\n');
  writeFileSync(join(projectRoot, 'provision.mjs'), "import {mkdirSync,writeFileSync} from 'node:fs';mkdirSync('node_modules',{recursive:true});writeFileSync('node_modules/pkg','packages');");
  git(projectRoot, ['add', '.']);
  git(projectRoot, ['commit', '-m', 'baseline']);
  const baselineCommit = git(projectRoot, ['rev-parse', 'HEAD']);
  const registration = registerManagedWorktreeLocation(projectRoot, { projectId: 'pool-missing-8362', externalRoot: join(directory, 'copies') });
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
    launch_attempt_id TEXT, sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER,
    prompt_number TEXT, content TEXT, created_at TEXT)`);
  ensureRunLifecycleSchema(db);
  ensureLaunchAttemptSchema(db);
  const worktreeConfig = { isolation: 'required', dependencyMode: 'pool', canarySlots: 2,
    nativeRuntime: 'node', nativeModules: [], provision: { command: process.execPath, args: ['provision.mjs'] } };
  const f = { db, projectRoot, directory, baselineCommit, registration, worktreeConfig, slug: 'fixture' };
  f.slotPath = (slotId = 1) => join(registration.root, 'dependency-pool', `slot-${slotId}`);
  // A provisioned, registered slot whose folder is then deleted out from under
  // Orbit, leaving its Git registration behind: the tellsafe slot-1 shape.
  f.slot = (slotId = 1, { remove = true, state = 'available' } = {}) => {
    const path = f.slotPath(slotId);
    git(projectRoot, ['worktree', 'add', '--detach', path, baselineCommit]);
    mkdirSync(join(path, 'node_modules'));
    writeFileSync(join(path, 'node_modules', 'pkg'), 'package bytes');
    db.prepare(`INSERT INTO worktree_dependency_pool (slug, slot_id, worktree_path, state, created_at, updated_at)
      VALUES ('fixture', ?, ?, ?, 'fixture', 'fixture')`).run(slotId, path, state);
    if (remove) rmSync(path, { recursive: true, force: true });
    return path;
  };
  f.row = (id) => db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?').get('fixture', id);
  t.after(() => {
    db.close();
    assert.equal(resolve(directory).startsWith(resolve(tmpdir())), true);
    rmSync(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });
  return f;
}

// Runs the real worker body (provisionDependencyPool) in-process against the
// fixture database instead of spawning a second Electron process.
function inProcessWorker(f, calls) {
  return (_execPath, _args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr.setEncoding = () => {};
    child.stdin = { once() {}, end(raw) {
      const payload = JSON.parse(raw);
      calls.push(payload);
      setImmediate(() => {
        let envelope;
        try {
          envelope = { ok: true, result: provisionDependencyPool({ db: f.db, slug: payload.slug,
            projectRoot: payload.projectRoot, baselineCommit: payload.baselineCommit,
            worktreeConfig: payload.worktreeConfig, queueRowId: payload.queueRowId,
            runGit: gitResult, verifyNative: () => ({ ok: true }) }) };
        } catch (error) { envelope = { ok: false, error: error.message }; }
        child.stdout.emit('data', `${DEPENDENCY_POOL_WORKER_RESULT_MARKER}${JSON.stringify(envelope)}\n`);
        child.emit('close', envelope.ok ? 0 : 1, null);
      });
    } };
    return child;
  };
}

const provisionArgs = (f, calls, extra = {}) => ({
  db: f.db, dbPath: join(f.directory, 'unused-queue.db'), slug: f.slug, projectRoot: f.projectRoot,
  baselineCommit: f.baselineCommit, worktreeConfig: f.worktreeConfig, runGit: runGitAsync,
  spawnImpl: inProcessWorker(f, calls), ...extra,
});

// ── (a) absent, unowned, available slot ─────────────────────────────────────

test('(a) a missing-folder unowned available slot is reclaimed and provisioned for a concrete run', async t => {
  const f = fixture(t);
  const path = f.slot(1);
  assert.equal(existsSync(path), false);
  assert.equal(registered(f.projectRoot, path), true, 'fixture leaves the stale Git registration behind');
  f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (2, 'fixture', 'pending', '{}')").run();

  const calls = [];
  const result = await provisionDependencyPoolAsync(provisionArgs(f, calls, { queueRowId: 2 }));
  assert.equal(calls.length, 1, 'assignment provisions the reclaimed slot on demand instead of refusing');
  assert.equal(calls[0].queueRowId, 2);
  assert.equal(result.provisioned, 1, JSON.stringify(result));
  const slot = f.row(1);
  assert.equal(slot.state, 'available', slot.last_error || '');
  assert.equal(existsSync(join(path, 'node_modules', 'pkg')), true, 'the slot was rebuilt in place');
  assert.equal(registered(f.projectRoot, path), true, 'the rebuilt copy is a live registration again');

  // The rebuilt slot is claimable by the ordinary claim hook.
  f.db.prepare("UPDATE prompts SET status = 'launching', launch_attempt_id = 'attempt-a' WHERE id = 2").run();
  const ownership = _immediateTransaction(f.db, () => makeIsolationClaimHook({ ...f,
    canonicalRef: 'refs/heads/master', dependencyMode: 'pool', poolSlotLimit: 2 })(f.db, 2));
  assert.equal(ownership.slotId, 1);
  assert.equal(f.row(1).state, 'owned');
});

test('(a) without a concrete run the absent slot is recorded reclaimed and assignment falls through normally', async t => {
  const f = fixture(t);
  const path = f.slot(1);
  const calls = [];
  const result = await provisionDependencyPoolAsync(provisionArgs(f, calls));
  assert.equal(calls.length, 0, 'reclaimed capacity stays absent until a run needs it');
  assert.equal(result.reused, true);
  const slot = f.row(1);
  assert.equal(slot.state, 'reclaimed');
  assert.equal(slot.owner_queue_row_id, null);
  assert.equal(slot.repair_token, null);
  assert.equal(registered(f.projectRoot, path), false, 'the stale Git registration was pruned');
  // The claim hook never hands out the absent slot; capacity is honestly empty.
  f.db.prepare("INSERT INTO prompts (id, project, status, metadata, launch_attempt_id) VALUES (3, 'fixture', 'launching', '{}', 'attempt-b')").run();
  assert.throws(() => _immediateTransaction(f.db, () => makeIsolationClaimHook({ ...f,
    canonicalRef: 'refs/heads/master', dependencyMode: 'pool', poolSlotLimit: 2 })(f.db, 3)), /capacity exhausted/);
});

test('(a) the idle repair path records an absent slot reclaimed instead of failing its inventory', async t => {
  const f = fixture(t);
  f.slot(1, { state: 'unavailable' });
  const result = await repairDependencyPoolSlotAsync({
    db: f.db, slot: f.row(1), projectRoot: f.projectRoot, baselineCommit: f.baselineCommit,
    worktreeConfig: f.worktreeConfig, runGit: runGitAsync, log: () => {},
    detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
  });
  assert.equal(result.reclaimed, true);
  assert.equal(f.row(1).state, 'reclaimed');
  assert.equal(f.row(1).repair_token, null);
});

test('(a) the working-copies view reports an absent slot as already gone, not unreadable', async t => {
  const f = fixture(t);
  const path = f.slot(1);
  const view = await inspectWorkingCopies({ ...f, runGit: runGitAsync,
    detectProcesses: async () => ({ processes: [], diagnostics: [] }), measure: false });
  const copy = view.copies.find(row => resolve(row.path).toLowerCase() === resolve(path).toLowerCase());
  assert.ok(copy, JSON.stringify(view.copies));
  assert.equal(copy.reason, 'absent', JSON.stringify(copy));
  assert.notEqual(copy.reason, 'unreadable');
  assert.equal(copy.eligible, false);
  assert.match(copy.message, /Already removed/);
  assert.equal(copy.reclaimableBytes, 0);
  assert.equal(f.row(1).state, 'available', 'viewing never mutates the slot');
});

// ── (b) protection is unchanged ─────────────────────────────────────────────

test('(b) an owned slot with a missing folder keeps protection', async t => {
  const f = fixture(t);
  f.slot(1);
  f.db.prepare("UPDATE worktree_dependency_pool SET state = 'owned', owner_queue_row_id = 9, owner_run_token = 'run-9' WHERE slot_id = 1").run();
  const result = await reclaimAbsentPoolSlotAsync({ db: f.db, slug: f.slug, slotId: 1, projectRoot: f.projectRoot, runGit: runGitAsync, log: () => {} });
  assert.equal(result.reclaimed, false);
  assert.equal(f.row(1).state, 'owned');
  assert.equal(f.row(1).owner_queue_row_id, 9);
  // The owning launch's repair still refuses the destructive reset, as before.
  const slot = f.row(1);
  await assert.rejects(repairDependencyPoolSlotAsync({
    db: f.db, slot, projectRoot: f.projectRoot, baselineCommit: f.baselineCommit,
    worktreeConfig: f.worktreeConfig, runGit: runGitAsync, log: () => {},
    ownership: { queueRowId: 9, runToken: 'run-9' },
    detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
  }), error => error.code === 'POOL_REPAIR_FAILED' && /refusing the destructive reset/.test(error.message));
  assert.notEqual(f.row(1).state, 'reclaimed');
  assert.equal(f.row(1).owner_queue_row_id, 9);
});

test('(b) a slot whose registered worktree directory exists is not reclaimed', async t => {
  const f = fixture(t);
  const path = f.slot(1, { remove: false });
  const calls = [];
  const result = await reclaimAbsentPoolSlotAsync({ db: f.db, slug: f.slug, slotId: 1, projectRoot: f.projectRoot, runGit: runGitAsync, log: () => {} });
  assert.deepEqual(result, { reclaimed: false, reason: 'present' });
  assert.equal(f.row(1).state, 'available');
  assert.equal(registered(f.projectRoot, path), true);
  assert.equal(calls.length, 0);
});

test('(b) a live owner pid or an active repair keeps an absent slot protected', async t => {
  const f = fixture(t);
  const path = f.slot(1);
  f.db.prepare('UPDATE worktree_dependency_pool SET owner_pid = ? WHERE slot_id = 1').run(process.pid);
  let result = await reclaimAbsentPoolSlotAsync({ db: f.db, slug: f.slug, slotId: 1, projectRoot: f.projectRoot, runGit: runGitAsync, log: () => {} });
  assert.equal(result.reclaimed, false);
  assert.equal(f.row(1).state, 'available');
  f.db.prepare("UPDATE worktree_dependency_pool SET owner_pid = NULL, repair_token = 'repair-live', repair_owner_pid = ? WHERE slot_id = 1").run(process.pid);
  result = await reclaimAbsentPoolSlotAsync({ db: f.db, slug: f.slug, slotId: 1, projectRoot: f.projectRoot, runGit: runGitAsync, log: () => {} });
  assert.equal(result.reclaimed, false);
  assert.equal(f.row(1).state, 'available');
  assert.equal(registered(f.projectRoot, path), true, 'nothing was pruned for a protected slot');
});

// ── (c)/(d) the watchdog and the live launch attempt ────────────────────────

// The pool fallback's state at the moment it releases its claimed slot: the
// row is launching under a live claimed attempt, owns slot 1, and the slot's
// folder is absent and unregistered.
function claimedAttemptFixture(t) {
  const f = fixture(t);
  const path = f.slotPath(1);
  const rowId = 13010;
  const attemptId = 'attempt-live-13010';
  const ownership = { slug: f.slug, queueRowId: rowId, runToken: 'run-13010', launchAttemptId: attemptId,
    runBranch: `run/q${rowId}`, baselineCommit: f.baselineCommit, worktreePath: path, slotId: 1 };
  const createdAt = new Date(Date.now() - 30 * 60_000).toISOString();
  f.db.prepare(`INSERT INTO prompts (id, project, status, metadata, launch_attempt_id, created_at)
    VALUES (?, 'fixture', 'launching', ?, ?, ?)`).run(rowId, JSON.stringify({ worktreeRunOwnership: ownership }), attemptId, createdAt);
  f.db.prepare(`INSERT INTO worktree_dependency_pool (slug, slot_id, worktree_path, state, owner_queue_row_id,
      owner_run_token, created_at, updated_at) VALUES ('fixture', 1, ?, 'owned', ?, 'run-13010', 'fixture', 'fixture')`)
    .run(path, rowId);
  const now = new Date().toISOString();
  f.db.prepare(`INSERT INTO worktree_run_lifecycle (queue_row_id, slug, state, ownership_json, owner_pid,
      owner_process_started_at, created_at, updated_at) VALUES (?, 'fixture', 'provisioning', ?, NULL, NULL, ?, ?)`)
    .run(rowId, JSON.stringify(ownership), now, now);
  insertClaimedLaunchAttempt(f.db, { queueRowId: rowId, launchAttemptId: attemptId });
  const retire = (extra = {}) => retireUnregisteredRunOwnership({
    db: f.db, projectRoot: f.projectRoot, queueRowId: rowId, expectedOwnership: ownership,
    worktreeConfig: f.worktreeConfig, runGit: runGitAsync, nullOwnerGraceMs: 0,
    emitTelemetry: () => {}, log: () => {}, ...extra,
  });
  const watchdogPick = () => selectStaleWatchdogEntries(
    // The stale watchdog reads pending rows; offer this row as if it were one,
    // which is exactly what the falsely applied abandonment produced live.
    [{ id: rowId, created_at: createdAt }],
    { now: Date.now(), thresholdMs: 5 * 60_000, hasActiveLaunchAttempt: id => hasUnsettledLaunchAttempt(f.db, id) },
  );
  return { ...f, rowId, attemptId, ownership, retire, watchdogPick };
}

test('(c) the pool fallback keeps its live attempt, so the watchdog does not re-dispatch it mid worktree_preparation', async t => {
  const f = claimedAttemptFixture(t);
  const retired = await f.retire({ retainLaunchAttempt: true });
  assert.equal(retired.ok, true, JSON.stringify(retired));
  assert.equal(retired.retired, true);
  const attempt = getLaunchAttempt(f.db, f.rowId, f.attemptId);
  assert.equal(attempt.state, 'claimed', 'the continuing launch still owns its attempt');
  assert.equal(listPendingLaunchAttemptApplications(f.db).length, 0, 'no abandonment is queued for the next poll to apply');
  assert.equal(hasUnsettledLaunchAttempt(f.db, f.rowId), true);
  assert.deepEqual(f.watchdogPick(), [], 'a live attempt in worktree_preparation is not stale');
  // The slot claim itself was released for the plain-worktree fallback.
  assert.equal(f.row(1).owner_queue_row_id, null);
  // And the fallback's own re-claim is not refused as "an unsettled prior attempt".
  const plain = _immediateTransaction(f.db, () => makeIsolationClaimHook({ ...f,
    canonicalRef: 'refs/heads/master', dependencyMode: 'install' })(f.db, f.rowId));
  assert.ok(plain?.runToken, 'the plain-worktree ownership was reserved under the same attempt');
  assert.ok(!plain.slotId);
  assert.equal(plain.launchAttemptId, f.attemptId);
});

test('(c) an unreadable attempt record is never treated as stale', () => {
  const picked = selectStaleWatchdogEntries([{ id: 1, created_at: new Date(0).toISOString() }], {
    now: Date.now(), thresholdMs: 1, hasActiveLaunchAttempt: () => { throw new Error('database is locked'); },
  });
  assert.deepEqual(picked, []);
});

test('(d) a genuinely stale attempt is still settled and re-dispatched', async t => {
  const f = claimedAttemptFixture(t);
  // An exit caller (dead owner / abandoned recovery) settles the exact attempt
  // through the unchanged absent-ownership authority.
  const retired = await f.retire();
  assert.equal(retired.ok, true, JSON.stringify(retired));
  assert.equal(getLaunchAttempt(f.db, f.rowId, f.attemptId).state, 'launch_abandoned');
  assert.equal(hasUnsettledLaunchAttempt(f.db, f.rowId), false);
  assert.deepEqual(f.watchdogPick().map(entry => entry.id), [f.rowId]);
});

test('(d) a fired-and-settled stage deadline makes the row stale again', async t => {
  const f = claimedAttemptFixture(t);
  assert.deepEqual(f.watchdogPick(), [], 'live before the deadline settles');
  const settled = recordLaunchAttemptOutcome(f.db, { queueRowId: f.rowId, launchAttemptId: f.attemptId,
    outcome: 'launch_released', failureReason: 'Launch stage "worktree_preparation" timed out after 240000ms before process registration.',
    failureStage: 'worktree_preparation' });
  assert.equal(settled.ok, true, JSON.stringify(settled));
  assert.deepEqual(f.watchdogPick().map(entry => entry.id), [f.rowId]);
  // Young rows are never stale regardless of attempt state.
  assert.deepEqual(selectStaleWatchdogEntries([{ id: f.rowId, created_at: new Date().toISOString() }], {
    now: Date.now(), thresholdMs: 5 * 60_000, hasActiveLaunchAttempt: () => false }), []);
});
