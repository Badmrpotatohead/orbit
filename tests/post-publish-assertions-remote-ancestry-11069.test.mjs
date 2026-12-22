// q11069 (cadenze-api, 2026-08-28): the agent merged its work and pushed to
// origin/main (fetch -> merge --no-ff -> race-window re-fetch -> push). Git
// truth: the run commit IS an ancestor of origin/main. Orbit settled the row
// FAILED because runPostPublishAssertions graded reachability (and tree-state)
// against the LOCAL refs/heads/<branch> of the canonical checkout, which was
// stale -- policy defaultBranchScope:'local' never escalated to a remote
// check. q11063 (same night) proves the remote-checking machinery exists
// elsewhere (src/authoritative-publication-resolver.js) but a POSITIVE remote
// answer never reached post-publish-assertions.js's own local-only checks.
//
// This suite is RED at HEAD (before the remote-ancestry fallback in
// src/post-publish-assertions.js) and GREEN after it: a repository with a
// configured remote must never fail reachability/tree-state on local
// staleness alone when the candidate commit is a proven remote ancestor.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { defaultRunGit } from '../src/worktree-run-isolation.js';
import {
  applySettlementVerdictGates,
  runPostPublishAssertions,
} from '../src/post-publish-assertions.js';

const asyncRunGit = async (...args) => defaultRunGit(...args);

const SCRATCH_ROOT = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(SCRATCH_ROOT, { recursive: true });

function git(cwd, args, { allowFailure = false, env = {} } = {}) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
    encoding: 'utf8',
  });
  if (!allowFailure && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return { status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
}

function check(result, name) {
  return result.checks.find(item => item.name === name);
}

// Builds: a bare "origin" remote + a cloned local checkout whose local
// refs/heads/main can be made to lag origin/main independently, exactly like
// an operator's long-lived canonical checkout falling behind a push that
// landed through a different path (the agent's own fetch/merge/push).
function remoteFixture(name) {
  const remoteDir = mkdtempSync(join(SCRATCH_ROOT, `${name}-remote-`));
  git(remoteDir, ['init', '-q', '--bare', '-b', 'main']);

  const seedDir = mkdtempSync(join(SCRATCH_ROOT, `${name}-seed-`));
  git(seedDir, ['init', '-q', '-b', 'main']);
  git(seedDir, ['config', 'user.email', 'orbit-test@example.com']);
  git(seedDir, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(seedDir, 'app.txt'), 'base\n');
  git(seedDir, ['add', '--', 'app.txt']);
  git(seedDir, ['commit', '-q', '-m', 'base']);
  const baselineCommit = git(seedDir, ['rev-parse', 'HEAD']).stdout;
  git(seedDir, ['remote', 'add', 'origin', remoteDir]);
  git(seedDir, ['push', '-q', 'origin', 'main']);

  const localDir = mkdtempSync(join(SCRATCH_ROOT, `${name}-local-`));
  git(localDir, ['clone', '-q', remoteDir, localDir]);
  git(localDir, ['config', 'user.email', 'orbit-test@example.com']);
  git(localDir, ['config', 'user.name', 'Orbit Test']);

  // Simulate the run: branch off, commit, and land the work directly on the
  // remote from a THIRD checkout (modeling the agent's own fetch/merge/push
  // that the operator's long-lived `localDir` checkout never observed).
  const runDir = mkdtempSync(join(SCRATCH_ROOT, `${name}-run-`));
  git(runDir, ['clone', '-q', remoteDir, runDir]);
  git(runDir, ['config', 'user.email', 'orbit-test@example.com']);
  git(runDir, ['config', 'user.name', 'Orbit Test']);
  git(runDir, ['switch', '-q', '-c', 'run/q11069']);
  writeFileSync(join(runDir, 'app.txt'), 'delivered\n');
  git(runDir, ['add', '--', 'app.txt']);
  git(runDir, ['commit', '-q', '-m', '[Cadenze-API] Prompt #6 -- Integrate Prompt #5']);
  const runCommit = git(runDir, ['rev-parse', 'HEAD']).stdout;
  git(runDir, ['push', '-q', 'origin', 'run/q11069:main']);
  rmSync(runDir, { recursive: true, force: true });

  // `localDir`'s refs/heads/main is now stale: it still points at
  // baselineCommit while origin/main (and the bare remote) point at runCommit.
  assert.equal(git(localDir, ['rev-parse', 'refs/heads/main']).stdout, baselineCommit);

  const inspect = (overrides = {}) => runPostPublishAssertions({
    projectRoot: localDir,
    canonicalRef: 'refs/heads/main',
    runBranch: 'run/q11069',
    runCommits: [runCommit],
    attributionSource: 'inferred-new-row-bug',
    integratedCommit: runCommit,
    baselineCommit,
    expectsCommit: true,
    runGit: asyncRunGit,
    ...overrides,
  });

  return {
    remoteDir, seedDir, localDir, baselineCommit, runCommit, inspect,
    close() {
      rmSync(remoteDir, { recursive: true, force: true });
      rmSync(seedDir, { recursive: true, force: true });
      rmSync(localDir, { recursive: true, force: true });
    },
  };
}

test('q11069: a commit that is an ancestor of origin/main passes reachability and tree-state even though local main is stale', async () => {
  const f = remoteFixture('q11069-shipped');
  try {
    const result = await f.inspect({ verificationCommit: f.runCommit });
    assert.equal(result.passed, true, JSON.stringify(result.firstFailure, null, 2));
    assert.deepEqual(result.checks.map(item => [item.name, item.status]), [
      ['reachability', 'passed'],
      ['no-self-reversion', 'passed'],
      ['tree-state', 'passed'],
    ]);
    const reachability = check(result, 'reachability');
    assert.equal(reachability.reachableCommit, f.runCommit);
    assert.equal(reachability.localObservation.outcome, 'not-ancestor');
    assert.equal(reachability.remoteObservation.outcome, 'ancestor');
    assert.equal(reachability.remoteObservation.reason, 'remote-canonical-ancestry-confirmed');

    const tree = check(result, 'tree-state');
    assert.equal(tree.remoteObservation.outcome, 'ancestor');

    const gated = applySettlementVerdictGates({ verdict: 'shipped', postPublishAssertions: result });
    assert.equal(gated.verdict, 'shipped');
  } finally { f.close(); }
});

test('q11063 guard: a commit missing from BOTH local main and origin/main stays an honest failure with remote-canonical-ancestry-negative', async () => {
  const f = remoteFixture('q11063-honest-failed');
  try {
    // A commit that was never pushed anywhere: not on local main, not on
    // origin/main. This must remain a real, honest failure -- the fallback
    // must never manufacture a pass out of an unavailable remote answer.
    const orphanDir = mkdtempSync(join(SCRATCH_ROOT, 'q11063-orphan-'));
    git(orphanDir, ['clone', '-q', f.remoteDir, orphanDir]);
    git(orphanDir, ['config', 'user.email', 'orbit-test@example.com']);
    git(orphanDir, ['config', 'user.name', 'Orbit Test']);
    git(orphanDir, ['switch', '-q', '-c', 'run/q11063']);
    writeFileSync(join(orphanDir, 'other.txt'), 'never published\n');
    git(orphanDir, ['add', '--', 'other.txt']);
    git(orphanDir, ['commit', '-q', '-m', '[Cadenze-API] Prompt #5 -- never lands']);
    const orphanCommit = git(orphanDir, ['rev-parse', 'HEAD']).stdout;
    rmSync(orphanDir, { recursive: true, force: true });

    const result = await runPostPublishAssertions({
      projectRoot: f.localDir,
      canonicalRef: 'refs/heads/main',
      runBranch: 'run/q11063',
      runCommits: [orphanCommit],
      attributionSource: 'recorded',
      verificationCommit: orphanCommit,
      integratedCommit: null,
      baselineCommit: f.baselineCommit,
      expectsCommit: true,
      runGit: asyncRunGit,
    });
    assert.equal(result.passed, false);
    assert.equal(result.firstFailure.name, 'reachability');
    const reachability = check(result, 'reachability');
    assert.equal(reachability.localObservation.outcome, 'not-ancestor');
    assert.equal(reachability.remoteObservation.outcome, 'not-ancestor');
    assert.equal(reachability.remoteObservation.reason, 'remote-canonical-ancestry-negative');

    const gated = applySettlementVerdictGates({ verdict: 'shipped', postPublishAssertions: result });
    assert.equal(gated.verdict, 'partial');
    assert.equal(gated.terminalReason.state, 'NEEDS_RECOVERY');
  } finally { f.close(); }
});

test('remoteless guard: no remote configured leaves local-canonical-is-truth behavior unchanged', async () => {
  const repo = mkdtempSync(join(SCRATCH_ROOT, 'remoteless-'));
  try {
    git(repo, ['init', '-q', '-b', 'master']);
    git(repo, ['config', 'user.email', 'orbit-test@example.com']);
    git(repo, ['config', 'user.name', 'Orbit Test']);
    writeFileSync(join(repo, 'app.txt'), 'base\n');
    git(repo, ['add', '--', 'app.txt']);
    git(repo, ['commit', '-q', '-m', 'base']);
    const baselineCommit = git(repo, ['rev-parse', 'HEAD']).stdout;
    git(repo, ['switch', '-q', '-c', 'run/q_remoteless']);
    writeFileSync(join(repo, 'app.txt'), 'delivered\n');
    git(repo, ['add', '--', 'app.txt']);
    git(repo, ['commit', '-q', '-m', 'fixture']);
    const runCommit = git(repo, ['rev-parse', 'HEAD']).stdout;
    git(repo, ['switch', '-q', 'master']);

    assert.equal(git(repo, ['remote'], { allowFailure: true }).stdout, '');

    const result = await runPostPublishAssertions({
      projectRoot: repo,
      canonicalRef: 'refs/heads/master',
      runBranch: 'run/q_remoteless',
      runCommits: [runCommit],
      attributionSource: 'recorded',
      verificationCommit: runCommit,
      integratedCommit: null,
      baselineCommit,
      expectsCommit: true,
      runGit: asyncRunGit,
    });
    assert.equal(result.passed, false);
    assert.equal(result.firstFailure.name, 'reachability');
    const reachability = check(result, 'reachability');
    // Unchanged remoteless shape: no remoteObservation field carrying a
    // fabricated remote answer, and the failure detail names only the local ref.
    assert.equal(reachability.remoteObservation.outcome, 'not-applicable');
    assert.equal(reachability.remoteObservation.reason, 'no-remote-configured');
    assert.match(reachability.detail, /^run\/q_remoteless commit\(s\) are not reachable from local refs\/heads\/master\.$/);

    const gated = applySettlementVerdictGates({ verdict: 'shipped', postPublishAssertions: result });
    assert.equal(gated.verdict, 'partial');
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
