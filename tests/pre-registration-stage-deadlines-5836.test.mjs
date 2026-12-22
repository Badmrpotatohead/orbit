import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  createLaunchStageDeadlineController,
  LaunchStageTimeoutError,
  QUEUE_RUNNER_MARKER_SCAN_TIMEOUT_MS,
  PRE_REGISTRATION_STAGE_TIMEOUT_MS,
  PRE_REGISTRATION_STAGES,
} from '../src/launch-stage-deadline.js';
import { runGitIndexPreflight } from '../src/git-preflight.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const never = () => new Promise(() => {});
const execFileAsync = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..');
const electron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');

test('PROMPT #5860 claimed marker scans outlive the queue runner pre-claim scan allowance', () => {
  assert.ok(
    PRE_REGISTRATION_STAGE_TIMEOUT_MS.marker_scan > QUEUE_RUNNER_MARKER_SCAN_TIMEOUT_MS,
    'the claimed marker scan must not time out before the queue runner pre-claim allowance',
  );
  assert.ok(
    PRE_REGISTRATION_STAGE_TIMEOUT_MS.repository_snapshot >= 90_000,
    'shared-tree snapshots must tolerate serialized Git identity capture on busy Windows repositories',
  );
});

test('launch stage attribution reports max observed event-loop delay over 50ms', async () => {
  const measured = [];
  const persisted = [];
  const controller = createLaunchStageDeadlineController({
    rowId: 6801,
    launchAttemptId: 'hold-attribution-6801',
    stageTimeouts: { claimed: 1_000 },
    persistStage: () => ({ changed: true }),
    persistSuccess: sample => persisted.push(sample),
    onStageMeasured: sample => measured.push(sample),
  });
  await controller.run('claimed', () => {
    const blockedUntil = performance.now() + 70;
    while (performance.now() < blockedUntil) { /* deterministic attributed hold */ }
  });
  assert.equal(measured.length, 1);
  assert.equal(measured[0].stage, 'claimed');
  assert.equal(measured[0].outcome, 'success');
  assert.ok(measured[0].eventLoopHoldMs >= 50, JSON.stringify(measured[0]));
  assert.equal(persisted[0].eventLoopHoldMs, measured[0].eventLoopHoldMs);
  assert.equal("eventLoopStarvedMs" in measured[0], false);
  assert.equal("workTimeMs" in measured[0], false);
  controller.complete();
});

test('PROMPT #5863 every named pre-registration stage retains ownership until its operation settles', async (t) => {
  for (const stage of PRE_REGISTRATION_STAGES) {
    await t.test(stage, async () => {
      const persisted = [];
      const timedOut = [];
      const released = [];
      let resolveLate;
      let lateContinuationRan = false;
      let runSettled = false;
      const lateOperation = new Promise(resolve => { resolveLate = resolve; });
      const controller = createLaunchStageDeadlineController({
        rowId: 5836,
        launchAttemptId: `attempt-${stage}`,
        stageTimeouts: { [stage]: 15 },
        loadFactor: 1,
        persistStage: value => {
          persisted.push(value);
          return { changed: true };
        },
        persistTimeout: value => {
          timedOut.push(value);
          return { changed: true };
        },
        releaseAttempt: value => {
          released.push(value);
          return true;
        },
      });

      const result = controller.run(stage, () => lateOperation)
        .then(() => {
          lateContinuationRan = true;
          return null;
        }, error => error)
        .finally(() => { runSettled = true; });

      await sleep(35);
      assert.equal(runSettled, false, 'deadline must not settle run while its operation is in flight');
      assert.equal(controller.active, false);
      assert.equal(controller.ownershipActive, true);
      assert.equal(controller.continuationEligible, false);
      assert.equal(controller.deadlineFired, true);
      assert.equal(controller.operationInFlight, true);
      assert.equal(controller.operationSettled, false);
      assert.equal(timedOut.length, 1);
      assert.equal(released.length, 0, 'deadline controller must not release the attempt');

      resolveLate('late success');
      const outcome = await Promise.race([
        result,
        sleep(250).then(() => new Error(`settlement test guard expired for ${stage}`)),
      ]);
      assert.equal(outcome instanceof LaunchStageTimeoutError, true);
      assert.equal(outcome.stage, stage);
      assert.equal(outcome.operationSettled, true);
      assert.equal(outcome.operationResult, 'late success');
      assert.equal(persisted.length, 1);
      assert.equal(persisted[0].stage, stage);
      assert.equal(released.length, 0);
      assert.equal(controller.active, false);
      assert.equal(controller.ownershipActive, true);
      assert.equal(controller.operationInFlight, false);
      assert.equal(controller.operationSettled, true);
      assert.equal(lateContinuationRan, false, 'late dependency completion must not resume launch');
      assert.equal(controller.complete(), true);
      assert.equal(controller.ownershipActive, false);
    });
  }
});

test('PROMPT #5836 audit scenario 5: Git identity, ACL, lock wait, and retry dependencies have independent deadlines', async (t) => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'orbit-git-preflight-5836-'));
  const gitDir = path.join(state, '.git');
  await mkdir(gitDir, { recursive: true });
  try {
    await t.test('Windows ACL and token identity child', async () => {
      const result = await Promise.race([
        runGitIndexPreflight(state, {
          spawn: never,
          currentSids: null,
          indexLockRetryDelays: [],
          operationDeadlineMs: 20,
        }),
        sleep(250).then(() => {
          throw new Error('Git ACL preflight escaped its outer deadline');
        }),
      ]);
      if (process.platform === 'win32') {
        assert.match(result.warnings.join(' '), /timed out/);
      } else {
        assert.equal(result.ok, true);
      }
    });

    await t.test('WSL service identity child', async () => {
      const result = await runGitIndexPreflight(state, {
        spawn: never,
        wslNodeMode: true,
        indexLockRetryDelays: [],
        operationDeadlineMs: 20,
        stat: () => ({ isFile: () => false, uid: 1000 }),
      });
      assert.equal(result.ok, false);
      assert.match(result.diagnostics.linuxIdentityError, /timed out/);
    });

    await t.test('index lock retry wait', async () => {
      await assert.rejects(
        runGitIndexPreflight(state, {
          exists: target => target === gitDir || target.endsWith('index.lock'),
          write: () => {},
          unlink: () => {},
          sleep: never,
          indexLockRetryDelays: [1],
          operationDeadlineMs: 20,
        }),
        error => error?.code === 'GIT_PREFLIGHT_OPERATION_TIMEOUT'
          && error?.label === 'git-index-lock-retry',
      );
    });

    await t.test('transient index write retry wait', async () => {
      let writes = 0;
      await assert.rejects(
        runGitIndexPreflight(state, {
          write: () => {
            writes += 1;
            if (writes === 1) {
              const error = new Error('injected write contention');
              error.code = 'EACCES';
              throw error;
            }
          },
          unlink: () => {},
          sleep: never,
          indexLockRetryDelays: [],
          operationDeadlineMs: 20,
        }),
        error => error?.code === 'GIT_PREFLIGHT_OPERATION_TIMEOUT'
          && error?.label === 'git-index-write-retry',
      );
    });
  } finally {
    await rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('PROMPT #5836 stale attempts cannot register, fail, or release a newer launch', async () => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'orbit-launch-fencing-5836-'));
  const projectsRoot = path.join(state, 'projects');
  await mkdir(projectsRoot, { recursive: true });
  await writeFile(path.join(state, 'config.json'), JSON.stringify({ projectsRoot, projects: {} }));
  try {
    const { stdout } = await execFileAsync(electron, [
      path.join(root, 'tests', 'fixtures', 'pre-registration-queue-fencing-5836.mjs'),
    ], {
      cwd: root,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ORBIT_CONFIG_DIR: state,
      },
    });
    const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(result.ok, true);
    assert.notEqual(result.firstAttempt, result.secondAttempt);
    assert.equal(result.launchStage, 'registered_running');
    assert.deepEqual(result.terminalStages, ['agent_trust', 'prelaunch_hold', 'launch_not_accepted']);
  } finally {
    await rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
