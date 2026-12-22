import { armTestProcessGuard, execFileSync, spawn } from '../src/managed-child-process.js';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkDependencyTree } from './dependency-tree-preflight.mjs';
import { testFixtureEnvironment } from './test-fixture-environment.mjs';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
armTestProcessGuard(join(repoRoot, '.orbit', 'tmp'), { newRoot: true });
const violationLog = process.env.ORBIT_TEST_PROCESS_VIOLATIONS;
const violationsBeforeSuite = readFileSync(violationLog, 'utf8').length;
// A worktree without node_modules (e.g. Claude Code's .claude/worktrees) used to
// die below with a bare ENOENT on electron/path.txt. Say what is missing instead.
if (!checkDependencyTree({ purpose: 'test', repoRoot, electron: true })) process.exit(1);
// Resolve the real binary the way electron/index.js does, rather than going
// through .bin/electron. That shim is a node script that spawns the binary as a
// grandchild and forwards SIGINT/SIGTERM to it -- but SIGKILL cannot be caught,
// so the timeout kill below would drop the shim and leave the actual Electron
// orphaned, re-parented to init and spinning at 100% CPU. Spawning the binary
// directly puts the kill on the process that is actually wedged.
const electronDir = join(repoRoot, 'node_modules', 'electron');
const electronBin = join(electronDir, 'dist', readFileSync(join(electronDir, 'path.txt'), 'utf8').trim());
const testArgs = process.argv.slice(2);
const ledgerReporter = pathToFileURL(resolve(repoRoot, 'scripts', 'test-result-ledger-reporter.mjs')).href;
const productionQueueGuard = pathToFileURL(join(repoRoot, 'tests', 'helpers', 'production-queue-guard.mjs')).href;
const productionQueueGuardOption = `--import=${productionQueueGuard}`;

function checkoutHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: process.platform === 'win32',
    }).trim() || null;
  } catch {
    // Some runner unit fixtures intentionally are not Git repositories.
    return null;
  }
}

// This sentinel covers the whole child suite, including asynchronous work
// started by a test after its own assertion has finished.
const checkoutHeadBeforeSuite = checkoutHead();

if (testArgs.length === 0) {
  console.error('Usage: node scripts/run-electron-node-test.mjs <node --test args>');
  process.exit(1);
}

// package.json's test:default/test:full (#b15fe4f72/#7072) and test-security.mjs
// (#6348) have passed --test-force-exit --test-timeout=120000 as caller args
// since before this wrapper existed; the wrapper itself never applied them, so
// anything that called it directly -- or bypassed it with a bare `node --test`,
// as #7615 (q12279) and Image Studio's q12258 did -- inherited neither and could
// hang indefinitely on an open handle (force-exit) or a stuck test body
// (timeout). Apply both here so every caller gets them; an explicit caller flag
// still wins.
// 120000 was too tight for the slowest git-driven files once 40 of them share
// one Electron process on a machine that is also packaging a release. Measured
// 2026-09-23 on the PC: tests/repository-snapshot-4990.test.js takes 42.2s and
// tests/startup-git-sync-6066.test.js 42.7s on an idle machine, and both hit
// exactly 120000ms inside the 2.163.55 Windows build (whole suite 203s there vs
// 141s idle). 240000 keeps ~5x headroom over the idle cost while still bounding
// a genuine hang; CHILD_TIMEOUT_MS below bounds the batch either way.
const DEFAULT_TEST_TIMEOUT_MS = 240000;
const hasForceExit = testArgs.includes('--test-force-exit');
const hasTestTimeout = testArgs.some(arg => arg === '--test-timeout' || arg.startsWith('--test-timeout='));
const injectedDefaults = [
  ...(hasForceExit ? [] : ['--test-force-exit']),
  ...(hasTestTimeout ? [] : [`--test-timeout=${DEFAULT_TEST_TIMEOUT_MS}`]),
];

// Track which files actually reported a test result, so a hang can be named
// honestly instead of listing every file that was merely asked to run. A caller
// that already set this (the globs runner, for its shared ledger) is left
// alone; a standalone/direct invocation gets its own scoped, self-cleaning log.
const ownsEventLog = !process.env.ORBIT_TEST_EVENT_LOG;
const eventLogPath = process.env.ORBIT_TEST_EVENT_LOG
  || join(repoRoot, '.orbit', `test-result-events-standalone-${process.pid}.jsonl`);
if (ownsEventLog) {
  mkdirSync(dirname(eventLogPath), { recursive: true });
  rmSync(eventLogPath, { force: true });
}

function normalizePath(path) {
  return relative(repoRoot, resolve(repoRoot, path)).replace(/\\/g, '/');
}

function readReportedFiles() {
  try {
    const lines = readFileSync(eventLogPath, 'utf8').split(/\r?\n/).filter(Boolean);
    const files = new Set();
    for (const line of lines) {
      try {
        const event = JSON.parse(line);
        if (event.file) files.add(normalizePath(event.file));
      } catch { /* a killed process can leave a truncated final line */ }
    }
    return files;
  } catch {
    return new Set();
  }
}

function cleanupOwnEventLog() {
  if (ownsEventLog) rmSync(eventLogPath, { force: true });
}

// The globs runner bounds its own child, but that SIGKILL lands on this
// wrapper alone. Node's test runner forks a worker per file, so the process
// that actually wedges is a grandchild: killing one pid leaves it orphaned,
// re-parented to init and spinning at 100% CPU until someone notices by hand.
// Run the child in its own process group and kill the group, so the worker
// goes down with the runner. --test-timeout cannot cover this; it only governs
// test bodies once Electron is far enough along to run them.
// Must stay above the per-test timeout plus the rest of a batch, or a single
// slow file takes the whole batch down with an unforgivable CHILD TIMEOUT.
const CHILD_TIMEOUT_MS = Number(process.env.ORBIT_TEST_CHILD_TIMEOUT_MS || 600000);
const useProcessGroup = process.platform !== 'win32';

const child = spawn(electronBin, [
  '--import', productionQueueGuard,
  '--test',
  ...injectedDefaults,
  '--test-reporter=spec',
  '--test-reporter-destination=stdout',
  `--test-reporter=${ledgerReporter}`,
  '--test-reporter-destination=stdout',
  ...testArgs,
], {
  cwd: repoRoot,
  // NODE_OPTIONS carries the guard into Node's test workers and any child
  // process a test launches; Electron's top-level --import alone is not
  // inherited reliably by those workers.
  //
  // NODE_TEST_CONTEXT is dropped for the same reason it must never reach this
  // spawn: it marks a node:test WORKER, and a runner that thinks it is a worker
  // executes no tests and exits 0 (measured 2026-09-17: a nested run reported
  // zero results). Silently running nothing is worse than failing.
  env: (() => {
    const env = {
      ...testFixtureEnvironment(),
      ELECTRON_RUN_AS_NODE: '1',
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} ${productionQueueGuardOption}`.trim(),
      ORBIT_TEST_EVENT_LOG: eventLogPath,
    };
    delete env.NODE_TEST_CONTEXT;
    return env;
  })(),
  stdio: 'inherit',
  detached: useProcessGroup,
  windowsHide: process.platform === 'win32',
});

// Negating the pid targets the group the child leads, which is what sweeps up
// the test workers. It throws once the group is gone; that is the success case.
function killGroup(signal) {
  if (!child.pid) return;
  try {
    if (useProcessGroup) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {}
}

// A run that is still alive at CHILD_TIMEOUT_MS is not yet condemned as
// wedged: --test-force-exit needs a live tick to fire, and a batch on its last
// legitimate file can be a few ms past the line. Wait one more GRACE_MS before
// pulling the plug, so a report of "wedged" is honest rather than jumpy.
let timedOut = false;
let graceTimer = null;
const GRACE_MS = Number(process.env.ORBIT_TEST_CHILD_GRACE_MS || 30000);
const timer = setTimeout(() => {
  timedOut = true;
  console.error(`CHILD TIMEOUT: electron exceeded ${CHILD_TIMEOUT_MS}ms without exiting; waiting a further ${GRACE_MS}ms grace period before treating it as wedged.`);
  graceTimer = setTimeout(() => {
    killGroup('SIGKILL');
  }, GRACE_MS);
}, CHILD_TIMEOUT_MS);

// detached:true takes the child out of our process group, so a terminal Ctrl-C
// no longer reaches it on its own. Forward it, or an interactive abort would
// leak exactly the orphan this script exists to prevent.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    clearTimeout(timer);
    clearTimeout(graceTimer);
    killGroup('SIGKILL');
    cleanupOwnEventLog();
    process.exit(1);
  });
}

child.on('error', (error) => {
  clearTimeout(timer);
  clearTimeout(graceTimer);
  console.error(error.message);
  cleanupOwnEventLog();
  process.exit(1);
});

child.on('exit', (code) => {
  clearTimeout(timer);
  clearTimeout(graceTimer);
  // The runner is gone, but a wedged worker in its group may not be. Sweep.
  killGroup('SIGKILL');
  if (timedOut) {
    const requestedFiles = [...new Set(testArgs.filter(arg => !arg.startsWith('-')).map(normalizePath))];
    const reportedFiles = readReportedFiles();
    const missing = requestedFiles.filter(file => !reportedFiles.has(file));
    const totalWaitedMs = CHILD_TIMEOUT_MS + GRACE_MS;
    const detail = missing.length > 0
      ? `file(s) that had not reported a result: ${missing.join(', ')}`
      : `every requested file had reported a result (${requestedFiles.join(', ')}), but the process itself did not exit`;
    console.error(`CHILD TIMEOUT: electron was still running after ${totalWaitedMs}ms (${CHILD_TIMEOUT_MS}ms timeout + ${GRACE_MS}ms grace) and was killed; ${detail}.`);
    cleanupOwnEventLog();
    process.exit(1);
  }
  const checkoutHeadAfterSuite = checkoutHead();
  if (checkoutHeadBeforeSuite && checkoutHeadAfterSuite !== checkoutHeadBeforeSuite) {
    console.error(`TEST CHECKOUT HEAD CHANGED: expected ${checkoutHeadBeforeSuite}, received ${checkoutHeadAfterSuite || 'unresolved'}.`);
    cleanupOwnEventLog();
    process.exit(1);
  }
  cleanupOwnEventLog();
  const violations = readFileSync(violationLog, 'utf8').slice(violationsBeforeSuite).trim();
  if (violations) {
    console.error(`TEST PROCESS GUARD FAILED: termination outside the test tree was attempted.\n${violations}`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});
