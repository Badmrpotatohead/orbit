import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  getCachedLaunchGitQuery,
  invalidateLaunchGitQueryCache,
  resetLaunchGitQueryCacheForTests,
} from '../src/launch-git-query-cache.js';
import { runCommitHeldWorker } from '../src/commit-held-worker-client.js';
import {
  runSynchronousSubprocess,
  withLaunchSubprocessGuard,
} from '../src/launch-subprocess-guard.js';
import { defaultRunGit } from '../src/worktree-run-isolation.js';

const execFileAsync = promisify(execFile);

test.beforeEach(() => resetLaunchGitQueryCacheForTests());

test('launch Git query cache hits until expiry', async () => {
  let current = 100;
  let loads = 0;
  const load = async () => ++loads;
  assert.equal(await getCachedLaunchGitQuery('orbit', 'branches', load, { ttlMs: 50, now: () => current }), 1);
  assert.equal(await getCachedLaunchGitQuery('orbit', 'branches', load, { ttlMs: 50, now: () => current }), 1);
  assert.equal(loads, 1);
  current = 151;
  assert.equal(await getCachedLaunchGitQuery('orbit', 'branches', load, { ttlMs: 50, now: () => current }), 2);
  assert.equal(loads, 2);
});

test('launch Git query cache coalesces matching in-flight loads', async () => {
  let resolveLoad;
  let loads = 0;
  const load = () => {
    loads += 1;
    return new Promise(resolve => { resolveLoad = resolve; });
  };
  const first = getCachedLaunchGitQuery('orbit', 'branches', load);
  const second = getCachedLaunchGitQuery('orbit', 'branches', load);
  await Promise.resolve();
  assert.equal(loads, 1);
  resolveLoad('shared');
  assert.equal(await first, 'shared');
  assert.equal(await second, 'shared');
});

test('terminal invalidation clears values and fences stale in-flight completion', async () => {
  let resolveFirst;
  let loads = 0;
  const first = getCachedLaunchGitQuery('orbit', 'branches', () => {
    loads += 1;
    return new Promise(resolve => { resolveFirst = resolve; });
  });
  await Promise.resolve();
  invalidateLaunchGitQueryCache('orbit');
  const second = getCachedLaunchGitQuery('orbit', 'branches', async () => ++loads);
  assert.equal(await second, 2);
  resolveFirst('stale');
  assert.equal(await first, 'stale');
  assert.equal(await getCachedLaunchGitQuery('orbit', 'branches', async () => ++loads), 2);
  assert.equal(loads, 2);
});

test('invalidation is isolated by project', async () => {
  let orbitLoads = 0;
  let studioLoads = 0;
  await getCachedLaunchGitQuery('orbit', 'branches', async () => ++orbitLoads);
  await getCachedLaunchGitQuery('imagestudio', 'branches', async () => ++studioLoads);
  invalidateLaunchGitQueryCache('orbit');
  await getCachedLaunchGitQuery('orbit', 'branches', async () => ++orbitLoads);
  await getCachedLaunchGitQuery('imagestudio', 'branches', async () => ++studioLoads);
  assert.equal(orbitLoads, 2);
  assert.equal(studioLoads, 1);
});

test('canonical terminal queue transitions invalidate the project cache', async () => {
  const configDir = join(process.cwd(), '.tmp', `launch-cache-terminal-6035d-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
    const queueUrl = new URL('../src/queue.js', import.meta.url).href;
    const cacheUrl = new URL('../src/launch-git-query-cache.js', import.meta.url).href;
    const script = `
      process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
      const queue = await import(${JSON.stringify(queueUrl)});
      const cache = await import(${JSON.stringify(cacheUrl)});
      await queue.initQueue();
      const db = queue.getDb();
      let loads = 0;
      await cache.getCachedLaunchGitQuery('orbit', 'branches', async () => ++loads);
      const id = Number(db.prepare(\`
        INSERT INTO prompts (project, content, status, started_at, expected_outcome,
          finalization_evaluated_at, finalization_evaluation_source)
        VALUES ('orbit', 'fixture', 'finalizing', CURRENT_TIMESTAMP, 'none',
          CURRENT_TIMESTAMP, 'test')
      \`).run().lastInsertRowid);
      queue.applyCanonicalVerdict(id, {
        verdict: 'shipped', source: 'manual', verdictSource: 'manual',
        evidence: { manualOverride: true, actor: 'test' },
        terminalReason: { state: 'SHIPPED', headline: 'Manual fixture', evidence: { manualOverride: true } },
      });
      await cache.getCachedLaunchGitQuery('orbit', 'branches', async () => ++loads);
      console.log(JSON.stringify({ loads, verdict: db.prepare('SELECT verdict FROM prompts WHERE id = ?').get(id).verdict }));
    `;
    const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
      cwd: process.cwd(), windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      maxBuffer: 4 * 1024 * 1024,
    });
    const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    assert.deepEqual(result, { loads: 2, verdict: 'shipped' });
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('queued launch runtime seam forbids synchronous child-process calls', async () => {
  let invoked = false;
  let deferred;
  await assert.rejects(
    withLaunchSubprocessGuard(async () => {
      deferred = () => runSynchronousSubprocess('spawnSync', 'fixture', () => ({ status: 0 }));
      return runSynchronousSubprocess('spawnSync', 'fixture', () => {
        invoked = true;
        return { status: 0 };
      });
    }),
    /forbidden during queued launch/,
  );
  assert.equal(invoked, false, 'the synchronous child-process implementation must never run');

  const outside = runSynchronousSubprocess('spawnSync', 'fixture', () => ({ status: 0 }));
  assert.equal(outside.status, 0, 'non-launch maintenance paths retain their existing synchronous seam');
  assert.equal(deferred().status, 0, 'callbacks retained after launch completion are no longer guarded');
});

test('worktree legacy synchronous Git seam is rejected inside queued launch context', async () => {
  await assert.rejects(
    withLaunchSubprocessGuard(async () => defaultRunGit(process.cwd(), ['--version'])),
    /forbidden during queued launch/,
  );
});

test('held-commit durability work is awaitable off the server thread', async () => {
  const result = await runCommitHeldWorker('complete', { plan: null, repositoryRoot: process.cwd() });
  assert.equal(result.committed, false);
  assert.equal(result.reason, 'no-parked-plan');
});
