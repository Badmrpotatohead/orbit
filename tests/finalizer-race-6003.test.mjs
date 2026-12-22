import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';

const scratchRoot = resolve('.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = mkdtempSync(join(scratchRoot, 'finalizer-race-config-'));

const [{ acquireFinalizationLock, releaseFinalizationLock }, { parkHeldCommit }] = await Promise.all([
  import('../src/finalization-lock.js'),
  import('../src/commit-held-retry.js'),
]);

function git(root, args, env = {}) {
  const childEnv = { ...process.env, ...env };
  if (!Object.prototype.hasOwnProperty.call(env, 'GIT_INDEX_FILE')) delete childEnv.GIT_INDEX_FILE;
  const result = spawnSync('git', args, {
    cwd: root,
    env: childEnv,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return String(result.stdout || '').trim();
}

function repoFixture() {
  const root = mkdtempSync(join(scratchRoot, 'finalizer-race-repo-'));
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git(root, ['add', '--', 'base.txt']);
  git(root, ['commit', '--no-verify', '-q', '-m', 'base']);
  return root;
}

function stagedTree(root, changes) {
  for (const [path, content] of Object.entries(changes)) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  const indexPath = join(root, '.orbit', 'tmp', `stale-finalizer-${process.pid}.index`);
  mkdirSync(dirname(indexPath), { recursive: true });
  git(root, ['read-tree', 'HEAD'], { GIT_INDEX_FILE: indexPath });
  git(root, ['add', '--', ...Object.keys(changes)], { GIT_INDEX_FILE: indexPath });
  const tree = git(root, ['write-tree'], { GIT_INDEX_FILE: indexPath });
  rmSync(indexPath, { force: true });
  return tree;
}

test('two finalizers cannot delete the winner\'s committed output with the loser\'s stale cleanup plan', () => {
  const root = repoFixture();
  const project = `image-studio-race-${process.pid}`;
  const queueRowId = 10252;
  const output = 'results/blockade-pano/output.bin';
  const logs = [];
  let winner = null;
  try {
    const baseline = git(root, ['rev-parse', 'HEAD']);
    const sourceTree = stagedTree(root, { [output]: 'paid artifact\n' });

    winner = acquireFinalizationLock(project, queueRowId, { reason: 'process exit' });
    assert.equal(winner.acquired, true);

    git(root, ['add', '--', output]);
    git(root, ['commit', '--no-verify', '-q', '-m', '[ImageStudio] completed output']);
    const committedHead = git(root, ['rev-parse', 'HEAD']);

    const loser = acquireFinalizationLock(project, queueRowId, {
      reason: 'completion settlement (interval-lifecycle-reconciler)',
      onContention: () => logs.push('another finalizer owns it; abandoning this stale plan; retry must re-read HEAD and row state'),
    });
    assert.equal(loser.acquired, false);
    assert.equal(loser.stalePlanAborted, true);
    assert.equal(loser.retryRequiresFreshState, true);
    assert.match(logs.join('\n'), /abandoning this stale plan.*re-read HEAD and row state/);

    // Defense in depth: even if a future caller violates the lock contract and
    // executes this pre-commit plan, the shared cleanup helper checks HEAD at
    // the deletion seam and refuses to destroy committed bytes.
    const staleCleanup = parkHeldCommit({
      repositoryRoot: root,
      queueRowId,
      promptNumber: '753',
      baseline,
      sourceTree,
      paths: [output],
      log: message => logs.push(message),
    });
    assert.equal(staleCleanup.parked, false);
    assert.equal(staleCleanup.reason, 'stale-cleanup-plan-aborted');
    assert.equal(staleCleanup.staleCleanupAborted, true);
    assert.deepEqual(staleCleanup.protectedPaths, [output]);
    assert.equal(existsSync(join(root, output)), true);
    assert.equal(readFileSync(join(root, output), 'utf8'), 'paid artifact\n');
    assert.equal(git(root, ['rev-parse', 'HEAD']), committedHead);
    assert.equal(git(root, ['status', '--porcelain', '-uall']), '');
    assert.match(logs.join('\n'), /STALE CLEANUP PLAN ABORTED: refusing to delete/);

    // Unscoped crash cleanup cannot remove a live owner's lock. Once the owner
    // releases, a new finalizer may enter and must observe current reality.
    assert.equal(releaseFinalizationLock(project, queueRowId), false);
    assert.equal(acquireFinalizationLock(project, queueRowId).acquired, false);
    assert.equal(winner.release(), true);
    const freshFinalizer = acquireFinalizationLock(project, queueRowId, { reason: 'fresh settlement' });
    assert.equal(freshFinalizer.acquired, true);
    assert.equal(git(root, ['rev-parse', 'HEAD']), committedHead, 're-entry observes the current HEAD');
    assert.equal(winner.release(), false, 'an old owner cannot unlink a replacement lock');
    assert.equal(freshFinalizer.release(), true);
    winner = null;
  } finally {
    try { winner?.release?.(); } catch { /* best effort */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test('a genuinely uncommitted parked run is still cleaned from the shared tree', () => {
  const root = repoFixture();
  const output = 'results/uncommitted/output.bin';
  try {
    const baseline = git(root, ['rev-parse', 'HEAD']);
    const sourceTree = stagedTree(root, { [output]: 'uncommitted artifact\n' });
    const parked = parkHeldCommit({
      repositoryRoot: root,
      queueRowId: 10253,
      promptNumber: '754',
      baseline,
      sourceTree,
      paths: [output],
    });

    assert.equal(parked.parked, true);
    assert.equal(existsSync(join(root, output)), false);
    assert.equal(git(root, ['status', '--porcelain', '-uall']), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a fresh lock file without metadata is treated as contended, not stale', () => {
  const project = `image-studio-open-race-${process.pid}`;
  const seed = acquireFinalizationLock(project, 10254, { reason: 'discover lock path' });
  assert.equal(seed.acquired, true);
  const path = seed.path;
  assert.equal(seed.release(), true);

  // This is the observable state between open('wx') and metadata write.
  writeFileSync(path, '');
  try {
    const contender = acquireFinalizationLock(project, 10254, { staleMs: 60_000 });
    assert.equal(contender.acquired, false);
    assert.equal(existsSync(path), true, 'contender must not unlink a fresh in-progress lock');
    assert.equal(releaseFinalizationLock(project, 10254), false, 'unscoped cleanup must not unlink it either');
  } finally {
    rmSync(path, { force: true });
  }
});

test('completion-log reconciliation is observe-only and never re-finalizes a row', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = server.indexOf('function _observeCompletionLogRows');
  const end = server.indexOf('function scheduleTargetedCompletionLogReconcile', start);
  assert.ok(start >= 0 && end > start);
  const accounting = server.slice(start, end);
  assert.match(accounting, /reconcileCompletionLogAccounting/);
  assert.match(accounting, /queueReconcileIntegrityFlags/);
  assert.doesNotMatch(accounting, /finalizeRun|_appendCompletionEntry|appendMainEntry|protectedMutate/);
});

test.after(() => {
  rmSync(process.env.ORBIT_CONFIG_DIR, { recursive: true, force: true });
});
