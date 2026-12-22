// #6817 — a launch failure must not report a conclusion about a disk Orbit
// never read (constitution §1.4).
//
// q11218 (orbit #6802) failed at process registration. Orbit's card read,
// verbatim: "Launch failed — Orbit started the selected agent but did not
// detect an accepted first turn. No work ran, and it is safe to retry."
//
// The worktree at that moment held 894 insertions across 14 modified source
// files plus six new files the agent had created — a 509-line soak script, a
// new src/completed-session-retention.js, and three test files. Exactly the
// deliverable the prompt asked for. A second slot held a byte-identical copy.
// The work was salvaged by hand to .orbit-salvage-20260829/ before anything
// was released.
//
// "I did not observe a first turn" is what Orbit knew. "No work ran" was a
// guess about a filesystem it never looked at, and slot reuse runs
// `git clean -ffd`, which preserves only tracked work.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { git, spawnGit } from './helpers/git.mjs';
import { launchNotAcceptedUserMessage, resolveQueueFinalizationEvidence } from '../src/queue-finalization.js';
import { observeRunWorktreeContents } from '../src/worktree-run-isolation.js';

const AUTHOR = {
  GIT_AUTHOR_NAME: 'Orbit Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@orbit.test',
  GIT_COMMITTER_NAME: 'Orbit Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@orbit.test',
};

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

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-launch-honesty-'));
  roots.push(root);
  git(root, ['init', '--initial-branch=master', '.'], AUTHOR);
  git(root, ['config', 'user.name', 'Orbit Fixture'], AUTHOR);
  git(root, ['config', 'user.email', 'fixture@orbit.test'], AUTHOR);
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git(root, ['add', 'base.txt'], AUTHOR);
  git(root, ['commit', '-m', 'base'], AUTHOR);
  return root;
}

test('an unobserved launch failure never claims the worktree is empty', () => {
  const message = launchNotAcceptedUserMessage('claude');
  assert.ok(!/No work ran/i.test(message),
    'Orbit did not read the disk, so it may not report what is on it');
  assert.match(message, /did not detect an accepted first turn/,
    'what Orbit actually observed still has to be said');
  assert.match(message, /worktree/i,
    'the operator must be told the worktree has not been checked before retrying');
});

test('an observed launch failure states what is in the worktree', () => {
  const message = launchNotAcceptedUserMessage('codex', {
    worktreePath: 'C:/p/.worktrees/dependency-pool/slot-1',
    dirtyPaths: 20,
    tracked: 14,
    untracked: 6,
  });
  assert.match(message, /20/, 'the count the operator needs is the count of paths at risk');
  assert.match(message, /6 untracked/,
    'untracked files are the ones slot reuse destroys; say how many there are');
  assert.ok(!/safe to retry/i.test(message),
    'a worktree holding uncommitted work is not a safe retry without a look first');
});

test('an observed-clean launch failure is allowed to say so', () => {
  const message = launchNotAcceptedUserMessage('claude', {
    worktreePath: 'C:/p/.worktrees/dependency-pool/slot-2',
    dirtyPaths: 0,
    tracked: 0,
    untracked: 0,
  });
  assert.match(message, /no uncommitted work/i);
  assert.match(message, /safe to retry/i, 'a checked-empty worktree IS safe to retry');
});

test('observeRunWorktreeContents counts tracked and untracked work separately', async () => {
  const root = repo();
  writeFileSync(join(root, 'base.txt'), 'edited by the agent\n');
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'soak.mjs'), 'export const soak = true;\n');
  writeFileSync(join(root, 'new-module.js'), 'export const added = true;\n');

  const observed = await observeRunWorktreeContents({ worktreePath: root, runGit });
  assert.equal(observed.exists, true);
  assert.equal(observed.tracked, 1);
  assert.equal(observed.untracked, 2);
  assert.equal(observed.dirtyPaths, 3);
});

test('a worktree that is gone is reported as unobservable, not as empty', async () => {
  const observed = await observeRunWorktreeContents({
    worktreePath: join(tmpdir(), 'orbit-worktree-that-never-existed-6817'),
    runGit,
  });
  assert.equal(observed.exists, false);
  assert.equal(observed.dirtyPaths, null, 'absent is not zero');
});

test('a recorded worktree observation reaches the launch-failure card', () => {
  const normalized = resolveQueueFinalizationEvidence({
    row: {
      id: 11218,
      status: 'launch_failed',
      prompt_number: '6802',
      launch_state: 'no_first_turn',
      metadata: JSON.stringify({
        runWorktreeObservation: {
          worktreePath: 'C:/Sivants Projects/Orbit/.worktrees/dependency-pool/slot-1',
          exists: true,
          readable: true,
          dirtyPaths: 20,
          tracked: 14,
          untracked: 6,
        },
      }),
    },
    rawEvidence: { noFirstTurn: true },
    evidenceSource: 'launch',
  });
  assert.equal(normalized.finalState, 'LAUNCH_NOT_ACCEPTED');
  assert.ok(!/No work ran/i.test(normalized.note), 'the q11218 sentence must not come back');
  assert.match(normalized.note, /20 uncommitted paths/);
  assert.match(normalized.note, /6 untracked/);
});
