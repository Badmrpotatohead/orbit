import { spawn, spawnSync } from '../src/managed-child-process.js';
import { testFixtureEnvironment } from './test-fixture-environment.mjs';
import process from 'node:process';

const focused = [
  'tests/pipeline-canonical-contract-5812.test.mjs',
  'tests/pipeline-q10064-render-5812.test.mjs',
  'tests/pipeline-transition-fingerprint-5812.test.mjs',
];

const electronBacked = [
  'tests/queue-all-worker-parity-5081.test.mjs',
  'tests/queue-all-worker-route-5209.test.mjs',
  'tests/sse-typed-events.test.js',
];

const broader = [
  'tests/queue-all-builder-status-5081.test.mjs',
  'tests/queue-all-completion-overlay.test.js',
  'tests/queue-all-incremental-cache.test.mjs',
  'tests/queue-all-projection-consistency.test.mjs',
  'tests/pipeline-patch.test.js',
  'tests/pipeline-archive-stalled-cleanup-5985.test.mjs',
  'tests/pipeline-projection-status.test.js',
  'tests/pipeline-freeze-accumulator.test.js',
  'tests/pipeline-frozen-dom-bound.test.mjs',
  'tests/pipeline-elapsed-timer.test.mjs',
  'tests/pipeline-placement-stability.test.mjs',
  'tests/pipeline-patterns-empty-lane-6421.test.mjs',
  'tests/pipeline-sse-refresh-throttle.test.mjs',
  'tests/completion-verdict-authority-5093.test.mjs',
  'tests/verdict-writer-allowlist-5800.test.mjs',
];

const suites = [
  {
    name: 'focused Prompt #5812 canonical invariants',
    args: ['--test', '--test-force-exit', '--test-reporter=spec', ...focused],
    timeoutMs: 180_000,
    expectedSkips: 0,
  },
  {
    name: 'queue producers and client merge regressions',
    args: ['--test', '--test-force-exit', '--test-reporter=spec', ...broader],
    timeoutMs: 300_000,
    expectedSkips: 0,
  },
  {
    name: 'Electron worker projections, routes, and typed SSE',
    args: ['scripts/run-electron-node-test.mjs', ...electronBacked],
    timeoutMs: 600_000,
    expectedSkips: 0,
  },
  {
    name: 'release-gate verdict end to end',
    args: ['--test', '--test-force-exit', '--test-reporter=spec', 'tests/release-gate-verdict-e2e.test.mjs'],
    timeoutMs: 1_500_000,
    expectedSkips: 1,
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
    process.stdout.write(`\n[5813 manifest] START ${suite.name}\n`);
    let output = '';
    let timedOut = false;
    const child = spawn(process.execPath, suite.args, {
      cwd: process.cwd(),
      env: { ...testFixtureEnvironment(), MEMTRACE_PRECOMMIT: 'off' },
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: process.platform === 'win32',
    });
    const forward = (destination) => (chunk) => {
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
    child.once('error', (error) => {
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
      const skips = reportedSkipCount(output);
      if (skips !== suite.expectedSkips) {
        reject(new Error(
          `${suite.name} reported ${skips} skips; expected ${suite.expectedSkips}`,
        ));
        return;
      }
      process.stdout.write(`[5813 manifest] PASS ${suite.name}; skips=${skips}\n`);
      resolve();
    });
  });
}

for (const suite of suites) {
  await runSuite(suite);
}

process.stdout.write('\n[5813 manifest] PASS canonical pipeline foundation\n');
