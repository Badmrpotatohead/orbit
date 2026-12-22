// #8368 — dependency-pool slots leaked to dead rows, and waits that burned retries.
//
// Live evidence (orbit, Oct 23): slots 1, 2 and 5 sat `unavailable`, each owned
// by a launch_failed/superseded row (q13029, q13022, q13019), and no operator
// tool could free them. The bug class recurred five times (q12984, q13007,
// q13019, q13022, q13029). Separately, #8365 and tellsafe #259 went
// launch_failed after three `dependency-recovery` waits for a slot that was
// legitimately busy or being rebuilt for someone else.
//
// Each case below reproduces one live shape against real Git worktrees and the
// production entry points, and fails on master:
//   (a) q13019/q13022: preparation trips over the slot's own new claim, then
//       cleanup and every retry refuse the previous holder's marker;
//   (b) q13029: an earlier attempt's marker strands a slot held by a row that
//       has since been superseded by a successor retry;
//   (c) the operator release of an `unavailable` slot owned by a terminal row;
//   (d) #259/#8365: a row waits while the only built slot is busy preparing and
//       the rest are reclaimed; it must not burn retries, and must rebuild one;
//   (e) negatives: a live or unknown owner, and material work, stay protected;
//   (f) dispatch never claims a row while every slot is leaked or owned, and
//       admits it the moment one frees;
//   (g) a pool of only reclaimed slots is still dispatchable and rebuilds one.
//
// New exports are read through module namespaces so that, on master, each case
// fails on its own assertion rather than the whole file failing to link.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as iso from '../src/worktree-run-isolation.js';
import * as capacity from '../src/project-slot-capacity.js';
import { advanceLaunchDeferral } from '../src/launch-preflight-policy.js';
import { runMechanicalStallOperatorAction } from '../src/mechanical-stall-healer.js';
import { POOL_OWNER_MARKER } from '../src/pool-owner-file-contract.js';
import { releaseDependencyPoolSlotToAvailable } from '../src/dependency-pool-slot-release.js';
import { PROCESS_IDENTITY_RESULTS as ID } from '../src/process-identity-authority.js';
import { DEAD_PID, clearProcesses, clearServices, gitResult, runGit, git, fixture, finishedPreviousHolder,
  provisionRunWorktree, cleanupArgs, assertReleased } from './helpers/slot-leak-8368-fixture.mjs';
// The ten-round stress case lives in slot-leak-8368-rounds.stress.test.mjs.

// ── (a) q13019 / q13022 ──────────────────────────────────────────────────────

test('(a) a new holder prepares a slot whose previous, finished holder left its marker and scratch', async t => {
  const f = fixture(t);
  const marker = finishedPreviousHolder(f);
  f.addRow(102, 'launching', { launchAttemptId: 'attempt-r' });
  f.attempt(102, 'attempt-r', 'claimed');
  const ownership = f.ownership(102, 'run-r', 'attempt-r');
  const path = f.buildSlot(1, { state: 'owned', owner: ownership, ownerPid: process.pid, marker });
  f.lifecycleRow(ownership, 'provisioning', process.pid);

  // Master: "Keeping slot 1's worktree and scratch files: slot ownership
  // changed or a slot operation is still active" — the holder's own claim —
  // and the slot is left `unavailable` with q102 as its owner.
  const provisioned = await provisionRunWorktree(f, ownership);
  assert.equal(provisioned.pooled, true);
  const slot = f.row(1);
  assert.equal(slot.state, 'owned', slot.last_error || '');
  assert.equal(slot.owner_queue_row_id, 102);
  assert.equal(existsSync(join(path, '.orbit', 'tmp', 'scratch.txt')), false, 'the finished holder\'s scratch was disposed');
  assert.equal(JSON.parse(readFileSync(join(path, POOL_OWNER_MARKER), 'utf8')).queueRowId, 102);
  assert.equal(git(path, ['symbolic-ref', '--short', 'HEAD']), 'run/q102');
});

test('(a) the leaked shape is retired by the same row\'s retry and returned by terminal cleanup', async t => {
  // The exact state master leaves behind: slot `unavailable`, owned by the row
  // whose preparation failed, previous holder's marker still on disk.
  for (const phase of ['retry', 'terminal']) {
    const f = fixture(t);
    const marker = finishedPreviousHolder(f);
    const ownership = f.ownership(102, 'run-r', 'attempt-r');
    f.addRow(102, phase === 'retry' ? 'retrying' : 'launch_failed');
    f.attempt(102, 'attempt-r', 'launch_released', { restoreStatus: 'retrying', incrementFailure: false },
      { failureStage: 'run-provision' });
    f.buildSlot(1, { state: 'unavailable', owner: ownership, marker });
    f.db.prepare(`UPDATE worktree_dependency_pool SET last_error = ? WHERE slot_id = 1`)
      .run("Keeping slot 1's worktree and scratch files: slot ownership changed or a slot operation is still active.");
    f.lifecycleRow(ownership, 'cleanup-pending');

    // Master: "Keeping the worktree and files for q102: owner marker belongs to
    // another attempt" on every retry (stage-stale-row-ownership), and the same
    // refusal from the cleanup sweep once the row went launch_failed.
    const result = phase === 'retry'
      ? await iso.retireUnregisteredRunOwnership(cleanupArgs(f, 102, { worktreeConfig: f.worktreeConfig }))
      : await iso.cleanupRunWorktree(cleanupArgs(f, 102));
    assert.equal(result.ok, true, `${phase}: ${JSON.stringify(result)}`);
    assertReleased(f, 1, phase);
    assert.equal(f.lifecycle(102).state, 'cleaned', phase);
  }
});

// ── (b) q13029 ───────────────────────────────────────────────────────────────

test('(b) an earlier settled attempt of the same row does not block that row\'s next attempt', async t => {
  const f = fixture(t);
  // Attempt 1 timed out at session_bootstrap after preparing the slot; the
  // row's attempt 2 now holds the slot and prepares it again.
  f.addRow(201, 'launching', { launchAttemptId: 'attempt-2' });
  f.attempt(201, 'attempt-1', 'launch_released', { failureClass: 'stage_timeout', operationSettled: false,
    childExitConfirmed: true }, { failureStage: 'session_bootstrap' });
  f.attempt(201, 'attempt-2', 'claimed');
  const first = f.ownership(201, 'run-1', 'attempt-1');
  const second = f.ownership(201, 'run-2', 'attempt-2');
  const path = f.buildSlot(1, { state: 'owned', owner: second, ownerPid: process.pid, marker: {
    queueRowId: 201, runToken: first.runToken, launchAttemptId: first.launchAttemptId, ownerRole: 'provisioner',
    slotId: 1, ownerPid: DEAD_PID, ownerProcessStartedAt: `${DEAD_PID}:2026-10-23T02:05:41.540Z` } });
  f.lifecycleRow(second, 'provisioning', process.pid);

  // Master: "previous run q201 has no confirmed finished attempt".
  const provisioned = await provisionRunWorktree(f, second);
  assert.equal(provisioned.pooled, true);
  assert.equal(f.row(1).state, 'owned', f.row(1).last_error || '');
  assert.equal(JSON.parse(readFileSync(join(path, POOL_OWNER_MARKER), 'utf8')).runToken, 'run-2');
});

test('(b) a slot held by a superseded row with a successor retry is returned by the existing sweep', async t => {
  const f = fixture(t);
  f.addRow(201, 'superseded');
  f.addRow(202, 'pending', { retryOf: 201 });
  f.attempt(201, 'attempt-1', 'launch_released', { failureClass: 'stage_timeout', operationSettled: false,
    childExitConfirmed: true }, { failureStage: 'session_bootstrap' });
  f.attempt(201, 'attempt-2', 'launch_released', { restoreStatus: 'retrying', incrementFailure: false },
    { failureStage: 'run-provision' });
  const first = f.ownership(201, 'run-1', 'attempt-1');
  const second = f.ownership(201, 'run-2', 'attempt-2');
  f.buildSlot(1, { state: 'unavailable', owner: second, marker: {
    queueRowId: 201, runToken: first.runToken, launchAttemptId: first.launchAttemptId, ownerRole: 'provisioner',
    slotId: 1, ownerPid: DEAD_PID, ownerProcessStartedAt: `${DEAD_PID}:2026-10-23T02:05:41.540Z` } });
  f.lifecycleRow(second, 'cleanup-pending');

  const sweep = await iso.sweepRunWorktrees({ db: f.db, projectRootsBySlug: { [f.slug]: f.projectRoot },
    verifyOwner: async () => ID.DEAD, runGit, log: () => {}, minAgeMs: 0,
    worktreeConfigsBySlug: { [f.slug]: f.worktreeConfig } });
  assert.deepEqual(sweep.reaped, [201], JSON.stringify(sweep));
  assertReleased(f, 1, 'superseded holder');
  assert.equal(f.prompt(202).status, 'pending', 'the successor is untouched');
});

// ── (c) operator release ─────────────────────────────────────────────────────

test('(c) the operator release covers an `unavailable` slot owned by a terminal row', async t => {
  const f = fixture(t);
  const marker = finishedPreviousHolder(f);
  const ownership = f.ownership(301, 'run-301', 'attempt-301');
  f.addRow(301, 'launch_failed');
  f.attempt(301, 'attempt-301', 'launch_released', { restoreStatus: 'retrying' }, { failureStage: 'run-provision' });
  f.buildSlot(1, { state: 'unavailable', owner: ownership, marker });
  f.lifecycleRow(ownership, 'cleanup-pending');

  // Master: operator-target-not-eligible (only owned/cleanup-pending/blocked).
  const result = await runMechanicalStallOperatorAction({ db: f.db, runGit,
    projectRootsBySlug: { [f.slug]: f.projectRoot }, canonicalRefsBySlug: { [f.slug]: 'refs/heads/master' },
    verifyOwner: async () => ID.DEAD, detectWorktreeProcesses: clearProcesses, detectPersistentServices: clearServices,
    operatorAction: { type: 'terminal-pool-slot', project: f.slug, queueRowId: 301, resourceId: 1,
      confirmedEntity: `RELEASE ${f.slug}/slot-1 q301` } });
  assert.ok(result.repaired, JSON.stringify(result.alarms));
  assert.equal(f.row(1).state, 'available');
  assert.equal(f.row(1).owner_queue_row_id, null);
  assert.equal(f.lifecycle(301).state, 'cleaned');
});

// ── (d) #259 / #8365 ─────────────────────────────────────────────────────────

function inProcessWorker(f, calls) {
  return () => {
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
          envelope = { ok: true, result: iso.provisionDependencyPool({ db: f.db, slug: payload.slug,
            projectRoot: payload.projectRoot, baselineCommit: payload.baselineCommit,
            worktreeConfig: payload.worktreeConfig, queueRowId: payload.queueRowId,
            runGit: gitResult, verifyNative: () => ({ ok: true }), log: () => {} }) };
        } catch (error) { envelope = { ok: false, error: error.message }; }
        child.stdout.emit('data', `${iso.DEPENDENCY_POOL_WORKER_RESULT_MARKER}${JSON.stringify(envelope)}\n`);
        child.emit('close', envelope.ok ? 0 : 1, null);
      });
    } };
    return child;
  };
}

test('(d) a concrete run rebuilds a reclaimed slot instead of waiting on one busy preparing for another row', async t => {
  const f = fixture(t, { slots: 3, canarySlots: 3 });
  // tellsafe #259: slot 1 is being rebuilt under another repair; 2-3 reclaimed.
  f.buildSlot(1, { state: 'preparing', scratch: false });
  f.db.prepare(`UPDATE worktree_dependency_pool SET repair_token = 'repair-other', repair_owner_pid = ?,
    repair_started_at = ?, repair_expires_at = ? WHERE slot_id = 1`)
    .run(process.pid, new Date().toISOString(), new Date(Date.now() + 3_600_000).toISOString());
  f.emptySlot(2, 'reclaimed');
  f.emptySlot(3, 'reclaimed');
  f.addRow(400, 'pending');

  const gate = capacity.poolSlotDispatchGate?.({ db: f.db, slug: f.slug, projectEntry: f.projectEntry, row: f.prompt(400) });
  assert.equal(gate?.allowed, true, 'reclaimed capacity is obtainable on demand');

  const calls = [];
  await iso.provisionDependencyPoolAsync({ db: f.db, dbPath: join(f.directory, 'unused.db'), slug: f.slug,
    projectRoot: f.projectRoot, baselineCommit: f.baselineCommit, worktreeConfig: f.worktreeConfig,
    runGit, spawnImpl: inProcessWorker(f, calls), queueRowId: 400 });
  assert.equal(calls.length, 1);
  const available = f.db.prepare("SELECT slot_id FROM worktree_dependency_pool WHERE state = 'available'").all();
  // Master: demand selects busy slot 1, the worker coalesces onto its repair,
  // and the row finds no claimable slot ("No compatible dependency-pool slot").
  assert.deepEqual(available.map(row => row.slot_id), [2]);
  assert.equal(f.row(1).repair_token, 'repair-other', 'the other row\'s repair is untouched');
  assert.equal(existsSync(join(f.slotPath(2), 'node_modules', 'pkg')), true);
});

test('(d) waiting at dependency-recovery for busy capacity never spends the retry budget', async () => {
  const spawn = await import('../src/spawn/spawn-claude-code.js');
  const wait = spawn.POOL_CAPACITY_WAIT_DEFERRAL;
  assert.equal(wait?.consumeRetryBudget, false, 'capacity waits are declared non-consuming');
  let deferral = null;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    deferral = advanceLaunchDeferral(deferral, { gate: 'dependency-recovery',
      reason: 'No compatible dependency-pool slot is available.', ...wait });
    assert.equal(deferral.surfaced, false, `wait ${attempt + 1} must not surface launch_failed`);
  }
  assert.equal(deferral.retryBudgetCount, 0);
  // A genuine hard failure keeps its cap.
  let hard = null;
  for (let attempt = 0; attempt < 3; attempt += 1) hard = advanceLaunchDeferral(hard, { gate: 'stale-row-ownership', reason: 'hard' });
  assert.equal(hard.surfaced, true);
  // The spawn path routes only capacity waits through the non-consuming policy.
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const block = source.slice(source.indexOf("gate: 'dependency-recovery'"), source.indexOf("gate: 'dependency-recovery'") + 400);
  assert.match(block, /_poolRecoveryWaitsForCapacity \? POOL_CAPACITY_WAIT_DEFERRAL/);
  assert.match(source, /No compatible dependency-pool slot is available[^\n]*\n\s*_poolRecoveryWaitsForCapacity = true;/);
});

// ── (e) negatives ────────────────────────────────────────────────────────────

test('(e) a live previous holder, an unsettled earlier attempt, or an unknown owner still keeps the slot', async t => {
  // Live agent named by the stale marker: preparation refuses and keeps scratch.
  {
    const f = fixture(t);
    const marker = { ...finishedPreviousHolder(f), ownerRole: 'agent', ownerPid: process.pid, ownerProcessStartedAt: undefined };
    f.addRow(102, 'launching', { launchAttemptId: 'attempt-r' });
    const ownership = f.ownership(102, 'run-r', 'attempt-r');
    const path = f.buildSlot(1, { state: 'owned', owner: ownership, ownerPid: process.pid, marker });
    f.lifecycleRow(ownership, 'provisioning', process.pid);
    await assert.rejects(provisionRunWorktree(f, ownership), /still running or cannot be verified/);
    assert.equal(readFileSync(join(path, '.orbit', 'tmp', 'scratch.txt'), 'utf8'), 'disposable\n');
  }
  // An earlier attempt of the same row that has not settled is not finished.
  {
    const f = fixture(t);
    f.addRow(201, 'launching', { launchAttemptId: 'attempt-2' });
    f.attempt(201, 'attempt-1', 'claimed');
    const second = f.ownership(201, 'run-2', 'attempt-2');
    const path = f.buildSlot(1, { state: 'owned', owner: second, ownerPid: process.pid, marker: {
      queueRowId: 201, runToken: 'run-1', launchAttemptId: 'attempt-1', ownerRole: 'provisioner', slotId: 1, ownerPid: DEAD_PID } });
    f.lifecycleRow(second, 'provisioning', process.pid);
    await assert.rejects(provisionRunWorktree(f, second), /no confirmed finished attempt/);
    assert.equal(existsSync(join(path, '.orbit', 'tmp', 'scratch.txt')), true);
  }
  // A non-terminal foreign row with no settled attempt, and an unknown marker
  // identity, both keep the terminal row's slot owned.
  for (const shape of ['foreign-active', 'unknown-identity']) {
    const f = fixture(t);
    let marker;
    if (shape === 'foreign-active') {
      f.addRow(150, 'running');
      marker = { queueRowId: 150, runToken: 'run-150', launchAttemptId: 'attempt-150', slotId: 1, ownerPid: DEAD_PID };
    } else {
      marker = finishedPreviousHolder(f);
    }
    const ownership = f.ownership(102, 'run-r', 'attempt-r');
    f.addRow(102, 'launch_failed');
    f.buildSlot(1, { state: 'unavailable', owner: ownership, marker });
    f.lifecycleRow(ownership, 'cleanup-pending');
    const result = await iso.cleanupRunWorktree(cleanupArgs(f, 102, shape === 'unknown-identity'
      ? { verifyOwner: async () => ID.UNKNOWN } : {}));
    assert.equal(result.ok, false, shape);
    assert.equal(f.row(1).owner_queue_row_id, 102, shape);
    assert.equal(f.lifecycle(102).state, 'cleanup-pending', shape);
  }
});

test('(e) material work in a leaked slot is never discarded: preserved under a durable ref, or the slot stays held', async t => {
  for (const mode of ['operator', 'return']) {
    const f = fixture(t);
    const marker = finishedPreviousHolder(f);
    const ownership = f.ownership(301, 'run-301', 'attempt-301');
    f.addRow(301, 'launch_failed');
    const path = f.buildSlot(1, { state: 'unavailable', owner: ownership, marker });
    writeFileSync(join(path, 'source.txt'), 'uncommitted agent edit\n');
    writeFileSync(join(path, 'new-file.txt'), 'new work\n');
    f.lifecycleRow(ownership, 'cleanup-pending');
    const result = mode === 'operator'
      ? await runMechanicalStallOperatorAction({ db: f.db, runGit,
        projectRootsBySlug: { [f.slug]: f.projectRoot }, canonicalRefsBySlug: { [f.slug]: 'refs/heads/master' },
        verifyOwner: async () => ID.DEAD, detectWorktreeProcesses: clearProcesses, detectPersistentServices: clearServices,
        operatorAction: { type: 'terminal-pool-slot', project: f.slug, queueRowId: 301, resourceId: 1,
          confirmedEntity: `RELEASE ${f.slug}/slot-1 q301` } })
      : await iso.cleanupRunWorktree(cleanupArgs(f, 301));
    const released = f.row(1).owner_queue_row_id == null;
    if (released) {
      const refs = git(f.projectRoot, ['for-each-ref', '--format=%(refname)', 'refs/orbit/']).split('\n').filter(Boolean);
      const saved = refs.map(ref => gitResult(f.projectRoot, ['show', `${ref}:source.txt`]).stdout);
      assert.ok(saved.includes('uncommitted agent edit'), `${mode}: released only after a durable ref holds the edit`);
    } else {
      assert.equal(f.row(1).owner_queue_row_id, 301, `${mode}: a refused release keeps the owner`);
      assert.equal(readFileSync(join(path, 'source.txt'), 'utf8'), 'uncommitted agent edit\n', mode);
      assert.equal(readFileSync(join(path, 'new-file.txt'), 'utf8'), 'new work\n', mode);
      assert.ok(result, mode);
    }
  }
});

// ── (f) / (g) dispatch gate ──────────────────────────────────────────────────

test('(f) with two slots leaked and two owned the next row is never claimed, and is admitted once one frees', async t => {
  const f = fixture(t, { slots: 4, canarySlots: 4 });
  for (const [slotId, rowId, status, state] of [[1, 13019, 'launch_failed', 'unavailable'], [2, 13022, 'superseded', 'unavailable'],
    [3, 13030, 'running', 'owned'], [4, 13031, 'running', 'owned']]) {
    f.addRow(rowId, status);
    f.emptySlot(slotId, state, { owner: rowId, ownerRunToken: `run-${rowId}` });
  }
  f.addRow(13036, 'pending');
  const before = JSON.stringify(f.prompt(13036));
  const gate = capacity.poolSlotDispatchGate?.({ db: f.db, slug: f.slug, projectEntry: f.projectEntry, row: f.prompt(13036) });
  assert.equal(gate?.allowed, false);
  assert.equal(gate.reason, 'waiting_for_slot');
  assert.equal(gate.message, 'Waiting for a free working copy');
  assert.deepEqual(gate.obtainability.terminalOwned.map(slot => slot.slotId), [1, 2], 'the leaked slots are named for release');
  assert.equal(JSON.stringify(f.prompt(13036)), before, 'declining writes nothing to the row');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM prompt_launch_attempts').get().n, 0, 'no attempt record');

  // A row that itself still owns a slot is never locked out of its own recovery.
  assert.equal(capacity.poolSlotDispatchGate({ db: f.db, slug: f.slug, projectEntry: f.projectEntry, row: f.prompt(13030) }).allowed, true);
  // Rows that never take a pool slot are not held.
  f.db.prepare("UPDATE prompts SET cwd_override = 'x' WHERE id = 13036").run();
  assert.equal(capacity.poolSlotDispatchGate({ db: f.db, slug: f.slug, projectEntry: f.projectEntry, row: f.prompt(13036) }).allowed, true);
  f.db.prepare('UPDATE prompts SET cwd_override = NULL WHERE id = 13036').run();

  // One owned run returns its slot: the waiting row is admitted on that tick.
  assert.equal(releaseDependencyPoolSlotToAvailable(f.db, { slug: f.slug, slotId: 3, ownerQueueRowId: 13030 }), 1);
  const admitted = capacity.poolSlotDispatchGate({ db: f.db, slug: f.slug, projectEntry: f.projectEntry, row: f.prompt(13036) });
  assert.equal(admitted.allowed, true);
  assert.deepEqual(admitted.obtainability.free.map(slot => slot.slotId), [3]);
});

test('(f) the queue runner consults the slot gate before it claims a row and leaves a declined row untouched', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const tick = source.slice(source.indexOf('const _runProjectDispatchTick = async'), source.indexOf('_projectQueueScheduler?.stop?.();'));
  const gateAt = tick.indexOf('_poolSlotDispatchGate({');
  const launchAt = tick.indexOf("spawnClaudeCode(slug, 'queue-runner', row.id");
  assert.ok(gateAt > 0 && launchAt > gateAt, 'the gate runs before the row is launched (claimed)');
  const declined = tick.slice(gateAt, launchAt);
  assert.match(declined, /if \(!_slotGate\.allowed\) \{[\s\S]*?continue;\s*\}/);
  assert.doesNotMatch(declined.slice(0, declined.indexOf('continue;')), /queueRecordLaunchDeferral|launch\(|queueSetWaiting|markLaunchFailed/);
  assert.ok(/message: gate\.message/.test(source), 'the declined row carries the gate\'s plain wait message');
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  assert.match(pipeline, /slotWait\?\.waiting === true\s*\n\s*\? 'Waiting for a free working copy'/);
});

test('(g) a pool of only reclaimed slots is dispatchable and the concrete run rebuilds one', async t => {
  const f = fixture(t, { slots: 3, canarySlots: 3 });
  for (const slotId of [1, 2, 3]) f.emptySlot(slotId, 'reclaimed');
  f.addRow(500, 'pending');
  const gate = capacity.poolSlotDispatchGate?.({ db: f.db, slug: f.slug, projectEntry: f.projectEntry, row: f.prompt(500) });
  assert.equal(gate?.allowed, true);
  assert.deepEqual(gate.obtainability.rebuildable.map(slot => slot.slotId), [1, 2, 3]);
  const calls = [];
  await iso.provisionDependencyPoolAsync({ db: f.db, dbPath: join(f.directory, 'unused.db'), slug: f.slug,
    projectRoot: f.projectRoot, baselineCommit: f.baselineCommit, worktreeConfig: f.worktreeConfig,
    runGit, spawnImpl: inProcessWorker(f, calls), queueRowId: 500 });
  assert.equal(f.row(1).state, 'available', f.row(1).last_error || '');
  assert.deepEqual(['reclaimed', 'reclaimed'], [f.row(2).state, f.row(3).state], 'only one slot is rebuilt');
  f.db.prepare("UPDATE prompts SET status = 'launching', launch_attempt_id = 'attempt-500' WHERE id = 500").run();
  const ownership = iso._immediateTransaction(f.db, () => iso.makeIsolationClaimHook({ ...f,
    canonicalRef: 'refs/heads/master', dependencyMode: 'pool', poolSlotLimit: 3 })(f.db, 500));
  assert.equal(ownership.slotId, 1);
});
