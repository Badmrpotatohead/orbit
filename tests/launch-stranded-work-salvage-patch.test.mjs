// Regression: the launch stranded-work salvage patch could not be applied.
//
// captureStrandedWorkAsync read `git diff HEAD --binary` through the launch
// gitRun, i.e. defaultRunGitAsync with its log-grade defaults:
//   - stdout was clamped at MAX_RETAINED_GIT_OUTPUT_CHARS and ended with a
//     "[Orbit git stdout truncated: ...]" marker, so a large patch was cut
//     mid-hunk;
//   - stdout was trimmed, so even a small patch lost its final newline and
//     `git apply` rejected it as "corrupt patch";
//   - stdout was decoded as UTF-8, so a hunk in Latin-1 text no longer matched;
//   - `git diff HEAD` never lists files a run created but did not add.
// Either way the saved .patch could not recover the work it was written for.
// The capture now stages the working tree into a temporary index copy and has
// git write the patch file itself.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureLaunchStrandedWork } from '../src/launch-stranded-work.js';
import { MAX_RETAINED_GIT_OUTPUT_CHARS } from '../src/worktree-run-isolation.js';

const GIT_ENV = { ...process.env, ORBIT_TEST_DISABLE_GIT_HOOKS: '1' };

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: GIT_ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function write(root, path, content) {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), content);
}

function scratchDir(t, prefix) {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const dir = mkdtempSync(join(scratchRoot, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const lines = (count, label) => Array.from({ length: count }, (_, i) => `${label} line ${String(i).padStart(5, '0')} of the stranded fixture`);

// Every other line of src/big.txt changes but its last lines do not, so the
// patch ends on hunk context lines: the shape a lost final newline corrupts.
function strandedFixture(t, lineCount) {
  const root = scratchDir(t, 'stranded-work-salvage-patch-');
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'core.autocrlf', 'false']);
  const base = lines(lineCount, 'base');
  write(root, 'src/big.txt', `${base.join('\n')}\n`);
  write(root, 'assets/blob.bin', Buffer.from(Array.from({ length: 256 }, (_, i) => i)));
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'seed']);
  const seed = git(root, ['rev-parse', 'HEAD']).trim();

  const edited = base.map((line, i) => (i % 2 === 0 && i < lineCount - 4 ? line.replace('base', 'work') : line));
  write(root, 'src/big.txt', `${edited.join('\n')}\n`);
  write(root, 'assets/blob.bin', Buffer.from(Array.from({ length: 256 }, (_, i) => 255 - i)));
  return { root, seed };
}

// One terminal run without a commit, inside the lookback window: a salvage candidate.
function strandedRunDb() {
  const now = new Date().toISOString();
  const rows = [{
    id: 1, prompt_number: '9002', status: 'failed', started_at: now, completed_at: now,
    commit_verified_hash: null, reported_commit_hash: null,
  }];
  return { prepare: () => ({ all: () => rows }) };
}

function readSavedPatch(root) {
  const salvageDir = join(root, '.orbit', 'salvage');
  const patches = readdirSync(salvageDir).filter(name => name.endsWith('.patch'));
  assert.equal(patches.length, 1, `expected one salvage patch, found ${patches.join(', ')}`);
  const patchPath = join(salvageDir, patches[0]);
  return { patchPath, patch: readFileSync(patchPath, 'utf8') };
}

// A clean checkout of the seed commit, where the salvage patch must restore the work.
function cleanSeedCheckout(t, root, seed) {
  const clean = join(scratchDir(t, 'stranded-work-salvage-clean-'), 'repo');
  git(process.cwd(), ['clone', '--quiet', '--no-hardlinks', '-c', 'core.autocrlf=false', root, clean]);
  assert.equal(git(clean, ['rev-parse', 'HEAD']).trim(), seed);
  assert.equal(git(clean, ['status', '--porcelain']), '', 'the clone must be a clean seed checkout');
  return clean;
}

function assertAppliesAndRestores(t, { root, seed, patchPath, paths = ['src/big.txt', 'assets/blob.bin'] }) {
  const clean = cleanSeedCheckout(t, root, seed);
  const check = spawnSync('git', ['apply', '--check', patchPath], { cwd: clean, encoding: 'utf8', env: GIT_ENV });
  assert.equal(check.status, 0, `git apply --check rejected the salvage patch: ${check.stderr}`);

  execFileSync('git', ['apply', patchPath], { cwd: clean, env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const path of paths) {
    assert.ok(readFileSync(join(clean, path)).equals(readFileSync(join(root, path))), `${path} must be restored byte for byte`);
  }
}

test('a stranded diff larger than the 64K output clamp is saved whole and applies to the seed commit', async (t) => {
  const { root, seed } = strandedFixture(t, 3000);
  const result = await captureLaunchStrandedWork({ projectRoot: root, slug: 'fixture', db: strandedRunDb() });
  assert.ok(result.logs.some(line => line.includes('captured 2 uncommitted path(s)')), JSON.stringify(result.logs));

  const { patchPath, patch } = readSavedPatch(root);
  assert.ok(
    patch.length > MAX_RETAINED_GIT_OUTPUT_CHARS * 2,
    `fixture diff must exceed the clamp (${patch.length} <= ${MAX_RETAINED_GIT_OUTPUT_CHARS * 2})`,
  );
  assert.doesNotMatch(patch, /\[Orbit git stdout truncated/);
  assert.ok(patch.endsWith('\n'), 'the saved patch must keep its final newline');
  assert.match(patch, /^GIT binary patch$/m);
  assertAppliesAndRestores(t, { root, seed, patchPath });
});

test('a small stranded diff keeps its final newline and applies to the seed commit', async (t) => {
  const { root, seed } = strandedFixture(t, 40);
  await captureLaunchStrandedWork({ projectRoot: root, slug: 'fixture', db: strandedRunDb() });

  const { patchPath, patch } = readSavedPatch(root);
  assert.ok(patch.length < MAX_RETAINED_GIT_OUTPUT_CHARS, 'this case isolates the trim, not the clamp');
  assert.ok(patch.endsWith('\n'), 'the saved patch must keep its final newline');
  assertAppliesAndRestores(t, { root, seed, patchPath });
});

// A run's work is not only edits to tracked files: it creates files it never
// adds, and it edits text that is not UTF-8. `.orbit/` is deliberately not
// ignored here, so the capture's own salvage output is untracked beside the work.
function newWorkFixture(t) {
  const root = scratchDir(t, 'stranded-work-salvage-new-');
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'core.autocrlf', 'false']);
  write(root, '.gitignore', 'ignored.log\n');
  write(root, 'docs/latin1.txt', Buffer.from('café crème brûlée\nsecond line\nthird line\n', 'latin1'));
  write(root, '.orbit/tmp/tracked-note.md', 'tracked scratch\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'seed']);
  const seed = git(root, ['rev-parse', 'HEAD']).trim();

  write(root, 'docs/latin1.txt', Buffer.from('café crème brûlée\nsecond lìne\nthird line\n', 'latin1'));
  write(root, 'src/new-module.js', 'export const created = true;\n');                  // "??"
  write(root, 'assets/new.bin', Buffer.from([0, 1, 2, 250, 251, 252, 0, 13, 10]));    // "??" binary
  write(root, 'staged-new.txt', 'staged new file\n');
  git(root, ['add', '--', 'staged-new.txt']);                                         // "A "
  write(root, '.orbit/tmp/tracked-note.md', 'tracked scratch, edited\n');             // " M" under .orbit
  write(root, '.orbit/tmp/scratch.txt', 'orbit scratch\n');                           // "??" under .orbit
  write(root, 'ignored.log', 'noise\n');                                              // ignored
  return { root, seed };
}

test('new files and non-UTF-8 text are saved, and the real index is left alone', async (t) => {
  const { root, seed } = newWorkFixture(t);
  const indexBefore = git(root, ['ls-files', '-s']);
  const stagedBefore = git(root, ['diff', '--cached', '--name-status']);

  await captureLaunchStrandedWork({ projectRoot: root, slug: 'fixture', db: strandedRunDb() });
  assert.equal(git(root, ['ls-files', '-s']), indexBefore, 'the real index must not change');
  assert.equal(git(root, ['diff', '--cached', '--name-status']), stagedBefore, 'nothing may be staged');

  const { patchPath, patch } = readSavedPatch(root);
  for (const path of ['src/new-module.js', 'assets/new.bin', 'staged-new.txt']) {
    assert.ok(patch.includes(`diff --git a/${path} b/${path}\nnew file mode`), `${path} must be in the patch`);
  }
  assert.ok(patch.includes('diff --git a/.orbit/tmp/tracked-note.md b/.orbit/tmp/tracked-note.md'));
  for (const path of ['.orbit/tmp/scratch.txt', '.orbit/salvage', 'ignored.log']) {
    assert.equal(patch.includes(path), false, `${path} is not the run's work`);
  }
  const leftovers = readdirSync(join(root, '.orbit', 'salvage'))
    .filter(name => !name.endsWith('.patch') && !name.endsWith('.patch.json'));
  assert.deepEqual(leftovers, [], 'no temporary index may be left behind');
  assertAppliesAndRestores(t, {
    root,
    seed,
    patchPath,
    paths: ['docs/latin1.txt', 'src/new-module.js', 'assets/new.bin', 'staged-new.txt', '.orbit/tmp/tracked-note.md'],
  });
});
