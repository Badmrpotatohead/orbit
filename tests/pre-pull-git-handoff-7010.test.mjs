import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  PRE_PULL_MAX_LOOP_HOLD_MS,
  prePullLoopHoldStats,
  resetPrePullLoopHoldStats,
  runPrePullGitWithAttribution,
} from '../src/pre-pull-instrumentation.js';

const SLOW_CHILD_MS = 30_001;
const PRE_PULL_STASH_LABELS = [
  'git-stash-age:orbit',
  'git-stash-ts:orbit',
  'git-stash-list-concern-recheck:orbit',
];

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

test('#7010 every slow stash probe yields its worker result before caller handling', async () => {
  resetPrePullLoopHoldStats();
  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 10);
  try {
    const results = await Promise.all(PRE_PULL_STASH_LABELS.map(label => runPrePullGitWithAttribution({
      args: ['stash', 'list'],
      projectRoot: process.cwd(),
      timeoutMs: SLOW_CHILD_MS + 5_000,
      label,
      // Simulates a contended 30s Git child. The child is intentionally
      // asynchronous; the assertion guards the main-thread result handoff.
      spawnGit: async options => {
        options.onSpawn?.();
        await sleep(SLOW_CHILD_MS);
        return { code: 0, stdout: '', stderr: '' };
      },
    })));

    assert.ok(ticks > 100, 'the event loop must keep servicing timers while Git is pending');
    for (const result of results) {
      assert.equal(result.status, 0);
      assert.ok(
        result.telemetry.maxLoopHoldMs < PRE_PULL_MAX_LOOP_HOLD_MS,
        `${result.telemetry.label} exceeded the ${PRE_PULL_MAX_LOOP_HOLD_MS}ms loop-hold ceiling`,
      );
      assert.equal(result.telemetry.loopHoldBreached, false);
    }
    assert.equal(prePullLoopHoldStats().breaches, 0);
  } finally {
    clearInterval(ticker);
    resetPrePullLoopHoldStats();
  }
});

test('#7010 the shared pre-pull runner bypasses synchronous repository discovery for every caller', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const executor = readFileSync(new URL('../src/git-executor.js', import.meta.url), 'utf8');
  const runner = server.slice(
    server.indexOf('async function _runPrePullGit('),
    server.indexOf('const PRE_PULL_AUTOSTASH_RE'),
  );

  assert.match(runner, /const prePullRepositoryKey = resolve\(String\(projectRoot \|\| '\.'\)\)/);
  assert.match(runner, /repositoryKey: prePullRepositoryKey/);
  assert.match(runner, /skipMainThreadLockDiagnostics: true/);
  assert.match(runner, /runPrePullGitWithAttribution/);
  assert.match(executor, /function requestedRepositoryKey\(cwd, options = \{\}\)/);
  assert.match(executor, /return supplied \? resolve\(supplied\)\.toLowerCase\(\) : repositoryKey\(cwd\);/);
  assert.match(executor, /const lockInspectionSkipped = job\.skipMainThreadLockDiagnostics === true/);
});
