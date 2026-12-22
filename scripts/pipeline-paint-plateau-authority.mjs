#!/usr/bin/env node
// Controller for the Pipeline paint-plateau authority (perf recovery Lane A).
// Spawns an isolated offscreen Electron that renders fixture running-state
// Pipeline DOM against the real src/dashboard.css, measures settled paint
// frames plus the live infinite-animation inventory, and self-checks the
// instrument by re-injecting the old shimmer (which MUST paint continuously).
// Exit 0 = plateau proven with a valid instrument; anything else = fail.
import { spawn } from '../src/managed-child-process.js';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const electronPath = require('electron');
const outputPath = path.join(root, '.orbit', 'tmp', 'pipeline-paint-plateau.json');

const childEnv = { ...process.env, PAINT_PLATEAU_OUTPUT: outputPath };
for (const name of Object.keys(childEnv)) {
  if (name.startsWith('ELECTRON_') || name === 'NODE_OPTIONS') delete childEnv[name];
}

const child = spawn(electronPath, [path.join(root, 'scripts', 'pipeline-paint-plateau-electron.cjs')], {
  env: childEnv,
  stdio: ['ignore', 'inherit', 'inherit'],
});

const timeout = setTimeout(() => {
  console.error('[paint-plateau] harness timed out — killing');
  child.kill('SIGKILL');
}, 120_000);
timeout.unref?.();

child.on('exit', async (code) => {
  clearTimeout(timeout);
  let result = null;
  try { result = JSON.parse(await readFile(outputPath, 'utf8')); } catch { /* reported below */ }
  if (!result) {
    console.error('[paint-plateau] no result file — harness failed to run');
    process.exit(2);
  }
  console.log(`[paint-plateau] settledPaints=${result.settledPaints} (max ${result.maxSettledPaints}) `
    + `infiniteAnimations=${(result.infiniteAnimations || []).length} `
    + `sensitivityPaints=${result.sensitivityPaints} (min ${result.minSensitivityPaints}) `
    + `instrumentValid=${result.instrumentValid} pass=${result.pass}`);
  if ((result.infiniteAnimations || []).length > 0) {
    console.error('[paint-plateau] infinite animations on running-state fixture:', JSON.stringify(result.infiniteAnimations, null, 2));
  }
  process.exit(result.pass ? 0 : (code || 1));
});
