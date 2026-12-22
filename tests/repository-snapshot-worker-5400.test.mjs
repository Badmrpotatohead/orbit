import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnGit } from './helpers/git.mjs';
import {
  OVERLAP_OUTCOME,
  compareRepositorySnapshot,
  createRepositorySnapshot,
  readRepositorySnapshot,
} from '../src/repository-snapshot.js';
import {
  gitExecutorDiagnostics,
  resetGitExecutorForTests,
} from '../src/git-executor.js';

const roots = [];

function cleanEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ORBIT_')) delete env[key];
  }
  return env;
}

function git(root, args, { raw = false } = {}) {
  const result = spawnGit(root, args, { baseEnv: cleanEnv(), spawnOpts: { encoding: raw ? null : 'utf8' } });
  if (result.status !== 0) {
    throw Object.assign(new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`), {
      stdout: result.stdout, stderr: result.stderr, status: result.status,
    });
  }
  return result.stdout;
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-snapshot-worker-5400-'));
  const snapshotsDir = mkdtempSync(join(tmpdir(), 'orbit-snapshot-worker-5400-artifacts-'));
  roots.push(root, snapshotsDir);
  git(root, ['init']);
  git(root, ['config', 'user.email', 'orbit@example.test']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, 'shared.txt'), `${Array.from({ length: 12 }, (_, index) => `line-${index + 1}`).join('\n')}\n`);
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'initial']);
  return { root, snapshotsDir };
}

function assertCoreFieldsMatchSynchronousGit(snapshot, root) {
  const canonicalRoot = realpathSync(String(git(root, ['rev-parse', '--show-toplevel'])).trim());
  const commonDir = realpathSync(resolve(canonicalRoot, String(git(root, ['rev-parse', '--git-common-dir'])).trim()));
  assert.equal(snapshot.repository.rootHash, sha256(Buffer.from(canonicalRoot.toLowerCase(), 'utf8')));
  assert.equal(snapshot.repository.commonGitDirHash, sha256(Buffer.from(commonDir.toLowerCase(), 'utf8')));
  assert.equal(snapshot.head, String(git(root, ['rev-parse', 'HEAD'])).trim());
  assert.equal(snapshot.indexIdentity, sha256(git(root, ['ls-files', '--stage', '-z'], { raw: true })));
  assert.equal(snapshot.statusIdentity, sha256(git(root, ['status', '--porcelain=v2', '-z', '--untracked-files=all'], { raw: true })));
}

test.after(async () => {
  await resetGitExecutorForTests();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test('worker snapshot preserves synchronous Git fields and overlap outcomes across clean and dirty states', async () => {
  const repo = makeRepo();
  const clean = await createRepositorySnapshot({
    repositoryRoot: repo.root,
    snapshotsDir: repo.snapshotsDir,
    rootQueueRowId: 5400,
    authoritativePromptNumber: 5400,
  });
  assertCoreFieldsMatchSynchronousGit(clean, repo.root);
  assert.deepEqual(clean.tracked, {});
  assert.equal((await compareRepositorySnapshot({ snapshot: clean, repositoryRoot: repo.root })).outcome, null);

  const shared = join(repo.root, 'shared.txt');
  writeFileSync(shared, readFileSync(shared, 'utf8').replace('line-2', 'baseline-2'));
  const unrelatedDirty = await createRepositorySnapshot({
    repositoryRoot: repo.root,
    snapshotsDir: repo.snapshotsDir,
    rootQueueRowId: 5400,
    authoritativePromptNumber: 5400,
  });
  assertCoreFieldsMatchSynchronousGit(unrelatedDirty, repo.root);
  const legacyPatch = git(repo.root, ['diff', '--binary', '--unified=0', '--no-ext-diff', '--', 'shared.txt'], { raw: true });
  assert.equal(unrelatedDirty.tracked['shared.txt'].headBlob, String(git(repo.root, ['rev-parse', `${unrelatedDirty.head}:shared.txt`])).trim());
  assert.equal(unrelatedDirty.tracked['shared.txt'].worktree.hash, sha256(readFileSync(shared)));
  assert.equal(unrelatedDirty.tracked['shared.txt'].unstagedPatch.hash, sha256(legacyPatch));
  assert.equal(
    (await compareRepositorySnapshot({ snapshot: unrelatedDirty, repositoryRoot: repo.root })).outcome,
    OVERLAP_OUTCOME.SAFE_UNRELATED_DIRTY,
  );

  writeFileSync(shared, readFileSync(shared, 'utf8').replace('baseline-2', 'run-2'));
  const overlap = await compareRepositorySnapshot({
    snapshot: unrelatedDirty,
    repositoryRoot: repo.root,
    runEvidence: { 'shared.txt': { hunks: [{ newStart: 2, newLines: 1 }] } },
  });
  assert.equal(overlap.outcome, null);
  assert.equal(overlap.blocked, false);
});

test('snapshot Git runs off-thread, uses seven clean-repo calls, and serializes concurrent captures', async (t) => {
  const repo = makeRepo();
  await resetGitExecutorForTests();
  const order = [];
  const first = createRepositorySnapshot({
    repositoryRoot: repo.root,
    snapshotsDir: repo.snapshotsDir,
    rootQueueRowId: 5400,
    authoritativePromptNumber: 5400,
    snapshotId: '11111111-1111-4111-8111-111111111111',
    capturedAt: '2026-07-17T00:00:00.000Z',
  }).then((snapshot) => {
    order.push('first');
    return snapshot;
  });
  const second = createRepositorySnapshot({
    repositoryRoot: repo.root,
    snapshotsDir: repo.snapshotsDir,
    rootQueueRowId: 5400,
    authoritativePromptNumber: 5400,
    snapshotId: '22222222-2222-4222-8222-222222222222',
    capturedAt: '2026-07-17T00:00:00.000Z',
  }).then((snapshot) => {
    order.push('second');
    return snapshot;
  });
  await new Promise(resolveTimer => setTimeout(() => {
    order.push('timer');
    resolveTimer();
  }, 0));
  const [firstSnapshot, secondSnapshot] = await Promise.all([first, second]);

  await t.test('yields to the event loop and preserves serialized completion order', () => {
    assert.equal(order[0], 'timer');
    assert.deepEqual(order.slice(1), ['first', 'second']);
  });
  await t.test('persists both captured snapshots', () => {
    assert.deepEqual(readRepositorySnapshot(firstSnapshot.snapshotId, repo.snapshotsDir), firstSnapshot);
    assert.deepEqual(readRepositorySnapshot(secondSnapshot.snapshotId, repo.snapshotsDir), secondSnapshot);
  });
  const firstState = { ...firstSnapshot };
  const secondState = { ...secondSnapshot };
  for (const state of [firstState, secondState]) {
    delete state.snapshotId;
    delete state.integrity;
    // startedAt is stamped inside the serialized capture, so two serialized
    // captures differ by however long the first one took. Compare it for
    // ordering below rather than for equality. #5406 added this field on
    // 2026-07-17 without updating this test, which has failed ever since —
    // silently skipping the spawnCount/pending assertions underneath.
    delete state.startedAt;
  }
  await t.test('captures otherwise identical state and orders startedAt', () => {
    assert.deepEqual(firstState, secondState);
    assert.ok(Date.parse(secondSnapshot.startedAt) >= Date.parse(firstSnapshot.startedAt), 'serialized captures must stamp startedAt in completion order');
  });
  await t.test('uses seven clean-repository calls per capture and leaves no work pending', () => {
    assert.equal(gitExecutorDiagnostics().spawnCount, 14);
    assert.equal(gitExecutorDiagnostics().pending, 0);
  });
});
