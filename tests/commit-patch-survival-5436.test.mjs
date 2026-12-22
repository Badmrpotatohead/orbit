import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { git as sanitizedGit } from './helpers/git.mjs';

import { inspectCanonicalCommitEvidence } from '../src/commit-evidence-inspector.js';

const roots = [];
process.on('exit', () => {
  for (const root of roots) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function git(root, ...args) {
  return sanitizedGit(root, args, { GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' });
}

function makeRepo(promptNumber) {
  const root = join(tmpdir(), `orbit-patch-survival-${randomUUID()}`);
  roots.push(root);
  mkdirSync(root, { recursive: true });
  git(root, 'init', '-b', 'master');
  git(root, 'config', 'user.email', 'orbit-test@example.com');
  git(root, 'config', 'user.name', 'Orbit Test');
  const file = join(root, 'owned.txt');
  writeFileSync(file, 'header\nowned=old\ntail\n', 'utf8');
  git(root, 'add', 'owned.txt');
  git(root, 'commit', '-m', 'baseline');
  const baseline = git(root, 'rev-parse', 'HEAD');
  writeFileSync(file, 'header\nowned=new\ntail\n', 'utf8');
  git(root, 'add', 'owned.txt');
  git(root, 'commit', '-m', `[Orbit] Prompt #${promptNumber} — owned patch`);
  const commit = git(root, 'rev-parse', 'HEAD');
  const committedAt = git(root, 'show', '-s', '--format=%cI', commit);
  return { root, file, baseline, commit, committedAt, promptNumber };
}

async function inspect(fixture) {
  const identity = {
    project: 'orbit-test',
    queueRowId: 1,
    promptNumber: fixture.promptNumber,
    canonicalRef: 'refs/heads/master',
    baselineCommit: fixture.baseline,
    sourceNode: 'test-node',
    startedAt: new Date(Date.parse(fixture.committedAt) - 60_000).toISOString(),
    completedAt: new Date(Date.parse(fixture.committedAt) + 60_000).toISOString(),
  };
  return inspectCanonicalCommitEvidence({
    projectRoot: fixture.root,
    commitHash: fixture.commit,
    canonicalRef: identity.canonicalRef,
    queueRowId: 1,
    identity,
    ownershipRecord: {
      queue_row_id: 1,
      commit_hash: fixture.commit,
      is_task_commit: 1,
      evidence_json: JSON.stringify({ sourceNode: 'test-node' }),
    },
    localNode: 'test-node',
  });
}

test('owned patch remains present', async () => {
  const result = await inspect(makeRepo('8201'));
  assert.equal(result.patchState, 'present');
  assert.equal(result.attribution.ownedPatchMatches, true);
});

test('owned patch is completely reverted', async () => {
  const fixture = makeRepo('8202');
  git(fixture.root, 'revert', '--no-edit', fixture.commit);
  const result = await inspect(fixture);
  assert.equal(result.patchState, 'reverted');
  assert.equal(result.attribution.ownedPatchMatches, false);
});

test('owned patch is reverted and an unrelated later edit touches the same file', async () => {
  const fixture = makeRepo('8203');
  git(fixture.root, 'revert', '--no-edit', fixture.commit);
  writeFileSync(fixture.file, `${readFileSync(fixture.file, 'utf8')}later=unrelated\n`, 'utf8');
  git(fixture.root, 'add', 'owned.txt');
  git(fixture.root, 'commit', '-m', 'later unrelated edit');
  const result = await inspect(fixture);
  assert.equal(result.patchState, 'reverted');
});

test('commit exists only on a side branch', async () => {
  const fixture = makeRepo('8204');
  git(fixture.root, 'branch', 'side', fixture.commit);
  git(fixture.root, 'reset', '--hard', fixture.baseline);
  const result = await inspect(fixture);
  assert.equal(result.commitExists, true);
  assert.equal(result.reachableFromCanonicalRef, false);
});

test('later non-overlapping edits preserve the owned patch', async () => {
  const fixture = makeRepo('8205');
  writeFileSync(fixture.file, `${readFileSync(fixture.file, 'utf8')}later=preserved\n`, 'utf8');
  git(fixture.root, 'add', 'owned.txt');
  git(fixture.root, 'commit', '-m', 'later non-overlapping edit');
  const result = await inspect(fixture);
  assert.equal(result.patchState, 'present');
});

test('ambiguous overlapping edits remain unproven', async () => {
  const fixture = makeRepo('8206');
  writeFileSync(fixture.file, 'header\nowned=newer\ntail\n', 'utf8');
  git(fixture.root, 'add', 'owned.txt');
  git(fixture.root, 'commit', '-m', 'later overlapping edit');
  const result = await inspect(fixture);
  assert.equal(result.patchState, 'ambiguous');
  assert.equal(result.attribution.ownedPatchMatches, false);
});
