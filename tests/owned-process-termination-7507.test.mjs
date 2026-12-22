import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  BUILD_CANCELLATION_GRACE_POLICY,
  createOwnedProcessOwnership,
  terminateOwnedBuildProcessTree,
} from '../src/modules/owned-process-termination.js';
import {
  createProcessIdentity,
  inspectOwnedProcessTree,
  SELF_BUILD_TIMEOUT_OUTCOME,
} from '../src/modules/release-self-build.js';
import {
  _activeReleaseBuildsForTests,
  cancelReleaseBuild,
} from '../src/modules/build-runner.js';

const HOST = 'test-host:win32';
const ROOT_PID = 7507;
const ROOT_START = '2026-09-14T10:00:00.000Z';
const RECYCLED_START = '2026-09-14T10:05:30.000Z';

function ownership(overrides = {}) {
  return createOwnedProcessOwnership({
    pid: ROOT_PID,
    startedAt: ROOT_START,
    hostIdentity: HOST,
    processGroup: false,
    label: 'targetBuild',
    platform: 'win32',
    ...overrides,
  });
}

function snapshotRow(pid, parentPid, startedAt) {
  return { pid, parentPid, startedAt, pgid: null };
}

test('the pre-graceful inspection is never reused: exact identity is re-validated immediately before the force kill', async () => {
  const calls = [];
  // The owned root is alive and owned when cancellation starts. During the
  // grace wait it exits and the OS hands PID 7507 to an unrelated process.
  const inspect = async (row, options) => {
    calls.push('inspect');
    const startedAt = calls.filter(call => call === 'inspect').length === 1 ? ROOT_START : RECYCLED_START;
    return inspectOwnedProcessTree(row, {
      platform: options.platform,
      enumerateProcesses: async () => [
        snapshotRow(ROOT_PID, 900, startedAt),
        snapshotRow(ROOT_PID + 1, ROOT_PID, '2026-09-14T10:00:01.000Z'),
      ],
    });
  };

  const evidence = await terminateOwnedBuildProcessTree(ownership(), 'pid-reuse-probe', {
    platform: 'win32',
    graceMs: 10,
    forceWaitMs: 10,
    pollMs: 1,
  }, {
    inspect,
    gracefulStop: () => { calls.push('graceful'); return true; },
    waitForExit: async () => { calls.push('wait'); return false; },
    forceKill: () => { calls.push('force'); return true; },
    rootPidIsAlive: () => true,
    processStartMarker: () => RECYCLED_START,
  });

  // Ordering proves the re-validation sits after the grace wait, not before it.
  assert.deepEqual(calls, ['inspect', 'graceful', 'wait', 'inspect']);
  assert.equal(evidence.forceKillRefused, true);
  assert.equal(evidence.forceKillAttempted, false);
  assert.equal(evidence.outcome, 'force-kill-refused');
  assert.equal(evidence.terminated, false);
  assert.equal(evidence.refusalReason, 'recorded_root_identity_mismatch');
  assert.equal(evidence.inspections.length, 2);
  assert.equal(evidence.inspections[0].stage, 'pre-graceful');
  assert.equal(evidence.inspections[0].state, 'owned');
  assert.equal(evidence.inspections[1].stage, 'pre-force-kill');
  assert.equal(evidence.inspections[1].state, 'mismatch');
  assert.equal(evidence.inspections[1].method, 'process-tree');
});

test('a still-owned tree is force-killed only after the second inspection confirms the same identity', async () => {
  const order = [];
  const evidence = await terminateOwnedBuildProcessTree(ownership(), 'still-owned', {
    platform: 'win32',
    graceMs: 10,
    forceWaitMs: 10,
    pollMs: 1,
  }, {
    inspect: async (row, options) => {
      order.push('inspect');
      return inspectOwnedProcessTree(row, {
        platform: options.platform,
        enumerateProcesses: async () => [snapshotRow(ROOT_PID, 900, ROOT_START)],
      });
    },
    gracefulStop: () => { order.push('graceful'); return true; },
    waitForExit: async () => { order.push('wait'); return order.filter(step => step === 'wait').length > 1; },
    forceKill: () => { order.push('force'); return true; },
    rootPidIsAlive: () => true,
    processStartMarker: () => ROOT_START,
  });

  assert.deepEqual(order, ['inspect', 'graceful', 'wait', 'inspect', 'force', 'wait']);
  assert.equal(evidence.outcome, 'stopped-after-force');
  assert.equal(evidence.terminated, true);
  assert.equal(evidence.forceKillAttempted, true);
  assert.equal(evidence.forceKillRefused, false);
});

test('an owned root that exits during the grace period is reported as gone, not force-killed', async () => {
  let inspections = 0;
  const evidence = await terminateOwnedBuildProcessTree(ownership(), 'exited-in-grace', {
    platform: 'win32',
    graceMs: 10,
    forceWaitMs: 10,
    pollMs: 1,
  }, {
    inspect: async (row, options) => {
      inspections += 1;
      const alive = inspections === 1;
      return inspectOwnedProcessTree(row, {
        platform: options.platform,
        enumerateProcesses: async () => (alive ? [snapshotRow(ROOT_PID, 900, ROOT_START)] : []),
      });
    },
    gracefulStop: () => true,
    waitForExit: async () => false,
    forceKill: () => assert.fail('force kill must not run once the owned root is gone'),
    rootPidIsAlive: () => false,
    processStartMarker: () => null,
  });

  assert.equal(evidence.outcome, 'already-exited');
  assert.equal(evidence.terminated, true);
  assert.equal(evidence.forceKillAttempted, false);
});

test('an indeterminate tree verdict falls back to a fresh root-marker read and still refuses a recycled PID', async () => {
  // Linux hosts cannot enumerate the tree. The fallback is still a read taken
  // now, immediately before the force kill - never the stale step-1 result.
  const markers = [ROOT_START, RECYCLED_START];
  const evidence = await terminateOwnedBuildProcessTree(
    ownership({ platform: 'linux' }),
    'unsupported-platform',
    { platform: 'linux', graceMs: 10, forceWaitMs: 10, pollMs: 1 },
    {
      gracefulStop: () => true,
      waitForExit: async () => false,
      forceKill: () => assert.fail('force kill must not run on a recycled PID'),
      rootPidIsAlive: () => true,
      processStartMarker: () => markers.shift() ?? RECYCLED_START,
    },
  );

  assert.equal(evidence.inspections[0].method, 'root-start-marker');
  assert.equal(evidence.inspections[0].state, 'owned');
  assert.equal(evidence.inspections[1].method, 'root-start-marker');
  assert.equal(evidence.inspections[1].state, 'mismatch');
  assert.equal(evidence.inspections[1].note, 'root_start_marker_changed');
  assert.equal(evidence.outcome, 'force-kill-refused');
  assert.equal(evidence.forceKillRefused, true);
});

test('the primitive reports termination evidence only and never a lifecycle verdict', async () => {
  const evidence = await terminateOwnedBuildProcessTree(ownership(), 'shape', {
    platform: 'win32',
    graceMs: 1,
    forceWaitMs: 1,
    pollMs: 1,
  }, {
    inspect: async () => ({ verdict: 'unknown', reason: 'recorded_root_not_running' }),
  });
  assert.deepEqual(Object.keys(evidence).sort(), [
    'forceKillAttempted',
    'forceKillRefused',
    'gracePolicy',
    'gracefulSignalSent',
    'inspections',
    'outcome',
    'ownership',
    'reason',
    'refusalReason',
    'steps',
    'terminated',
  ]);
  // No lifecycle vocabulary: the primitive must not decide what "cancelled" means.
  const serialized = JSON.stringify(evidence);
  assert.doesNotMatch(serialized, /"status"/);
  assert.doesNotMatch(serialized, /cancellation-unconfirmed/);
});

// ---------------------------------------------------------------------------
// Both cancel paths route through the one primitive.
// ---------------------------------------------------------------------------

class BuildDb {
  constructor(row) {
    this.row = { ...row };
    this.selfBuildId = row.self_build_id_link || null;
  }

  prepare(sql) {
    if (/SELECT \* FROM builds WHERE id = \?/i.test(sql)) {
      return { get: id => (Number(id) === Number(this.row.id) ? { ...this.row } : undefined) };
    }
    if (/SELECT build_id FROM self_builds WHERE legacy_build_id = \?/i.test(sql)) {
      return { get: () => (this.selfBuildId ? { build_id: this.selfBuildId } : undefined) };
    }
    if (/SELECT legacy_build_id FROM self_builds WHERE build_id = \?/i.test(sql)) {
      return { get: () => ({ legacy_build_id: this.row.id }) };
    }
    if (/UPDATE builds SET/i.test(sql)) {
      return {
        run: values => {
          if (Number(values.id) !== Number(this.row.id)) return { changes: 0 };
          Object.assign(this.row, Object.fromEntries(Object.entries(values).filter(([key]) => key !== 'id')));
          return { changes: 1 };
        },
      };
    }
    throw new Error(`Unexpected SQL in 7507 fixture: ${sql}`);
  }
}

test.afterEach(() => {
  _activeReleaseBuildsForTests.clear();
});

function terminationSpy(calls, evidence) {
  return async (owned, reason, policy, hooks) => {
    calls.push({ reason, pid: owned?.pid, policy, hasInspect: typeof hooks?.inspect === 'function' });
    return {
      reason,
      outcome: evidence.outcome,
      terminated: evidence.terminated === true,
      forceKillAttempted: false,
      forceKillRefused: evidence.forceKillRefused === true,
      refusalReason: evidence.refusalReason || null,
      gracefulSignalSent: true,
      gracePolicy: policy,
      ownership: { pid: owned?.pid ?? null },
      inspections: [],
      steps: [],
    };
  };
}

test('regular Dispatch cancellation and isolated self-build cancellation call the same termination primitive', async () => {
  const calls = [];
  const terminate = terminationSpy(calls, { outcome: 'stopped-after-force', terminated: true });

  const regularDb = new BuildDb({
    id: 7507,
    project: 'fixture',
    status: 'running',
    process_pid: ROOT_PID,
    process_started_at: ROOT_START,
    host_identity: HOST,
    process_identity: createProcessIdentity(ROOT_PID, ROOT_START, HOST),
    process_group_or_job_id: `tree-root:${ROOT_PID}`,
  });
  _activeReleaseBuildsForTests.set('fixture:win', {
    buildId: 7507,
    project: 'fixture',
    system: 'regular-dispatch',
    cancelPromise: null,
    processController: {
      current: {
        child: { pid: ROOT_PID },
        pid: ROOT_PID,
        startedAt: ROOT_START,
        label: 'targetBuild',
        processGroup: false,
        logStream: null,
        ownership: ownership(),
      },
      cancelRequested: false,
      cancelPromise: null,
      cancelFinalStatus: null,
    },
  });

  const regular = await cancelReleaseBuild(7507, {
    db: regularDb,
    platform: 'win32',
    processStartMarker: () => ROOT_START,
    targetIsAlive: () => true,
    terminate,
  });
  assert.equal(regular.status, 'cancelled');
  assert.equal(regularDb.row.status, 'cancelled');

  _activeReleaseBuildsForTests.clear();

  const selfDb = new BuildDb({
    id: 7508,
    project: 'fixture',
    status: 'cancelled',
    self_build_id_link: 'self-7507',
  });
  let aborted = false;
  _activeReleaseBuildsForTests.set('fixture:self', {
    buildId: 'self-7507',
    legacyBuildId: 7508,
    project: 'fixture',
    system: 'isolated-self-build',
    cancelPromise: null,
    abortController: { abort: () => { aborted = true; } },
    promise: Promise.resolve({ ok: false }),
    processOwnership: { ownership: ownership() },
  });

  const isolated = await cancelReleaseBuild(7508, {
    db: selfDb,
    platform: 'win32',
    processStartMarker: () => ROOT_START,
    targetIsAlive: () => true,
    terminate,
  });
  assert.equal(aborted, true);
  assert.equal(isolated.status, 'cancelled');

  assert.equal(calls.length, 2);
  assert.match(calls[0].reason, /^regular-dispatch-cancel:7507$/);
  assert.match(calls[1].reason, /^isolated-self-build-cancel:self-7507$/);
  for (const call of calls) {
    assert.equal(call.pid, ROOT_PID);
    assert.equal(call.hasInspect, true);
    assert.equal(call.policy.graceMs, BUILD_CANCELLATION_GRACE_POLICY.graceMs);
  }
});

test('a refused force kill is reported truthfully on both cancel paths', async () => {
  const calls = [];
  const terminate = terminationSpy(calls, {
    outcome: 'force-kill-refused',
    terminated: false,
    forceKillRefused: true,
    refusalReason: 'recorded_root_identity_mismatch',
  });

  const regularDb = new BuildDb({
    id: 7507,
    project: 'fixture',
    status: 'running',
    process_pid: ROOT_PID,
    process_started_at: ROOT_START,
    host_identity: HOST,
  });
  _activeReleaseBuildsForTests.set('fixture:win', {
    buildId: 7507,
    project: 'fixture',
    system: 'regular-dispatch',
    cancelPromise: null,
    processController: {
      current: {
        child: { pid: ROOT_PID },
        pid: ROOT_PID,
        startedAt: ROOT_START,
        label: 'targetBuild',
        processGroup: false,
        logStream: null,
        ownership: ownership(),
      },
      cancelRequested: false,
      cancelPromise: null,
      cancelFinalStatus: null,
    },
  });

  const regular = await cancelReleaseBuild(7507, {
    db: regularDb,
    platform: 'win32',
    processStartMarker: () => ROOT_START,
    targetIsAlive: () => true,
    terminate,
  });
  assert.equal(regular.ok, false);
  assert.equal(regular.code, 'process-identity-changed');
  assert.equal(regular.status, 'cancellation-unconfirmed');
  assert.equal(regularDb.row.status, 'cancellation-unconfirmed');

  _activeReleaseBuildsForTests.clear();

  // The self-build phase machine reached 'cancelled' on its own, but the owned
  // tree could not be proven dead. Honesty wins over the phase row.
  const selfDb = new BuildDb({
    id: 7508,
    project: 'fixture',
    status: 'cancelled',
    self_build_id_link: 'self-7507',
  });
  _activeReleaseBuildsForTests.set('fixture:self', {
    buildId: 'self-7507',
    legacyBuildId: 7508,
    project: 'fixture',
    system: 'isolated-self-build',
    cancelPromise: null,
    abortController: { abort: () => {} },
    promise: Promise.resolve({ ok: false }),
    processOwnership: { ownership: ownership() },
  });
  const isolated = await cancelReleaseBuild(7508, {
    db: selfDb,
    platform: 'win32',
    terminate,
  });
  assert.equal(isolated.ok, false);
  assert.equal(isolated.code, 'process-identity-changed');
  assert.equal(isolated.status, 'cancellation-unconfirmed');
  assert.equal(isolated.termination.forceKillRefused, true);
});

test('inspectOwnedProcessTree is the default ownership inspector on the live cancel path', async () => {
  let enumerated = 0;
  const db = new BuildDb({
    id: 7507,
    project: 'fixture',
    status: 'running',
    process_pid: ROOT_PID,
    process_started_at: ROOT_START,
    host_identity: HOST,
    process_identity: createProcessIdentity(ROOT_PID, ROOT_START, HOST),
    process_group_or_job_id: `tree-root:${ROOT_PID}`,
  });
  _activeReleaseBuildsForTests.set('fixture:win', {
    buildId: 7507,
    project: 'fixture',
    system: 'regular-dispatch',
    cancelPromise: null,
    processController: {
      current: {
        child: { pid: ROOT_PID },
        pid: ROOT_PID,
        startedAt: ROOT_START,
        label: 'targetBuild',
        processGroup: false,
        logStream: null,
        ownership: ownership(),
      },
      cancelRequested: false,
      cancelPromise: null,
      cancelFinalStatus: null,
    },
  });

  let forced = 0;
  const result = await cancelReleaseBuild(7507, {
    db,
    platform: 'win32',
    graceMs: 5,
    forceWaitMs: 5,
    pollMs: 1,
    processStartMarker: () => ROOT_START,
    targetIsAlive: () => true,
    rootPidIsAlive: () => true,
    gracefulStop: () => true,
    forceKill: () => { forced += 1; return true; },
    waitForExit: async () => forced > 0,
    // Drives the REAL inspectOwnedProcessTree, no stubbed inspector.
    enumerateProcesses: async () => {
      enumerated += 1;
      return [snapshotRow(ROOT_PID, 900, ROOT_START)];
    },
  });

  assert.equal(enumerated, 2, 'the tree is enumerated before the graceful signal and again before the force kill');
  assert.equal(forced, 1);
  assert.equal(result.status, 'cancelled');
});

test('the cancellation grace policy and the self-build execution deadline stay separate settings', () => {
  assert.deepEqual(Object.keys(SELF_BUILD_TIMEOUT_OUTCOME).sort(), ['phase', 'terminalFailureReason']);
  for (const key of Object.keys(SELF_BUILD_TIMEOUT_OUTCOME)) {
    assert.equal(typeof SELF_BUILD_TIMEOUT_OUTCOME[key], 'string');
  }
  assert.deepEqual(Object.keys(BUILD_CANCELLATION_GRACE_POLICY).sort(), ['forceWaitMs', 'graceMs', 'pollMs']);
  for (const key of Object.keys(BUILD_CANCELLATION_GRACE_POLICY)) {
    assert.equal(typeof BUILD_CANCELLATION_GRACE_POLICY[key], 'number');
  }

  const primitive = readFileSync(new URL('../src/modules/owned-process-termination.js', import.meta.url), 'utf8');
  assert.doesNotMatch(primitive, /SELF_BUILD_TIMEOUT_OUTCOME\s*[.[]/);

  const runner = readFileSync(new URL('../src/modules/build-runner.js', import.meta.url), 'utf8');
  assert.match(runner, /terminate = terminateOwnedBuildProcessTree/);
  assert.match(runner, /inspectOwnership = inspectOwnedProcessTree/);
  assert.match(runner, /regular-dispatch-cancel:/);
  assert.match(runner, /isolated-self-build-cancel:/);

  // A refused force kill reaches the operator as a refusal, not as a silent
  // "we tried" or as success.
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /data\?\.code === 'process-identity-changed'/);
  assert.match(dashboard, /Nothing was killed\./);
  assert.doesNotMatch(dashboard, />process-identity-changed</);
});
