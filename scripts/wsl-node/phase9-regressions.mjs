#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from '../../src/managed-child-process.js';
import {
  mkdirSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';

if (process.platform !== 'win32') throw new Error('Phase 9 regression orchestration must run on Windows.');

const projectRoot = resolve(import.meta.dirname, '../..');
const evidenceRoot = resolve(
  process.env.PHASE9_EVIDENCE_ROOT || resolve(projectRoot, '.orbit/tmp/phase9-live'),
);
const scratchRoot = resolve(projectRoot, '.orbit/tmp');
const mode = process.argv[2];
assert.ok(['native', 'electron'].includes(mode));

const electronTests = [
  'tests/wsl-phase7b2-production-create-app-5815b.test.mjs',
  'tests/wsl-phase7c2-command-configuration-5824.test.mjs',
];
const tests = mode === 'electron'
  ? electronTests
  : readdirSync(resolve(projectRoot, 'tests'))
    .filter((name) => (
      /^wsl-gate-.*\.test\.mjs$/.test(name)
      || /^wsl-phase[457].*\.test\.mjs$/.test(name)
    ))
    .map((name) => `tests/${name}`)
    .filter((name) => !electronTests.includes(name))
    .sort();

const executable = mode === 'electron'
  ? resolve(projectRoot, 'node_modules/electron/dist/electron.exe')
  : process.execPath;
const environment = mode === 'electron'
  ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  : process.env;
const runs = mode === 'electron'
  ? tests.map((testFile) => spawnSync(executable, ['--test', '--test-force-exit', testFile], {
    cwd: projectRoot,
    windowsHide: true,
    shell: false,
    stdio: 'inherit',
    timeout: 120_000,
    env: environment,
  }))
  : [spawnSync(executable, ['--test', ...tests], {
    cwd: projectRoot,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    maxBuffer: 64 * 1024 * 1024,
    env: environment,
  })];
const output = runs.map((result) => `${result.stdout || ''}\n${result.stderr || ''}`).join('\n');
mkdirSync(scratchRoot, { recursive: true });
writeFileSync(resolve(scratchRoot, `phase9-regressions-${mode}.log`), output);
const failedRun = runs.find((result) => result.error || result.status !== 0);
if (failedRun) {
  throw failedRun.error || new Error(`Phase 9 ${mode} regressions failed; inspect the bounded scratch log.`);
}

const count = (label) => {
  const match = output.match(new RegExp(`(?:ℹ|#) ${label} (\\d+)`));
  return match ? Number(match[1]) : null;
};
const evidence = {
  schemaVersion: 1,
  prompt: 5864,
  verdict: 'PASS',
  runtime: mode === 'electron' ? 'electron-node-abi-130' : 'windows-node',
  testFiles: tests.length,
  tests: mode === 'electron' ? null : count('tests'),
  pass: mode === 'electron' ? null : count('pass'),
  fail: mode === 'electron' ? 0 : count('fail'),
  cancelled: mode === 'electron' ? 0 : count('cancelled'),
  skipped: mode === 'electron' ? 0 : count('skipped'),
  rawLogsCommitted: false,
};
assert.equal(evidence.fail, 0);
const serialized = `${JSON.stringify(evidence, null, 2)}\n`;
mkdirSync(evidenceRoot, { recursive: true });
writeFileSync(resolve(evidenceRoot, `regressions-${mode}.json`), serialized);
process.stdout.write(`${JSON.stringify({
  verdict: 'PASS',
  runtime: evidence.runtime,
  testFiles: evidence.testFiles,
  tests: evidence.tests,
})}\n`);
