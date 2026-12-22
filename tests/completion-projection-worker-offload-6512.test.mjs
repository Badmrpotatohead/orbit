import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { fetchGitCommits, fetchGitCommitsAsync } from '../src/completion-projection.js';
import { buildProjectionOffThread, completionProjectionWorkerStats } from '../src/completion-projection-worker-client.js';
import {
  getProjectionRowFacts,
  gitHead,
  invalidateProjectionRowFacts,
  rememberProjectionRowFacts,
} from '../src/completion-projection-cache.js';
import { resetGitExecutorForTests } from '../src/git-executor.js';
import { createServerChildLaunchSpec } from '../src/server-manager.js';

const projectionSource = readFileSync(resolve('src/completion-projection.js'), 'utf8');
const cacheSource = readFileSync(resolve('src/completion-projection-cache.js'), 'utf8');
const electronSource = readFileSync(resolve('electron/main.js'), 'utf8');

test('completion-projection git log/diff-tree/cat-file never run synchronously on the main thread', () => {
  assert.doesNotMatch(projectionSource, /execFileSync/);
  assert.doesNotMatch(projectionSource, /execSync\(/);
  assert.match(projectionSource, /runGitInWorker/);
  assert.match(projectionSource, /fetchGitCommits cannot run git on the main thread/);
  assert.doesNotMatch(cacheSource, /execFileSync/);
  assert.match(cacheSource, /runGitInWorker/);
  assert.match(cacheSource, /Never spawns sync git/);
});

test('fetchGitCommits refuses to hold the main event loop', () => {
  assert.throws(() => fetchGitCommits('.', { limit: 1 }), /use fetchGitCommitsAsync/);
});

test('fetchGitCommitsAsync returns through the worker path without blocking timers', async () => {
  await resetGitExecutorForTests();
  let heartbeatTicks = 0;
  const heartbeat = setInterval(() => { heartbeatTicks += 1; }, 5);
  const commits = await fetchGitCommitsAsync(process.cwd(), {
    limit: 8,
    label: 'projection-offload-6512',
  });
  clearInterval(heartbeat);
  assert.ok(Array.isArray(commits));
  assert.ok(heartbeatTicks > 0, 'timers kept firing while git log ran in the worker pool');
});

test('projection derivation stays off the main loop', async () => {
  const args = {
    slug: 'orbit',
    commits: [{
      hash: 'a'.repeat(40),
      shortHash: 'aaaaaaa',
      committedAt: '2026-08-18T00:00:00.000Z',
      author: 'Orbit',
      message: '[Orbit] Prompt #6512 — worker offload',
    }],
    promptRows: [{
      id: 1,
      prompt_number: '6512',
      status: 'completed',
      content: '[Orbit] Prompt #6512 — worker offload',
      completed_at: '2026-08-18T00:00:00.000Z',
    }],
  };
  let heartbeatTicks = 0;
  const heartbeat = setInterval(() => { heartbeatTicks += 1; }, 5);
  const entries = await buildProjectionOffThread(args);
  clearInterval(heartbeat);
  assert.ok(Array.isArray(entries));
  assert.ok(heartbeatTicks > 0, 'main event loop stayed responsive during worker projection');
  assert.ok((completionProjectionWorkerStats().build?.handoffMs ?? 0) < 100);
});

test('derived row facts invalidate strictly on project head change', () => {
  invalidateProjectionRowFacts('orbit');
  const first = rememberProjectionRowFacts('orbit', 'aaa1111', { head: 'aaa1111', count: 1 });
  assert.equal(getProjectionRowFacts('orbit', 'aaa1111'), first);
  rememberProjectionRowFacts('orbit', 'bbb2222', { head: 'bbb2222', count: 2 });
  assert.equal(getProjectionRowFacts('orbit', 'aaa1111'), null);
  assert.equal(getProjectionRowFacts('orbit', 'bbb2222').count, 2);
  assert.equal(gitHead('/missing-repo-for-6512'), null);
});

test('Electron keeps 2048 MB old-space while the server child uses 4096 MB', () => {
  // a526fca (2026-08-19) deliberately raised only the server sidecar from
  // 2048 to 4096 MB after repeated V8 OOMs; Electron's #6512 ceiling stayed 2048.
  const launch = createServerChildLaunchSpec({ serverArgs: ['server-entry.js'] });
  assert.equal(launch.args[0], '--max-old-space-size=4096');

  // electron/main.js cannot be imported under node:test without booting Electron,
  // so anchor the remaining source assertion to the exact startup API call.
  assert.match(
    electronSource,
    /app\.commandLine\.appendSwitch\('js-flags', '--max-old-space-size=2048'\);/,
  );
  assert.match(electronSource, /_authenticatedDashboardConfirmed/);
});
