#!/usr/bin/env node
// One-shot canonical-containment REPORT. #7240 removed this pass's prompt-row
// writer; it now only observes and prints. Every repository operation is
// read-only and no queue row is modified.

import { spawnSync } from '../src/managed-child-process.js';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = dirname(dirname(scriptPath));

if (!process.versions.electron) {
  const electron = join(repoRoot, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  const child = spawnSync(electron, [scriptPath, ...process.argv.slice(2)], {
    cwd: repoRoot,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'inherit',
    windowsHide: true,
  });
  process.exit(child.status ?? 1);
}

process.env.ORBIT_SKIP_VERDICT_HEAL_STARTUP = '1';

const { loadConfig } = await import('../src/config.js');
const { runGitInWorker } = await import('../src/git-executor.js');
const { reconcileCanonicalContainment } = await import('../src/canonical-containment-reconciler.js');
const queue = await import('../src/queue.js');

const option = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] || null : null;
};

await queue.initQueue();
const config = loadConfig();
const result = await reconcileCanonicalContainment({
  db: queue.getDb(),
  projects: config.projects || {},
  runGit: runGitInWorker,
  projectFilter: option('--project'),
  log: message => process.stderr.write(`${message}\n`),
});

process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
