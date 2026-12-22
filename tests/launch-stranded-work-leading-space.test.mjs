// Regression: launch stranded-work capture lost the first path character.
//
// `git status --porcelain` lists tracked changes first, so the first record is
// often ` M path`. captureLaunchStrandedWork read status through
// defaultRunGitAsync, which trims stdout by default; the trim stripped that
// record's leading space (its X column), and slicing the fixed `XY ` prefix
// then ate the path's first character, so the changedPaths handed to
// planStrandedWorkSalvage (and written to the salvage manifest) named
// "cripts/tts.mjs". A rename was also recorded as one "old -> new" string.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureLaunchStrandedWork } from '../src/launch-stranded-work.js';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ORBIT_TEST_DISABLE_GIT_HOOKS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function write(root, path, content) {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), content);
}

// scripts/tts.mjs sorts first among tracked changes, so the status leads with
// its unstaged ` M` record: the only record shape a trim damages.
function dirtyFixture(t) {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'stranded-work-leading-space-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'core.autocrlf', 'false']);
  for (const path of ['scripts/tts.mjs', 'staged.txt', 'z-old.txt']) write(root, path, 'base\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'seed']);

  write(root, 'scripts/tts.mjs', 'unstaged edit\n');                       // " M"
  write(root, 'staged.txt', 'staged edit\n');
  git(root, ['add', '--', 'staged.txt']);                                  // "M "
  git(root, ['mv', '--', 'z-old.txt', 'z new.txt']);                       // "R "
  write(root, 'notes/untracked.md', 'untracked\n');                        // "??"
  assert.ok(
    git(root, ['status', '--porcelain=v1']).startsWith(' M scripts/tts.mjs\n'),
    'fixture must lead with an unstaged " M" record',
  );
  return root;
}

// One terminal run without a commit, inside the lookback window: a salvage candidate.
function strandedRunDb() {
  const now = new Date().toISOString();
  const rows = [{
    id: 1, prompt_number: '9001', status: 'failed', started_at: now, completed_at: now,
    commit_verified_hash: null, reported_commit_hash: null,
  }];
  return { prepare: () => ({ all: () => rows }) };
}

function readManifest(root) {
  const salvageDir = join(root, '.orbit', 'salvage');
  const manifests = readdirSync(salvageDir).filter(name => name.endsWith('.patch.json'));
  assert.equal(manifests.length, 1, `expected one salvage manifest, found ${manifests.join(', ')}`);
  const manifest = JSON.parse(readFileSync(join(salvageDir, manifests[0]), 'utf8'));
  return { manifest, patch: readFileSync(join(salvageDir, manifest.patchFile), 'utf8') };
}

test('stranded-work capture keeps the full first path when status leads with " M path"', async (t) => {
  const root = dirtyFixture(t);
  const result = await captureLaunchStrandedWork({ projectRoot: root, slug: 'fixture', db: strandedRunDb() });
  assert.ok(result.logs.some(line => line.includes('captured 5 uncommitted path(s)')), JSON.stringify(result.logs));

  const { manifest, patch } = readManifest(root);
  // A rename is named by its destination and its source: the patch deletes the source.
  assert.deepEqual(manifest.changedPaths, [
    'scripts/tts.mjs',
    'staged.txt',
    'z new.txt',
    'z-old.txt',
    'notes/untracked.md',
  ]);
  assert.equal(manifest.changedPaths.some(path => path.startsWith('cripts/') || path.includes(' -> ')), false);
  assert.match(patch, /^diff --git a\/scripts\/tts\.mjs b\/scripts\/tts\.mjs$/m);
  assert.match(patch, /^rename from z-old\.txt$/m);
});

test('stranded-work capture lists every path of a status larger than the 64K output clamp', async (t) => {
  const root = dirtyFixture(t);
  // -z records past MAX_RETAINED_GIT_OUTPUT_CHARS: the clamp would cut one mid-path
  // and append its truncation marker as if it were more status.
  const bulk = Array.from({ length: 800 }, (_, i) => `bulk/${'x'.repeat(90)}-${String(i).padStart(3, '0')}.txt`);
  for (const path of bulk) write(root, path, 'untracked\n');

  await captureLaunchStrandedWork({ projectRoot: root, slug: 'fixture', db: strandedRunDb() });
  const { manifest } = readManifest(root);
  assert.equal(manifest.changedPaths.length, 5 + bulk.length);
  assert.equal(manifest.changedPaths[0], 'scripts/tts.mjs');
  assert.deepEqual(manifest.changedPaths.filter(path => path.startsWith('bulk/')).sort(), bulk);
  assert.equal(manifest.changedPaths.some(path => /truncated/.test(path)), false);
});
