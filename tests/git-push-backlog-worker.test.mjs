import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import {
  runGitPushBacklogProjectWorker,
  sweepGitPushBacklogWithWorkers,
} from '../src/git-push-backlog-worker.js';

function makeWorker(source) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-push-backlog-worker-'));
  const file = join(dir, 'worker.mjs');
  writeFileSync(file, source, 'utf8');
  return { dir, file };
}

test('worker parent settles malformed results as bounded failures', async () => {
  const { dir, file } = makeWorker("process.stdout.write('not-json'.repeat(2000));\n");
  try {
    const result = await runGitPushBacklogProjectWorker(
      { slug: 'demo', projectRoot: dir },
      { workerPath: file, timeoutMs: 1000, outputLimitChars: 512 },
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'malformed_result');
    assert.ok(result.stdout.length <= 500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('worker parent kills timeout and settles the promise', async () => {
  const { dir, file } = makeWorker('setTimeout(() => {}, 60_000);\n');
  try {
    const started = Date.now();
    const result = await runGitPushBacklogProjectWorker(
      { slug: 'demo', projectRoot: dir },
      { workerPath: file, timeoutMs: 50 },
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'timeout');
    assert.ok(Date.now() - started < 5000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sweep dispatches bounded per-project workers and preserves pacing hook', async () => {
  const seen = [];
  const logs = [];
  const backlog = await sweepGitPushBacklogWithWorkers([
    { slug: 'one', projectRoot: 'C:\\one' },
    { slug: 'two', projectRoot: 'C:\\two' },
  ], {
    delayMs: 0,
    log: (line) => logs.push(line),
    runProjectWorker: async (project) => {
      seen.push(project.slug);
      return project.slug === 'two'
        ? { ok: true, backlog: { slug: 'two', aheadCount: 3, path: project.projectRoot, branch: 'main', upstream: 'origin/main' } }
        : { ok: true, skipped: true, reason: 'not_ahead' };
    },
  });

  assert.deepEqual(seen, ['one', 'two']);
  assert.deepEqual(backlog, [{ slug: 'two', aheadCount: 3, path: 'C:\\two', branch: 'main', upstream: 'origin/main' }]);
  assert.ok(logs.some(line => line.includes('[git-push-backlog] two: local branch main is 3 commit(s) ahead')));
});

test('server startup sweep routes through IO Governor worker boundary', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const serverSource = readFileSync(join(root, 'src', 'server.js'), 'utf8');
  const label = serverSource.indexOf("'git push-backlog sweep'");
  assert.notEqual(label, -1);
  const start = serverSource.lastIndexOf('runIndependentRepairTask(', label);
  assert.notEqual(start, -1);
  const end = serverSource.indexOf('\n  );', label);
  assert.notEqual(end, -1);
  const block = serverSource.slice(start, end);
  assert.match(block, /_ioGovernor\.run\('gitPushBacklog\.sweep'/);
  assert.match(block, /sweepGitPushBacklogWithWorkers/);
  assert.doesNotMatch(block, /_runFinalizationGit\(/);
  assert.doesNotMatch(block, /_dashboardReadyPromise|_bootReadinessGate\.request/);
});
