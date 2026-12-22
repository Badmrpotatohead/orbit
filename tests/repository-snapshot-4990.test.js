import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git as sanitizedGit } from './helpers/git.mjs';
import {
  CHANGE_CLASSIFICATION,
  OVERLAP_OUTCOME,
  buildRunEvidenceFromCommits,
  captureRepositoryState,
  compareRepositorySnapshot,
  createRepositorySnapshot,
  ensureInitialSnapshot,
  readRepositorySnapshot,
} from '../src/repository-snapshot.js';

const roots = [];
test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function git(root, ...args) {
  return sanitizedGit(root, args);
}

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-snapshot-'));
  roots.push(root);
  git(root, 'init');
  git(root, 'config', 'user.email', 'orbit@example.test');
  git(root, 'config', 'user.name', 'Orbit Test');
  writeFileSync(join(root, 'shared.txt'), Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join('\n') + '\n');
  writeFileSync(join(root, 'delete-me.txt'), 'delete me\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  const snapshotsDir = mkdtempSync(join(tmpdir(), 'orbit-snapshot-artifacts-'));
  roots.push(snapshotsDir);
  return { root, snapshotsDir };
}

function snapshot(repo, rowId = 1) {
  return createRepositorySnapshot({
    repositoryRoot: repo.root,
    snapshotsDir: repo.snapshotsDir,
    rootQueueRowId: rowId,
    authoritativePromptNumber: '4990',
  });
}

function classification(result, path) {
  return result.classifications.find(item => item.path === path)?.classification;
}

test('clean repository snapshot is bounded, durable, and integrity checked', async () => {
  const repo = makeRepo();
  const saved = await snapshot(repo);
  const loaded = readRepositorySnapshot(saved.snapshotId, repo.snapshotsDir);
  assert.equal(loaded.schemaVersion, 1);
  assert.equal(loaded.head, git(repo.root, 'rev-parse', 'HEAD'));
  assert.match(loaded.indexIdentity, /^[a-f0-9]{64}$/);
  assert.deepEqual(loaded.tracked, {});
  assert.deepEqual(loaded.untracked, {});
  const raw = readFileSync(join(repo.snapshotsDir, `${saved.snapshotId}.json`), 'utf8');
  assert.doesNotMatch(raw, /line-1/);
});

test('tracked unstaged state records byte, patch, and hunk identities', async () => {
  const repo = makeRepo();
  writeFileSync(join(repo.root, 'shared.txt'), readFileSync(join(repo.root, 'shared.txt'), 'utf8').replace('line-2', 'dirty-2'));
  const state = await captureRepositoryState(repo.root);
  assert.equal(state.tracked['shared.txt'].unstagedStatus, 'M');
  assert.match(state.tracked['shared.txt'].worktree.hash, /^[a-f0-9]{64}$/);
  assert.equal(state.tracked['shared.txt'].unstagedPatch.hunks[0].newStart, 2);
});

test('staged identity remains distinct from later unstaged state', async () => {
  const repo = makeRepo();
  const path = join(repo.root, 'shared.txt');
  writeFileSync(path, readFileSync(path, 'utf8').replace('line-2', 'staged-2'));
  git(repo.root, 'add', 'shared.txt');
  writeFileSync(path, readFileSync(path, 'utf8').replace('line-8', 'unstaged-8'));
  const state = (await captureRepositoryState(repo.root)).tracked['shared.txt'];
  assert.equal(state.stagedStatus, 'M');
  assert.equal(state.unstagedStatus, 'M');
  assert.equal(state.stagedPatch.hunks[0].newStart, 2);
  assert.equal(state.unstagedPatch.hunks[0].newStart, 8);
  assert.match(state.index.blob, /^[a-f0-9]{40,64}$/);
});

test('pre-existing untracked inventory stores only content hash and size', async () => {
  const repo = makeRepo();
  writeFileSync(join(repo.root, 'private.local'), 'not stored in snapshot\n');
  const saved = await snapshot(repo);
  assert.match(saved.untracked['private.local'].hash, /^[a-f0-9]{64}$/);
  assert.equal(saved.untracked['private.local'].size, 23);
  assert.doesNotMatch(JSON.stringify(saved), /not stored in snapshot/);
});

test('rename and deletion identities are retained at launch', async () => {
  const repo = makeRepo();
  git(repo.root, 'mv', 'shared.txt', 'renamed.txt');
  rmSync(join(repo.root, 'delete-me.txt'));
  const saved = await snapshot(repo);
  assert.ok(saved.stagedPaths.some(row => row.status.startsWith('R') && row.oldPath === 'shared.txt' && row.path === 'renamed.txt'));
  assert.equal(saved.tracked['delete-me.txt'].unstagedStatus, 'D');
});

test('unrelated dirty files remain informational and are excluded from ownership', async () => {
  const repo = makeRepo();
  const path = join(repo.root, 'shared.txt');
  writeFileSync(path, readFileSync(path, 'utf8').replace('line-2', 'baseline-2'));
  const saved = await snapshot(repo);
  const result = await compareRepositorySnapshot({ snapshot: saved, repositoryRoot: repo.root });
  assert.equal(classification(result, 'shared.txt'), CHANGE_CLASSIFICATION.PREEXISTING_UNCHANGED);
  assert.equal(result.outcome, OVERLAP_OUTCOME.SAFE_UNRELATED_DIRTY);
  assert.deepEqual(result.ownedPaths, []);
});

test('lightweight isolated snapshots preserve Orbit-generated launch files as baseline state', async () => {
  const repo = makeRepo();
  const saved = await snapshot(repo);
  const contents = Buffer.from('generated launch rules\n');
  writeFileSync(join(repo.root, 'ORBIT.md'), contents);
  saved.generatedBaseline = {
    'ORBIT.md': {
      kind: 'file',
      hash: createHash('sha256').update(contents).digest('hex'),
      size: contents.byteLength,
    },
  };

  const unchanged = await compareRepositorySnapshot({ snapshot: saved, repositoryRoot: repo.root });
  assert.equal(classification(unchanged, 'ORBIT.md'), CHANGE_CLASSIFICATION.PREEXISTING_UNCHANGED);
  assert.equal(unchanged.outcome, OVERLAP_OUTCOME.SAFE_UNRELATED_DIRTY);

  writeFileSync(join(repo.root, 'ORBIT.md'), 'agent changed the launch rules\n');
  const changed = await compareRepositorySnapshot({ snapshot: saved, repositoryRoot: repo.root });
  assert.equal(classification(changed, 'ORBIT.md'), CHANGE_CLASSIFICATION.CONCURRENT_CHANGED);
  assert.equal(changed.outcome, OVERLAP_OUTCOME.CONCURRENT_CHANGE_UNATTRIBUTED);

  const attributed = await compareRepositorySnapshot({
    snapshot: saved,
    repositoryRoot: repo.root,
    runEvidence: { 'ORBIT.md': { source: 'tool-write' } },
  });
  assert.equal(classification(attributed, 'ORBIT.md'), CHANGE_CLASSIFICATION.RUN_MODIFIED);
  assert.deepEqual(attributed.ownedPaths, ['ORBIT.md']);
});

test('same file with attributable changes is owned without line attribution', async () => {
  const repo = makeRepo();
  const path = join(repo.root, 'shared.txt');
  writeFileSync(path, readFileSync(path, 'utf8').replace('line-2', 'baseline-2'));
  const saved = await snapshot(repo);
  writeFileSync(path, readFileSync(path, 'utf8').replace('line-9', 'run-9'));
  const result = await compareRepositorySnapshot({
    snapshot: saved,
    repositoryRoot: repo.root,
    runEvidence: { 'shared.txt': { hunks: [{ newStart: 9, newLines: 1 }] } },
  });
  assert.equal(classification(result, 'shared.txt'), CHANGE_CLASSIFICATION.RUN_MODIFIED);
  assert.equal(result.outcome, null);
  assert.equal(result.blocked, false);
});

test('same-file hunk ambiguity is permitted without modifying bytes', async () => {
  const repo = makeRepo();
  const path = join(repo.root, 'shared.txt');
  writeFileSync(path, readFileSync(path, 'utf8').replace('line-2', 'baseline-2'));
  const saved = await snapshot(repo);
  writeFileSync(path, readFileSync(path, 'utf8').replace('baseline-2', 'run-2'));
  const beforeCompare = readFileSync(path);
  const result = await compareRepositorySnapshot({
    snapshot: saved,
    repositoryRoot: repo.root,
    runEvidence: { 'shared.txt': { hunks: [{ newStart: 2, newLines: 1 }] } },
  });
  assert.equal(classification(result, 'shared.txt'), CHANGE_CLASSIFICATION.RUN_MODIFIED);
  assert.equal(result.outcome, null);
  assert.equal(result.blocked, false);
  assert.deepEqual(readFileSync(path), beforeCompare);
});

test('post-launch change without attributable evidence is concurrent', async () => {
  const repo = makeRepo();
  const saved = await snapshot(repo);
  writeFileSync(join(repo.root, 'shared.txt'), readFileSync(join(repo.root, 'shared.txt'), 'utf8').replace('line-4', 'concurrent-4'));
  const result = await compareRepositorySnapshot({ snapshot: saved, repositoryRoot: repo.root });
  assert.equal(classification(result, 'shared.txt'), CHANGE_CLASSIFICATION.CONCURRENT_CHANGED);
  assert.equal(result.outcome, OVERLAP_OUTCOME.CONCURRENT_CHANGE_UNATTRIBUTED);
  assert.deepEqual(result.ownedPaths, []);
});

test('attributed commit evidence distinguishes run-added from run-modified paths', async () => {
  const repo = makeRepo();
  const saved = await snapshot(repo);
  writeFileSync(join(repo.root, 'shared.txt'), readFileSync(join(repo.root, 'shared.txt'), 'utf8').replace('line-6', 'run-6'));
  writeFileSync(join(repo.root, 'added.txt'), 'added by run\n');
  git(repo.root, 'add', 'shared.txt', 'added.txt');
  git(repo.root, 'commit', '-m', '[Orbit] Prompt #4990 — run changes');
  const commit = git(repo.root, 'rev-parse', 'HEAD');
  const result = await compareRepositorySnapshot({
    snapshot: saved,
    repositoryRoot: repo.root,
    runEvidence: await buildRunEvidenceFromCommits(repo.root, [commit]),
  });
  assert.equal(classification(result, 'shared.txt'), CHANGE_CLASSIFICATION.RUN_MODIFIED);
  assert.equal(classification(result, 'added.txt'), CHANGE_CLASSIFICATION.RUN_ADDED);
  assert.deepEqual(result.ownedPaths, ['added.txt', 'shared.txt']);
});

test('final ownership subtracts pre-existing changes and retains attributable additions', async () => {
  const repo = makeRepo();
  writeFileSync(join(repo.root, 'shared.txt'), readFileSync(join(repo.root, 'shared.txt'), 'utf8').replace('line-2', 'baseline-2'));
  const saved = await snapshot(repo);
  writeFileSync(join(repo.root, 'run-new.txt'), 'run output\n');
  const result = await compareRepositorySnapshot({
    snapshot: saved,
    repositoryRoot: repo.root,
    runEvidence: { 'run-new.txt': { source: 'tool-write' } },
  });
  assert.equal(classification(result, 'shared.txt'), CHANGE_CLASSIFICATION.PREEXISTING_UNCHANGED);
  assert.equal(classification(result, 'run-new.txt'), CHANGE_CLASSIFICATION.UNTRACKED_NEW);
  assert.deepEqual(result.ownedPaths, ['run-new.txt']);
});

test('fallback validates and inherits the root snapshot instead of recapturing', async () => {
  const repo = makeRepo();
  const root = await ensureInitialSnapshot({ row: { id: 41, prompt_number: 4990 }, repositoryRoot: repo.root, snapshotsDir: repo.snapshotsDir });
  writeFileSync(join(repo.root, 'after-root.txt'), 'must not enter baseline\n');
  const fallback = await ensureInitialSnapshot({
    row: { id: 42, parent_queue_row_id: 41, fallback_attempt: 1, is_fallback: 1, initial_snapshot_id: root.snapshot.snapshotId },
    repositoryRoot: repo.root,
    snapshotsDir: repo.snapshotsDir,
  });
  assert.equal(fallback.created, false);
  assert.equal(fallback.snapshot.snapshotId, root.snapshot.snapshotId);
  assert.equal(fallback.snapshot.untracked['after-root.txt'], undefined);
});

test('missing and corrupt snapshots fail closed without touching the worktree', async () => {
  const repo = makeRepo();
  const bytes = readFileSync(join(repo.root, 'shared.txt'));
  await assert.rejects(() => ensureInitialSnapshot({
    row: { id: 2, fallback_attempt: 1, parent_queue_row_id: 1 },
    repositoryRoot: repo.root,
    snapshotsDir: repo.snapshotsDir,
  }), error => error.code === OVERLAP_OUTCOME.SNAPSHOT_MISSING);
  const saved = await snapshot(repo);
  writeFileSync(join(repo.snapshotsDir, `${saved.snapshotId}.json`), '{broken');
  assert.throws(() => readRepositorySnapshot(saved.snapshotId, repo.snapshotsDir), error => error.code === OVERLAP_OUTCOME.SNAPSHOT_CORRUPT);
  assert.deepEqual(readFileSync(join(repo.root, 'shared.txt')), bytes);
});

test('only an explicitly marked held-baseline redispatch may capture a fresh parented baseline', async () => {
  const repo = makeRepo();
  const fresh = await ensureInitialSnapshot({
    row: { id: 601, parent_queue_row_id: 600, fallback_attempt: 0, is_fallback: 0, fresh_baseline_redispatch: 1 },
    repositoryRoot: repo.root,
    snapshotsDir: repo.snapshotsDir,
  });
  assert.equal(fresh.created, true);

  await assert.rejects(() => ensureInitialSnapshot({
    row: { id: 602, parent_queue_row_id: 600, fallback_attempt: 0, is_fallback: 0 },
    repositoryRoot: repo.root,
    snapshotsDir: repo.snapshotsDir,
  }), error => error.code === OVERLAP_OUTCOME.SNAPSHOT_MISSING);

  await assert.rejects(() => ensureInitialSnapshot({
    row: { id: 603, parent_queue_row_id: 600, fallback_attempt: 1, is_fallback: 0, fresh_baseline_redispatch: 1 },
    repositoryRoot: repo.root,
    snapshotsDir: repo.snapshotsDir,
  }), error => error.code === OVERLAP_OUTCOME.SNAPSHOT_MISSING);

  await assert.rejects(() => ensureInitialSnapshot({
    row: { id: 604, parent_queue_row_id: 600, fallback_attempt: 0, is_fallback: 1, fresh_baseline_redispatch: 1 },
    repositoryRoot: repo.root,
    snapshotsDir: repo.snapshotsDir,
  }), error => error.code === OVERLAP_OUTCOME.SNAPSHOT_MISSING);
});

test('an existing snapshot always short-circuits before fresh-baseline lineage checks', async () => {
  const repo = makeRepo();
  const root = await ensureInitialSnapshot({ row: { id: 610, prompt_number: 4990 }, repositoryRoot: repo.root, snapshotsDir: repo.snapshotsDir });
  const reused = await ensureInitialSnapshot({
    row: { id: 611, parent_queue_row_id: 610, fallback_attempt: 1, is_fallback: 1, fresh_baseline_redispatch: 1, initial_snapshot_id: root.snapshot.snapshotId },
    repositoryRoot: repo.root,
    snapshotsDir: repo.snapshotsDir,
  });
  assert.equal(reused.created, false);
  assert.equal(reused.snapshot.snapshotId, root.snapshot.snapshotId);
});

test('nested repositories and submodules record boundaries without their contents', async () => {
  const repo = makeRepo();
  const nested = join(repo.root, 'vendor', 'nested');
  mkdirSync(nested, { recursive: true });
  git(nested, 'init');
  writeFileSync(join(nested, 'secret.txt'), 'nested content\n');
  const head = git(repo.root, 'rev-parse', 'HEAD');
  git(repo.root, 'update-index', '--add', '--cacheinfo', `160000,${head},vendor/submodule`);
  const saved = await snapshot(repo);
  assert.ok(saved.nestedRepositories.some(item => item.path === 'vendor/nested'));
  assert.ok(saved.submodules.some(item => item.path === 'vendor/submodule' && item.commit === head));
  assert.doesNotMatch(JSON.stringify(saved), /nested content/);
});

test('partial artifacts never appear valid and corrupt atomic targets are rejected', () => {
  const repo = makeRepo();
  const id = '11111111-1111-4111-8111-111111111111';
  mkdirSync(repo.snapshotsDir, { recursive: true });
  writeFileSync(join(repo.snapshotsDir, `${id}.json.partial`), '{"schemaVersion":1');
  assert.throws(() => readRepositorySnapshot(id, repo.snapshotsDir), error => error.code === OVERLAP_OUTCOME.SNAPSHOT_MISSING);
  writeFileSync(join(repo.snapshotsDir, `${id}.json`), JSON.stringify({ schemaVersion: 1, snapshotId: id, integrity: { algorithm: 'sha256', hash: 'bad' } }));
  assert.throws(() => readRepositorySnapshot(id, repo.snapshotsDir), error => error.code === OVERLAP_OUTCOME.SNAPSHOT_CORRUPT);
});

test('shared-worktree integration keeps root baseline through fallback without line attribution', async () => {
  const repo = makeRepo();
  const shared = join(repo.root, 'shared.txt');
  const unrelated = join(repo.root, 'delete-me.txt');
  writeFileSync(shared, readFileSync(shared, 'utf8').replace('line-3', 'baseline-3'));
  writeFileSync(unrelated, 'unrelated baseline\n');
  const root = await ensureInitialSnapshot({ row: { id: 4984, prompt_number: 4990 }, repositoryRoot: repo.root, snapshotsDir: repo.snapshotsDir });
  writeFileSync(join(repo.root, 'concurrent.txt'), 'other queue row\n');
  git(repo.root, 'add', 'concurrent.txt');
  git(repo.root, 'commit', '-m', '[Orbit] Prompt #4983 — concurrent');
  const fallback = await ensureInitialSnapshot({
    row: { id: 4991, parent_queue_row_id: 4984, fallback_attempt: 1, is_fallback: 1, initial_snapshot_id: root.snapshot.snapshotId },
    repositoryRoot: repo.root,
    snapshotsDir: repo.snapshotsDir,
  });
  writeFileSync(shared, readFileSync(shared, 'utf8').replace('baseline-3', 'fallback-3'));
  const sharedBytes = readFileSync(shared);
  const unrelatedBytes = readFileSync(unrelated);
  const result = await compareRepositorySnapshot({
    snapshot: fallback.snapshot,
    repositoryRoot: repo.root,
    runEvidence: { 'shared.txt': { hunks: [{ newStart: 3, newLines: 1 }] } },
  });
  assert.equal(fallback.snapshot.snapshotId, root.snapshot.snapshotId);
  assert.equal(classification(result, 'shared.txt'), CHANGE_CLASSIFICATION.RUN_MODIFIED);
  assert.equal(classification(result, 'delete-me.txt'), CHANGE_CLASSIFICATION.PREEXISTING_UNCHANGED);
  assert.equal(classification(result, 'concurrent.txt'), CHANGE_CLASSIFICATION.CONCURRENT_CHANGED);
  assert.equal(result.blocked, false);
  assert.deepEqual(readFileSync(shared), sharedBytes);
  assert.deepEqual(readFileSync(unrelated), unrelatedBytes);
  assert.equal(git(repo.root, 'diff', '--cached', '--name-only'), '');
});
