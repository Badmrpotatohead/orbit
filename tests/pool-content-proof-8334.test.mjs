// #8334: the pool content proof refused two slots whose dirty content was all
// in canonical history. Slot 1 had a staged deletion (absent from both index
// and working tree): `git add` rejected the pathspec. Slot 2 had a modified
// tracked file under a .gitignore'd directory: `git add` exited 1 with "paths
// are ignored". Both must now prove "not unique" while unique bytes at those
// shapes still produce a recovery commit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { provePoolContentAsync, provePoolContentSync } from '../src/pool-content-proof.js';
import {
  inspectMaterialWorktreePaths, salvagePoolSlotBeforeReuse, salvagePoolSlotBeforeReuseAsync,
} from '../src/worktree-run-isolation.js';
import { seedGit, spawnGit } from './helpers/git.mjs';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });

const HANDOFF = 'context/handoffs/integration-content-8290.md';
const ASSET = 'assets/images/startup/orbit-armillary.webp';

const git = (cwd, args) => seedGit(cwd, args);

function gitResult(cwd, args, options = {}) {
  const shape = output => (options.trimOutput === false ? output : String(output).trim());
  const result = spawnGit(cwd, args, { extraEnv: options.env || {}, spawnOpts: { input: options.input } });
  return {
    ok: result.status === 0,
    status: result.status ?? 1,
    stdout: shape(result.stdout || ''),
    stderr: String(result.stderr || result.error?.message || ''),
  };
}
const runGitAsync = async (cwd, args, options = {}) => gitResult(cwd, args, options);

function fixture(t) {
  const root = mkdtempSync(join(scratchRoot, 'pool-content-proof-8334-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'core.autocrlf', 'false']);
  // Same shape as the live repo: the directory is ignored, one file in it is tracked.
  writeFileSync(join(root, '.gitignore'), 'context/handoffs\n');
  mkdirSync(join(root, 'context', 'handoffs'), { recursive: true });
  mkdirSync(join(root, 'assets', 'images', 'startup'), { recursive: true });
  writeFileSync(join(root, HANDOFF), 'handoff v1\n');
  writeFileSync(join(root, ASSET), Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 1, 2, 3]));
  writeFileSync(join(root, 'seed.txt'), 'seed\n');
  git(root, ['add', '--', '.gitignore', ASSET, 'seed.txt']);
  git(root, ['add', '--force', '--', HANDOFF]);
  git(root, ['commit', '-m', 'seed']);
  const baseline = git(root, ['rev-parse', 'HEAD']);
  // Later canonical history the slot's dirty bytes can already match.
  writeFileSync(join(root, HANDOFF), 'handoff v2\n');
  writeFileSync(join(root, 'seed.txt'), 'seed v2\n');
  git(root, ['add', '--', 'seed.txt']);
  git(root, ['add', '--force', '--', HANDOFF]);
  git(root, ['commit', '-m', 'canonical moves on']);
  const slotPath = join(root, '.worktrees', 'dependency-pool', 'slot-1');
  mkdirSync(join(root, '.worktrees', 'dependency-pool'), { recursive: true });
  git(root, ['worktree', 'add', '--detach', slotPath, baseline]);
  return { root, slotPath, baseline };
}

async function prove(f, driver, runGit = driver === 'sync' ? gitResult : runGitAsync) {
  const inventory = await inspectMaterialWorktreePaths(f.slotPath, runGitAsync, f.root, { raw: true });
  assert.equal(inventory.ok, true, JSON.stringify(inventory));
  assert.ok(inventory.paths.length > 0, 'fixture must leave the slot dirty');
  const options = { worktreePath: f.slotPath, canonicalRef: 'master', paths: inventory.paths,
    tip: f.baseline, message: 'test salvage', runGit };
  return { paths: inventory.paths,
    proof: driver === 'sync' ? provePoolContentSync(options) : await provePoolContentAsync(options) };
}

const salvage = (f, driver) => (driver === 'sync'
  ? salvagePoolSlotBeforeReuse({ db: null, slotId: 1, projectRoot: f.root, worktreePath: f.slotPath, runGit: gitResult, log: () => {} })
  : salvagePoolSlotBeforeReuseAsync({ db: null, slotId: 1, projectRoot: f.root, worktreePath: f.slotPath, runGit: runGitAsync, log: () => {} }));

for (const driver of ['sync', 'async']) {
  test(`${driver}: staged deletion absent from index and working tree is not unique`, async t => {
    const f = fixture(t);
    git(f.slotPath, ['rm', '--quiet', '--', ASSET]);
    assert.match(git(f.slotPath, ['status', '--porcelain']), /^D {2}assets\/images\/startup\/orbit-armillary\.webp$/m);
    const { paths, proof } = await prove(f, driver);
    assert.deepEqual(paths, [ASSET]);
    assert.equal(proof.unique, false);
    assert.equal(await salvage(f, driver), null, 'reset must be permitted');
  });

  test(`${driver}: modified tracked file under an ignored directory, bytes in history, is not unique`, async t => {
    const f = fixture(t);
    writeFileSync(join(f.slotPath, HANDOFF), 'handoff v2\n');
    const { paths, proof } = await prove(f, driver);
    assert.deepEqual(paths, [HANDOFF]);
    assert.equal(proof.unique, false);
    assert.equal(await salvage(f, driver), null, 'reset must be permitted');
  });

  test(`${driver}: both live shapes in one slot are not unique`, async t => {
    const f = fixture(t);
    git(f.slotPath, ['rm', '--quiet', '--', ASSET]);
    writeFileSync(join(f.slotPath, HANDOFF), 'handoff v2\n');
    writeFileSync(join(f.slotPath, 'seed.txt'), 'seed v2\n');
    const { proof } = await prove(f, driver);
    assert.equal(proof.unique, false);
    assert.equal(await salvage(f, driver), null);
  });

  test(`${driver}: unique bytes in a tracked file under an ignored directory are committed`, async t => {
    const f = fixture(t);
    writeFileSync(join(f.slotPath, HANDOFF), 'handoff written only in the slot\n');
    const { proof } = await prove(f, driver);
    assert.equal(proof.unique, true);
    assert.match(proof.commit, /^[0-9a-f]{40}$/);
    assert.equal(git(f.root, ['show', `${proof.commit}:${HANDOFF}`]), 'handoff written only in the slot');
  });

  test(`${driver}: rename source deleted in both places with unique destination bytes is committed`, async t => {
    const f = fixture(t);
    git(f.slotPath, ['mv', '--', 'seed.txt', 'renamed.txt']);
    writeFileSync(join(f.slotPath, 'renamed.txt'), 'renamed and rewritten in the slot\n');
    const { paths, proof } = await prove(f, driver);
    assert.ok(paths.includes('seed.txt') && paths.includes('renamed.txt'), JSON.stringify(paths));
    assert.equal(proof.unique, true);
    assert.equal(git(f.root, ['show', `${proof.commit}:renamed.txt`]), 'renamed and rewritten in the slot');
    assert.equal(git(f.root, ['show', `${proof.commit}^:renamed.txt`]), 'seed', 'index snapshot keeps staged bytes');
    assert.equal(git(f.root, ['ls-tree', '--name-only', proof.commit, '--', 'seed.txt']), '', 'deletion is recorded');
  });

  test(`${driver}: unique staged bytes whose working file is gone stay in the index snapshot`, async t => {
    const f = fixture(t);
    writeFileSync(join(f.slotPath, 'staged-only.txt'), 'staged only, then removed from disk\n');
    git(f.slotPath, ['add', '--', 'staged-only.txt']);
    // Move it out of the slot rather than deleting: the working copy loses it.
    renameSync(join(f.slotPath, 'staged-only.txt'), join(f.root, 'moved-out.txt'));
    const { proof } = await prove(f, driver);
    assert.equal(proof.unique, true);
    assert.equal(git(f.root, ['show', `${proof.commit}^:staged-only.txt`]), 'staged only, then removed from disk');
    assert.equal(git(f.root, ['ls-tree', '--name-only', proof.commit, '--', 'staged-only.txt']), '',
      'the working-copy tree records the deletion');
  });

  test(`${driver}: CRLF conversion warnings on stderr with exit 0 do not fail the proof`, async t => {
    const f = fixture(t);
    git(f.slotPath, ['config', 'core.autocrlf', 'input']);
    writeFileSync(join(f.slotPath, 'seed.txt'), 'seed v2\r\n');
    const addStderr = [];
    const capture = runGit => (cwd, args, options) => {
      const record = result => { if (args[0] === 'add') addStderr.push(result); return result; };
      const out = runGit(cwd, args, options);
      return out instanceof Promise ? out.then(record) : record(out);
    };
    const { proof } = await prove(f, driver, capture(driver === 'sync' ? gitResult : runGitAsync));
    assert.equal(addStderr.length, 1);
    assert.equal(addStderr[0].ok, true);
    assert.match(addStderr[0].stderr, /CRLF will be replaced by LF/);
    assert.equal(proof.unique, false, 'normalized bytes match canonical history');
  });
}
