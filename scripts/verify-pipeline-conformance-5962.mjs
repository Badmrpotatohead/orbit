import { spawn, spawnSync } from '../src/managed-child-process.js';
import { testFixtureEnvironment } from './test-fixture-environment.mjs';
import process from 'node:process';

const retainedLifecycleContracts = [
  'tests/completion-lifecycle-launch-claim-5864.test.mjs',
  'tests/completion-lifecycle-spine-5800.test.mjs',
  'tests/api-executor-isolation-finalizer-5910.test.mjs',
  'tests/parallel-launch-lifecycle-5906.test.mjs',
  'tests/worktree-run-isolation-phase1.test.mjs',
  'tests/recovery-blocked-finalization-5672.test.mjs',
];

const suites = [
  {
    name: 'cross-layer inclusion and placement matrix',
    args: ['--test', '--test-force-exit', 'tests/pipeline-cross-layer-conformance-7412.test.mjs'],
    timeoutMs: 120_000,
    expectedSkips: 0,
  },
  {
    name: 'pipeline foundation manifest',
    args: ['scripts/verify-pipeline-foundation-5813.mjs'],
    timeoutMs: 2_000_000,
  },
  {
    name: 'retained lifecycle and isolation contracts',
    args: ['--test', '--test-force-exit', '--test-reporter=spec', ...retainedLifecycleContracts],
    // This suite performs many real Windows worktree operations. Keep its outer
    // process allowance above the sum of those independently bounded checks.
    timeoutMs: 600_000,
    expectedSkips: 0,
  },
  {
    name: 'durable finalization deadline contracts',
    args: [
      'scripts/run-electron-node-test-globs.mjs',
      '--test-force-exit',
      'tests/completion-finalization-5746.test.mjs',
    ],
    timeoutMs: 180_000,
    expectedSkips: 0,
  },
  {
    name: 'four-provider production lifecycle journey',
    args: [
      'scripts/run-electron-node-test-globs.mjs',
      '--test-force-exit',
      '--test-name-pattern=four provider families',
      'tests/release-gate-runner-authorization-5865a.test.mjs',
    ],
    // Four sequential fresh provider journeys perform real Git settlement.
    // Cold Windows runs can exceed five minutes without any single journey
    // exceeding its own bounded deadline.
    timeoutMs: 600_000,
    expectedSkips: 7,
  },
];

function terminateTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
  }
}

function reportedSkipCount(output) {
  const plain = output.replace(/\u001b\[[0-9;]*m/g, '');
  const matches = [...plain.matchAll(/(?:ℹ|#)\s*skipped\s+(\d+)/gi)];
  return matches.length ? Number(matches.at(-1)[1]) : 0;
}

function runSuite(suite) {
  return new Promise((resolve, reject) => {
    process.stdout.write(`\n[pipeline conformance] START ${suite.name}\n`);
    let output = '';
    let timedOut = false;
    const child = spawn(process.execPath, suite.args, {
      cwd: process.cwd(),
      env: { ...testFixtureEnvironment(), MEMTRACE_PRECOMMIT: 'off' },
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: process.platform === 'win32',
    });
    const forward = destination => chunk => {
      const text = chunk.toString();
      output += text;
      destination.write(chunk);
    };
    child.stdout.on('data', forward(process.stdout));
    child.stderr.on('data', forward(process.stderr));
    const timer = setTimeout(() => {
      timedOut = true;
      terminateTree(child);
    }, suite.timeoutMs);
    timer.unref?.();
    child.once('error', error => {
      clearTimeout(timer);
      reject(new Error(`${suite.name} could not start: ${error.message}`));
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`${suite.name} exceeded its ${suite.timeoutMs}ms timeout`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`${suite.name} failed with exit ${code ?? signal ?? 'unknown'}`));
        return;
      }
      if (suite.expectedSkips != null) {
        const skips = reportedSkipCount(output);
        if (skips !== suite.expectedSkips) {
          reject(new Error(`${suite.name} reported ${skips} skips; expected ${suite.expectedSkips}`));
          return;
        }
      }
      process.stdout.write(`[pipeline conformance] PASS ${suite.name}\n`);
      resolve();
    });
  });
}

for (const suite of suites) await runSuite(suite);

process.stdout.write('\n[pipeline conformance] PASS required pipeline and lifecycle gates\n');
