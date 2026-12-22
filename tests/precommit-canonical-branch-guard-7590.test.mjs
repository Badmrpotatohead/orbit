import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkCanonicalBranchCommit,
  isCanonicalCheckout,
  getCurrentBranch,
  getCanonicalBranch,
} from '../scripts/precommit-canonical-branch-guard.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hookSource = path.join(repoRoot, '.githooks', 'pre-commit');
const guardSource = path.join(repoRoot, 'scripts', 'precommit-canonical-branch-guard.mjs');

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

function createRepositoryFixture() {
  const scratchRoot = path.join(repoRoot, '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const fixtureRoot = mkdtempSync(path.join(scratchRoot, 'precommit-canonical-7590-'));
  const canonicalRoot = path.join(fixtureRoot, 'canonical');
  const worktreeRoot = path.join(fixtureRoot, 'worktree-session');

  mkdirSync(canonicalRoot, { recursive: true });

  // Init canonical repo with master branch
  runGit(['init', '--initial-branch=master'], canonicalRoot);
  runGit(['config', 'user.email', 'precommit-test@example.invalid'], canonicalRoot);
  runGit(['config', 'user.name', 'Precommit Test'], canonicalRoot);

  // Install the pre-commit hook and scripts into canonicalRoot
  const hookDir = path.join(canonicalRoot, '.githooks');
  mkdirSync(hookDir, { recursive: true });
  copyFileSync(hookSource, path.join(hookDir, 'pre-commit'));

  const scriptsDir = path.join(canonicalRoot, 'scripts');
  mkdirSync(scriptsDir, { recursive: true });
  copyFileSync(guardSource, path.join(scriptsDir, 'precommit-canonical-branch-guard.mjs'));

  // Configure core.hooksPath in the repo
  runGit(['config', 'core.hooksPath', '.githooks'], canonicalRoot);

  // Initial commit using --no-verify so hook doesn't block initial commit
  writeFileSync(path.join(canonicalRoot, 'README.md'), '# Canonical Test Repo\n');
  runGit(['add', 'README.md'], canonicalRoot);
  runGit(['commit', '--no-verify', '-m', 'Initial commit'], canonicalRoot);

  // Create a session worktree on a feature branch
  runGit(['worktree', 'add', '-b', 'feature-work', worktreeRoot, 'master'], canonicalRoot);
  runGit(['config', 'user.email', 'precommit-test@example.invalid'], worktreeRoot);
  runGit(['config', 'user.name', 'Precommit Test'], worktreeRoot);

  return { fixtureRoot, canonicalRoot, worktreeRoot };
}

function tryCommit(cwd, filename = 'change.txt', content = 'new change\n', message = 'Test commit') {
  writeFileSync(path.join(cwd, filename), content);
  runGit(['add', filename], cwd);

  const env = { ...process.env };
  // Ensure hook is executed with standard git env
  const result = spawnSync('git', ['commit', '-m', message], {
    cwd,
    encoding: 'utf8',
    env,
    windowsHide: true,
  });

  return {
    status: result.status,
    stdout: (result.stdout || '').trim(),
    stderr: (result.stderr || '').trim(),
    output: `${result.stdout || ''}\n${result.stderr || ''}`.trim(),
  };
}

test('commit directly on master in canonical checkout is refused with worktree guidance', () => {
  const { fixtureRoot, canonicalRoot } = createRepositoryFixture();
  try {
    assert.equal(isCanonicalCheckout(canonicalRoot), true);
    assert.equal(getCurrentBranch(canonicalRoot), 'master');
    assert.equal(getCanonicalBranch(canonicalRoot), 'master');

    const check = checkCanonicalBranchCommit({ cwd: canonicalRoot });
    assert.equal(check.allowed, false);
    assert.match(check.message, /Direct commits on 'master' in the canonical checkout are refused/);
    assert.match(check.message, /orbit_start_worktree_session/);
    assert.match(check.message, /\.worktrees\/sessions\//);
    assert.match(check.message, /plain 'git worktree add' worktree can commit and push directly/);
    assert.doesNotMatch(check.message, /switch to a feature branch in this checkout/);

    // Test the actual git commit execution triggering pre-commit hook
    const commitRes = tryCommit(canonicalRoot, 'direct-master.txt', 'direct content');
    assert.notEqual(commitRes.status, 0, `Expected commit to fail, got status ${commitRes.status}`);
    assert.match(commitRes.output, /COMMIT BLOCKED/);
    assert.match(commitRes.output, /Direct commits on 'master' in the canonical checkout are refused/);
    assert.match(commitRes.output, /orbit_start_worktree_session/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('the same commit in a session worktree succeeds', () => {
  const { fixtureRoot, worktreeRoot } = createRepositoryFixture();
  try {
    assert.equal(isCanonicalCheckout(worktreeRoot), false);
    assert.equal(getCurrentBranch(worktreeRoot), 'feature-work');

    const check = checkCanonicalBranchCommit({ cwd: worktreeRoot });
    assert.equal(check.allowed, true);
    assert.equal(check.reason, 'not-canonical-checkout');

    // Test actual git commit in worktree
    const commitRes = tryCommit(worktreeRoot, 'worktree-change.txt', 'worktree content');
    assert.equal(commitRes.status, 0, `Expected commit to succeed, got error:\n${commitRes.output}`);
    const headSubject = runGit(['log', '-1', '--format=%s'], worktreeRoot);
    assert.equal(headSubject, 'Test commit');
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('a commit in the canonical checkout on a non-canonical branch succeeds', () => {
  const { fixtureRoot, canonicalRoot } = createRepositoryFixture();
  try {
    // Switch canonical checkout to a non-canonical branch
    runGit(['checkout', '-b', 'local-experiment'], canonicalRoot);

    assert.equal(isCanonicalCheckout(canonicalRoot), true);
    assert.equal(getCurrentBranch(canonicalRoot), 'local-experiment');
    assert.equal(getCanonicalBranch(canonicalRoot), 'master');

    const check = checkCanonicalBranchCommit({ cwd: canonicalRoot });
    assert.equal(check.allowed, true);
    assert.equal(check.reason, 'non-canonical-branch');

    const commitRes = tryCommit(canonicalRoot, 'experiment.txt', 'experiment content');
    assert.equal(commitRes.status, 0, `Expected commit to succeed, got error:\n${commitRes.output}`);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("Orbit integration fast-forward of canonical master is unaffected and succeeds", () => {
  const { fixtureRoot, canonicalRoot, worktreeRoot } = createRepositoryFixture();
  try {
    // Commit on the worktree branch
    const commitRes = tryCommit(worktreeRoot, 'feature.txt', 'feature code', 'Feature commit to integrate');
    assert.equal(commitRes.status, 0);

    const featureCommit = runGit(['rev-parse', 'HEAD'], worktreeRoot);

    // Fast-forward merge master in canonicalRoot (as Orbit integration does: merge --ff-only)
    // with or without hooks, fast-forward merge does not run pre-commit hook
    const ffResult = runGit(['merge', '--ff-only', featureCommit], canonicalRoot);
    const masterHead = runGit(['rev-parse', 'master'], canonicalRoot);

    assert.equal(masterHead, featureCommit);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
