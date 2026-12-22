#!/usr/bin/env node
// Report (or explicitly remove) links from registered canonical project roots
// into .worktrees or dependency-pool. The default is read-only.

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

const { loadConfig } = await import('../src/config.js');
const { sweepCanonicalRootLinks } = await import('../src/canonical-root-link-guard.js');

const option = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] || null : null;
};

const remove = process.argv.includes('--remove');
const projectFilter = option('--project');
const result = sweepCanonicalRootLinks({
  projects: loadConfig().projects || {},
  projectFilter,
  remove,
  log: message => process.stderr.write(`${message}\n`),
});

process.stdout.write(`${JSON.stringify({ mode: remove ? 'remove' : 'report', ...result }, null, 2)}\n`);
process.exitCode = result.diagnostics.length || result.removalFailures.length ? 1 : 0;
