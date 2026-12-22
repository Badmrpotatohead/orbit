import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  _activeReleaseBuildsForTests,
  cancelReleaseBuild,
} from '../src/modules/build-runner.js';

class BuildDb {
  constructor(row) {
    this.row = { ...row };
    this.selfBuildId = null;
  }

  prepare(sql) {
    if (/SELECT \* FROM builds WHERE id = \?/i.test(sql)) {
      return { get: id => Number(id) === Number(this.row.id) ? { ...this.row } : undefined };
    }
    if (/SELECT build_id FROM self_builds WHERE legacy_build_id = \?/i.test(sql)) {
      return { get: () => this.selfBuildId ? { build_id: this.selfBuildId } : undefined };
    }
    if (/SELECT legacy_build_id FROM self_builds WHERE build_id = \?/i.test(sql)) {
      return { get: id => String(id) === String(this.selfBuildId) ? { legacy_build_id: this.row.id } : undefined };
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
    throw new Error(`Unexpected SQL in cancellation fixture: ${sql}`);
  }
}

function fixture(overrides = {}) {
  const db = new BuildDb({
    id: 5734,
    project: 'fixture',
    status: 'running',
    process_pid: 4242,
    process_started_at: 'spawn-marker',
    ...overrides.row,
  });
  const controller = {
    current: {
      child: { pid: 4242 },
      pid: 4242,
      startedAt: 'spawn-marker',
      label: 'buildCommand',
      processGroup: false,
      logStream: null,
    },
    cancelRequested: false,
    cancelPromise: null,
    cancelFinalStatus: null,
  };
  const entry = {
    buildId: db.row.id,
    project: db.row.project,
    system: 'regular-dispatch',
    processController: controller,
    cancelPromise: null,
  };
  _activeReleaseBuildsForTests.set('fixture:win', entry);
  return { db, controller, entry };
}

test.afterEach(() => {
  _activeReleaseBuildsForTests.clear();
});

test('regular Dispatch cancellation is single-flight, escalates, confirms death, and is idempotent', async () => {
  const { db } = fixture();
  let gracefulCalls = 0;
  let forceCalls = 0;
  let waits = 0;
  let releaseWait;
  const firstWait = new Promise(resolve => { releaseWait = resolve; });
  const options = {
    db,
    platform: 'win32',
    processStartMarker: () => 'spawn-marker',
    targetIsAlive: () => true,
    rootPidIsAlive: () => true,
    gracefulStop: () => { gracefulCalls += 1; return true; },
    forceKill: () => { forceCalls += 1; return true; },
    waitForExit: async () => {
      waits += 1;
      if (waits === 1) {
        await firstWait;
        return false;
      }
      return true;
    },
  };

  const first = cancelReleaseBuild(5734, options);
  const second = cancelReleaseBuild(5734, options);
  releaseWait();
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(firstResult.status, 'cancelled');
  assert.equal(secondResult.status, 'cancelled');
  assert.equal(secondResult.alreadyCancelling, true);
  assert.equal(gracefulCalls, 1);
  assert.equal(forceCalls, 1);
  assert.equal(db.row.status, 'cancelled');

  const thirdResult = await cancelReleaseBuild(5734, options);
  assert.equal(thirdResult.alreadyCancelled, true);
  assert.equal(forceCalls, 1);
});

test('PID reuse is refused before any termination signal', async () => {
  const { db } = fixture();
  let gracefulCalls = 0;
  let forceCalls = 0;
  const result = await cancelReleaseBuild(5734, {
    db,
    processStartMarker: () => 'different-process-marker',
    targetIsAlive: () => true,
    gracefulStop: () => { gracefulCalls += 1; },
    forceKill: () => { forceCalls += 1; },
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'process-identity-mismatch');
  assert.equal(gracefulCalls, 0);
  assert.equal(forceCalls, 0);
  assert.equal(db.row.status, 'running');
});

test('unconfirmed process death gets an honest terminal status', async () => {
  const { db } = fixture();
  const result = await cancelReleaseBuild(5734, {
    db,
    processStartMarker: () => 'spawn-marker',
    targetIsAlive: () => true,
    rootPidIsAlive: () => true,
    gracefulStop: () => true,
    forceKill: () => true,
    waitForExit: async () => false,
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, 'cancellation-unconfirmed');
  assert.equal(result.code, 'termination-unconfirmed');
  assert.equal(db.row.status, 'cancellation-unconfirmed');
});

test('already-terminal builds are rejected and missing live process is explicit', async () => {
  const terminal = fixture({ row: { status: 'succeeded' } });
  const terminalResult = await cancelReleaseBuild(5734, { db: terminal.db });
  assert.equal(terminalResult.code, 'build-terminal');

  _activeReleaseBuildsForTests.clear();
  const runningDb = new BuildDb({
    id: 5734,
    project: 'fixture',
    status: 'running',
    process_pid: 4242,
    process_started_at: 'spawn-marker',
  });
  const missingResult = await cancelReleaseBuild(5734, { db: runningDb });
  assert.equal(missingResult.code, 'no-live-process');
});

test('a preparing isolated self-build is cancelled before its typed process starts', async () => {
  _activeReleaseBuildsForTests.clear();
  const db = new BuildDb({
    id: 5734,
    project: 'fixture',
    status: 'preparing',
    process_pid: null,
    process_started_at: null,
  });
  db.selfBuildId = 'self-preparing-5734';
  let aborted = false;
  _activeReleaseBuildsForTests.set('fixture:win', {
    buildId: db.selfBuildId,
    system: 'isolated-self-build',
    abortController: { abort: () => { aborted = true; } },
    processOwnership: { ownership: null },
    cancelPromise: null,
    promise: Promise.resolve().then(() => { db.row.status = 'cancelled'; }),
  });

  const result = await cancelReleaseBuild(5734, { db });

  assert.equal(aborted, true);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'cancelled');
  assert.equal(db.row.status, 'cancelled');
});

test('process controller threading, route, schema, and plain-language UI remain wired', () => {
  const runner = readFileSync(new URL('../src/modules/build-runner.js', import.meta.url), 'utf8');
  const routes = readFileSync(new URL('../src/routes/release.js', import.meta.url), 'utf8');
  const queue = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

  assert.match(runner, /processController\?\.register\(handle\.child, label \|\| state\.role, logStream, handle\)/);
  assert.match(runner, /system: 'regular-dispatch'/);
  assert.match(routes, /post\('\/release\/build\/:buildId\/cancel', guard/);
  assert.match(queue, /process_pid\s+INTEGER/);
  assert.match(queue, /process_started_at TEXT/);
  assert.match(dashboard, /pdBuildsCancelBuild/);
  assert.match(dashboard, /stop not confirmed/);
  assert.doesNotMatch(dashboard, />cancellation-unconfirmed</);
});
