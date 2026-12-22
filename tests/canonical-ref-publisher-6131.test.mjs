import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { publishCanonicalCommit } from '../src/canonical-ref-publisher.js';
import { runPostPublishAssertions } from '../src/post-publish-assertions.js';
import { defaultRunGit } from '../src/worktree-run-isolation.js';
import { publicationFailureEvidence } from '../src/worktree-run-integration.js';

const asyncRunGit = async (...args) => defaultRunGit(...args);

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(root, args) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function fixture(t, prefix) {
  const root = mkdtempSync(join(scratchRoot, prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-q', '-b', 'master']);
  git(root, ['config', 'user.email', 'test@orbit.local']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git(root, ['add', '--', 'base.txt']);
  git(root, ['commit', '-qm', 'base']);
  return root;
}

function candidate(root, { branch, parent = 'refs/heads/master', files }) {
  const worktree = join(root, '.orbit', 'tmp', branch.replaceAll('/', '-'));
  mkdirSync(join(root, '.orbit', 'tmp'), { recursive: true });
  git(root, ['worktree', 'add', '-q', '--detach', worktree, parent]);
  try {
    for (const [path, content] of Object.entries(files)) {
      const target = join(worktree, path);
      mkdirSync(resolve(target, '..'), { recursive: true });
      writeFileSync(target, content);
    }
    git(worktree, ['add', '-A', '--']);
    git(worktree, ['commit', '-qm', `[Orbit] ${branch}`]);
    const commit = git(worktree, ['rev-parse', 'HEAD']);
    git(root, ['update-ref', `refs/heads/${branch}`, commit]);
    return commit;
  } finally {
    git(root, ['worktree', 'remove', '--force', worktree]);
  }
}

test('ref-only publication reproduces the unstaged prior-snapshot overlay and guarded publication removes it', (t) => {
  const root = fixture(t, 'canonical-writer-repro-');
  const base = git(root, ['rev-parse', 'HEAD']);
  const next = candidate(root, { branch: 'run/q1', files: { 'base.txt': 'new\n', 'added.txt': 'added\n' } });

  // This was the writer: the branch ref advances while the checked-out index
  // and files remain at the old snapshot. The mixed refresh performed by index
  // cleanup converts that reverse delta to the observed unstaged M/D shape.
  git(root, ['update-ref', 'refs/heads/master', next, base]);
  git(root, ['reset', '--mixed', 'HEAD']);
  const reproducedStatus = defaultRunGit(root, ['status', '--porcelain=v1', '-z'], { trimOutput: false });
  assert.deepEqual(String(reproducedStatus.stdout).split('\0').filter(Boolean).sort(), [' D added.txt', ' M base.txt']);
  assert.equal(git(root, ['diff', '--quiet', base, '--', 'base.txt']) || '', '');
  assert.equal(readFileSync(join(root, 'base.txt'), 'utf8'), 'base\n');

  git(root, ['reset', '--hard', '-q', base]);
  const result = publishCanonicalCommit({
    projectRoot: root,
    canonicalRef: 'refs/heads/master',
    newCommit: next,
    expectedOldCommit: base,
    caller: 'test:fixed-writer',
    runGit: defaultRunGit,
  });
  assert.equal(result.ok, true, result.stderr);
  assert.equal(result.publicationMode, 'checked-out-fast-forward');
  assert.equal(git(root, ['status', '--porcelain']), '');
  assert.equal(readFileSync(join(root, 'base.txt'), 'utf8').replaceAll('\r\n', '\n'), 'new\n');
  assert.equal(readFileSync(join(root, 'added.txt'), 'utf8').replaceAll('\r\n', '\n'), 'added\n');
});

test('dirty canonical checkout publishes an unrelated committed run and records the dirt', (t) => {
  const root = fixture(t, 'canonical-writer-dirty-');
  const base = git(root, ['rev-parse', 'master']);
  const next = candidate(root, { branch: 'run/q31', parent: base, files: { 'run.txt': 'committed run\n' } });
  writeFileSync(join(root, 'operator-notes.txt'), 'preserve me\n');

  const result = publishCanonicalCommit({
    projectRoot: root,
    canonicalRef: 'master',
    newCommit: next,
    expectedOldCommit: base,
    caller: 'test:dirty-canonical:q31',
    runGit: defaultRunGit,
  });

  assert.equal(result.ok, true, result.stderr);
  assert.equal(git(root, ['rev-parse', 'master']), next);
  assert.equal(readFileSync(join(root, 'operator-notes.txt'), 'utf8'), 'preserve me\n');
  assert.equal(result.operatorMessage.kind, 'canonical-publish-dirty-worktree');
  assert.match(result.operatorMessage.evidenceSummary, /preserved 1 pre-existing working-tree entry/);
  assert.deepEqual(result.beforeStatus, result.afterStatus);
});

test('publication removes only an identical untracked copy of an incoming added file', (t) => {
  const root = fixture(t, 'canonical-writer-identical-untracked-');
  const base = git(root, ['rev-parse', 'master']);
  const next = candidate(root, { branch: 'run/q-identical', files: { 'ORBIT.md': 'managed rules\n' } });
  writeFileSync(join(root, 'ORBIT.md'), 'managed rules\n');

  const result = publishCanonicalCommit({
    projectRoot: root, canonicalRef: 'master', newCommit: next, expectedOldCommit: base,
    caller: 'test:identical-untracked', runGit: defaultRunGit,
  });

  assert.equal(result.ok, true, result.stderr);
  assert.deepEqual(result.reconciledUntrackedPaths, ['ORBIT.md']);
  assert.equal(readFileSync(join(root, 'ORBIT.md'), 'utf8').replaceAll('\r\n', '\n'), 'managed rules\n');
  assert.equal(git(root, ['status', '--porcelain']), '');
});

test('publication refuses a differing untracked file and names the blocking path', (t) => {
  const root = fixture(t, 'canonical-writer-differing-untracked-');
  const base = git(root, ['rev-parse', 'master']);
  const next = candidate(root, { branch: 'run/q-differing', files: { 'ORBIT.md': 'incoming rules\n' } });
  writeFileSync(join(root, 'ORBIT.md'), 'operator rules\n');

  const result = publishCanonicalCommit({
    projectRoot: root, canonicalRef: 'master', newCommit: next, expectedOldCommit: base,
    caller: 'test:differing-untracked', runGit: defaultRunGit,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'CANONICAL_UNTRACKED_PATH_CONFLICT');
  assert.deepEqual(result.blockingPaths, ['ORBIT.md']);
  assert.deepEqual(publicationFailureEvidence(result).blockingPaths, ['ORBIT.md']);
  assert.match(result.stderr, /ORBIT\.md/);
  assert.equal(readFileSync(join(root, 'ORBIT.md'), 'utf8'), 'operator rules\n');
  assert.equal(git(root, ['rev-parse', 'master']), base);
});

test('sequential prompt publication leaves canonical clean and immutable assertions pass', async (t) => {
  const root = fixture(t, 'canonical-writer-batch-');
  const baselineOne = git(root, ['rev-parse', 'master']);
  const runOne = candidate(root, { branch: 'run/q11', parent: baselineOne, files: { 'one.txt': 'one\n' } });
  const first = publishCanonicalCommit({
    projectRoot: root, canonicalRef: 'master', newCommit: runOne, expectedOldCommit: baselineOne,
    caller: 'test:batch:q11', runGit: defaultRunGit,
  });
  assert.equal(first.ok, true, first.stderr);
  assert.equal(git(root, ['status', '--porcelain']), '');

  const baselineTwo = git(root, ['rev-parse', 'master']);
  const runTwo = candidate(root, { branch: 'run/q12', parent: baselineTwo, files: { 'two.txt': 'two\n' } });
  const second = publishCanonicalCommit({
    projectRoot: root, canonicalRef: 'master', newCommit: runTwo, expectedOldCommit: baselineTwo,
    caller: 'test:batch:q12', runGit: defaultRunGit,
  });
  assert.equal(second.ok, true, second.stderr);
  assert.equal(git(root, ['status', '--porcelain']), '');

  for (const item of [
    { branch: 'run/q11', commit: runOne, baseline: baselineOne, path: 'one.txt' },
    { branch: 'run/q12', commit: runTwo, baseline: baselineTwo, path: 'two.txt' },
  ]) {
    const assertions = await runPostPublishAssertions({
      projectRoot: root,
      canonicalRef: 'refs/heads/master',
      runBranch: item.branch,
      runCommits: [item.commit],
      attributionSource: 'recorded',
      integratedCommit: item.commit,
      integrationMethod: 'fast_forward',
      runWrittenPaths: [item.path],
      baselineCommit: item.baseline,
      runGit: asyncRunGit,
    });
    assert.equal(assertions.passed, true, assertions.firstFailure?.detail);
    assert.equal(assertions.checks.find(check => check.name === 'reachability').passed, true);
    assert.equal(assertions.checks.find(check => check.name === 'no-self-reversion').passed, true);
  }
});

test('whole-tree restore guard fails loudly and names the lifecycle caller', (t) => {
  const root = fixture(t, 'canonical-writer-guard-');
  const base = git(root, ['rev-parse', 'master']);
  const next = candidate(root, { branch: 'run/q21', parent: base, files: { 'base.txt': 'changed\n', 'new.txt': 'new\n' } });
  let injected = false;
  const staleWriter = (cwd, args, options = {}) => {
    if (!injected && cwd === root && args.includes('merge') && args.includes('--ff-only')) {
      injected = true;
      const update = defaultRunGit(root, ['update-ref', 'refs/heads/master', next, base], options);
      if (!update.ok) return update;
      defaultRunGit(root, ['reset', '--mixed', 'HEAD'], options);
      return { ok: true, status: 0, stdout: 'synthetic stale writer', stderr: '' };
    }
    return defaultRunGit(cwd, args, options);
  };

  const result = publishCanonicalCommit({
    projectRoot: root,
    canonicalRef: 'master',
    newCommit: next,
    expectedOldCommit: base,
    caller: 'synthetic-finalization-writer',
    runGit: staleWriter,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CANONICAL_OVERLAY_GUARD');
  assert.match(result.stderr, /synthetic-finalization-writer/);
  assert.match(result.stderr, /uncommitted overlay/);
  const guardedStatus = defaultRunGit(root, ['status', '--porcelain=v1', '-z'], { trimOutput: false });
  assert.deepEqual(String(guardedStatus.stdout).split('\0').filter(Boolean).sort(), [' D new.txt', ' M base.txt']);
});

test('run lifecycle modules cannot bypass the canonical publication boundary', () => {
  const lifecycleFiles = [
    'src/worktree-run-integration.js',
    'src/chain-integration.js',
    'src/run-branch-reconciler.js',
    'src/commit-held-retry.js',
  ];
  for (const path of lifecycleFiles) {
    const source = readFileSync(resolve(path), 'utf8');
    assert.doesNotMatch(source, /\[['"]update-ref['"]\s*,\s*(?:canonicalRef|report\.canonicalBranch)/, `${path} must publish through canonical-ref-publisher`);
    assert.match(source, /publishCanonicalCommit/, `${path} must retain the guarded publication boundary`);
  }
});
