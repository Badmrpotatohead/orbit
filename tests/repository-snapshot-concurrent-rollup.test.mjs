// Regression coverage for the attribution collapse of 2026-07-11.
//
// compareRepositorySnapshot() has always classified each changed path correctly
// and exposed the run's own files as `ownedPaths`. The regression was in the
// single-outcome roll-up, where CONCURRENT_CHANGE_UNATTRIBUTED took priority over
// every non-blocking outcome below it:
//
//   if (hardOverlap)            outcome = BLOCKED_OVERLAP;
//   else if (concurrent.length) outcome = CONCURRENT_CHANGE_UNATTRIBUTED;  // <-- poisons the run
//   else if (compatible.length) outcome = MERGED_COMPATIBLE_OVERLAP;
//
// The fixed roll-up inserts the evidence boundary before that outcome:
//
//   else if (ownedPaths.length === 0 && concurrent.length)
//
// An unrelated neighbour remains visible but can no longer stamp an owned run
// "unattributed". With no owned paths, the original fail-closed result remains.
//
// These tests require the roll-up to respect evidence-backed ownedPaths while
// retaining the fail-closed outcome when a run genuinely owns nothing.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git as sanitizedGit } from './helpers/git.mjs';
import {
  OVERLAP_OUTCOME,
  compareRepositorySnapshot,
  createRepositorySnapshot,
} from '../src/repository-snapshot.js';
import { resetGitExecutorForTests } from '../src/git-executor.js';
import { TERMINAL_STATES, statusForTerminalState } from '../src/terminal-reason.js';

const roots = [];

function cleanEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ORBIT_')) delete env[key];
  }
  return env;
}

function git(root, args) {
  return sanitizedGit(root, args, {}, cleanEnv());
}

function lines(prefix) {
  return `${Array.from({ length: 12 }, (_, i) => `${prefix}-${i + 1}`).join('\n')}\n`;
}

// Two independent files, as two parallel runs would touch.
function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-rollup-'));
  const snapshotsDir = mkdtempSync(join(tmpdir(), 'orbit-rollup-artifacts-'));
  roots.push(root, snapshotsDir);
  git(root, ['init']);
  git(root, ['config', 'user.email', 'orbit@example.test']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, 'owned.txt'), lines('owned'));
  writeFileSync(join(root, 'other.txt'), lines('other'));
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'initial']);
  return { root, snapshotsDir };
}

const snapshot = (repo) => createRepositorySnapshot({
  repositoryRoot: repo.root,
  snapshotsDir: repo.snapshotsDir,
  rootQueueRowId: 9999,
  authoritativePromptNumber: 9999,
});

// Run A edited owned.txt at line 2; this is its commit evidence.
const RUN_A_EVIDENCE = { 'owned.txt': { hunks: [{ newStart: 2, newLines: 1 }] } };

function editOwnedByRunA(root) {
  const p = join(root, 'owned.txt');
  writeFileSync(p, readFileSync(p, 'utf8').replace('owned-2', 'runA-2'));
}

function editOtherByRunB(root) {
  const p = join(root, 'other.txt');
  writeFileSync(p, readFileSync(p, 'utf8').replace('other-5', 'runB-5'));
}

test.after(async () => {
  await resetGitExecutorForTests();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test('CONTROL: run alone in the tree is correctly attributed', async () => {
  const repo = makeRepo();
  const base = await snapshot(repo);
  editOwnedByRunA(repo.root);

  const result = await compareRepositorySnapshot({
    snapshot: base,
    repositoryRoot: repo.root,
    runEvidence: RUN_A_EVIDENCE,
  });

  assert.deepEqual(result.ownedPaths, ['owned.txt']);
  assert.notEqual(result.outcome, OVERLAP_OUTCOME.CONCURRENT_CHANGE_UNATTRIBUTED,
    'with no concurrent run, the run must not be stamped unattributed');
  assert.equal(result.blocked, false);
});

test('one unrelated concurrent file does not void an otherwise clean attribution', async () => {
  const repo = makeRepo();
  const base = await snapshot(repo);

  editOwnedByRunA(repo.root);   // this run's work
  editOtherByRunB(repo.root);   // a DIFFERENT run's work, different file, no overlap

  const result = await compareRepositorySnapshot({
    snapshot: base,
    repositoryRoot: repo.root,
    runEvidence: RUN_A_EVIDENCE,
  });

  // The per-file classification is CORRECT — the run's own file is still identified.
  assert.ok(result.ownedPaths.includes('owned.txt'),
    'per-file ownership is computed correctly even under concurrency');
  assert.ok(result.unownedPaths.includes('other.txt'),
    'the other run\'s file is correctly identified as not ours');

  // The roll-up must preserve that correct answer.
  assert.equal(result.blocked, false, 'nothing actually conflicts — no hunk overlap');
  assert.equal(result.outcome, null,
    'an unrelated neighbour must not create a run-level overlap outcome for evidence-backed owned work');
});

test('SAFETY: concurrent change remains unattributed when the run owns nothing', async () => {
  const repo = makeRepo();
  const base = await snapshot(repo);
  editOtherByRunB(repo.root);

  const result = await compareRepositorySnapshot({
    snapshot: base,
    repositoryRoot: repo.root,
    runEvidence: {},
  });

  assert.deepEqual(result.ownedPaths, []);
  assert.deepEqual(result.unownedPaths, ['other.txt']);
  assert.equal(result.blocked, false);
  assert.equal(result.outcome, OVERLAP_OUTCOME.CONCURRENT_CHANGE_UNATTRIBUTED,
    'without run evidence there is genuinely nothing safe to attribute');
});

test('DOWNSTREAM: a genuinely unattributed outcome still renders as "partial"', () => {
  // The safety outcome must remain non-successful when there is no owned work.
  assert.equal(statusForTerminalState(TERMINAL_STATES.CONCURRENT_CHANGE_UNATTRIBUTED), 'partial');

  // For contrast: the outcomes the run WOULD have received without a concurrent
  // neighbour both report as completed.
  assert.equal(statusForTerminalState(TERMINAL_STATES.SAFE_UNRELATED_DIRTY), 'completed');
  assert.equal(statusForTerminalState(TERMINAL_STATES.MERGED_COMPATIBLE_OVERLAP), 'completed');
});

test('owned attribution survives regardless of how many paths the run legitimately owns', async () => {
  const repo = makeRepo();
  writeFileSync(join(repo.root, 'owned-b.txt'), lines('ownedb'));
  git(repo.root, ['add', '.']);
  git(repo.root, ['commit', '-m', 'add second owned file']);

  const base = await snapshot(repo);

  editOwnedByRunA(repo.root);
  const b = join(repo.root, 'owned-b.txt');
  writeFileSync(b, readFileSync(b, 'utf8').replace('ownedb-3', 'runA-3'));
  editOtherByRunB(repo.root);   // single unrelated file again

  const result = await compareRepositorySnapshot({
    snapshot: base,
    repositoryRoot: repo.root,
    runEvidence: {
      ...RUN_A_EVIDENCE,
      'owned-b.txt': { hunks: [{ newStart: 3, newLines: 1 }] },
    },
  });

  assert.deepEqual(result.ownedPaths.sort(), ['owned-b.txt', 'owned.txt'],
    'the run owns two files outright');
  assert.equal(result.outcome, null,
    'two fully-owned files must retain a clean run-level outcome when one unrelated file moved');
});
