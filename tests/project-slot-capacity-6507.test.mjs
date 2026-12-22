import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { ensureRunLifecycleSchema } from '../src/worktree-run-isolation.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import {
  buildProjectSlotCapacity,
  cardMustNotSayAgentRunning,
  formatSlotStripSegment,
  loadProjectSlotCapacity,
  projectUsesDependencyPool,
  resolveConfiguredSlotCount,
  slotOwnershipIndex,
  truthfulLaunchStageLabel,
} from '../src/project-slot-capacity.js';

const ROOT = dirname(fileURLToPath(new URL('.', import.meta.url)));
const NOW = new Date('2030-01-01T12:00:00.000Z');

function poolProject(canarySlots = 3) {
  return {
    settings: {
      worktree: {
        dependencyMode: 'pool',
        canarySlots,
      },
    },
  };
}

function poolRow(slotId, extras = {}) {
  return {
    slug: extras.slug || 'orbit',
    slot_id: slotId,
    worktree_path: extras.worktree_path || `C:/repo/.worktrees/dependency-pool/slot-${slotId}`,
    state: extras.state ?? 'available',
    owner_queue_row_id: extras.owner_queue_row_id ?? null,
    released_from_queue_row_id: extras.released_from_queue_row_id ?? null,
    owner_run_token: extras.owner_run_token ?? null,
    owner_pid: extras.owner_pid ?? null,
    owner_process_started_at: extras.owner_process_started_at ?? null,
    last_error: extras.last_error ?? null,
    lease_state: extras.lease_state ?? null,
    lease_armed_at: extras.lease_armed_at ?? null,
    lease_expires_at: extras.lease_expires_at ?? null,
    updated_at: extras.updated_at || '2030-01-01T11:00:00.000Z',
  };
}

function lifecycleRow(queueRowId, extras = {}) {
  return {
    queue_row_id: queueRowId,
    slug: extras.slug || 'orbit',
    state: extras.state || 'running',
    ownership_json: JSON.stringify({
      queueRowId,
      slotId: extras.slotId ?? 1,
      runBranch: `run/q${queueRowId}`,
      runToken: extras.runToken || `run-${queueRowId}`,
    }),
    owner_pid: extras.owner_pid ?? null,
    owner_process_started_at: extras.owner_process_started_at ?? null,
    cleanup_error: extras.cleanup_error ?? null,
    updated_at: extras.updated_at || '2030-01-01T11:00:00.000Z',
  };
}

function queueRow(id, extras = {}) {
  return {
    id,
    project: extras.project || 'orbit',
    status: extras.status || 'pending',
    prompt_number: extras.prompt_number ?? extras.promptNumber ?? id,
    model: extras.model || 'claude-opus',
    provider: extras.provider || 'anthropic',
    runner: extras.runner || 'claude',
    launch_attempt_id: extras.launch_attempt_id || `attempt-${id}`,
    launch_stage: extras.launch_stage ?? extras.launchStage ?? null,
    launch_state: extras.launch_state ?? extras.launchState ?? null,
    launch_stage_reason: extras.launch_stage_reason ?? extras.launchStageReason ?? null,
    next_recheck_at: extras.next_recheck_at ?? extras.nextRecheckAt ?? null,
    error: extras.error ?? null,
  };
}

test('one real running prompt occupying one slot is shown as running, not as two in-flight cards', () => {
  const projection = buildProjectSlotCapacity({
    projectSlug: 'orbit',
    projectEntry: poolProject(3),
    now: NOW,
    poolRows: [
      poolRow(1, { state: 'owned', owner_queue_row_id: 6440, owner_pid: 4242, owner_process_started_at: '4242:start' }),
      poolRow(2),
      poolRow(3),
    ],
    lifecycleRows: [lifecycleRow(6440, { slotId: 1, state: 'running', owner_pid: 4242 })],
    queueRowsById: { 6440: queueRow(6440, { status: 'running', prompt_number: 6440 }) },
    launchAttemptsByQueueRowId: { 6440: { launch_attempt_id: 'att-6440', state: 'launch_succeeded' } },
    processLivenessByPid: { 4242: PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS },
  });

  assert.equal(projection.slots.length, 3);
  assert.equal(projection.slots[0].displayState, 'running');
  assert.equal(projection.slots[0].currentOwner.queueRowId, 6440);
  assert.equal(projection.slots[0].currentOwner.text, '#6440');
  assert.equal(projection.slots[0].agentProcess.alive, true);
  assert.equal(projection.slots[0].preventsLaunch, true);
  assert.equal(projection.slots[1].displayState, 'available');
  assert.equal(projection.slots[2].displayState, 'available');
  assert.match(projection.strip.text, /S1 running - #6440/);
  assert.match(projection.strip.text, /S2 available/);
  assert.equal(projection.occupancy.occupied, 1);
  assert.equal(projection.occupancy.runningQueueCards, 1);
  assert.equal(projection.forceReleaseAvailable, false);
});

test('cleanup-pending slot with no current queue-row owner is not Available', () => {
  const projection = buildProjectSlotCapacity({
    projectSlug: 'orbit',
    projectEntry: poolProject(3),
    now: NOW,
    poolRows: [
      poolRow(1),
      poolRow(2, {
        state: 'cleanup-pending',
        owner_queue_row_id: null,
        released_from_queue_row_id: 9001,
        last_error: 'worktree locked',
      }),
      poolRow(3),
    ],
    lifecycleRows: [lifecycleRow(9001, { slotId: 2, state: 'cleanup-pending', cleanup_error: 'worktree locked' })],
    queueRowsById: { 9001: queueRow(9001, { status: 'completed', prompt_number: 6120 }) },
  });

  const slot = projection.slots.find((row) => row.slotId === 2);
  assert.equal(slot.displayState, 'cleanup-pending');
  assert.notEqual(slot.displayState, 'available');
  assert.equal(slot.currentOwner.queueRowId, null);
  assert.equal(slot.previousOwner.queueRowId, 9001);
  assert.equal(slot.preventsLaunch, true);
  assert.match(slot.stripSegment, /cleaning up/i);
  assert.equal(cardMustNotSayAgentRunning(slot), true);
});

test('terminal slot retained for uncommitted work presents as BLOCKED with reason and file list', () => {
  const reason = 'BLOCKED: Dependency pool slot 1 retained after terminal q7397 because 2 uncommitted agent paths would be destroyed by reuse: notes/new-file.txt, src/unfinished.js.';
  const projection = buildProjectSlotCapacity({
    projectSlug: 'orbit',
    projectEntry: poolProject(1),
    now: NOW,
    poolRows: [poolRow(1, {
      state: 'blocked',
      owner_queue_row_id: 7397,
      last_error: reason,
    })],
    lifecycleRows: [lifecycleRow(7397, { slotId: 1, state: 'cleanup-pending', cleanup_error: reason })],
    queueRowsById: { 7397: queueRow(7397, { status: 'completed', prompt_number: 7397 }) },
  });

  const slot = projection.slots[0];
  assert.equal(slot.displayState, 'blocked');
  assert.equal(slot.statusLabel, 'BLOCKED');
  assert.equal(slot.statusNeedsAttention, true);
  assert.equal(slot.preventsLaunch, true);
  assert.match(slot.blockingReason, /notes\/new-file\.txt/);
  assert.match(slot.blockingReason, /src\/unfinished\.js/);
  assert.match(slot.stripSegment, /S1 BLOCKED/);
});

test('slot reserved during provisioning before an agent process exists is Provisioning', () => {
  const projection = buildProjectSlotCapacity({
    projectSlug: 'orbit',
    projectEntry: poolProject(3),
    now: NOW,
    poolRows: [
      poolRow(1, { state: 'owned', owner_queue_row_id: 7100, owner_pid: null }),
      poolRow(2),
      poolRow(3),
    ],
    lifecycleRows: [lifecycleRow(7100, { slotId: 1, state: 'provisioning' })],
    queueRowsById: { 7100: queueRow(7100, { status: 'launching', launch_stage: 'worktree-provision', prompt_number: 7100 }) },
    launchAttemptsByQueueRowId: { 7100: { launch_attempt_id: 'att-7100', state: 'claimed' } },
  });

  const slot = projection.slots[0];
  assert.equal(slot.displayState, 'provisioning');
  assert.equal(slot.agentProcess.pid, null);
  assert.equal(slot.agentProcess.alive, null);
  assert.equal(slot.launchStage, 'worktree-provision');
  assert.equal(truthfulLaunchStageLabel(slot), 'preparing');
  assert.equal(cardMustNotSayAgentRunning(slot), true);
  assert.match(slot.stripSegment, /preparing - #7100/);
});

test('#7380 a retained dependency slot is explicitly held for retry', () => {
  const projection = buildProjectSlotCapacity({
    projectSlug: 'orbit',
    projectEntry: poolProject(1),
    now: NOW,
    poolRows: [poolRow(1, { state: 'owned', owner_queue_row_id: 7380 })],
    lifecycleRows: [lifecycleRow(7380, { slotId: 1, state: 'provisioning' })],
    queueRowsById: {
      7380: queueRow(7380, {
        status: 'retrying',
        launch_state: 'retry_scheduled',
        launch_stage: 'spawn_retry_backoff',
        launchStageReason: 'Project launch exceeded its deadline',
        nextRecheckAt: '2030-01-01T12:00:02.000Z',
        prompt_number: 7380,
      }),
    },
  });

  const slot = projection.slots[0];
  assert.equal(slot.displayState, 'held-for-retry');
  assert.equal(slot.statusLabel, 'held for retry');
  assert.equal(slot.statusInProgress, true);
  assert.equal(slot.nextRetryAt, '2030-01-01T12:00:02.000Z');
  assert.equal(slot.preventsLaunch, true);
  assert.equal(slot.cardMustNotSayAgentRunning, true);
  assert.match(slot.stripSegment, /S1 held for retry - #7380/);
});

test('terminated API or CLI run whose queue card remains Running is stale, not Agent running', () => {
  const projection = buildProjectSlotCapacity({
    projectSlug: 'orbit',
    projectEntry: poolProject(3),
    now: NOW,
    poolRows: [
      poolRow(1, {
        state: 'owned',
        owner_queue_row_id: 8801,
        owner_pid: 9191,
        owner_process_started_at: '9191:dead',
      }),
      poolRow(2),
      poolRow(3),
    ],
    lifecycleRows: [lifecycleRow(8801, { slotId: 1, state: 'running', owner_pid: 9191 })],
    queueRowsById: { 8801: queueRow(8801, { status: 'running', prompt_number: 8801 }) },
    processLivenessByPid: { 9191: PROCESS_IDENTITY_RESULTS.DEAD },
  });

  const slot = projection.slots[0];
  assert.equal(slot.displayState, 'stale');
  assert.equal(slot.agentProcess.alive, false);
  assert.equal(cardMustNotSayAgentRunning(slot), true);
  assert.match(slot.blockingReason, /terminated process/);
  assert.equal(projection.occupancy.runningQueueCards, 1);
  assert.equal(projection.occupancy.occupied, 1);
  assert.notEqual(slot.displayState, 'running');
  assert.equal(projection.occupancy.runningCardsAreNotCapacity, true);
});

test('one prompt leaving stale ownership in an earlier slot while running in another', () => {
  const projection = buildProjectSlotCapacity({
    projectSlug: 'orbit',
    projectEntry: poolProject(3),
    now: NOW,
    poolRows: [
      poolRow(1, {
        state: 'owned',
        owner_queue_row_id: 10675,
        owner_pid: null,
        updated_at: '2030-01-01T10:00:00.000Z',
      }),
      poolRow(2, {
        state: 'owned',
        owner_queue_row_id: 10675,
        owner_pid: 333,
        owner_process_started_at: '333:live',
        updated_at: '2030-01-01T11:30:00.000Z',
      }),
      poolRow(3),
    ],
    lifecycleRows: [lifecycleRow(10675, { slotId: 2, state: 'running', owner_pid: 333 })],
    queueRowsById: { 10675: queueRow(10675, { status: 'running', prompt_number: 6445 }) },
    processLivenessByPid: { 333: PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS },
  });

  assert.equal(projection.slots[0].displayState, 'stale');
  assert.match(projection.slots[0].blockingReason, /stale q10675 attempt/);
  assert.equal(projection.slots[0].currentForOwner, false);
  assert.equal(projection.slots[1].displayState, 'running');
  assert.equal(projection.slots[1].currentForOwner, true);
  assert.match(projection.strip.text, /S1 unavailable - stale q10675 attempt/);
  assert.match(projection.strip.text, /S2 running - #6445/);
  const index = slotOwnershipIndex(projection);
  assert.equal(index.current[10675].slotId, 2);
});

test('slot release after successful or failed finalization becomes Available', () => {
  const released = buildProjectSlotCapacity({
    projectSlug: 'orbit',
    projectEntry: poolProject(3),
    now: NOW,
    poolRows: [
      poolRow(1, {
        state: 'available',
        owner_queue_row_id: null,
        released_from_queue_row_id: 5001,
      }),
      poolRow(2),
      poolRow(3),
    ],
    lifecycleRows: [lifecycleRow(5001, { slotId: 1, state: 'cleaned' })],
    queueRowsById: { 5001: queueRow(5001, { status: 'completed', prompt_number: 5001 }) },
  });
  assert.equal(released.slots[0].displayState, 'available');
  assert.equal(released.slots[0].occupiesSlot, false);
  assert.equal(released.slots[0].preventsLaunch, false);
  assert.equal(released.slots[0].cardBadge.ownership, 'released');
  assert.equal(released.slots[0].recentlyReleasedQueueRowId, 5001);

  const failed = buildProjectSlotCapacity({
    projectSlug: 'orbit',
    projectEntry: poolProject(3),
    now: NOW,
    poolRows: [
      poolRow(1, {
        state: 'available',
        owner_queue_row_id: null,
        released_from_queue_row_id: 5002,
      }),
      poolRow(2),
      poolRow(3),
    ],
    lifecycleRows: [lifecycleRow(5002, { slotId: 1, state: 'cleaned' })],
    queueRowsById: { 5002: queueRow(5002, { status: 'failed', prompt_number: 5002 }) },
  });
  assert.equal(failed.slots[0].displayState, 'available');
  assert.equal(failed.slots[0].preventsLaunch, false);
});

test('project isolation when different projects have different slot counts', () => {
  const orbit = buildProjectSlotCapacity({
    projectSlug: 'orbit',
    projectEntry: poolProject(3),
    now: NOW,
    poolRows: [poolRow(1), poolRow(2), poolRow(3)],
  });
  const worldgen = buildProjectSlotCapacity({
    projectSlug: 'worldgen',
    projectEntry: poolProject(2),
    now: NOW,
    poolRows: [poolRow(1, { slug: 'worldgen' }), poolRow(2, { slug: 'worldgen' })],
  });
  const missing = buildProjectSlotCapacity({
    projectSlug: 'imagestudio',
    projectEntry: poolProject(5),
    now: NOW,
    poolRows: [poolRow(1, { slug: 'imagestudio' })],
  });

  assert.equal(orbit.configuredSlotCount, 3);
  assert.equal(orbit.slots.length, 3);
  assert.equal(worldgen.configuredSlotCount, 2);
  assert.equal(worldgen.slots.length, 2);
  assert.equal(missing.slots.length, 5);
  assert.equal(missing.slots.filter((slot) => slot.displayState === 'blocked').length, 0);
  assert.deepEqual(missing.slots.slice(1).map((slot) => slot.statusLabel), Array(4).fill('Not needed yet'));
  assert.equal(missing.slots.slice(1).every((slot) => slot.occupiesSlot === false && slot.preventsLaunch === false), true);
  assert.equal(missing.slots.slice(1).every((slot) => slot.statusNeedsAttention === false), true);
  assert.equal(missing.occupancy.occupied, 0);
  assert.equal(missing.occupancy.available, 1);
  assert.equal(resolveConfiguredSlotCount(poolProject(1), []), 1);
  assert.equal(projectUsesDependencyPool({ settings: { worktree: { dependencyMode: 'link' } } }), false);
});

test('non-available slots stay visible even with zero running queue rows', () => {
  const projection = buildProjectSlotCapacity({
    projectSlug: 'orbit',
    projectEntry: poolProject(3),
    now: NOW,
    poolRows: [
      poolRow(1, { state: 'unavailable', last_error: 'native modules failed' }),
      poolRow(2, { state: 'cleanup-pending', owner_queue_row_id: null }),
      poolRow(3, { state: 'owned', owner_queue_row_id: 12, owner_pid: null }),
    ],
    lifecycleRows: [lifecycleRow(12, { slotId: 3, state: 'provisioning' })],
    queueRowsById: { 12: queueRow(12, { status: 'launching', launch_stage: 'fingerprint' }) },
  });
  assert.equal(projection.slots.length, 3);
  assert.deepEqual(projection.slots.map((slot) => slot.displayState), [
    'unavailable',
    'cleanup-pending',
    'provisioning',
  ]);
  assert.equal(projection.occupancy.runningQueueCards, 0);
  assert.equal(projection.occupancy.occupied, 3);
  assert.ok(projection.slots.every((slot) => slot.displayState !== 'available'));
});

test('inspector payload is read-only and includes authoritative fields', () => {
  const projection = buildProjectSlotCapacity({
    projectSlug: 'orbit',
    projectEntry: poolProject(1),
    now: NOW,
    poolRows: [
      poolRow(1, {
        state: 'owned',
        owner_queue_row_id: 77,
        released_from_queue_row_id: 66,
        owner_pid: 8,
        owner_process_started_at: '8:start',
        lease_state: 'armed',
        lease_expires_at: '2030-01-01T12:05:00.000Z',
      }),
    ],
    lifecycleRows: [lifecycleRow(77, { slotId: 1, state: 'running', owner_pid: 8 })],
    queueRowsById: {
      77: queueRow(77, { status: 'running', prompt_number: 77, model: 'gpt-5', launch_attempt_id: 'la-77' }),
      66: queueRow(66, { status: 'completed', prompt_number: 66 }),
    },
    launchAttemptsByQueueRowId: { 77: { launch_attempt_id: 'la-77', state: 'launch_succeeded' } },
    processLivenessByPid: { 8: PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS },
  });
  const slot = projection.slots[0];
  assert.equal(slot.readOnly, true);
  assert.equal(slot.forceReleaseAvailable, false);
  assert.equal(slot.poolState, 'owned');
  assert.equal(slot.previousOwner.queueRowId, 66);
  assert.equal(slot.launchAttemptId, 'la-77');
  assert.equal(slot.model, 'gpt-5');
  assert.equal(slot.agentProcess.alive, true);
  assert.equal(slot.worktreePath.includes('slot-1'), true);
  assert.equal(slot.runBranch, 'run/q77');
  assert.equal(slot.lease.state, 'armed');
  assert.equal(slot.links.pipelineQueueRowId, 77);
  assert.equal(slot.safeLinks.operatorResources, true);
  assert.equal(formatSlotStripSegment(slot), 'S1 running - #77');
});

test('loadProjectSlotCapacity reads pool, lifecycle, launch-attempt, and queue records', async () => {
  const db = new DatabaseSync(':memory:');
  ensureRunLifecycleSchema(db);
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT,
      status TEXT,
      prompt_number INTEGER,
      model TEXT,
      model_override TEXT,
      provider TEXT,
      runner TEXT,
      launch_attempt_id TEXT,
      launch_stage TEXT,
      launch_stage_started_at TEXT,
      launch_stage_deadline_at TEXT,
      launch_stage_reason TEXT,
      owner_pid INTEGER,
      metadata TEXT,
      updated_at TEXT
    );
    CREATE TABLE prompt_launch_attempts (
      id INTEGER PRIMARY KEY,
      queue_row_id INTEGER,
      launch_attempt_id TEXT,
      state TEXT,
      failure_stage TEXT,
      failure_reason TEXT,
      owner_pid INTEGER,
      last_transition_at TEXT,
      claimed_at TEXT
    );
  `);
  const insertSlot = db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id, released_from_queue_row_id,
     owner_run_token, owner_pid, owner_process_started_at, last_error, created_at, updated_at)
    VALUES ('orbit', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`);
  insertSlot.run(1, 'C:/slot-1', 'owned', 42, 41, 'tok', 99, '99:start', NOW.toISOString(), NOW.toISOString());
  insertSlot.run(2, 'C:/slot-2', 'available', null, null, null, null, null, NOW.toISOString(), NOW.toISOString());
  insertSlot.run(3, 'C:/slot-3', 'available', null, null, null, null, null, NOW.toISOString(), NOW.toISOString());
  db.prepare(`INSERT INTO worktree_run_lifecycle
    (queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at, cleanup_error, created_at, updated_at)
    VALUES (42, 'orbit', 'running', ?, 99, '99:start', NULL, ?, ?)`)
    .run(JSON.stringify({ queueRowId: 42, slotId: 1, runBranch: 'run/q42', runToken: 'tok' }), NOW.toISOString(), NOW.toISOString());
  db.prepare(`INSERT INTO prompts
    (id, project, status, prompt_number, model, provider, runner, launch_attempt_id, launch_stage, updated_at)
    VALUES (42, 'orbit', 'running', 6507, 'claude-opus', 'anthropic', 'claude', 'att-42', 'registered_running', ?)`)
    .run(NOW.toISOString());
  db.prepare(`INSERT INTO prompt_launch_attempts
    (queue_row_id, launch_attempt_id, state, owner_pid, last_transition_at, claimed_at)
    VALUES (42, 'att-42', 'launch_succeeded', 99, ?, ?)`)
    .run(NOW.toISOString(), NOW.toISOString());

  const projection = await loadProjectSlotCapacity(db, {
    slug: 'orbit',
    projectEntry: poolProject(3),
    now: NOW,
    inspectProcess: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
  });
  assert.equal(projection.slots.length, 3);
  assert.equal(projection.slots[0].displayState, 'running');
  assert.equal(projection.slots[0].launchAttemptId, 'att-42');
  assert.equal(projection.slots[0].model, 'claude-opus');
  assert.equal(projection.slots[0].agentProcess.alive, true);
  assert.equal(projection.slots[1].displayState, 'available');
});

test('UI sources expose every slot, stay observational, and do not derive capacity from Running cards', () => {
  const moduleSrc = readFileSync(join(ROOT, 'src/modules/slot-capacity.js'), 'utf8');
  const pipelineSrc = readFileSync(join(ROOT, 'src/modules/pipeline.js'), 'utf8');
  const dashboardSrc = readFileSync(join(ROOT, 'src/dashboard.html'), 'utf8');
  const serverSrc = readFileSync(join(ROOT, 'src/server.js'), 'utf8');
  const cssSrc = readFileSync(join(ROOT, 'src/dashboard.css'), 'utf8');

  assert.match(dashboardSrc, /data-pw-slot-capacity/);
  assert.match(dashboardSrc, /pw-slot-inspector/);
  assert.match(moduleSrc, /Slot Inspector/);
  assert.match(moduleSrc, /Blocking reason/);
  assert.match(moduleSrc, /forceReleaseAvailable/);
  assert.doesNotMatch(moduleSrc, /force-release|Force release|forceRelease\(/);
  assert.match(moduleSrc, /operator-resources|pdQueueOpenOperatorResources/);
  assert.match(moduleSrc, /queue-updated|slot-capacity/);
  assert.match(pipelineSrc, /OrbitSlotCapacity/);
  assert.match(pipelineSrc, /S\$\{|slotLabel|cardBadgeHtml/);
  assert.match(serverSrc, /\/api\/projects\/:slug\/slot-capacity/);
  assert.match(cssSrc, /pw-slot-capacity-strip/);
  assert.match(moduleSrc, /runningCardsAreNotCapacity|do not derive capacity from visible Running/);
});
