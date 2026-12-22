// #6817 — slot protection evidence must be DERIVED, not read back from cleared
// DB columns (constitution §1.4: "record observations, derive conclusions").
//
// Measured 2026-08-29 on the live queue: nine dependency-pool slots sat in
// cleanup-pending across five projects. Every one was ownerless, because the
// FIRST quarantine calls quarantineSlot({ clearOwner: true }) and nulls
// owner_queue_row_id. gitProtectionEvidence resolves the run branch only from
// that column (or from ownership_json, which the same clear orphans), so after
// one quarantine no later inspection can ever name the run branch again — it
// returns early with "run branch unavailable for integration proof" and
// `unintegrated` collapses to "is the worktree dirty". The hold then reports
// "lease expired with unintegrated work on the run branch": an assertion about
// git that git was never asked.
//
// Verified the same night: all four run branches still checked out in those
// worktrees (run/q11050, run/q11221, run/q11226, run/q11237) were ALREADY
// integrated — one an ancestor of local master, two ancestors of the REMOTE
// canonical ref only, and one patch-equivalent upstream under a different sha
// (git cherry returns "-"). The worktree itself knew its branch the whole
// time; nothing asked it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { git, spawnGit } from './helpers/git.mjs';
import { inspectSlotOwnershipProtection } from '../src/slot-ownership-reconciler.js';

const AUTHOR = {
  GIT_AUTHOR_NAME: 'Orbit Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@orbit.test',
  GIT_COMMITTER_NAME: 'Orbit Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@orbit.test',
};

const noProcesses = async () => ({ processes: [], diagnostics: [] });

async function runGit(cwd, args) {
  const result = spawnGit(cwd, args, { extraEnv: AUTHOR, spawnOpts: { timeout: 60_000 } });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: String(result.stdout || '').trim(),
    stderr: String(result.stderr || '').trim(),
    error: result.error || null,
  };
}

const roots = [];
test.after(() => {
  for (const root of roots) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

/** Origin repo + local clone + a pool worktree checked out on a run branch. */
function fixture({ slug = 'fixture', queueRowId = 4242 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-slot-evidence-'));
  roots.push(root);
  const origin = join(root, 'origin.git');
  const projectRoot = join(root, slug);

  git(root, ['init', '--bare', '--initial-branch=master', origin], AUTHOR);
  git(root, ['clone', origin, projectRoot], AUTHOR);
  git(projectRoot, ['config', 'user.name', 'Orbit Fixture'], AUTHOR);
  git(projectRoot, ['config', 'user.email', 'fixture@orbit.test'], AUTHOR);
  writeFileSync(join(projectRoot, 'base.txt'), 'base\n');
  git(projectRoot, ['add', 'base.txt'], AUTHOR);
  git(projectRoot, ['commit', '-m', 'base'], AUTHOR);
  git(projectRoot, ['push', 'origin', 'master'], AUTHOR);

  const runBranch = `run/q${queueRowId}`;
  const worktreePath = join(projectRoot, '.worktrees', 'dependency-pool', 'slot-1');
  git(projectRoot, ['branch', runBranch], AUTHOR);
  git(projectRoot, ['worktree', 'add', worktreePath, runBranch], AUTHOR);
  return { root, origin, projectRoot, worktreePath, runBranch, queueRowId };
}

function runCommit(fx, { file = 'work.txt', body = 'agent work\n', message = 'agent work' } = {}) {
  writeFileSync(join(fx.worktreePath, file), body);
  git(fx.worktreePath, ['add', file], AUTHOR);
  git(fx.worktreePath, ['commit', '-m', message], AUTHOR);
  return git(fx.worktreePath, ['rev-parse', 'HEAD'], AUTHOR);
}

/** The slot AFTER quarantine cleared its owner: no queue row, no ownership. */
function ownerlessCandidate(fx) {
  return {
    slug: 'fixture',
    slot: { slot_id: 1, worktree_path: fx.worktreePath },
    lifecycle: null,
    ownership: null,
    queueRowId: null,
    worktreePath: fx.worktreePath,
  };
}

async function inspect(fx, candidate, canonicalRef = 'refs/heads/master') {
  return inspectSlotOwnershipProtection({
    candidate,
    projectRoot: fx.projectRoot,
    canonicalRef,
    detectWorktreeProcesses: noProcesses,
    runGit,
  });
}

test('an ownerless slot names its run branch from the worktree it is standing in', async () => {
  const fx = fixture({ queueRowId: 11050 });
  runCommit(fx);
  const evidence = await inspect(fx, ownerlessCandidate(fx));
  assert.equal(evidence.runBranch, 'run/q11050',
    'the worktree HEAD is an observation; a cleared owner column is not a reason to stop asking');
  assert.equal(evidence.runBranchSource, 'worktree-head');
  assert.ok(!evidence.diagnostics.includes('run branch unavailable for integration proof'),
    'the branch was available all along');
});

test('work already upstream under a different sha is integrated, not "unintegrated"', async () => {
  const fx = fixture({ queueRowId: 11051 });
  const tip = runCommit(fx, { message: 'landed twice' });
  // The same patch lands on canonical as a DIFFERENT commit — the q11050 shape:
  // merge-base --is-ancestor says no; git cherry says it is upstream.
  git(fx.projectRoot, ['cherry-pick', tip], AUTHOR);
  assert.notEqual(git(fx.projectRoot, ['rev-parse', 'master'], AUTHOR), tip);
  assert.equal(
    spawnGit(fx.projectRoot, ['merge-base', '--is-ancestor', tip, 'master'], { extraEnv: AUTHOR }).status,
    1,
    'fixture must reproduce the ancestry-says-no shape',
  );

  const evidence = await inspect(fx, ownerlessCandidate(fx));
  assert.equal(evidence.integrationStatus, 'patch-equivalent-upstream');
  assert.equal(evidence.unintegrated, false,
    'a one-line git cherry refutes the hold; a slot must not stay held on the stale assertion');
});

test('ancestry on the REMOTE canonical ref is integration truth (constitution 1.6)', async () => {
  const fx = fixture({ queueRowId: 11226 });
  const tip = runCommit(fx, { message: 'pushed but not merged locally' });
  git(fx.projectRoot, ['push', 'origin', `${fx.runBranch}:master`], AUTHOR);
  git(fx.projectRoot, ['fetch', 'origin'], AUTHOR);
  assert.equal(
    spawnGit(fx.projectRoot, ['merge-base', '--is-ancestor', tip, 'master'], { extraEnv: AUTHOR }).status,
    1,
    'local master must still be stale for this fixture to mean anything',
  );

  const evidence = await inspect(fx, ownerlessCandidate(fx));
  assert.equal(evidence.unintegrated, false, 'a stale local checkout must never fail verified work');
  assert.equal(evidence.integrationRef, 'refs/remotes/origin/master');
});

test('genuinely unintegrated work still holds the slot', async () => {
  const fx = fixture({ queueRowId: 11052 });
  runCommit(fx, { message: 'never landed anywhere' });
  const evidence = await inspect(fx, ownerlessCandidate(fx));
  assert.equal(evidence.integrationStatus, 'not-integrated');
  assert.equal(evidence.unintegrated, true);
  assert.deepEqual(evidence.holdReasons, ['unintegrated-run-branch']);
});

test('a dirty tree over integrated work is reported as dirty, not as unintegrated branch work', async () => {
  const fx = fixture({ queueRowId: 11221 });
  const tip = runCommit(fx, { message: 'landed' });
  git(fx.projectRoot, ['merge', '--ff-only', tip], AUTHOR);
  writeFileSync(join(fx.worktreePath, 'base.txt'), 'edited after the run\n');
  mkdirSync(join(fx.worktreePath, 'scratch'), { recursive: true });
  writeFileSync(join(fx.worktreePath, 'scratch', 'new.txt'), 'untracked\n');

  const evidence = await inspect(fx, ownerlessCandidate(fx));
  assert.equal(evidence.integrationStatus, 'integrated', 'the branch itself landed');
  assert.equal(evidence.dirty, true);
  assert.equal(evidence.dirtyPaths, 2, 'one tracked edit and one untracked file');
  assert.deepEqual(evidence.holdReasons, ['dirty-working-tree'],
    'the slot still holds — but for the reason that is actually true');
});
