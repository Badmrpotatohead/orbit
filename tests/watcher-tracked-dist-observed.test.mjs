// Build output is ignored even when a project deliberately tracks it. A
// project-root watcher must not pin app.asar or its parent while Orbit packages.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git as sanitizedGit } from './helpers/git.mjs';

import { startWatcher } from '../src/watcher.js';

function git(cwd, args) {
  sanitizedGit(cwd, args);
}

async function makeRepoWithTrackedDist() {
  const root = await mkdtemp(join(tmpdir(), 'orbit-tracked-dist-'));
  await mkdir(join(root, 'context'), { recursive: true });
  await mkdir(join(root, 'dist', 'assets'), { recursive: true });
  await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
  await writeFile(join(root, 'COMPLETION_LOG.md'), '# log\n', 'utf8');
  await writeFile(join(root, 'dist', 'assets', 'bundle.js'), 'export const a = 1;\n', 'utf8');
  await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');

  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  // Track the dist artifact deliberately; never track node_modules.
  git(root, ['add', 'COMPLETION_LOG.md', 'dist/assets/bundle.js']);
  git(root, ['commit', '-q', '-m', 'seed with tracked dist artifact']);
  return root;
}

test('tracked build output and untracked node_modules are both excluded', async (t) => {
  const root = await makeRepoWithTrackedDist();
  const distFile = join(root, 'dist', 'assets', 'bundle.js');
  const nmFile = join(root, 'node_modules', 'pkg', 'index.js');
  const projects = { proj: { path: root, completion_log: 'COMPLETION_LOG.md', context_dir: 'context' } };

  const observed = [];
  const watcher = await startWatcher(projects, () => {}, {
    onObservedWrite: (slug, details) => observed.push(details.changedPath),
  });

  t.after(async () => {
    await watcher?.close?.();
    await rm(root, { recursive: true, force: true });
  });

  assert.ok(watcher, 'watcher should start');
  await new Promise(resolve => watcher.on('ready', resolve));

  await writeFile(distFile, 'export const a = 2;\n', 'utf8');
  await writeFile(nmFile, 'module.exports = 2;\n', 'utf8');

  // Give the watcher a grace period, then assert neither excluded tree was seen.
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.ok(!observed.includes(distFile), 'tracked build output must stay ignored');
  assert.ok(!observed.includes(nmFile), 'untracked node_modules write must stay ignored');
});
