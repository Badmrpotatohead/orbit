// #7620 — a run whose process dies keeps its commits, and Orbit records how it died.
//
// 2026-09-17, q12278 (pool slot-1, killed 40 minutes in): the slot was reused
// minutes later. The reset that reuse performs runs
// `checkout --detach --force`, `reset --hard` and `git clean -ffd`, and the only
// park in front of it staged TRACKED paths — its inventory dropped every `??`
// entry and its overlay was `git add -u` — so untracked agent files were deleted
// with no ref naming them, and a tip the worktree HEAD did not point at was never
// parked at all. The ref that DID exist for q12278
// (refs/salvage/slot-1-q12278-20260917T210711847Z) holds the three generated rule
// files and nothing else.
//
// These tests pin the two halves of the fix:
//   1. the destructive reset parks commits and uncommitted work FIRST, under
//      refs/salvage/, and records the ref on the queue row;
//   2. an ordinary completed run creates no salvage ref at all.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  resetPoolSlotSourceAsync,
  salvagePoolSlotBeforeReuseAsync,
} from '../src/worktree-run-isolation.js';
import { POOL_OWNER_MARKER } from '../src/pool-owner-file-contract.js';
import { seedGit, spawnGit } from './helpers/git.mjs';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(cwd, args) {
  return seedGit(cwd, args);
}

function gitResult(cwd, args, options = {}) {
  // Production's runGit trims by default and returns raw bytes when a caller
  // asks for `trimOutput: false` (the `-z` porcelain readers do). Honouring the
  // flag matters: trimming a `-z` status stream eats the leading status column
  // of the first entry and turns " M seed.txt" into a nonexistent path.
  const shape = output => (options.trimOutput === false ? output : String(output).trim());
  const result = spawnGit(cwd, args, { extraEnv: options.env || {}, spawnOpts: { input: options.input } });
  return {
    ok: result.status === 0,
    status: result.status ?? 1,
    stdout: shape(result.stdout || ''),
    stderr: String(result.stderr || result.error?.message || ''),
  };
}

const runGit = async (cwd, args, options = {}) => gitResult(cwd, args, options);

function salvageRefs(root) {
  const out = git(root, ['for-each-ref', '--format=%(refname)', 'refs/salvage/']);
  return out ? out.split('\n').map(line => line.trim()).filter(Boolean) : [];
}

function fixtureDb(queueRowId, metadata = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, status TEXT, metadata TEXT)');
  db.prepare('INSERT INTO prompts (id, status, metadata) VALUES (?, ?, ?)')
    .run(queueRowId, 'failed', JSON.stringify(metadata));
  return db;
}

function fixture() {
  const root = mkdtempSync(join(scratchRoot, 'pool-slot-park-7620-'));
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  // Deterministic bytes on every platform: the assertions compare file content.
  git(root, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, 'seed.txt'), 'seed\n');
  git(root, ['add', '--', 'seed.txt']);
  git(root, ['commit', '-m', 'seed']);
  return root;
}

function slotFor(root, slotId, runBranch) {
  const baseline = git(root, ['rev-parse', 'HEAD']);
  const slotPath = join(root, '.worktrees', 'dependency-pool', `slot-${slotId}`);
  mkdirSync(join(root, '.worktrees', 'dependency-pool'), { recursive: true });
  git(root, ['worktree', 'add', '-b', runBranch, slotPath, baseline]);
  writeFileSync(join(slotPath, POOL_OWNER_MARKER), `${JSON.stringify({
    schemaVersion: 1,
    queueRowId: Number(String(runBranch).replace(/\D+/g, '')),
    runToken: `token-${slotId}`,
    slotId,
    ownerPid: 999999,
  }, null, 2)}\n`);
  return { baseline, slotPath, runBranch };
}

test('a killed run keeps its commits and its untracked work in one refs/salvage ref', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { baseline, slotPath, runBranch } = slotFor(root, 1, 'run/q12278');
  const db = fixtureDb(12278);
  t.after(() => db.close());

  // The run commits one file, modifies a tracked file, and creates an untracked
  // file — the state a process that dies mid-work leaves behind.
  writeFileSync(join(slotPath, 'committed.txt'), 'committed by the run\n');
  git(slotPath, ['add', '--', 'committed.txt']);
  git(slotPath, ['commit', '-m', '[Orbit] Prompt #7614 — work that must survive']);
  const runCommit = git(slotPath, ['rev-parse', 'HEAD']);
  writeFileSync(join(slotPath, 'seed.txt'), 'edited by the run\n');
  mkdirSync(join(slotPath, 'src'), { recursive: true });
  writeFileSync(join(slotPath, 'src', 'untracked-new-file.ts'), 'created after the commit\n');
  mkdirSync(join(slotPath, '.codewhale', 'state'), { recursive: true });
  writeFileSync(join(slotPath, '.codewhale', 'state', 'subagents.v1.lock'), '');
  // Orbit's own generated rule file is dirty by construction and must not, by
  // itself, be treated as agent work.
  writeFileSync(join(slotPath, 'AGENTS.md'), 'generated\n');

  assert.equal(salvageRefs(root).length, 0, 'the fixture starts with no salvage refs');

  const park = await resetPoolSlotSourceAsync({
    projectRoot: root,
    worktreePath: slotPath,
    baselineCommit: baseline,
    runGit,
    db,
    slotId: 1,
    queueRowId: 12278,
    log: () => {},
  });

  assert.equal(park !== null, true, 'the reset parked before it discarded anything');
  assert.match(park.ref, /^refs\/salvage\/slot-1-q12278-/);
  assert.deepEqual(salvageRefs(root), [park.ref]);

  // The commits are in the ref...
  assert.equal(
    git(root, ['show', `${park.ref}:committed.txt`]),
    'committed by the run',
    'the run\'s commit is reachable from the salvage ref',
  );
  assert.equal(gitResult(root, ['merge-base', '--is-ancestor', runCommit, park.ref]).status, 0);
  // ...and so is the uncommitted work, tracked AND untracked.
  assert.equal(git(root, ['show', `${park.ref}:seed.txt`]), 'edited by the run');
  assert.equal(git(root, ['show', `${park.ref}:src/untracked-new-file.ts`]), 'created after the commit');

  // The row names the ref so the card can offer it.
  const metadata = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = 12278').get().metadata);
  assert.equal(metadata.worktreePoolSalvage.ref, park.ref);
  assert.equal(metadata.worktreePoolSalvage.slotId, 1);
  assert.equal(metadata.worktreePoolSalvage.containsRunCommits, true);
  assert.equal(metadata.worktreePoolSalvage.changedFiles.includes('src/untracked-new-file.ts'), true);
  assert.equal(metadata.worktreePoolSalvage.changedFiles.some(path => path.startsWith('.codewhale/')), false);
  // Orbit's generated scaffolding is not counted as agent work.
  assert.equal(metadata.worktreePoolSalvage.changedFiles.includes('AGENTS.md'), false);

  // The reset still did its job.
  assert.equal(git(slotPath, ['status', '--porcelain']), '');
  assert.equal(git(slotPath, ['rev-parse', 'HEAD']), baseline);
  assert.equal(existsSync(join(slotPath, 'src', 'untracked-new-file.ts')), false);
  assert.equal(existsSync(join(slotPath, '.codewhale', 'state', 'subagents.v1.lock')), false);
  assert.equal(readFileSync(join(slotPath, 'seed.txt'), 'utf8'), 'seed\n');
  assert.equal(git(root, ['rev-parse', '--verify', `${runBranch}^{commit}`]), runCommit, 'the run branch keeps its commits');
});

test('a clean but unintegrated tip is parked even with nothing dirty', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { slotPath } = slotFor(root, 2, 'run/q12300');
  const db = fixtureDb(12300);
  t.after(() => db.close());

  writeFileSync(join(slotPath, 'only-commit.txt'), 'committed work\n');
  git(slotPath, ['add', '--', 'only-commit.txt']);
  git(slotPath, ['commit', '-m', '[Orbit] Prompt #7614 — committed everything']);
  const runCommit = git(slotPath, ['rev-parse', 'HEAD']);

  const park = await salvagePoolSlotBeforeReuseAsync({
    db, slotId: 2, queueRowId: 12300, projectRoot: root, worktreePath: slotPath, runGit, log: () => {},
  });

  assert.equal(park !== null, true, 'an unintegrated tip with a clean tree is still parked');
  assert.equal(park.containsRunCommits, true);
  assert.equal(gitResult(root, ['merge-base', '--is-ancestor', runCommit, park.ref]).status, 0);
  assert.equal(git(root, ['show', `${park.ref}:only-commit.txt`]), 'committed work');
});

test('an ordinary completed run produces no salvage ref', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { baseline, slotPath, runBranch } = slotFor(root, 3, 'run/q12301');
  const db = fixtureDb(12301);
  t.after(() => db.close());

  writeFileSync(join(slotPath, 'shipped.txt'), 'landed\n');
  git(slotPath, ['add', '--', 'shipped.txt']);
  git(slotPath, ['commit', '-m', '[Orbit] Prompt #7614 — landed work']);
  // Integration: the run branch is merged, so its tip is contained in master.
  git(root, ['merge', '--no-ff', '-m', 'merge run', runBranch]);
  assert.equal(gitResult(root, ['merge-base', '--is-ancestor', git(slotPath, ['rev-parse', 'HEAD']), 'master']).status, 0);
  // The slot is dirty only with Orbit's own regenerated scaffolding.
  writeFileSync(join(slotPath, 'AGENTS.md'), 'regenerated rules\n');
  writeFileSync(join(slotPath, 'untracked-scaffold.md'), 'not scaffolding\n');
  rmSync(join(slotPath, 'untracked-scaffold.md'));
  writeFileSync(join(slotPath, 'CLAUDE.md'), 'regenerated rules\n');

  const park = await resetPoolSlotSourceAsync({
    projectRoot: root,
    worktreePath: slotPath,
    baselineCommit: baseline,
    runGit,
    db,
    slotId: 3,
    queueRowId: 12301,
    log: () => {},
  });

  assert.equal(park, null, 'nothing to park: no ref, no row record');
  assert.deepEqual(salvageRefs(root), [], 'an ordinary run leaves no salvage clutter');
  const metadata = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = 12301').get().metadata);
  assert.equal(metadata.worktreePoolSalvage, undefined);
});

test('work that landed under a different sha is not parked', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { slotPath, runBranch } = slotFor(root, 5, 'run/q12303');
  const db = fixtureDb(12303);
  t.after(() => db.close());

  writeFileSync(join(slotPath, 'cherry.txt'), 'landed by cherry-pick\n');
  git(slotPath, ['add', '--', 'cherry.txt']);
  git(slotPath, ['commit', '-m', '[Orbit] Prompt #7614 — cherry-picked work']);
  // Master must move first: cherry-picking a commit whose parent is HEAD
  // reproduces the same object and therefore the same sha.
  writeFileSync(join(root, 'unrelated.txt'), 'master moved on\n');
  git(root, ['add', '--', 'unrelated.txt']);
  git(root, ['commit', '-m', 'unrelated master work']);
  // Integration by cherry-pick: the patch is on master under a DIFFERENT sha, so
  // ancestry alone would call this run unintegrated forever.
  git(root, ['cherry-pick', git(slotPath, ['rev-parse', 'HEAD'])]);
  assert.notEqual(
    gitResult(root, ['merge-base', '--is-ancestor', git(slotPath, ['rev-parse', 'HEAD']), 'master']).status,
    0,
    'the fixture really is a different sha',
  );

  const park = await salvagePoolSlotBeforeReuseAsync({
    db, slotId: 5, queueRowId: 12303, projectRoot: root, worktreePath: slotPath, runGit, log: () => {},
  });
  assert.equal(park, null, 'patch-equivalent upstream work is not salvage clutter');
  assert.deepEqual(salvageRefs(root), []);
  assert.equal(git(root, ['rev-parse', '--verify', `refs/heads/${runBranch}`]).length, 40);
});

test('parking failure refuses the destructive reset', async (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { slotPath } = slotFor(root, 4, 'run/q12302');
  const db = fixtureDb(12302);
  t.after(() => db.close());

  writeFileSync(join(slotPath, 'precious.txt'), 'agent work\n');

  await assert.rejects(
    resetPoolSlotSourceAsync({
      projectRoot: root,
      worktreePath: slotPath,
      baselineCommit: git(root, ['rev-parse', 'HEAD']),
      runGit: async (cwd, args, options) => {
        if (args[0] === 'write-tree') return { ok: false, status: 1, stdout: '', stderr: 'simulated park failure' };
        return gitResult(cwd, args, options);
      },
      db,
      slotId: 4,
      queueRowId: 12302,
      log: () => {},
    }),
    /refusing the destructive reset/,
  );

  assert.equal(existsSync(join(slotPath, 'precious.txt')), true, 'the unrecoverable bytes are retained');
  // The owner marker is scaffolding and stays in place; the agent file is the
  // one that must still be there.
  assert.equal(git(slotPath, ['status', '--porcelain', '--untracked-files=all']).includes('?? precious.txt'), true);
});
