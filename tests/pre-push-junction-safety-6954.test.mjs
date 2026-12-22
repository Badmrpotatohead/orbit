// Pre-push at-refs runner — the junction must be detached before anything recursive runs.
//
// THE INCIDENT THIS EXISTS FOR. On 2026-09-01 `scripts/run-pre-push-at-refs.mjs` destroyed
// the canonical dependency tree. It junctions `checkout/node_modules` at the real
// `node_modules`, runs a gate inside the checkout, and then removed the checkout with
// `git worktree remove --force`. Git's removal walks THROUGH the junction on Windows and
// deletes what it points at. Eight gates per push, two pushes, and `debug`, `acorn`,
// `chokidar` and `better-sqlite3` were gone from the real tree.
//
// It is the same class of failure CLAUDE.md already documents for `npm ci` through a
// worktree link, reached by a different route — which is why a test rather than a comment.
//
// The first test PROVES THE HAZARD IS REAL against a throwaway target, so this file fails
// loudly if a future git or platform makes the guard unnecessary rather than silently
// testing nothing. The second proves the shipped runner does not do it.

import test from 'node:test';
import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWindows = process.platform === 'win32';

function git(args, cwd = REPO_ROOT) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

/** A directory of files that must survive, and a junction pointing at it. */
function stageJunctionTrap() {
  const base = mkdtempSync(path.join(tmpdir(), 'orbit-junction-trap-'));
  const target = path.join(base, 'precious');
  mkdirSync(target, { recursive: true });
  for (let i = 0; i < 5; i += 1) writeFileSync(path.join(target, `file${i}.txt`), 'important\n', 'utf8');
  const checkout = path.join(base, 'wt');
  git(['worktree', 'add', '--quiet', '--detach', checkout, 'HEAD']);
  execFileSync('powershell.exe', [
    '-NoProfile', '-Command',
    `New-Item -ItemType Junction -Path '${path.join(checkout, 'node_modules')}' -Target '${target}' | Out-Null`,
  ], { windowsHide: true });
  return { base, target, checkout };
}

function cleanup({ base, checkout }) {
  try { git(['worktree', 'remove', '--force', checkout]); } catch { /* already gone */ }
  try { git(['worktree', 'prune']); } catch { /* best effort */ }
  try { rmSync(base, { recursive: true, force: true }); } catch { /* best effort */ }
}

test('the hazard is real: git worktree remove --force follows a junction', { skip: !isWindows }, () => {
  // If this ever stops failing, the guard below may be unnecessary — but finding that out
  // by ASSERTION is the point. A guard whose hazard silently disappeared is a guard nobody
  // dares remove, and the incident that motivated it becomes folklore.
  const trap = stageJunctionTrap();
  try {
    assert.equal(readdirSync(trap.target).length, 5, 'target should start populated');
    git(['worktree', 'remove', '--force', trap.checkout]);
    assert.equal(
      readdirSync(trap.target).length,
      0,
      'git worktree remove --force no longer follows junctions on this platform — re-evaluate the guard in run-pre-push-at-refs.mjs',
    );
  } finally {
    cleanup(trap);
  }
});

test('the shipped runner detaches the junction and leaves the real tree intact', { skip: !isWindows }, () => {
  // The end-to-end property, exercised through the real script rather than a reimplementation
  // of it: run the at-refs runner over two commits and assert node_modules is untouched.
  const before = readdirSync(path.join(REPO_ROOT, 'node_modules')).length;
  assert.ok(before > 0, 'this test is meaningless without a populated dependency tree');

  const refsFile = path.join(REPO_ROOT, '.orbit', 'tmp', `junction-safety-refs-${process.pid}.txt`);
  mkdirSync(path.dirname(refsFile), { recursive: true });
  const head = git(['rev-parse', 'HEAD']).trim();
  const prev = git(['rev-parse', 'HEAD~1']).trim();
  writeFileSync(refsFile, `refs/heads/master ${head} refs/heads/master ${prev}\n`, 'utf8');

  try {
    execFileSync(process.execPath, [
      path.join(REPO_ROOT, 'scripts', 'run-pre-push-at-refs.mjs'),
      '--refs-file', refsFile,
      '--', process.execPath, '-e', 'process.exit(0)',
    ], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });

    const after = readdirSync(path.join(REPO_ROOT, 'node_modules')).length;
    assert.equal(after, before, 'the at-refs runner deleted entries from the canonical dependency tree');
  } finally {
    try { rmSync(refsFile, { force: true }); } catch { /* best effort */ }
  }
});

test('on macOS/Linux the runner unlinks the symlink, removes the checkout, and leaves the real tree intact', { skip: isWindows }, () => {
  // The POSIX half of the story. Here the link is a plain symlink, which `rmdirSync`
  // cannot remove (ENOTDIR) — so until 2026-09-03 every push on the Mac hit the refusal
  // branch and left a 500 MB scratch checkout under .orbit/tmp. Run the real runner and
  // assert both properties: nothing left behind, nothing deleted from node_modules.
  const nodeModules = path.join(REPO_ROOT, 'node_modules');
  const before = readdirSync(nodeModules).length;
  assert.ok(before > 0, 'this test is meaningless without a populated dependency tree');

  const scratchRoot = path.join(REPO_ROOT, '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const scratchBefore = new Set(readdirSync(scratchRoot).filter((name) => name.startsWith('pre-push-commit-')));
  const refsFile = path.join(scratchRoot, `symlink-safety-refs-${process.pid}.txt`);
  const head = git(['rev-parse', 'HEAD']).trim();
  writeFileSync(refsFile, `refs/heads/master ${head} refs/heads/master ${head}~1\n`, 'utf8');

  try {
    const stderr = [];
    try {
      execFileSync(process.execPath, [
        path.join(REPO_ROOT, 'scripts', 'run-pre-push-at-refs.mjs'),
        '--refs-file', refsFile,
        '--', process.execPath, '-e', 'process.exit(0)',
      ], { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    } catch (error) {
      stderr.push(String(error.stderr || error.message));
    }
    const leftovers = readdirSync(scratchRoot)
      .filter((name) => name.startsWith('pre-push-commit-') && !scratchBefore.has(name));
    assert.deepEqual(leftovers, [], `scratch checkouts were left behind: ${leftovers.join(', ')}\n${stderr.join('\n')}`);
    assert.equal(readdirSync(nodeModules).length, before, 'the at-refs runner deleted entries from the canonical dependency tree');
    assert.ok(existsSync(path.join(nodeModules, 'electron')), 'electron must survive the scratch cleanup');
  } finally {
    try { rmSync(refsFile, { force: true }); } catch { /* best effort */ }
  }
});

test('the runner refuses rather than force-deleting when the link will not detach', () => {
  // A leftover scratch directory is a tidiness problem someone notices. Deleting through a
  // live link to the dependency tree is a repo-wide outage. The source must prefer the
  // former, and must say so where a reader will find it.
  const source = execFileSync(process.execPath, [
    '-e', `process.stdout.write(require('fs').readFileSync(${JSON.stringify(path.join(REPO_ROOT, 'scripts', 'run-pre-push-at-refs.mjs'))}, 'utf8'))`,
  ], { encoding: 'utf8', windowsHide: true });

  assert.match(source, /rmdirSync/, 'must detach the reparse point with rmdirSync, which never follows it');
  assert.match(source, /unlinkSync\(link\)/, 'must detach a POSIX symlink with unlinkSync, which never follows it');
  assert.match(source, /REFUSING to remove/, 'must refuse rather than force-delete when the link survives');
  // The force-remove must not be reachable without the detach having been confirmed.
  const forceIndex = source.indexOf("'worktree', 'remove', '--force'");
  const guardIndex = source.indexOf('if (!linkDetached)');
  assert.ok(forceIndex > 0 && guardIndex > 0 && guardIndex < forceIndex,
    'the detach guard must precede the force-remove');
});

test('the runner still refuses to run at all without a dependency tree', () => {
  // Pre-existing behaviour worth pinning: gates that silently run without dependencies
  // report MODULE_NOT_FOUND for every check, which reads as "your change broke everything".
  const source = execFileSync(process.execPath, [
    '-e', `process.stdout.write(require('fs').readFileSync(${JSON.stringify(path.join(REPO_ROOT, 'scripts', 'run-pre-push-at-refs.mjs'))}, 'utf8'))`,
  ], { encoding: 'utf8', windowsHide: true });
  assert.match(source, /dependency tree is missing/);
  void existsSync;
});
