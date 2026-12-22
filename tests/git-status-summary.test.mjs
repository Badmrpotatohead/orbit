import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeGitStatus } from '../src/git-status-summary.js';

function makeRunGit(responses, calls) {
  return async (args, cwd) => {
    calls?.push({ args: [...args], cwd });
    const key = args.join(' ');
    const value = responses[key];
    if (!value) {
      return { code: 1, stdout: '', stderr: `unexpected command: ${key}` };
    }
    return typeof value === 'function' ? value(args, cwd) : value;
  };
}

test('summarizeGitStatus includes completion log and untracked files', async () => {
  const calls = [];
  const runGit = makeRunGit({
    'rev-parse --git-dir': { code: 0, stdout: '.git', stderr: '' },
    'symbolic-ref --quiet --short HEAD': { code: 0, stdout: 'main\n', stderr: '' },
    'status --porcelain=v1 -z --ignore-submodules=all': { code: 0, stdout: ' M COMPLETION_LOG.md\0?? notes.log\0', stderr: '' },
    'rev-parse --is-shallow-repository': { code: 0, stdout: 'false\n', stderr: '' },
  }, calls);

  const result = await summarizeGitStatus(runGit, '/repo', { includeAheadBehind: false });

  assert.equal(result.isRepo, true);
  assert.equal(result.dirty, true);
  assert.deepEqual(result.staged, []);
  assert.deepEqual(result.modified, [{ file: 'COMPLETION_LOG.md', status: 'M' }]);
  assert.deepEqual(result.untracked, [{ file: 'notes.log', status: '?' }]);
  assert.equal(result.branch, 'main');
  assert.equal(calls.some(call => call.args[0] === 'status' && call.args.includes('--ignore-submodules=all')), true);
});

test('summarizeGitStatus flags detached HEAD unless repository is shallow', async () => {
  const runGitDetached = makeRunGit({
    'rev-parse --git-dir': { code: 0, stdout: '.git', stderr: '' },
    'symbolic-ref --quiet --short HEAD': { code: 1, stdout: '', stderr: '' },
    'status --porcelain=v1 -z --ignore-submodules=all': { code: 0, stdout: '', stderr: '' },
    'rev-parse --is-shallow-repository': { code: 0, stdout: 'false\n', stderr: '' },
  });
  const detached = await summarizeGitStatus(runGitDetached, '/repo', { includeAheadBehind: false });
  assert.equal(detached.detachedHead, true);
  assert.equal(detached.dirty, true);
  assert.equal(detached.branch, 'HEAD');

  const runGitShallow = makeRunGit({
    'rev-parse --git-dir': { code: 0, stdout: '.git', stderr: '' },
    'symbolic-ref --quiet --short HEAD': { code: 1, stdout: '', stderr: '' },
    'status --porcelain=v1 -z --ignore-submodules=all': { code: 0, stdout: '', stderr: '' },
    'rev-parse --is-shallow-repository': { code: 0, stdout: 'true\n', stderr: '' },
  });
  const shallow = await summarizeGitStatus(runGitShallow, '/repo', { includeAheadBehind: false });
  assert.equal(shallow.detachedHead, false);
  assert.equal(shallow.dirty, false);
  assert.equal(shallow.branch, 'HEAD');
});

test('summarizeGitStatus flags merge conflicts and tracked deletions including log files', async () => {
  const runGit = makeRunGit({
    'rev-parse --git-dir': { code: 0, stdout: '.git', stderr: '' },
    'symbolic-ref --quiet --short HEAD': { code: 0, stdout: 'main\n', stderr: '' },
    'status --porcelain=v1 -z --ignore-submodules=all': {
      code: 0,
      stdout: 'UU src/conflict.js\0 D src/deleted.js\0 D COMPLETION_LOG.archive.md\0 D notes.log\0',
      stderr: '',
    },
    'rev-parse --is-shallow-repository': { code: 0, stdout: 'false\n', stderr: '' },
  });

  const result = await summarizeGitStatus(runGit, '/repo', { includeAheadBehind: false });

  assert.equal(result.dirty, true);
  assert.equal(result.conflictStatus, 'conflict');
  assert.deepEqual(result.staged, []);
  assert.deepEqual(result.modified, [
    { file: 'src/deleted.js', status: 'D' },
    { file: 'COMPLETION_LOG.archive.md', status: 'D' },
    { file: 'notes.log', status: 'D' }
  ]);
});

test('summarizeGitStatus captures modified AGENTS.md, COMPLETION_LOG.md, COMPLETION_LOG.archive.md, and untracked ORBIT.md', async () => {
  const runGit = makeRunGit({
    'rev-parse --git-dir': { code: 0, stdout: '.git', stderr: '' },
    'symbolic-ref --quiet --short HEAD': { code: 0, stdout: 'main\n', stderr: '' },
    'status --porcelain=v1 -z --ignore-submodules=all': {
      code: 0,
      stdout: ' M AGENTS.md\0 M COMPLETION_LOG.md\0 M COMPLETION_LOG.archive.md\0?? ORBIT.md\0',
      stderr: '',
    },
    'rev-parse --is-shallow-repository': { code: 0, stdout: 'false\n', stderr: '' },
  });

  const result = await summarizeGitStatus(runGit, '/repo', { includeAheadBehind: false });

  assert.equal(result.dirty, true);
  assert.equal(result.changedCount, 4);
  assert.equal(result.stagedCount, 0);
  assert.equal(result.modifiedCount, 3);
  assert.equal(result.untrackedCount, 1);
  assert.equal(result.conflictCount, 0);
  assert.deepEqual(result.modified, [
    { file: 'AGENTS.md', status: 'M' },
    { file: 'COMPLETION_LOG.md', status: 'M' },
    { file: 'COMPLETION_LOG.archive.md', status: 'M' }
  ]);
  assert.deepEqual(result.untracked, [
    { file: 'ORBIT.md', status: '?' }
  ]);
  assert.deepEqual(result.changedFiles, [
    { file: 'AGENTS.md', status: ' M' },
    { file: 'COMPLETION_LOG.md', status: ' M' },
    { file: 'COMPLETION_LOG.archive.md', status: ' M' },
    { file: 'ORBIT.md', status: '?' },
  ]);
});

test('summarizeGitStatus counts a partially staged file once in changedFiles', async () => {
  const runGit = makeRunGit({
    'rev-parse --git-dir': { code: 0, stdout: '.git', stderr: '' },
    'symbolic-ref --quiet --short HEAD': { code: 0, stdout: 'main\n', stderr: '' },
    'status --porcelain=v1 -z --ignore-submodules=all': {
      code: 0,
      stdout: 'MM src/partial.js\0?? ORBIT.md\0',
      stderr: '',
    },
    'rev-parse --is-shallow-repository': { code: 0, stdout: 'false\n', stderr: '' },
  });

  const result = await summarizeGitStatus(runGit, '/repo', { includeAheadBehind: false });

  assert.equal(result.changedCount, 2);
  assert.equal(result.stagedCount, 1);
  assert.equal(result.modifiedCount, 1);
  assert.deepEqual(result.changedFiles, [
    { file: 'src/partial.js', status: 'MM' },
    { file: 'ORBIT.md', status: '?' },
  ]);
});

test('summarizeGitStatus returns clean for non-git repos', async () => {
  const runGit = makeRunGit({
    'rev-parse --git-dir': { status: 1, stdout: '', stderr: 'not a repo' },
  });

  const result = await summarizeGitStatus(runGit, '/repo', { includeAheadBehind: false });

  assert.equal(result.isRepo, false);
});

test('summarizeGitStatus accepts spawnSync-style status fields', async () => {
  const runGit = makeRunGit({
    'rev-parse --git-dir': { status: 0, stdout: '.git', stderr: '' },
    'symbolic-ref --quiet --short HEAD': { status: 0, stdout: 'main\n', stderr: '' },
    'status --porcelain=v1 -z --ignore-submodules=all': { status: 0, stdout: '', stderr: '' },
    'rev-parse --is-shallow-repository': { status: 0, stdout: 'false\n', stderr: '' },
  });

  const result = await summarizeGitStatus(runGit, '/repo', { includeAheadBehind: false });

  assert.equal(result.isRepo, true);
  assert.equal(result.dirty, false);
  assert.equal(result.branch, 'main');
});

test('summarizeGitStatus never guesses origin/HEAD when no upstream is tracked', async () => {
  const calls = [];
  const runGit = makeRunGit({
    'rev-parse --git-dir': { code: 0, stdout: '.git', stderr: '' },
    'symbolic-ref --quiet --short HEAD': { code: 0, stdout: 'topic\n', stderr: '' },
    'status --porcelain=v1 -z --ignore-submodules=all': { code: 0, stdout: 'MM src/a.js\0', stderr: '' },
    'rev-parse --is-shallow-repository': { code: 0, stdout: 'false\n', stderr: '' },
    'rev-parse --abbrev-ref --symbolic-full-name @{u}': { code: 1, stdout: '', stderr: 'no upstream' },
  }, calls);

  const result = await summarizeGitStatus(runGit, '/repo');
  assert.equal(result.ahead, null);
  assert.equal(result.behind, null);
  assert.equal(result.hasUpstream, false);
  assert.equal(result.totalDirtyFiles, 1);
  assert.equal(calls.some(call => call.args.join(' ').includes('origin/HEAD')), false);
});
