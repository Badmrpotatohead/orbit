import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { countProjectQueueStates, createProjectQueueScheduler } from '../src/project-queue-scheduler.js';
import { createQueueDataRevisionCache } from '../src/queue-data-revision-cache.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const queueRouteSource = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const autonomySource = readFileSync(new URL('../src/autonomy-stall-detector.js', import.meta.url), 'utf8');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function functionBody(source, name) {
  const marker = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`, 'm').exec(source);
  assert.ok(marker, `expected function ${name}`);
  let parenDepth = 0;
  let open = -1;
  for (let index = source.indexOf('(', marker.index); index < source.length; index += 1) {
    if (source[index] === '(') parenDepth += 1;
    else if (source[index] === ')' && --parenDepth === 0) {
      open = source.indexOf('{', index);
      break;
    }
  }
  assert.notEqual(open, -1, `expected body for ${name}`);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(open, index + 1);
  }
  assert.fail(`unterminated function ${name}`);
}

function schedulerFor(options = {}) {
  return createProjectQueueScheduler({
    getProjects: () => ['orbit'],
    runProjectTick: async () => ({}),
    readAuthoritativeCounts: () => ({}),
    intervalMs: 60_000,
    heartbeatMs: 5,
    ...options,
  });
}

test('#6614 idle ticks and health heartbeats do not publish queue snapshots', async () => {
  const hold = deferred();
  const snapshots = [];
  const scheduler = schedulerFor({
    onSnapshot: (project, snapshot) => snapshots.push({ project, snapshot }),
    runProjectTick: () => hold.promise,
  });

  const tick = scheduler.tick('orbit', 'idle-heartbeat');
  await new Promise(resolve => setTimeout(resolve, 24));
  assert.equal(scheduler.diagnostics().orbit.pollCount, 1);
  assert.equal(snapshots.length, 0);
  hold.resolve({ skipped: 'no_pending' });
  await tick;
  assert.equal(snapshots.length, 0);
  scheduler.stop();
});

test('#6614 material count and launch transitions publish exactly once per state', async () => {
  let rows = [];
  const snapshots = [];
  const scheduler = schedulerFor({
    readAuthoritativeCounts: () => countProjectQueueStates(rows),
    onSnapshot: (_project, snapshot) => snapshots.push(snapshot),
    runProjectTick: async (_project, { refresh, launch }) => {
      rows = [{ status: 'pending' }];
      await refresh();
      rows = [{ status: 'running' }];
      await refresh();
      return launch(17, async () => ({ launched: true }));
    },
  });

  await scheduler.tick('orbit', 'material-change');
  assert.deepEqual(snapshots.map(snapshot => ({
    pending: snapshot.counts.pending,
    running: snapshot.counts.running,
    active: snapshot.activeLaunchCount,
  })), [
    { pending: 1, running: 0, active: 0 },
    { pending: 0, running: 1, active: 0 },
    { pending: 0, running: 1, active: 1 },
    { pending: 0, running: 1, active: 0 },
  ]);
  scheduler.stop();
});

test('#6614 scheduler failure and recovery are material transitions', async () => {
  let fail = true;
  const snapshots = [];
  const scheduler = schedulerFor({
    onSnapshot: (_project, snapshot) => snapshots.push(snapshot.lastFailure),
    runProjectTick: async () => {
      if (fail) throw new Error('fixture failure');
      return { ok: true };
    },
  });

  await scheduler.tick('orbit', 'failure');
  fail = false;
  await scheduler.tick('orbit', 'recovery');
  assert.deepEqual(snapshots, ['fixture failure', null]);
  scheduler.stop();
});

test('#6614 one configured recursive cadence produces one tick per project', async () => {
  const polls = { orbit: 0, apollo: 0 };
  const scheduler = schedulerFor({
    getProjects: () => Object.keys(polls),
    intervalMs: 1_000,
    runProjectTick: async project => { polls[project] += 1; },
  });
  scheduler.start();
  await new Promise(resolve => setTimeout(resolve, 40));
  scheduler.stop();
  assert.deepEqual(polls, { orbit: 1, apollo: 1 });
});

test('#6614 global maintenance poll does not duplicate project dispatch', () => {
  const poll = functionBody(serverSource, '_pollOutsideBootContext');
  assert.doesNotMatch(poll, /_projectQueueScheduler\.tickAll\(['"]global-poll['"]\)/);
  assert.match(poll, /phase3:project-dispatch-owned-by-project-schedulers/);
  assert.match(serverSource, /app\._kickQueueRunner\s*=\s*\(reason = 'operator'\)[\s\S]*?_projectQueueScheduler\?\.tickAll\?\.\(reason\)/);
});

test('#6614 recurring reconciliation cannot enqueue completionLog.logOnlyHeal', () => {
  const reconcile = functionBody(serverSource, '_reconcileStuckPartialsFromProjection');
  assert.doesNotMatch(reconcile, /_scheduleLogOnlyShippedHealFromProjection\s*\(/);
  const explicitScheduler = functionBody(serverSource, '_scheduleLogOnlyShippedHealFromProjection');
  assert.match(explicitScheduler, /completionLogLogOnlyHealLabel/);
});

test('#6614 fleet Git diagnostics stay outside the interactive idle window', () => {
  assert.match(autonomySource, /DEFAULT_STALL_DETECTOR_INTERVAL_MS = 15 \* MINUTE/);
  assert.match(autonomySource, /DEFAULT_STALL_DETECTOR_INITIAL_DELAY_MS = 10 \* MINUTE/);
});

test('#6614 queue response bytes are stable until the queue data revision changes', () => {
  const cache = createQueueDataRevisionCache({ maxEntries: 2 });
  let builds = 0;
  const load = revision => {
    const hit = cache.get('active', revision);
    if (hit.hit) return hit.value;
    builds += 1;
    return cache.set('active', revision, { revision, builds });
  };

  assert.deepEqual(load(0), { revision: 0, builds: 1 });
  assert.deepEqual(load(0), { revision: 0, builds: 1 });
  assert.deepEqual(load(0), { revision: 0, builds: 1 });
  assert.deepEqual(load(1), { revision: 1, builds: 2 });
  assert.deepEqual(load(1), { revision: 1, builds: 2 });
  assert.equal(builds, 2);
});

test('#6614 queue/all uses the mutation revision cache and clears it on a real mutation', () => {
  assert.match(queueRouteSource, /_queueAllRevisionCache\.get\(requestKey, _queueDataVersion\)/);
  assert.match(queueRouteSource, /_queueAllRevisionCache\.set\(requestKey, dataVersion, cacheResult\)/);
  const invalidation = functionBody(queueRouteSource, 'invalidateQueueAllDataCaches');
  assert.match(invalidation, /_queueDataVersion \+= 1/);
  assert.match(invalidation, /_queueAllRevisionCache\.clear\(\)/);
});

test('#6614 Apollo surface suspends Pipeline polling, SSE refresh, and reconciliation', () => {
  assert.match(dashboardSource, /function _rpPipelineSurfaceIsActive\(\)[\s\S]*!== '#apollo'/);
  assert.match(functionBody(dashboardSource, 'startRpPipelinePolling'), /if \(!_rpPipelineSurfaceIsActive\(\)\) return/);
  assert.match(functionBody(dashboardSource, '_sseSchedulePipelineRender'), /!_rpPipelineSurfaceIsActive\(\)/);
  assert.match(pipelineSource, /async function rpPipelineRefresh\(options = \{\}, refreshContext = null\) \{\s*if \(typeof _rpPipelineSurfaceIsActive[\s\S]*?reason: 'non-pipeline-surface'/);
  assert.match(dashboardSource, /addEventListener\('hashchange'[\s\S]*stopRpPipelinePolling\(\)/);
});
