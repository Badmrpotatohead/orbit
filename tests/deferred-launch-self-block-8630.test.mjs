// #8630 — a launch deferred before any agent started must not block its own retry.
//
// Live evidence (orbit.log 2026-11-29, #8627 = queue row 13343): the process-tree
// holder could not start (connect ENOENT \\.\pipe\orbit-runner-...), so the launch
// was deferred before an agent existed. The release wrote `launch_released` with
// no settlement proof, so the slot marker naming that attempt read as "previous
// run q13343 has no confirmed finished attempt" to its own retry; every retry
// failed the same way and the row reached AUTOMATIC_LAUNCH_RETRY_CAP_REACHED,
// which was then logged every five minutes for hours.
//
// Run through scripts/run-electron-node-test.mjs only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as iso from '../src/worktree-run-isolation.js';
import { preSpawnReleaseSettlement } from '../src/launch-attempt-settlement.js';
import { runAutoRelaunchRecoveryCycle } from '../src/auto-relaunch-recovery.js';
import { RETRY_CLASSIFICATIONS } from '../src/retry-identity.js';
import { POOL_OWNER_MARKER } from '../src/pool-owner-file-contract.js';
import { DEAD_PID, fixture, provisionRunWorktree, cleanupArgs } from './helpers/slot-leak-8368-fixture.mjs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const marker = (first, extra = {}) => ({ queueRowId: first.queueRowId, runToken: first.runToken,
  launchAttemptId: first.launchAttemptId, ownerRole: 'provisioner', slotId: 1,
  ownerPid: DEAD_PID, ownerProcessStartedAt: `${DEAD_PID}:2026-11-29T12:08:14.000Z`, ...extra });

// The live shape: attempt-1 deferred and released, slot marker still names it,
// attempt-2 (the retry) now holds the slot and prepares it again.
function deferredThenRetried(f, payload, { dirty = false } = {}) {
  f.addRow(13343, 'launching', { launchAttemptId: 'attempt-2' });
  f.attempt(13343, 'attempt-1', 'launch_released', payload, { failureStage: 'process_tree_authority' });
  f.attempt(13343, 'attempt-2', 'claimed');
  const first = f.ownership(13343, 'run-1', 'attempt-1');
  const second = f.ownership(13343, 'run-2', 'attempt-2');
  const path = f.buildSlot(1, { state: 'owned', owner: second, ownerPid: process.pid, marker: marker(first) });
  f.lifecycleRow(second, 'provisioning', process.pid);
  if (dirty) writeFileSync(join(path, 'source.txt'), 'uncommitted agent edit\n');
  return path;
}

// ── the writer ───────────────────────────────────────────────────────────────

test('a pre-spawn release of a never-started attempt carries the finished-without-work proof', () => {
  const claimed = { state: 'claimed', authority_state: 'CLAIMED', runner_pid: null, broker_session_id: null,
    control_request_id: null, broker_generation: null };
  assert.deepEqual(preSpawnReleaseSettlement(claimed),
    { operationSettled: true, childExitConfirmed: true, agentStarted: false });
  for (const started of [
    { ...claimed, authority_state: 'SPAWNED_UNGRANTED' },
    { ...claimed, runner_pid: 4242 },
    { ...claimed, broker_session_id: 'session-1' },
    { ...claimed, control_request_id: 'request-1' },
    { ...claimed, broker_generation: 3 },
    { ...claimed, state: 'settling' },
  ]) assert.deepEqual(preSpawnReleaseSettlement(started), {}, JSON.stringify(started));
  assert.deepEqual(preSpawnReleaseSettlement(null), {});
});

// ── (1) a deferred launch, retried, provisions the same slot ─────────────────

test('(1) a launch deferred before any agent started provisions the same slot on retry', async t => {
  const f = fixture(t);
  const claimedAttempt = { state: 'claimed', authority_state: 'CLAIMED' };
  const path = deferredThenRetried(f, { restoreStatus: 'pending', incrementFailure: false,
    ...preSpawnReleaseSettlement(claimedAttempt) });
  // Master: "previous run q13343 has no confirmed finished attempt".
  const provisioned = await provisionRunWorktree(f, f.ownership(13343, 'run-2', 'attempt-2'));
  assert.equal(provisioned.pooled, true);
  assert.equal(f.row(1).state, 'owned', f.row(1).last_error || '');
  assert.equal(f.row(1).owner_queue_row_id, 13343);
  assert.equal(JSON.parse(readFileSync(join(path, POOL_OWNER_MARKER), 'utf8')).runToken, 'run-2');
  assert.equal(existsSync(join(path, '.orbit', 'tmp', 'scratch.txt')), false, 'the empty attempt\'s scratch was disposed');
});

test('(1) the same release without the proof still blocks, which is the master behaviour', async t => {
  const f = fixture(t);
  const path = deferredThenRetried(f, { restoreStatus: 'pending', incrementFailure: false });
  await assert.rejects(provisionRunWorktree(f, f.ownership(13343, 'run-2', 'attempt-2')), /no confirmed finished attempt/);
  assert.equal(readFileSync(join(path, '.orbit', 'tmp', 'scratch.txt'), 'utf8'), 'disposable\n');
});

// ── (2) real, unconfirmed work still blocks reuse as today ───────────────────

test('(2) an attempt that left uncommitted files and no settlement proof still blocks reuse', async t => {
  const f = fixture(t);
  const path = deferredThenRetried(f, { restoreStatus: 'pending', incrementFailure: false,
    ...preSpawnReleaseSettlement({ state: 'claimed', authority_state: 'SPAWNED_UNGRANTED', runner_pid: 4242 }) },
  { dirty: true });
  await assert.rejects(provisionRunWorktree(f, f.ownership(13343, 'run-2', 'attempt-2')), /no confirmed finished attempt/);
  assert.equal(readFileSync(join(path, 'source.txt'), 'utf8'), 'uncommitted agent edit\n', 'the edit is untouched');
  assert.equal(readFileSync(join(path, '.orbit', 'tmp', 'scratch.txt'), 'utf8'), 'disposable\n');
  assert.equal(f.row(1).owner_queue_row_id, 13343);
});

test('(2) an earlier attempt that is still claimed keeps the slot', async t => {
  const f = fixture(t);
  f.addRow(13343, 'launching', { launchAttemptId: 'attempt-2' });
  f.attempt(13343, 'attempt-1', 'claimed');
  f.attempt(13343, 'attempt-2', 'claimed');
  const first = f.ownership(13343, 'run-1', 'attempt-1');
  const second = f.ownership(13343, 'run-2', 'attempt-2');
  const path = f.buildSlot(1, { state: 'owned', owner: second, ownerPid: process.pid, marker: marker(first) });
  f.lifecycleRow(second, 'provisioning', process.pid);
  await assert.rejects(provisionRunWorktree(f, second), /no confirmed finished attempt/);
  assert.equal(existsSync(join(path, '.orbit', 'tmp', 'scratch.txt')), true);
});

// ── (3) the retry budget ─────────────────────────────────────────────────────

test('(3) a retry held only by its own earlier attempt is reported as its own leftover', async t => {
  for (const shape of ['own-row', 'foreign-row']) {
    const f = fixture(t);
    f.addRow(201, 'retrying');
    if (shape === 'foreign-row') f.addRow(150, 'running');
    f.attempt(201, 'attempt-2', 'launch_released', { restoreStatus: 'retrying', incrementFailure: false },
      { failureStage: 'run-provision' });
    if (shape === 'own-row') f.attempt(201, 'attempt-1', 'claimed');
    const first = shape === 'own-row' ? f.ownership(201, 'run-1', 'attempt-1')
      : { queueRowId: 150, runToken: 'run-150', launchAttemptId: 'attempt-150' };
    const second = f.ownership(201, 'run-2', 'attempt-2');
    f.buildSlot(1, { state: 'unavailable', owner: second, marker: marker(first) });
    f.lifecycleRow(second, 'cleanup-pending');

    const result = await iso.retireUnregisteredRunOwnership(cleanupArgs(f, 201, { worktreeConfig: f.worktreeConfig }));
    assert.equal(result.ok, false, shape);
    assert.match(result.error, /owner marker belongs to another attempt/, shape);
    assert.equal(result.ownLeftover === true, shape === 'own-row', `${shape}: ${JSON.stringify(result)}`);
  }
});

test('(3) the stale-row-ownership deferral does not spend the retry budget for an own leftover', () => {
  const source = read('src/spawn/spawn-claude-code.js');
  const at = source.indexOf("gate: 'stale-row-ownership',\n            candidateRow: preClaimRow,\n            evidence: { ..._recovered");
  assert.ok(at > 0, 'the recovery deferral is still where it was');
  const block = source.slice(at, at + 900);
  assert.match(block, /consumeRetryBudget: _recovered\.ownerIdentity !== PROCESS_IDENTITY_RESULTS\.UNKNOWN\s*&& _recovered\.ownLeftover !== true/);
});

// ── the cap refusal is logged once ───────────────────────────────────────────

test('a row parked at its automatic retry cap is refused every cycle but logged once', async () => {
  const capped = { id: 13343, project: 'orbit', status: 'launch_failed', launch_state: 'paused_launch_failed',
    metadata: JSON.stringify({ launchRetry: { state: 'paused_launch_failed', attempt: 3, maxAttempts: 3, retryable: true } }) };
  const rows = [capped];
  const db = { prepare: () => ({ all: () => rows }) };
  const logs = [];
  const cycle = () => runAutoRelaunchRecoveryCycle({ db, retrySameRow: () => ({ ok: true }),
    classify: async () => ({ classification: RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK, evidence: [], history: [], probeFailures: [] }),
    log: line => logs.push(line) });
  for (let i = 0; i < 4; i += 1) {
    const result = await cycle();
    assert.deepEqual(result.refused.map(item => item.code), ['AUTOMATIC_LAUNCH_RETRY_CAP_REACHED']);
  }
  const refusals = () => logs.filter(line => line.includes('AUTOMATIC_LAUNCH_RETRY_CAP_REACHED'));
  assert.equal(refusals().length, 1, logs.join('\n'));
  // A manual Retry resets the row; if it parks again the refusal is stated again.
  rows.length = 0;
  await cycle();
  rows.push({ ...capped, metadata: JSON.stringify({ launchRetry: { state: 'paused_launch_failed', attempt: 3, maxAttempts: 3, retryable: true } }) });
  await cycle();
  assert.equal(refusals().length, 2, logs.join('\n'));
});

test('a parked launch-failed row still offers Retry on its card', async () => {
  const policy = await import('../src/modules/pipeline-action-policy.cjs');
  const api = policy.default || policy;
  const decision = api.evaluatePipelineAction('retry', {
    id: 13343, status: 'launch_failed', launch_state: 'paused_launch_failed',
    error: 'Launch held: process tracker unavailable (holder-spawn-failed). Orbit retries automatically; no agent was started.',
    metadata: { launchRetry: { state: 'paused_launch_failed', attempt: 3, maxAttempts: 3, retryable: true } },
  });
  assert.equal(decision.allowed, true, JSON.stringify(decision));
});

// ── the holder failure is explained ──────────────────────────────────────────

test('a process-tree holder failure is surfaced as a held launch with its cause', () => {
  const source = read('src/spawn/spawn-claude-code.js');
  const at = source.indexOf('const _treeHeldMessage');
  assert.ok(at > 0);
  const block = source.slice(at, at + 2200);
  assert.match(block, /Launch held: process tracker unavailable \(\$\{_treeDeferral\.code\}/);
  assert.match(block, /releasePreSpawnClaimToPending\(_treeHeldMessage/);
  assert.match(block, /_exitPreRegistration\('process-tree-authority-deferred', _treeHeldMessage/);
});

test('every pre-spawn release marks itself, and no other release does', () => {
  const source = read('src/spawn/spawn-claude-code.js');
  const at = source.indexOf('const releasePreSpawnClaimToPending');
  assert.match(source.slice(at, at + 600), /preSpawn: true/);
  assert.equal([...source.matchAll(/preSpawn: true/g)].length, 1);
});
