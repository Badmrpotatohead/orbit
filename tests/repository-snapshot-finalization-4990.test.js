import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git as sanitizedGit } from './helpers/git.mjs';
import { createRepositorySnapshot, OVERLAP_OUTCOME } from '../src/repository-snapshot.js';
import { computeFinalVerdict } from '../src/queue-finalization.js';
import { repositoryOverlapReason } from '../src/terminal-reason.js';

const roots = [];
test.after(() => roots.forEach(root => rmSync(root, { recursive: true, force: true })));

function git(root, ...args) {
  return sanitizedGit(root, args);
}

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-finalize-snapshot-'));
  const snapshotsDir = mkdtempSync(join(tmpdir(), 'orbit-finalize-artifacts-'));
  roots.push(root, snapshotsDir);
  git(root, 'init');
  git(root, 'config', 'user.email', 'orbit@example.test');
  git(root, 'config', 'user.name', 'Orbit Test');
  writeFileSync(join(root, 'target.txt'), 'one\ntwo\nthree\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  return { root, snapshotsDir };
}

test('finalization fails closed when the persisted snapshot is missing', async () => {
  const fixture = repo();
  const verdict = await computeFinalVerdict({
    result: { exitCode: 0, expectsCommit: false, expectedOutcome: 'none', agentSummary: 'done' },
    prompt: {
      number: '4990',
      projectPath: fixture.root,
      initialSnapshotId: '11111111-1111-4111-8111-111111111111',
      repositorySnapshotsDir: fixture.snapshotsDir,
      expectedOutcome: 'none',
      expectsCommit: false,
    },
  });
  assert.equal(verdict.status, 'failed');
  assert.equal(verdict.attributedCommit, 'none');
  assert.equal(verdict.repositoryOwnership.outcome, OVERLAP_OUTCOME.SNAPSHOT_MISSING);
});

test('finalization permits same-line ambiguity and leaves working bytes untouched', async () => {
  const fixture = repo();
  const path = join(fixture.root, 'target.txt');
  writeFileSync(path, readFileSync(path, 'utf8').replace('two', 'baseline'));
  const saved = await createRepositorySnapshot({
    repositoryRoot: fixture.root,
    snapshotsDir: fixture.snapshotsDir,
    rootQueueRowId: 99,
    authoritativePromptNumber: '4990',
  });
  writeFileSync(path, readFileSync(path, 'utf8').replace('baseline', 'run'));
  const bytes = readFileSync(path);
  const verdict = await computeFinalVerdict({
    result: {
      exitCode: 0,
      expectsCommit: false,
      expectedOutcome: 'none',
      agentSummary: 'done',
      runWriteEvidence: { 'target.txt': { hunks: [{ newStart: 2, newLines: 1 }] } },
    },
    prompt: {
      number: '4990',
      projectPath: fixture.root,
      initialSnapshotId: saved.snapshotId,
      repositorySnapshotsDir: fixture.snapshotsDir,
      expectedOutcome: 'none',
      expectsCommit: false,
    },
  });
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.repositoryOwnership.outcome, null);
  assert.deepEqual(readFileSync(path), bytes);
});

test('finalization compares an isolated pooled run against its execution worktree', async () => {
  const fixture = repo();
  const poolRoot = join(fixture.root, '.worktrees', 'dependency-pool');
  const worktreePath = join(poolRoot, 'slot-1');
  mkdirSync(poolRoot, { recursive: true });
  git(fixture.root, 'worktree', 'add', '--detach', worktreePath, 'HEAD');
  const saved = await createRepositorySnapshot({
    repositoryRoot: worktreePath,
    snapshotsDir: fixture.snapshotsDir,
    rootQueueRowId: 100,
    authoritativePromptNumber: '4990b',
  });
  const verdict = await computeFinalVerdict({
    result: {
      exitCode: 0,
      expectsCommit: false,
      expectedOutcome: 'none',
      agentSummary: 'done',
    },
    prompt: {
      number: '4990b',
      projectPath: fixture.root,
      initialSnapshotId: saved.snapshotId,
      repositorySnapshotsDir: fixture.snapshotsDir,
      expectedOutcome: 'none',
      expectsCommit: false,
      metadata: JSON.stringify({
        worktreeRunIsolation: { worktreePath },
      }),
    },
  });
  assert.equal(verdict.status, 'completed');
  assert.equal(verdict.repositoryOwnership.outcome, null);
});

test('surviving repository outcomes use plain user-facing wording', () => {
  assert.equal(
    repositoryOverlapReason('SAFE_UNRELATED_DIRTY', { paths: ['notes.md'] }).headline,
    'Continued safely. Existing unrelated changes were left untouched: notes.md',
  );
  assert.equal(
    repositoryOverlapReason('CONCURRENT_CHANGE_UNATTRIBUTED').headline,
    'Another change appeared while this task was running. Orbit left it untouched and did not claim it.',
  );
});
