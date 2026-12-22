import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PROJECT_LAUNCH_RETRY_CONTRACT,
  PROJECT_RETRY_WAKE_TOLERANCE_MS,
  countProjectQueueStates,
  createProjectQueueScheduler,
} from '../src/project-queue-scheduler.js';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function waitFor(predicate, timeoutMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.fail('condition was not observed before the test deadline');
}

function schedulerFor(options = {}) {
  return createProjectQueueScheduler({
    intervalMs: 60_000,
    heartbeatMs: 5,
    launchDeadlineMs: 40,
    readAuthoritativeCounts: () => ({}),
    ...options,
  });
}

test('#6541 a hung Orbit isolation attempt does not delay HereForIt dispatch', async () => {
  const orbitIsolation = deferred();
  const dispatched = [];
  const statuses = {
    orbit: [{ status: 'launching' }],
    hereforit: [{ status: 'pending', pre_approved: 1 }],
  };
  const snapshots = [];
  const scheduler = schedulerFor({
    getProjects: () => ['orbit', 'hereforit'],
    readAuthoritativeCounts: project => countProjectQueueStates(statuses[project]),
    onSnapshot: (project, snapshot) => snapshots.push({ project, counts: snapshot.counts }),
    runProjectTick: async (project, { setPhase, refresh }) => {
      if (project === 'orbit') {
        setPhase('worktree-preparation:orbit');
        await orbitIsolation.promise;
      } else {
        const approvedRow = statuses.hereforit.find(row => row.status === 'pending' && row.pre_approved === 1);
        if (!approvedRow) return { skipped: 'approval_required' };
        dispatched.push(project);
        approvedRow.status = 'running';
        await refresh();
      }
    },
  });

  scheduler.start();
  await waitFor(() => dispatched.includes('hereforit'));
  await waitFor(() => snapshots.some(snapshot => snapshot.project === 'hereforit' && snapshot.counts.running === 1));
  assert.equal(scheduler.diagnostics().orbit.currentLaunchPhase, 'worktree-preparation:orbit');
  assert.equal(scheduler.diagnostics().orbit.counts.launching, 1);
  assert.equal(scheduler.diagnostics().hereforit.counts.pending, 0);
  assert.equal(scheduler.diagnostics().hereforit.counts.running, 1);
  assert.equal(scheduler.diagnostics().hereforit.lastSuccessfulPoll != null, true);
  scheduler.stop();
});

test('#6541 a dirty Orbit dependency slot occupies only the Orbit project guard', async () => {
  const dirtySlotRecovery = deferred();
  let otherProjectPolls = 0;
  const scheduler = schedulerFor({
    getProjects: () => ['orbit', 'another-project'],
    runProjectTick: async (project, { setPhase }) => {
      if (project === 'orbit') {
        setPhase('dependency-pool-recovery:orbit');
        await dirtySlotRecovery.promise;
        return;
      }
      otherProjectPolls += 1;
    },
  });

  scheduler.start();
  await waitFor(() => otherProjectPolls === 1);
  assert.equal(scheduler.diagnostics().orbit.currentLaunchPhase, 'dependency-pool-recovery:orbit');
  assert.equal(scheduler.diagnostics()['another-project'].activeLaunchCount, 0);
  scheduler.stop();
});

test('#6541 a timed-out launch releases its claim into bounded retry backoff', async () => {
  const statuses = [{ status: 'pending' }];
  const releases = [];
  const snapshots = [];
  let timeoutEvidence = null;
  const scheduler = schedulerFor({
    getProjects: () => ['orbit'],
    readAuthoritativeCounts: () => countProjectQueueStates(statuses),
    onSnapshot: (_project, snapshot) => snapshots.push(snapshot),
    createLaunchHoldProbe: () => {
      const keepAlive = setInterval(() => {}, 1_000);
      return {
        stopDetailed: () => {
          clearInterval(keepAlive);
          return { eventLoopHoldMs: 17 };
        },
      };
    },
    onLaunchTimeout: (evidence) => {
      const { rowId, deadlineMs } = evidence;
      timeoutEvidence = evidence;
      statuses.splice(0, statuses.length, { status: 'retrying' });
      const nextRetryAt = new Date(Date.now() + PROJECT_LAUNCH_RETRY_CONTRACT.baseBackoffMs).toISOString();
      releases.push({ rowId, deadlineMs, nextRetryAt });
      return { released: true, status: 'retrying', nextRetryAt };
    },
    runProjectTick: async (_project, { launch }) => launch(81, ({ setPhase }) => {
      statuses.splice(0, statuses.length, { status: 'launching' });
      setPhase('launch:prompt_preparation:orbit#81');
      return new Promise(() => {});
    }, { phase: 'worktree-provisioning-and-process-registration:orbit#81' }),
  });

  const result = await scheduler.tick('orbit', 'test-timeout');
  assert.equal(result.timedOut, true);
  assert.equal(result.reason, 'launch_timeout');
  assert.deepEqual(releases.map(release => release.rowId), [81]);
  assert.equal(releases[0].deadlineMs, 40);
  assert.equal(timeoutEvidence.phase, 'launch:prompt_preparation:orbit#81');
  assert.equal("eventLoopStarvedMs" in timeoutEvidence.error, false);
  assert.equal("workTimeMs" in timeoutEvidence.error, false);
  assert.match(timeoutEvidence.error.message, /max observed event-loop delay 17ms/);
  assert.equal(scheduler.diagnostics().orbit.counts.launching, 0);
  assert.equal(scheduler.diagnostics().orbit.counts.retrying, 1);
  assert.equal(scheduler.diagnostics().orbit.activeLaunchCount, 1, 'timed-out work keeps occupying capacity until it settles');
  assert.equal(scheduler.diagnostics().orbit.reconcilingLaunchCount, 1);
  assert.ok(snapshots.some(snapshot => snapshot.counts.launching === 1));
  scheduler.stop();
});

test('#6541 project pause and global capacity gates remain authoritative', async () => {
  let projectPaused = true;
  let globalCapacityAvailable = false;
  let launches = 0;
  const scheduler = schedulerFor({
    getProjects: () => ['orbit'],
    runProjectTick: async (_project, { launch }) => {
      if (projectPaused) return { skipped: 'project_pause' };
      if (!globalCapacityAvailable) return { skipped: 'global_capacity' };
      return launch(92, async () => {
        launches += 1;
        return { launched: true };
      });
    },
  });

  assert.deepEqual(await scheduler.tick('orbit', 'paused'), { skipped: 'project_pause' });
  projectPaused = false;
  assert.deepEqual(await scheduler.tick('orbit', 'capacity'), { skipped: 'global_capacity' });
  globalCapacityAvailable = true;
  assert.equal((await scheduler.tick('orbit', 'allowed')).launched, true);
  assert.equal(launches, 1);
  scheduler.stop();
});

test('#7015 canonical integrity failure pauses every project before a launch attempt and recovery resumes automatically', async () => {
  let integrityHealthy = false;
  let projectTicks = 0;
  let launchAttempts = 0;
  const scheduler = schedulerFor({
    getProjects: () => ['orbit', 'cadenze', 'hereforit'],
    canDispatch: () => integrityHealthy
      ? { allowed: true }
      : { allowed: false, reason: 'canonical_dependency_integrity' },
    runProjectTick: async (_project, { launch }) => {
      projectTicks += 1;
      return launch(7015, async () => {
        launchAttempts += 1;
        return { launched: true };
      });
    },
  });

  const blocked = await Promise.all([
    scheduler.tick('orbit', 'integrity-failed'),
    scheduler.tick('cadenze', 'integrity-failed'),
    scheduler.tick('hereforit', 'integrity-failed'),
  ]);
  assert.deepEqual(blocked, [
    { skipped: 'canonical_dependency_integrity', dispatchPaused: true },
    { skipped: 'canonical_dependency_integrity', dispatchPaused: true },
    { skipped: 'canonical_dependency_integrity', dispatchPaused: true },
  ]);
  assert.equal(projectTicks, 0, 'the dequeue/project tick boundary must not run while integrity is failed');
  assert.equal(launchAttempts, 0, 'no row-level launch may be attempted while the fleet gate is closed');

  integrityHealthy = true;
  const recovered = await scheduler.tick('cadenze', 'integrity-recovered');
  assert.equal(recovered.launched, true);
  assert.equal(projectTicks, 1);
  assert.equal(launchAttempts, 1);
  scheduler.stop();
});

test('#6541 concurrent project schedulers cannot double-claim one row', async () => {
  let rowStatus = 'pending';
  let claims = 0;
  const runProjectTick = async (_project, { launch }) => {
    if (rowStatus !== 'pending') return { claimed: false };
    rowStatus = 'launching';
    claims += 1;
    return launch(103, async () => ({ launched: true }));
  };
  const first = schedulerFor({ getProjects: () => ['orbit'], runProjectTick });
  const second = schedulerFor({ getProjects: () => ['orbit'], runProjectTick });

  await Promise.all([
    first.tick('orbit', 'runner-a'),
    second.tick('orbit', 'runner-b'),
  ]);
  assert.equal(claims, 1);
  first.stop();
  second.stop();
});

test('#6541 authoritative counters keep updating while another project is stalled', async () => {
  const orbitLaunch = deferred();
  const statuses = {
    orbit: [{ status: 'launching' }],
    hereforit: [{ status: 'pending' }],
  };
  const snapshots = [];
  const scheduler = schedulerFor({
    getProjects: () => ['orbit', 'hereforit'],
    readAuthoritativeCounts: project => countProjectQueueStates(statuses[project]),
    onSnapshot: (project, snapshot) => snapshots.push({ project, counts: snapshot.counts }),
    runProjectTick: async (project, { setPhase, refresh }) => {
      if (project === 'orbit') {
        setPhase('worktree-provisioning:orbit');
        await orbitLaunch.promise;
        return;
      }
      statuses.hereforit.splice(0, 1, { status: 'running' });
      await refresh();
    },
  });

  scheduler.start();
  await waitFor(() => snapshots.some(snapshot => snapshot.project === 'hereforit' && snapshot.counts.running === 1));
  await waitFor(() => snapshots.some(snapshot => snapshot.project === 'orbit' && snapshot.counts.launching === 1));
  assert.equal(scheduler.diagnostics().hereforit.counts.running, 1);
  assert.equal(scheduler.diagnostics().orbit.counts.launching, 1);
  scheduler.stop();
});

test('#7380 retry deadline wakes dispatch without waiting for the normal poll', async () => {
  const startMs = Date.parse('2030-01-01T12:00:00.000Z');
  let clock = startMs;
  let nextTimerId = 1;
  const timers = new Map();
  const retryAt = () => new Date(startMs + 120).toISOString();
  let retrying = false;
  let dispatchAt = null;
  let launchAttempts = 0;
  const scheduler = schedulerFor({
    intervalMs: 60_000,
    launchDeadlineMs: 40,
    now: () => clock,
    getProjects: () => ['orbit'],
    readAuthoritativeCounts: () => retrying
      ? { retrying: 1 }
      : { pending: 1 },
    readNextRetryAt: () => retrying ? retryAt() : null,
    onLaunchTimeout: () => {
      retrying = true;
      return { released: true, status: 'retrying', nextRetryAt: retryAt() };
    },
    runProjectTick: async (_project, { launch }) => {
      if (retrying) {
        dispatchAt = clock;
        retrying = false;
        return { launched: true };
      }
      launchAttempts += 1;
      return launch(7380, () => new Promise(() => {}), { phase: 'worktree-provisioning-and-process-registration' });
    },
    setTimer: (fn, ms) => {
      const handle = { id: nextTimerId += 1, ms, unref() { return this; } };
      timers.set(handle.id, { fn, ms, due: clock + ms });
      return handle;
    },
    clearTimer: (handle) => timers.delete(handle?.id),
  });

  const tickPromise = scheduler.tick('orbit', 'forced-timeout');
  await new Promise(resolve => setImmediate(resolve));
  const deadlineTimer = [...timers.values()].find(timer => timer.ms === 40);
  assert.ok(deadlineTimer, 'the launch deadline timer is armed');
  clock = deadlineTimer.due;
  await deadlineTimer.fn();
  const timedOut = await tickPromise;
  assert.equal(timedOut.timedOut, true);
  assert.equal(launchAttempts, 1);
  const retryTimer = [...timers.values()].find(timer => timer.due === startMs + 120);
  assert.ok(retryTimer, 'the persisted retry deadline is armed as a timer');
  assert.equal(retryTimer.ms <= 80 + PROJECT_RETRY_WAKE_TOLERANCE_MS, true);

  clock = retryTimer.due;
  await retryTimer.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(dispatchAt, clock, 'dispatch happens at the retry deadline wake');
  scheduler.stop();
});
