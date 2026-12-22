import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git as sanitizedGit } from './helpers/git.mjs';
import { gatherCommitQuarantineEvidence } from '../src/commit-quarantine-recovery.js';

const roots = [];
test.after(() => roots.forEach(root => rmSync(root, { recursive: true, force: true })));

function git(root, ...args) {
  const hooks = join(root, '.test-hooks');
  mkdirSync(hooks, { recursive: true });
  return sanitizedGit(root, ['-c', `core.hooksPath=${hooks}`, ...args]);
}

test('quarantine evidence is gathered server-side from the quarantined commit and bounded', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-quarantine-evidence-'));
  roots.push(root);
  git(root, 'init');
  git(root, 'config', 'user.email', 'qa@orbit.local');
  git(root, 'config', 'user.name', 'Orbit QA');
  writeFileSync(join(root, 'tracked.txt'), 'before\n');
  git(root, 'add', '--', 'tracked.txt');
  git(root, 'commit', '-m', 'seed');
  writeFileSync(join(root, 'tracked.txt'), 'after\n');
  writeFileSync(join(root, 'added.txt'), 'new\n');
  git(root, 'add', '--', 'tracked.txt', 'added.txt');
  git(root, 'commit', '-m', 'quarantined change');
  const commit = git(root, 'rev-parse', 'HEAD');

  const evidence = gatherCommitQuarantineEvidence(root, commit);
  assert.equal(evidence.available, true);
  assert.match(evidence.showStat, /quarantined change/);
  assert.match(evidence.nameStatus, /added\.txt/);
  assert.match(evidence.nameStatus, /tracked\.txt/);
  assert.equal(evidence.status, 'Working tree clean.');
  assert.match(evidence.diffCheck, /No whitespace errors/);
});

test('quarantine evidence reports truncation for oversized git output', () => {
  const huge = `${'line\n'.repeat(30000)}`;
  const evidence = gatherCommitQuarantineEvidence('C:\\fixture', 'abc123', {
    runGit: () => ({ status: 0, stdout: huge, stderr: '' }),
  });
  assert.equal(evidence.truncated, true);
  assert.match(evidence.showStat, /Orbit truncated git show --stat/);
});

test('quarantine evidence exposes the quarantined commit paths separately from working-tree status', () => {
  const evidence = gatherCommitQuarantineEvidence('C:\\fixture', 'abc123', {
    runGit: (_bin, args) => ({
      status: 0,
      stdout: args.includes('diff-tree')
        ? 'M\tsrc/server.js\nA\ttests/server.test.mjs\n'
        : '',
      stderr: '',
    }),
  });
  assert.deepEqual(evidence.commitPaths, ['src/server.js', 'tests/server.test.mjs']);
});
