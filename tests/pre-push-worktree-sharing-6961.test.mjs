// #6961 pinned "one checkout, every gate runs in it". #7184 (2026-09-05) narrowed WHICH
// tree that checkout holds: the tip of the pushed ref, once, rather than one checkout per
// pushed commit. The gate-ordering property #6961 bought is preserved below; the count is
// now pinned to one checkout per ref regardless of how many commits the range holds.
import test from 'node:test';
import assert from 'node:assert/strict';

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = path.join(REPO_ROOT, 'scripts', 'run-pre-push-at-refs.mjs');
const SCRATCH_ROOT = path.join(REPO_ROOT, '.orbit', 'tmp');

function git(args) {
  return execFileSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Orbit test',
      GIT_AUTHOR_EMAIL: 'orbit-test@example.invalid',
      GIT_COMMITTER_NAME: 'Orbit test',
      GIT_COMMITTER_EMAIL: 'orbit-test@example.invalid',
    },
  });
}

function runRunner(args) {
  return spawnSync(process.execPath, [RUNNER, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 64 * 1024 * 1024,
  });
}

test('one checkout at the pushed tip runs every named gate and preserves later gates after failure', () => {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const scratch = mkdtempSync(path.join(SCRATCH_ROOT, 'pre-push-sharing-test-'));
  const refsFile = path.join(scratch, 'refs.txt');
  const firstLog = path.join(scratch, 'first.log');
  const secondLog = path.join(scratch, 'second.log');
  const resultsFile = path.join(scratch, 'results.txt');
  const head = git(['rev-parse', 'HEAD']).trim();
  const tree = git(['rev-parse', 'HEAD^{tree}']).trim();
  const first = git(['commit-tree', tree, '-p', head, '-m', 'pre-push sharing fixture one']).trim();
  const second = git(['commit-tree', tree, '-p', first, '-m', 'pre-push sharing fixture two']).trim();
  writeFileSync(refsFile, `refs/heads/master ${second} refs/heads/master ${head}\n`, 'utf8');

  const appendCommit = "require('fs').appendFileSync(process.argv[1], `${process.env.ORBIT_PRE_PUSH_COMMIT}\\n`)";
  const appendAndFail = `${appendCommit}; process.exit(17)`;
  try {
    const result = runRunner([
      '--refs-file', refsFile,
      '--results-file', resultsFile,
      '--command', 'forced failure', process.execPath, '-e', appendAndFail, firstLog,
      '--command', 'later gate', process.execPath, '-e', appendCommit, secondLog,
    ]);

    assert.equal(result.status, 1, result.stderr);
    const materialized = result.stderr.match(/^\[pre-push-commit\] materialized ([0-9a-f]+):/gm) || [];
    assert.equal(materialized.length, 1,
      `a two-commit range must cost exactly one checkout, at its tip:\n${result.stderr}`);
    assert.ok(materialized[0].includes(second), `the checkout must be the tip, not an intermediate commit:\n${result.stderr}`);

    // Each gate runs once, at the tip, and the intermediate commit is never judged.
    assert.deepEqual(readFileSync(firstLog, 'utf8').trim().split(/\r?\n/), [second]);
    assert.deepEqual(readFileSync(secondLog, 'utf8').trim().split(/\r?\n/), [second],
      'the later gate must still run after the earlier gate fails');
    assert.equal(readFileSync(resultsFile, 'utf8'), 'FAIL|forced failure\nPASS|later gate\n');
    assert.match(result.stdout, /^\[pre-push\] forced failure\.\.\. FAILED \(\d+\.\d+s\)$/m);
    assert.match(result.stdout, /^\[pre-push\] later gate\.\.\. ok \(\d+\.\d+s\)$/m);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// The startup sweep also collects scratch checkouts whose directories are still present —
// see tests/pre-push-scratch-cleanup.test.mjs, which is where that half is pinned. What
// this test holds is the boundary: whatever the sweep collects, it is never a worktree
// belonging to something else.
test('startup reaps absent pre-push scratch registrations, unlocks initializing, and spares unrelated worktrees', () => {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const suffix = `${process.pid}-${Math.random().toString(16).slice(2)}`;
  const stale = path.join(SCRATCH_ROOT, `pre-push-commit-${suffix}`);
  const unrelated = path.join(SCRATCH_ROOT, `unrelated-worktree-${suffix}`);
  const control = mkdtempSync(path.join(SCRATCH_ROOT, 'pre-push-reaper-test-'));
  const refsFile = path.join(control, 'refs.txt');
  const resultsFile = path.join(control, 'results.txt');
  const zero = '0'.repeat(40);
  writeFileSync(refsFile, `refs/heads/deleted ${zero} refs/heads/deleted ${git(['rev-parse', 'HEAD']).trim()}\n`, 'utf8');

  git(['worktree', 'add', '--quiet', '--detach', stale, 'HEAD']);
  git(['worktree', 'add', '--quiet', '--detach', unrelated, 'HEAD']);
  assert.equal(existsSync(path.join(stale, 'node_modules')), false, 'fixture must not contain a dependency junction');
  assert.equal(existsSync(path.join(unrelated, 'node_modules')), false, 'fixture must not contain a dependency junction');
  git(['worktree', 'lock', '--reason', 'initializing', stale]);
  git(['worktree', 'lock', '--reason', 'initializing', unrelated]);
  rmSync(stale, { recursive: true, force: true });
  rmSync(unrelated, { recursive: true, force: true });

  try {
    const result = runRunner([
      '--refs-file', refsFile,
      '--results-file', resultsFile,
      '--command', 'no-op', process.execPath, '-e', 'process.exit(0)',
    ]);
    assert.equal(result.status, 0, result.stderr);
    const registrations = git(['worktree', 'list', '--porcelain']);
    assert.equal(registrations.includes(stale.replace(/\\/g, '/')), false);
    assert.equal(registrations.includes(unrelated.replace(/\\/g, '/')), true,
      'the targeted reaper must not touch an unrelated absent worktree');
  } finally {
    const registrations = git(['worktree', 'list', '--porcelain']);
    if (registrations.includes(unrelated)) {
      try { git(['worktree', 'unlock', unrelated]); } catch { /* best effort */ }
      try { git(['worktree', 'remove', '--force', unrelated]); } catch { /* best effort */ }
    }
    if (registrations.includes(stale)) {
      try { git(['worktree', 'unlock', stale]); } catch { /* best effort */ }
      try { git(['worktree', 'remove', '--force', stale]); } catch { /* best effort */ }
    }
    rmSync(control, { recursive: true, force: true });
  }
});
