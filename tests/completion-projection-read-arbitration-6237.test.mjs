import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { getProjectionForReadAsync } from '../src/completion-projection-cache.js';
import { resetGitExecutorForTests } from '../src/git-executor.js';
import { git as sanitizedGit } from './helpers/git.mjs';

test('#6237 concurrent completion readers share one full build and stale snapshot reads never rebuild history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-projection-arbiter-'));
  const repo = join(root, 'repo');
  const baseDir = join(root, 'orbit-home');
  await mkdir(repo, { recursive: true });
  await mkdir(baseDir, { recursive: true });
  const git = args => sanitizedGit(repo, args);
  git(['init']);
  git(['config', 'user.name', 'Orbit Test']);
  git(['config', 'user.email', 'orbit-test@example.invalid']);
  await writeFile(join(repo, 'feature.txt'), 'first\n', 'utf8');
  git(['add', 'feature.txt']);
  git(['commit', '-m', '[Orbit] Prompt #6237 — projection arbiter fixture']);

  t.after(async () => {
    await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
    await resetGitExecutorForTests();
    await rm(root, { recursive: true, force: true });
  });

  const options = {
    projectPath: repo,
    baseDir,
    completionLogPath: join(repo, 'COMPLETION_LOG.md'),
    getPromptRows: () => [],
  };
  const payloads = await Promise.all(Array.from(
    { length: 40 },
    () => getProjectionForReadAsync('fixture', options),
  ));
  assert.ok(payloads[0].entries.length > 0);
  assert.ok(payloads.every(payload => payload === payloads[0]), 'all cache-miss readers must await the same immutable build');

  const originalHead = payloads[0].head;
  await writeFile(join(repo, 'second.txt'), 'second\n', 'utf8');
  git(['add', 'second.txt']);
  git(['commit', '-m', '[Orbit] Prompt #6238 — head moved after snapshot']);
  assert.notEqual(git(['rev-parse', 'HEAD']), originalHead);

  const staleRead = await getProjectionForReadAsync('fixture', { ...options, preferCache: true });
  assert.strictEqual(staleRead, payloads[0], 'render polling must consume the published snapshot without validating HEAD');
  assert.equal(staleRead.head, originalHead);
});
