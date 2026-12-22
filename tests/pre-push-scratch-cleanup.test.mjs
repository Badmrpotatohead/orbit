// Pre-push scratch checkouts must not survive the run that created them.
//
// THE LEAK THIS EXISTS FOR. Cleanup used to be a single `finally` in `runAtCommit`. A
// `finally` unwinds on a thrown error and on a clean return; it does NOT unwind when the
// process is killed — Ctrl+C on a push, a hook timeout, or Orbit tree-killing the run
// that owns the push. Each of those left a full checkout AND a live junction into the
// canonical `node_modules`, and then nothing removed it: the startup reaper skipped any
// registration whose directory still existed, so it only collected registrations that
// were already dangling. By 2026-09-07 there were 133 leftover checkouts under
// `.orbit/tmp`, 128 still holding a live junction, 58 of them from a single day.
//
// The tests below pin all three cleanup layers, and one safety property that matters more
// than any of them: nothing in the cleanup path may follow a junction into the real
// dependency tree.
import test from 'node:test';
import assert from 'node:assert/strict';

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = path.join(REPO_ROOT, 'scripts', 'run-pre-push-at-refs.mjs');
const SCRATCH_ROOT = path.join(REPO_ROOT, '.orbit', 'tmp');
const NODE_MODULES = path.join(REPO_ROOT, 'node_modules');
const isWindows = process.platform === 'win32';

function git(args) {
  return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true });
}

function scratchCheckouts() {
  try {
    return new Set(readdirSync(SCRATCH_ROOT).filter((name) => name.startsWith('pre-push-commit-')));
  } catch {
    return new Set();
  }
}

function writeRefsFile(scratch) {
  const refsFile = path.join(scratch, 'refs.txt');
  const head = git(['rev-parse', 'HEAD']).trim();
  writeFileSync(refsFile, `refs/heads/master ${head} refs/heads/master ${head}~1\n`, 'utf8');
  return refsFile;
}

// The sweep budget is pinned per test, and defaults to zero. A test that collects a
// backlog of pre-existing leaks as a side effect is measuring the machine, not the code —
// and quietly deleting a hundred directories is not something a test run should do.
function runRunner(args, { sweepLimit = 0, ...extraEnv } = {}) {
  return spawnSync(process.execPath, [RUNNER, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      ORBIT_PRE_PUSH_SWEEP_LIMIT: String(sweepLimit),
      ...extraEnv,
    },
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** A pid that is guaranteed not to be running: spawn something and wait for it to exit. */
function deadPid() {
  const finished = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  return finished.pid;
}

function removeFixture(checkout) {
  const link = path.join(checkout, 'node_modules');
  // Detach before anything recursive runs — the same rule the runner follows. rmdirSync
  // removes a junction's reparse point without following it; rmSync(recursive) would.
  try { if (isWindows) rmdirSync(link); else rmSync(link, { force: true }); } catch { /* already gone */ }
  try { git(['worktree', 'unlock', checkout]); } catch { /* not locked */ }
  try { git(['worktree', 'remove', '--force', checkout]); } catch { /* already gone */ }
  try { if (existsSync(checkout)) rmSync(checkout, { recursive: true, force: true }); } catch { /* best effort */ }
}

test('a passing run leaves no scratch checkout behind', () => {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const before = scratchCheckouts();
  const control = mkdtempSync(path.join(SCRATCH_ROOT, 'pre-push-cleanup-pass-'));
  try {
    const result = runRunner([
      '--refs-file', writeRefsFile(control),
      '--command', 'no-op', process.execPath, '-e', 'process.exit(0)',
    ]);
    assert.equal(result.status, 0, result.stderr);
    const leaked = [...scratchCheckouts()].filter((name) => !before.has(name));
    assert.deepEqual(leaked, [], `scratch checkouts survived a passing run: ${leaked.join(', ')}\n${result.stderr}`);
  } finally {
    rmSync(control, { recursive: true, force: true });
  }
});

test('a failing gate still leaves no scratch checkout behind', () => {
  // The failure path is the one a developer actually hits: the gate trips, the hook
  // blocks the push, and the checkout must go anyway.
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const before = scratchCheckouts();
  const control = mkdtempSync(path.join(SCRATCH_ROOT, 'pre-push-cleanup-fail-'));
  try {
    const result = runRunner([
      '--refs-file', writeRefsFile(control),
      '--command', 'forced failure', process.execPath, '-e', 'process.exit(17)',
    ]);
    assert.equal(result.status, 1, 'a failing gate must fail the runner');
    const leaked = [...scratchCheckouts()].filter((name) => !before.has(name));
    assert.deepEqual(leaked, [], `scratch checkouts survived a failing run: ${leaked.join(', ')}\n${result.stderr}`);
  } finally {
    rmSync(control, { recursive: true, force: true });
  }
});

test('a gate whose executable is missing leaves no scratch checkout behind', () => {
  // spawnSync reports this as an error rather than an exit status, which is a different
  // path through runAtCommit's return value. It must land in the same `finally`.
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const before = scratchCheckouts();
  const control = mkdtempSync(path.join(SCRATCH_ROOT, 'pre-push-cleanup-throw-'));
  try {
    const result = runRunner([
      '--refs-file', writeRefsFile(control),
      '--command', 'missing executable', path.join(REPO_ROOT, 'no-such-executable-for-this-test'),
    ]);
    assert.equal(result.status, 1);
    const leaked = [...scratchCheckouts()].filter((name) => !before.has(name));
    assert.deepEqual(leaked, [], `scratch checkouts survived a throwing run: ${leaked.join(', ')}\n${result.stderr}`);
  } finally {
    rmSync(control, { recursive: true, force: true });
  }
});

test('a killed run leaks a checkout, and the next run sweeps it', async () => {
  // This is the regression. `finally` cannot run when the process is killed, so layer 3 —
  // the startup sweep — has to collect what layer 1 could not. The test kills the runner
  // ungracefully on purpose: catching the signal would prove the wrong layer works.
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const control = mkdtempSync(path.join(SCRATCH_ROOT, 'pre-push-cleanup-kill-'));
  const refsFile = writeRefsFile(control);
  const dependenciesBefore = readdirSync(NODE_MODULES).length;
  assert.ok(dependenciesBefore > 0, 'this test is meaningless without a populated dependency tree');

  let leaked = null;
  try {
    leaked = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        RUNNER,
        '--refs-file', refsFile,
        '--command', 'long gate', process.execPath, '-e', 'setTimeout(() => {}, 120000)',
      ], {
        cwd: REPO_ROOT,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORBIT_PRE_PUSH_SWEEP_LIMIT: '0' },
        detached: !isWindows,
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
      const timer = setTimeout(() => reject(new Error('the runner never reported a materialized checkout')), 120000);
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
        const match = /^\[pre-push-commit\] materialized [0-9a-f]+: (.+)$/m.exec(stderr);
        if (!match) return;
        clearTimeout(timer);
        const checkout = match[1].trim();
        // Kill the whole tree, hard. No handler gets to run.
        if (isWindows) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
        else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
        child.on('close', () => resolve(checkout));
      });
      child.on('error', reject);
    });

    assert.ok(existsSync(leaked), `the kill should have leaked ${leaked} — if it did not, this test is no longer proving anything`);

    const sweep = runRunner([
      '--refs-file', refsFile,
      '--command', 'no-op', process.execPath, '-e', 'process.exit(0)',
    ], { sweepLimit: 1 });
    assert.equal(sweep.status, 0, sweep.stderr);
    assert.equal(existsSync(leaked), false,
      `the next run must sweep the killed run's checkout:\n${sweep.stderr}`);
    assert.equal(git(['worktree', 'list', '--porcelain']).includes(path.basename(leaked)), false,
      'the swept checkout must not stay registered as a worktree');
    assert.equal(readdirSync(NODE_MODULES).length, dependenciesBefore,
      'the sweep deleted entries from the canonical dependency tree');
  } finally {
    if (leaked && existsSync(leaked)) removeFixture(leaked);
    rmSync(control, { recursive: true, force: true });
  }
});

test('the sweep detaches a junction instead of following it into the real tree', { skip: !isWindows }, () => {
  // The sweep inherits checkouts it did not create, and `git worktree remove --force`
  // follows a junction on Windows — that is the 2026-09-01 outage. A throwaway target
  // stands in for node_modules so the assertion is about the sweep, not about luck.
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const precious = mkdtempSync(path.join(tmpdir(), 'orbit-sweep-target-'));
  for (let i = 0; i < 5; i += 1) writeFileSync(path.join(precious, `file${i}.txt`), 'important\n', 'utf8');

  const checkout = path.join(SCRATCH_ROOT, `pre-push-commit-sweeptest${process.pid}`);
  const control = mkdtempSync(path.join(SCRATCH_ROOT, 'pre-push-cleanup-junction-'));
  try {
    git(['worktree', 'add', '--quiet', '--detach', checkout, 'HEAD']);
    execFileSync('powershell.exe', [
      '-NoProfile', '-Command',
      `New-Item -ItemType Junction -Path '${path.join(checkout, 'node_modules')}' -Target '${precious}' | Out-Null`,
    ], { windowsHide: true });
    // Owned by a process that is definitely gone, so the sweep treats it as abandoned
    // and collects it first regardless of what else is under .orbit/tmp.
    git(['worktree', 'lock', '--reason', `pre-push scratch pid=${deadPid()} host=${process.env.COMPUTERNAME || ''}`, checkout]);

    const sweep = runRunner([
      '--refs-file', writeRefsFile(control),
      '--command', 'no-op', process.execPath, '-e', 'process.exit(0)',
    ], { sweepLimit: 1 });

    assert.equal(readdirSync(precious).length, 5,
      'the sweep followed the junction and deleted the target — this is the 2026-09-01 outage');
    assert.equal(existsSync(checkout), false, `the abandoned checkout should have been swept:\n${sweep.stderr}`);
  } finally {
    removeFixture(checkout);
    rmSync(control, { recursive: true, force: true });
    rmSync(precious, { recursive: true, force: true });
  }
});

test('removal is gated on the path being a pre-push scratch checkout under .orbit/tmp', () => {
  // Belt and braces, asserted at the source: every removal in this file goes through one
  // function, and that function refuses anything that is not a `pre-push-commit-*` leaf
  // under `.orbit/tmp`. A second removal path is how the guard gets bypassed by accident.
  const source = execFileSync(process.execPath, [
    '-e', `process.stdout.write(require('fs').readFileSync(${JSON.stringify(RUNNER)}, 'utf8'))`,
  ], { encoding: 'utf8', windowsHide: true });

  const forceRemovals = source.match(/'worktree', 'remove', '--force'/g) || [];
  assert.ok(forceRemovals.length > 0, 'the runner must still remove its worktrees');
  const guardIndex = source.indexOf('function removeScratchWorktree');
  for (const match of source.matchAll(/'worktree', 'remove', '--force'/g)) {
    assert.ok(match.index > guardIndex,
      'every force-remove must live inside removeScratchWorktree, after the path and link guards');
  }
  assert.match(source, /refusing to touch a path that is not a pre-push scratch checkout/);
  assert.equal(/worktree', 'prune'/.test(source), false,
    'git worktree prune would drop unrelated absent registrations owned by run and pool machinery');
});
