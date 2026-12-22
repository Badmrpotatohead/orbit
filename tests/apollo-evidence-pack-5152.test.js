import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git as sanitizedGit } from './helpers/git.mjs';
import {
  gatherConflictEvidencePack,
  gatherStashEvidencePack,
} from '../src/apollo-evidence-pack.js';

const roots = [];
test.after(() => roots.forEach(root => rmSync(root, { recursive: true, force: true })));

function git(root, ...args) {
  const hooks = join(root, '.test-hooks');
  mkdirSync(hooks, { recursive: true });
  return sanitizedGit(root, ['-c', `core.hooksPath=${hooks}`, ...args]);
}

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-apollo-evidence-'));
  roots.push(root);
  git(root, 'init');
  git(root, 'config', 'user.email', 'qa@orbit.local');
  git(root, 'config', 'user.name', 'Orbit QA');
  writeFileSync(join(root, 'tracked.txt'), 'before\n');
  git(root, 'add', '--', 'tracked.txt');
  git(root, 'commit', '-m', 'seed');
  return root;
}

test('stash evidence injects the server-gathered stash patch', () => {
  const root = makeRepo();
  writeFileSync(join(root, 'tracked.txt'), 'after\n');
  git(root, 'stash', 'push', '-m', 'Apollo evidence');

  const evidence = gatherStashEvidencePack(root);
  assert.equal(evidence.available, true);
  assert.match(evidence.stashDiff, /-before/);
  assert.match(evidence.stashDiff, /\+after/);
  assert.equal(evidence.status, 'Working tree clean.');
});

test('conflict evidence includes unmerged paths and remains bounded', () => {
  const huge = 'hunk\n'.repeat(30_000);
  const evidence = gatherConflictEvidencePack('C:\\fixture', ['src/conflict.js'], {
    runGit: (_command, args) => ({
      status: 0,
      stdout: args.includes('ls-files') ? '100644 a 1\tsrc/conflict.js\n' : huge,
      stderr: '',
    }),
  });
  assert.equal(evidence.available, true);
  assert.match(evidence.unmerged, /src\/conflict\.js/);
  assert.match(evidence.fileDiff, /Orbit truncated unmerged file diff/);
  assert.equal(evidence.truncated, true);
});
