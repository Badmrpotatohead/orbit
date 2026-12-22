import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  SLOT_CLAIMING_STATUSES,
  buildExecutionSlotStatus,
  buildProjectOccupancy,
  computeDispatchCapacity,
  createSlotDivergenceTracker,
  deriveLiveSlotSnapshot,
  resolveExecutionLimits,
  resolveProjectParallelSessions,
} from '../src/queue-live-slot-accounting.js';

const MINUTE = 60_000;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function row(id, status, ageMinutes, extra = {}) {
  return {
    id,
    project: extra.project || 'orbit',
    status,
    state_entered_at: new Date(10 * MINUTE - ageMinutes * MINUTE).toISOString(),
    ...extra,
  };
}

function session(queueRowId, project = 'orbit') {
  return {
    queueRowId,
    slug: project,
    source: 'queue',
    pid: 1234 + queueRowId,
    exitCode: null,
  };
}

test('slot-claiming status vocabulary remains canonical', () => {
  assert.deepEqual(
    [...SLOT_CLAIMING_STATUSES].sort(),
    ['claimed', 'finalizing', 'launching', 'running'],
  );
});

test('phantom reconciliation and grace adapters are retired', () => {
  const moduleSource = readFileSync(path.join(root, 'src', 'queue-live-slot-accounting.js'), 'utf8');
  const serverSource = readFileSync(path.join(root, 'src', 'server.js'), 'utf8');
  assert.doesNotMatch(moduleSource, /reconcilePhantomSlotRows|resolvePhantomSlotGraceMs|PHANTOM_SWEEP_STATUSES/);
  assert.doesNotMatch(serverSource, /sweepPhantomSlotClaims|phantom-slot-reconciler|phantom-slot-reconcile/);
});

test('execution limits keep only the per-project dispatch cap', () => {
  assert.deepEqual(
    resolveExecutionLimits({}, { cpuCount: 8 }),
    {
      project: 3,
      global: null,
      globalSource: 'monitoring-only',
    },
  );
  assert.deepEqual(
    resolveExecutionLimits({ maxParallelSessions: 5, maxGlobalParallelSessions: 7 }, { cpuCount: 32 }),
    {
      project: 5,
      global: null,
      globalSource: 'monitoring-only',
    },
  );
  assert.equal(resolveExecutionLimits({ maxParallelSessions: 6 }).project, 3);
});

test('execution slot status is immutable and global occupancy is monitoring-only', () => {
  const project = buildExecutionSlotStatus({
    projectOccupied: 2,
    globalOccupied: 4,
    limits: { project: 2, global: 4 },
  });
  assert.deepEqual(project, {
    available: false,
    constraint: 'project',
    project: { occupied: 2, limit: 2, available: false, remaining: 0 },
    global: { occupied: 4, limit: null, available: true, remaining: null, monitoringOnly: true },
  });
  assert.equal(Object.isFrozen(project), true);
  assert.equal(Object.isFrozen(project.project), true);

  const global = buildExecutionSlotStatus({
    projectOccupied: 1,
    globalOccupied: 4,
    limits: { project: 2, global: 4 },
  });
  assert.equal(global.constraint, null);
  assert.equal(global.project.available, true);
  assert.equal(global.global.available, true);
});

test('three status rows with one live session leave two dispatch slots', () => {
  const rows = [
    row(5, 'running', 10),
    row(6, 'finalizing', 10, { project: 'hereforit' }),
    row(7, 'running', 10),
  ];
  const sessions = new Map([['orbit--q7', session(7)]]);
  const snapshot = deriveLiveSlotSnapshot({ rows, sessions });

  assert.equal(snapshot.liveCount, 1);
  assert.equal(snapshot.statusCount, 3);
  assert.equal(snapshot.diverging, true);
  assert.deepEqual(
    computeDispatchCapacity({ maxSlots: 3, liveCount: snapshot.liveCount }),
    { maxSlots: 3, occupied: 1, available: 2 },
  );
});

test('cross-project rows share global live capacity without status-derived starvation', () => {
  const rows = [
    row(8, 'finalizing', 10, { project: 'hereforit' }),
    row(9, 'running', 10, { project: 'orbit' }),
  ];
  const sessions = new Map([['orbit--q9', session(9)]]);
  const snapshot = deriveLiveSlotSnapshot({ rows, sessions });

  assert.equal(snapshot.liveCount, 1);
  assert.equal(snapshot.statusCount, 2);
  assert.equal(snapshot.byProject.orbit.liveCount, 1);
  assert.equal(snapshot.byProject.hereforit.liveCount, 0);
});

test('project occupancy exposes the configured cap independently for every project', () => {
  const occupancy = buildProjectOccupancy(
    { orbit: { settings: { maxParallelSessions: 2 } }, hereforit: { settings: { maxParallelSessions: 5 } }, cadenze: {} },
    project => project === 'orbit' ? 2 : 1,
    3,
  );
  assert.deepEqual(occupancy, {
    cadenze: { running: 1, limit: 3, available: 2 },
    hereforit: { running: 1, limit: 5, available: 4 },
    orbit: { running: 2, limit: 2, available: 0 },
  });
});

test('project cap overrides are bounded and invalid stored values fall back to the global cap', () => {
  assert.equal(resolveProjectParallelSessions({ settings: { maxParallelSessions: 1 } }, 4), 1);
  assert.equal(resolveProjectParallelSessions({ settings: { maxParallelSessions: 5 } }, 2), 5);
  assert.equal(resolveProjectParallelSessions({ settings: { maxParallelSessions: 0 } }, 4), 4);
  assert.equal(resolveProjectParallelSessions({ settings: { maxParallelSessions: 6 } }, 4), 4);
  assert.equal(resolveProjectParallelSessions({ settings: { maxParallelSessions: '5' } }, 4), 4);
  assert.equal(resolveProjectParallelSessions({}, 5), 5);
});

test('divergence alert becomes active only after consecutive disagreeing polls', () => {
  const tracker = createSlotDivergenceTracker({ requiredPolls: 2 });

  assert.equal(tracker.observe({ liveCount: 1, statusCount: 3 }).active, false);
  const signal = tracker.observe({ liveCount: 1, statusCount: 3 });
  assert.equal(signal.active, true);
  assert.equal(signal.consecutivePolls, 2);
  assert.equal(signal.liveCount, 1);
  assert.equal(signal.statusCount, 3);

  const healed = tracker.observe({ liveCount: 1, statusCount: 1 });
  assert.equal(healed.active, false);
  assert.equal(healed.consecutivePolls, 0);
});

test('production dispatch uses live capacity and exposes one health signal', () => {
  const queueSource = readFileSync(path.join(root, 'src', 'queue.js'), 'utf8');
  const serverSource = readFileSync(path.join(root, 'src', 'server.js'), 'utf8');
  const pipelineSource = readFileSync(path.join(root, 'orbit-mobile', 'src', 'components', 'Pipeline.tsx'), 'utf8');
  const claimBlock = queueSource.slice(
    queueSource.indexOf('function _claimPromptForRunnerWithDbInTransaction'),
    queueSource.indexOf('function _claimPromptForRunnerWithDb(', queueSource.indexOf('function _claimPromptForRunnerWithDbInTransaction')),
  );

  assert.match(claimBlock, /capacityAuthority\.hasCapacity/);
  assert.match(claimBlock, /capacityAuthority\.reserve/);
  assert.doesNotMatch(claimBlock, /SELECT COUNT\(\*\) FROM prompts active/);
  assert.match(serverSource, /buildProjectOccupancy\(\s*config\.projects,\s*countRunningQueueSessions,\s*resolveCurrentExecutionLimits\(\)\.project/);
  const dispatchSource = serverSource.slice(
    serverSource.indexOf('const _runProjectDispatchTick = async'),
    serverSource.indexOf('_projectQueueScheduler?.stop?.()', serverSource.indexOf('const _runProjectDispatchTick = async')),
  );
  assert.match(dispatchSource, /resolveProjectParallelSessions\(config\.projects\?\.\[slug\], executionLimits\.project\)/);
  assert.match(serverSource, /getActiveAgentProcessCount\(\)/);
  assert.equal((pipelineSource.match(/data-orbit-slot-accounting-health/g) || []).length, 1);
});
