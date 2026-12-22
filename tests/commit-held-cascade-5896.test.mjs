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
import { join, resolve } from 'node:path';

import {
  completeParkedHeldCommit,
  HELD_COMMIT_RETRY_CAP,
  parkHeldCommit,
  planHeldCommitRetry,
} from '../src/commit-held-retry.js';

const scratchRoot = resolve('.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(root, args, env = {}) {
  const childEnv = { ...process.env, ...env };
  if (!Object.prototype.hasOwnProperty.call(env, 'GIT_INDEX_FILE')) delete childEnv.GIT_INDEX_FILE;
  const result = spawnSync('git', args, {
    cwd: root,
    env: childEnv,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return String(result.stdout || '').trim();
}

function repoFixture() {
  const root = mkdtempSync(join(scratchRoot, 'held-cascade-'));
  git(root, ['init', '-q', '-b', 'master']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'shared.txt'), 'base\n');
  writeFileSync(join(root, 'steady.txt'), 'steady\n');
  git(root, ['add', '--', 'shared.txt', 'steady.txt']);
  git(root, ['commit', '--no-verify', '-q', '-m', 'base']);
  return root;
}

function stagedHeldTree(root, changes) {
  for (const [path, content] of Object.entries(changes)) {
    const target = join(root, path);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, content);
  }
  const indexPath = join(root, '.orbit', 'tmp', `held-source-${process.pid}-${Date.now()}`);
  mkdirSync(join(root, '.orbit', 'tmp'), { recursive: true });
  git(root, ['read-tree', 'HEAD'], { GIT_INDEX_FILE: indexPath });
  git(root, ['add', '--', ...Object.keys(changes)], { GIT_INDEX_FILE: indexPath });
  const tree = git(root, ['write-tree'], { GIT_INDEX_FILE: indexPath });
  rmSync(indexPath, { force: true });
  return tree;
}

function parkFixture(root, { queueRowId = 100, attempt = 0 } = {}) {
  const baseline = git(root, ['rev-parse', 'HEAD']);
  const sourceTree = stagedHeldTree(root, {
    'shared.txt': 'held\n',
    'new/untracked.txt': 'created by held run\n',
  });
  const parked = parkHeldCommit({
    repositoryRoot: root,
    queueRowId,
    promptNumber: '5896',
    baseline,
    sourceTree,
    paths: ['shared.txt', 'new/untracked.txt'],
    ownerQueueRowIds: [99],
    ownerPrompts: ['Prompt #5895'],
    retryAttempt: attempt,
  });
  return { baseline, sourceTree, parked };
}

test('a held run is parked, including untracked files, and leaves a clean shared tree', () => {
  const root = repoFixture();
  try {
    const { parked } = parkFixture(root);
    assert.equal(parked.parked, true);
    assert.equal(git(root, ['status', '--porcelain', '-uall']), '');
    assert.equal(readFileSync(join(root, 'shared.txt'), 'utf8'), 'base\n');
    assert.equal(existsSync(join(root, 'new', 'untracked.txt')), false);
    assert.equal(existsSync(parked.manifestPath), true);
    assert.equal(existsSync(parked.patchPath), true);
    assert.equal(git(root, ['rev-parse', '--verify', parked.ref]), parked.parkedCommit);

    // A third prompt can now commit normally; it does not inherit held paths.
    writeFileSync(join(root, 'third.txt'), 'third prompt\n');
    git(root, ['add', '--', 'third.txt']);
    git(root, ['commit', '--no-verify', '-q', '-m', '[Orbit] Prompt #5897 — third prompt']);
    assert.deepEqual(git(root, ['show', '--format=', '--name-only', 'HEAD']).split('\n'), ['third.txt']);
    assert.equal(git(root, ['status', '--porcelain', '-uall']), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('unchanged baseline applies and commits the parked tree without staging unrelated work', () => {
  const root = repoFixture();
  try {
    const { parked } = parkFixture(root, { queueRowId: 101 });
    writeFileSync(join(root, 'unrelated-local.txt'), 'unrelated and untracked\n');
    const plan = planHeldCommitRetry({
      heldPaths: parked.paths,
      parkedWork: parked,
      pathsCommittedSinceBase: [],
    });
    const completed = completeParkedHeldCommit({
      plan,
      repositoryRoot: root,
      canonicalRef: 'refs/heads/master',
      promptNumber: '5896',
      description: 'recover held work',
    });
    assert.equal(completed.committed, true);
    assert.equal(readFileSync(join(root, 'shared.txt'), 'utf8'), 'held\n');
    assert.equal(readFileSync(join(root, 'new', 'untracked.txt'), 'utf8'), 'created by held run\n');
    assert.equal(readFileSync(join(root, 'unrelated-local.txt'), 'utf8'), 'unrelated and untracked\n');
    assert.deepEqual(
      git(root, ['show', '--format=', '--name-only', 'HEAD']).split('\n').sort(),
      ['new/untracked.txt', 'shared.txt'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parked recovery advances the configured canonical ref without moving workspace HEAD', () => {
  const root = repoFixture();
  try {
    const { parked } = parkFixture(root, { queueRowId: 106 });
    const canonicalBefore = git(root, ['rev-parse', 'refs/heads/master']);
    git(root, ['switch', '-q', '-c', 'orbit/workspace']);
    writeFileSync(join(root, 'workspace-only.txt'), 'operator work\n');
    git(root, ['add', '--', 'workspace-only.txt']);
    git(root, ['commit', '--no-verify', '-q', '-m', 'workspace-only commit']);
    const workspaceBefore = git(root, ['rev-parse', 'HEAD']);
    const plan = planHeldCommitRetry({
      heldPaths: parked.paths,
      parkedWork: parked,
      pathsCommittedSinceBase: [],
    });

    const completed = completeParkedHeldCommit({
      plan,
      repositoryRoot: root,
      canonicalRef: 'refs/heads/master',
      promptNumber: '5896',
    });

    assert.equal(completed.committed, true);
    assert.equal(git(root, ['symbolic-ref', '--short', 'HEAD']), 'orbit/workspace');
    assert.equal(git(root, ['rev-parse', 'HEAD']), workspaceBefore);
    assert.equal(git(root, ['rev-parse', 'refs/heads/master']), completed.commit);
    assert.equal(git(root, ['merge-base', '--is-ancestor', canonicalBefore, completed.commit]), '');
    assert.equal(readFileSync(join(root, 'shared.txt'), 'utf8'), 'base\n');
    assert.equal(existsSync(join(root, 'new', 'untracked.txt')), false);
    assert.equal(readFileSync(join(root, 'workspace-only.txt'), 'utf8'), 'operator work\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a concurrent canonical advance wins and parked recovery cannot overwrite it', () => {
  const root = repoFixture();
  try {
    const { parked } = parkFixture(root, { queueRowId: 105 });
    const plan = planHeldCommitRetry({
      heldPaths: parked.paths,
      parkedWork: parked,
      pathsCommittedSinceBase: [],
    });
    let advanced = false;
    const io = {
      git(args, options = {}) {
        if (args.includes('merge') && args.includes('--ff-only') && !advanced) {
          advanced = true;
          writeFileSync(join(root, 'concurrent.txt'), 'concurrent integration\n');
          git(root, ['add', '--', 'concurrent.txt']);
          git(root, ['commit', '--no-verify', '-q', '-m', '[Orbit] Prompt #5898 — concurrent integration']);
        }
        const result = spawnSync('git', args, {
          cwd: root,
          input: options.input,
          encoding: options.binary ? null : 'utf8',
          windowsHide: true,
          env: { ...process.env, ...(options.env || {}) },
          maxBuffer: 64 * 1024 * 1024,
        });
        return {
          ok: result.status === 0,
          status: result.status,
          stdout: result.stdout,
          stderr: result.stderr,
        };
      },
    };

    const completed = completeParkedHeldCommit({
      plan,
      repositoryRoot: root,
      canonicalRef: 'refs/heads/master',
      promptNumber: '5896',
      io,
    });

    assert.equal(completed.committed, false);
    assert.equal(completed.reason, 'canonical-head-moved');
    assert.equal(readFileSync(join(root, 'concurrent.txt'), 'utf8'), 'concurrent integration\n');
    assert.equal(readFileSync(join(root, 'shared.txt'), 'utf8'), 'base\n');
    assert.equal(existsSync(parked.manifestPath), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('moved baseline requests redispatch and never commits stale parked content', () => {
  const root = repoFixture();
  try {
    const { baseline, parked } = parkFixture(root, { queueRowId: 102 });
    writeFileSync(join(root, 'shared.txt'), 'owner landed\n');
    git(root, ['add', '--', 'shared.txt']);
    git(root, ['commit', '--no-verify', '-q', '-m', '[Orbit] Prompt #5895 — owner']);
    const moved = git(root, ['diff', '--name-only', baseline, 'HEAD', '--', ...parked.paths]).split('\n');
    const plan = planHeldCommitRetry({
      heldPaths: parked.paths,
      parkedWork: parked,
      pathsCommittedSinceBase: moved,
      retryAttempt: 0,
      retryCap: HELD_COMMIT_RETRY_CAP,
    });
    assert.equal(plan.redispatch, true);
    assert.equal(plan.retry, false);
    assert.equal(readFileSync(join(root, 'shared.txt'), 'utf8'), 'owner landed\n');
    assert.equal(git(root, ['rev-parse', 'HEAD']), git(root, ['log', '-1', '--format=%H']));
    assert.equal(existsSync(parked.manifestPath), true, 'stale work remains recoverable');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('retry cap escalates with the parked pointer intact', () => {
  const parkedWork = {
    ref: 'refs/orbit/held/q103/attempt-3',
    manifestPath: '.orbit/salvage/commit-held/q103/attempt-3.json',
    paths: ['shared.txt'],
  };
  const plan = planHeldCommitRetry({
    heldPaths: parkedWork.paths,
    parkedWork,
    pathsCommittedSinceBase: ['shared.txt'],
    retryAttempt: HELD_COMMIT_RETRY_CAP,
    retryCap: HELD_COMMIT_RETRY_CAP,
  });
  assert.equal(plan.redispatch, false);
  assert.equal(plan.escalate, true);
  assert.equal(plan.parkedWork.manifestPath, parkedWork.manifestPath);
});

test('moved-baseline queue recovery plans a bounded child instead of terminal partial', async () => {
  const { planHeldCommitRedispatch } = await import('../src/queue.js');
  const parkedWork = {
    ref: 'refs/orbit/held/q104/attempt-0',
    manifestPath: '.orbit/salvage/commit-held/q104/attempt-0.json',
  };
  const retry = planHeldCommitRedispatch({
    currentAttempt: 0,
    maxRetries: HELD_COMMIT_RETRY_CAP,
    parkedWork,
  });
  assert.equal(retry.redispatch, true);
  assert.equal(retry.escalate, false);
  assert.equal(retry.attempt, 1);
  assert.equal(retry.parkedWork.manifestPath, parkedWork.manifestPath);

  const capped = planHeldCommitRedispatch({
    currentAttempt: HELD_COMMIT_RETRY_CAP,
    maxRetries: HELD_COMMIT_RETRY_CAP,
    parkedWork,
  });
  assert.equal(capped.redispatch, false);
  assert.equal(capped.escalate, true);
  assert.equal(capped.parkedWork.manifestPath, parkedWork.manifestPath);

  const queueSource = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  assert.match(queueSource, /VALUES \(\?, \?, \?, 'pending'/);
  assert.match(queueSource, /initial_head, initial_snapshot_id/);
  assert.match(queueSource, /fresh_baseline_redispatch/);
  assert.match(queueSource, /\?, NULL, NULL, 1, \?, \?\)/,
    'automatic retry must take a fresh baseline instead of inheriting the stale one');
});
