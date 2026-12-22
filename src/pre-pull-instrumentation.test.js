import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPrePullStaleness,
  classifyPrePullGitFailure,
  formatPrePullSkipError,
  planSharedTreeLaunchInspection,
  prePullPromptLabel,
  resolvePrePullFailurePolicy,
  runPrePullGitWithAttribution,
} from './pre-pull-instrumentation.js';

test('simulated slow pre-pull git is attributed to spawn time, not loop hold', async () => {
  const logs = [];
  const result = await runPrePullGitWithAttribution({
    args: ['status', '--porcelain'],
    projectRoot: process.cwd(),
    timeoutMs: 1000,
    label: 'git-status:test',
    spawnGit: ({ onSpawn }) => new Promise((resolve) => {
      onSpawn?.({});
      setTimeout(() => resolve({ code: 0, stdout: '', stderr: '' }), 350);
    }),
    setHeavyOp: () => ({ id: 1 }),
    clearHeavyOp: () => {},
    logFn: line => logs.push(line),
    trace: true,
  });

  assert.equal(result.status, 0);
  assert.ok(result.telemetry.spawnToExitMs >= 300, `spawnToExitMs=${result.telemetry.spawnToExitMs}`);
  assert.ok(result.telemetry.maxLoopHoldMs < 250, `maxLoopHoldMs=${result.telemetry.maxLoopHoldMs}`);
  assert.match(logs.join('\n'), /spawnToExitMs=/);
  assert.match(logs.join('\n'), /maxLoopHoldMs=/);
});

test('a second shared-tree launch skips mutating and redundant repository inspection', () => {
  assert.deepEqual(
    planSharedTreeLaunchInspection({ hasOtherLiveOwner: true }),
    {
      runPrePullSync: false,
      runDirtyStatus: false,
      reason: 'live_shared_worktree_owner',
    },
  );
});

test('the first shared-tree launch still performs repository inspection', () => {
  assert.deepEqual(
    planSharedTreeLaunchInspection({ hasOtherLiveOwner: false }),
    {
      runPrePullSync: true,
      runDirtyStatus: true,
      reason: null,
    },
  );
});

test('pre-pull failures hold by default and proceed-stale is an explicit escape hatch', () => {
  assert.equal(resolvePrePullFailurePolicy({}), 'hold');
  assert.equal(resolvePrePullFailurePolicy({ prePullFailurePolicy: 'hold' }), 'hold');
  assert.equal(resolvePrePullFailurePolicy({ prePullFailurePolicy: 'proceed-stale' }), 'proceed-stale');
  assert.equal(resolvePrePullFailurePolicy({ prePullFailurePolicy: 'unsafe-typo' }), 'hold');
});

test('forced shelve failure and launch contention produce the same attributed stale contract', () => {
  for (const reason of ['queue_churn_shelve_failed', 'launch_contention']) {
    const staleness = buildPrePullStaleness({
      reason,
      behindCount: 13,
      branch: 'master',
      upstream: 'origin/master',
      policy: 'hold',
      detail: 'forced by test',
      now: '2026-08-12T00:00:00.000Z',
    });
    const line = formatPrePullSkipError({
      slug: 'orbit',
      promptLabel: prePullPromptLabel({ id: 649, prompt_number: '6284' }),
      staleness,
    });
    assert.equal(staleness.policy, 'hold');
    assert.equal(staleness.distanceBehindUpstream, 13);
    assert.match(line, /^Pre-pull #6284 skipped for orbit:/);
    assert.match(line, new RegExp(`reason=${reason}`));
    assert.match(line, /distance=13 commits behind upstream; policy=hold/);
  }
});

test('unresolved prompt attribution falls back to queue row id and never question mark', () => {
  assert.equal(prePullPromptLabel({ id: 649 }), 'q649');
  assert.doesNotMatch(prePullPromptLabel({ id: 649 }), /\?/);
  assert.equal(buildPrePullStaleness({ reason: 'launch_contention' }).distanceBehindUpstream, null);
});

test('network and timeout failures receive distinct reasons', () => {
  assert.equal(classifyPrePullGitFailure({ stderr: 'fatal: could not resolve host github.com' }, 'pull_failed'), 'network_failure');
  assert.equal(classifyPrePullGitFailure({ stderr: 'process timed out after 45000ms' }, 'pull_failed'), 'timeout');
  assert.equal(classifyPrePullGitFailure({ stderr: 'rebase failed' }, 'pull_failed'), 'pull_failed');
});
