import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  // RULING (prompt-number authority): fixture commits model q6112 history, but
  // the host hook correctly enforces the active q6568 owner. Keep disposable
  // fixture history isolated from that host policy so patch-twin detection is
  // what this suite exercises.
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

function fixture(name) {
  const repo = mkdtempSync(join(SCRATCH_ROOT, name));
  git(repo, ['init', '-q', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.com']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'app.txt'), 'base\n');
  writeFileSync(join(repo, 'other.txt'), 'base\n');
  git(repo, ['add', '--', 'app.txt', 'other.txt']);
  git(repo, ['commit', '-q', '-m', 'base']);
  const baselineCommit = git(repo, ['rev-parse', 'HEAD']).stdout;
  git(repo, ['switch', '-q', '-c', 'run/q6112']);
  writeFileSync(join(repo, 'app.txt'), 'delivered\n');
  git(repo, ['add', '--', 'app.txt']);
  git(repo, ['commit', '-q', '-m', '[Orbit] Prompt #6112 -- fixture']);
  const runCommit = git(repo, ['rev-parse', 'HEAD']).stdout;
  git(repo, ['switch', '-q', 'master']);
  const inspect = (overrides = {}) => runPostPublishAssertions({
    projectRoot: repo,
    canonicalRef: 'refs/heads/master',
    runBranch: 'run/q6112',
    runCommits: [runCommit],
    integratedCommit: runCommit,
    baselineCommit,
    expectsCommit: true,
    runGit: asyncRunGit,
    ...overrides,
  });
  return {
    repo,
    baselineCommit,
    runCommit,
    publish() { git(repo, ['merge', '-q', '--ff-only', 'run/q6112']); },
    publishWithoutCheckoutRefresh() {
      git(repo, ['update-ref', 'refs/heads/master', runCommit, baselineCommit]);
    },
    inspect,
    close() { rmSync(repo, { recursive: true, force: true }); },
  };
}

function check(result, name) {
  return result.checks.find(item => item.name === name);
}

test('commits only on a run branch are held and the reachability failure names the branch', async () => {
  const f = fixture('post-publish-unreachable-');
  try {
    const result = await f.inspect();
    assert.equal(result.passed, false);
    assert.equal(result.firstFailure.name, 'reachability');
    assert.match(result.firstFailure.detail, /run\/q6112/);
    assert.equal(result.branch.canonicalRef, 'refs/heads/master');

    const gated = applySettlementVerdictGates({ verdict: 'shipped', postPublishAssertions: result });
    assert.equal(gated.verdict, 'partial');
    assert.equal(gated.terminalReason.state, 'NEEDS_RECOVERY');
    assert.match(gated.terminalReason.headline, /run\/q6112 failed reachability/);
  } finally { f.close(); }
});

test('rewritten integration verifies the re-anchored delivery commit while preserving run-tree comparison', async () => {
  const f = fixture('post-publish-rewritten-integration-');
  try {
    git(f.repo, ['switch', '-q', 'master']);
    writeFileSync(join(f.repo, 'other.txt'), 'upstream\n');
    git(f.repo, ['add', '--', 'other.txt']);
    git(f.repo, ['commit', '-q', '-m', 'upstream change']);
    git(f.repo, ['cherry-pick', f.runCommit]);
    const integratedCommit = git(f.repo, ['rev-parse', 'HEAD']).stdout;
    assert.notEqual(integratedCommit, f.runCommit);

    // RULING (8/22, q10880/q10881): this pin used to require the re-anchor to
    // have landed before delivery could be asserted. Live evidence retired that
    // contract -- the re-anchor is a separate write that can land after the
    // assertion runs, and the stalled-sweep settlement path never performs it,
    // so two fully-integrated, pushed cherry-picks were downgraded to false
    // NEEDS_RECOVERY partials. A recorded integrated commit that is a PROVEN
    // stable-patch twin of the run result is now accepted as the delivery
    // identity; it is still verified against the canonical ref in git, which is
    // what the hostile case below pins.
    const stale = await f.inspect({
      attributionSource: 'recorded',
      verificationCommit: f.runCommit,
      integratedCommit,
      integrationMethod: 'cherry_pick',
    });
    assert.equal(stale.passed, true, stale.firstFailure?.detail);
    assert.equal(check(stale, 'reachability').deliveryIdentity, 'integrated-patch-twin');
    assert.equal(check(stale, 'reachability').reachableCommit, integratedCommit);
    assert.equal(stale.runCommits.at(-1), f.runCommit, 'run provenance must not be rewritten');
    assert.equal(applySettlementVerdictGates({ verdict: 'shipped', postPublishAssertions: stale }).verdict, 'shipped');

    const reanchored = await f.inspect({
      attributionSource: 'recorded',
      verificationCommit: integratedCommit,
      integratedCommit,
      integrationMethod: 'cherry_pick',
    });
    assert.equal(reanchored.passed, true, reanchored.firstFailure?.detail);
    assert.equal(check(reanchored, 'reachability').reachableCommit, integratedCommit);
    assert.equal(check(reanchored, 'no-self-reversion').passed, true);
    assert.equal(check(reanchored, 'no-self-reversion').expectedRunCommit, f.runCommit);
    assert.equal(reanchored.runCommits.at(-1), f.runCommit, 'run provenance must not be rewritten');
    assert.equal(applySettlementVerdictGates({ verdict: 'shipped', postPublishAssertions: reanchored }).verdict, 'shipped');
  } finally { f.close(); }
});

test('a local rewritten patch twin passes even when its newer parent changes a blob', async () => {
  const f = fixture('post-publish-local-patch-twin-');
  try {
    writeFileSync(join(f.repo, 'other.txt'), 'canonical context\n');
    git(f.repo, ['add', '--', 'other.txt']);
    git(f.repo, ['commit', '-q', '-m', 'newer canonical parent']);
    git(f.repo, ['cherry-pick', f.runCommit]);
    const integratedCommit = git(f.repo, ['rev-parse', 'HEAD']).stdout;

    // RULING (8/22, q10880/q10881): the old live-SHA fixture guarded the
    // retired re-anchor race and rotted when its historical objects expired.
    // This local fixture cannot rot: it proves a real patch twin, canonical
    // reachability, and a deliberately different inherited blob every run.
    const runBlob = git(f.repo, ['rev-parse', `${f.runCommit}:other.txt`]).stdout;
    const integratedBlob = git(f.repo, ['rev-parse', `${integratedCommit}:other.txt`]).stdout;
    assert.notEqual(runBlob, integratedBlob, 'the rewritten integration must retain the newer-parent blob mismatch');
    assert.equal(git(f.repo, ['merge-base', '--is-ancestor', integratedCommit, 'master']).status, 0,
      'the integration commit must be independently reachable on canonical');

    const result = await runPostPublishAssertions({
      projectRoot: f.repo,
      canonicalRef: 'refs/heads/master',
      runBranch: 'run/q6112',
      runCommits: [f.runCommit],
      attributionSource: 'recorded',
      verificationCommit: integratedCommit,
      integratedCommit,
      integrationMethod: 'cherry_pick',
      baselineCommit: `${f.runCommit}^`,
      expectsCommit: true,
      runGit: asyncRunGit,
    });
    const assertion = check(result, 'no-self-reversion');
    assert.equal(result.passed, true, result.firstFailure?.detail);
    assert.equal(assertion.stablePatchTwin, true, 'the local integration must prove stable patch identity');
    assert.equal(assertion.expectedRunPatchId, assertion.integratedPatchId);
    assert.equal(applySettlementVerdictGates({ verdict: 'shipped', postPublishAssertions: result }).verdict, 'shipped');
  } finally { f.close(); }
});

test('immutable assertions remain sound if an external ref-only write leaves a stale checkout', async () => {
  const f = fixture('post-publish-stale-canonical-');
  try {
    f.publishWithoutCheckoutRefresh();
    assert.equal(readFileSync(join(f.repo, 'app.txt'), 'utf8').replace(/\r\n/g, '\n'), 'base\n');
    assert.match(git(f.repo, ['status', '--short']).stdout, /app\.txt/);

    const indexPath = join(f.repo, git(f.repo, ['rev-parse', '--git-path', 'index']).stdout);
    const indexBefore = readFileSync(indexPath);
    const calls = [];
    const tracedGit = async (cwd, args, options) => {
      calls.push([...args]);
      return asyncRunGit(cwd, args, options);
    };
    const result = await f.inspect({ runGit: tracedGit });
    const assertion = check(result, 'no-self-reversion');
    assert.equal(result.passed, true);
    assert.equal(assertion.passed, true);
    assert.equal(result.observationTarget, 'integrated-commit');
    assert.equal(result.indexInspection.canonicalWorktreeObserved, false);
    assert.equal(calls.some(args => args[0] === 'status' || args[0] === 'hash-object'), false);
    assert.deepEqual(readFileSync(indexPath), indexBefore);
  } finally { f.close(); }
});
test('a run-written path genuinely reverted in the integrated commit is still detected', async () => {
  const f = fixture('post-publish-integrated-revert-');
  try {
    f.publish();
    writeFileSync(join(f.repo, 'app.txt'), 'base\n');
    git(f.repo, ['add', '--', 'app.txt']);
    git(f.repo, ['commit', '-q', '-m', 'revert delivered path during integration']);
    const integratedCommit = git(f.repo, ['rev-parse', 'HEAD']).stdout;
    const result = await f.inspect({ integratedCommit, verificationCommit: integratedCommit });
    const assertion = check(result, 'no-self-reversion');
    assert.equal(assertion.passed, false);
    assert.deepEqual(assertion.paths, ['app.txt']);
    assert.equal(assertion.reversions[0].kind, 'integrated-reversion');
    assert.equal(assertion.reversions[0].integratedCommit, integratedCommit);
    const gated = applySettlementVerdictGates({ verdict: 'shipped', postPublishAssertions: result });
    assert.equal(gated.verdict, 'partial');
    assert.equal(gated.terminalReason.evidence.failingCheck, 'no-self-reversion');
  } finally { f.close(); }
});

test('a #6131-style stale overlay commit that restores the prior tree still fails no-self-reversion', async () => {
  const f = fixture('post-publish-overlay-reversion-');
  try {
    f.publish();
    const baselineTree = git(f.repo, ['rev-parse', `${f.baselineCommit}^{tree}`]).stdout;
    const overlayCommit = git(f.repo, ['commit-tree', baselineTree, '-p', f.runCommit, '-m', 'stale canonical overlay']).stdout;
    git(f.repo, ['update-ref', 'refs/heads/master', overlayCommit, f.runCommit]);
    const result = await f.inspect({ integratedCommit: overlayCommit, verificationCommit: overlayCommit });
    const assertion = check(result, 'no-self-reversion');
    assert.equal(assertion.passed, false);
    assert.deepEqual(assertion.paths, ['app.txt']);
    assert.equal(assertion.reversions[0].kind, 'integrated-reversion');
    assert.equal(assertion.stablePatchTwin, undefined);
    assert.equal(applySettlementVerdictGates({ verdict: 'shipped', postPublishAssertions: result }).verdict, 'partial');
  } finally { f.close(); }
});

test('live q514/#6124 remains unreachable and settles partial', async () => {
  const runCommit = '48ab3472e';
  assert.notEqual(git(process.cwd(), ['merge-base', '--is-ancestor', runCommit, 'origin/master'], { allowFailure: true }).status, 0);
  const result = await runPostPublishAssertions({
    projectRoot: process.cwd(),
    canonicalRef: 'refs/remotes/origin/master',
    runBranch: 'run/q514',
    runCommits: [runCommit],
    attributionSource: 'recorded',
    verificationCommit: runCommit,
    integratedCommit: null,
    baselineCommit: `${runCommit}^`,
    expectsCommit: true,
    runGit: asyncRunGit,
  });
  assert.equal(result.passed, false);
  assert.equal(result.firstFailure.name, 'reachability');
  assert.equal(applySettlementVerdictGates({ verdict: 'shipped', postPublishAssertions: result }).verdict, 'partial');
});

test('tree-state ignores unrelated modified and untracked files in the operator checkout', async () => {
  const f = fixture('post-publish-operator-dirt-');
  try {
    f.publish();
    writeFileSync(join(f.repo, 'other.txt'), 'operator work\n');
    writeFileSync(join(f.repo, 'operator-notes.txt'), 'untracked operator work\n');
    const result = await f.inspect();
    const tree = check(result, 'tree-state');
    assert.equal(result.passed, true);
    assert.equal(tree.passed, true);
    assert.equal(tree.evidenceBasis, 'integrated-commit');
    assert.equal(readFileSync(join(f.repo, 'other.txt'), 'utf8'), 'operator work\n');
    assert.equal(readFileSync(join(f.repo, 'operator-notes.txt'), 'utf8'), 'untracked operator work\n');
  } finally { f.close(); }
});

test('an explicit Shipped report is not overridden by inferred stale-tree-only evidence', async () => {
  const f = fixture('post-publish-explicit-shipped-');
  try {
    f.publishWithoutCheckoutRefresh();
    const soundAssertions = await f.inspect({ attributionSource: 'inferred' });
    assert.equal(soundAssertions.passed, true);
    const soundGate = applySettlementVerdictGates({
      verdict: 'shipped',
      agentReportStatus: 'Shipped',
      verdictSource: 'inferred',
      postPublishAssertions: soundAssertions,
    });
    assert.equal(soundGate.verdict, 'shipped');

    const legacyStaleTreeEvidence = {
      ...soundAssertions,
      schemaVersion: 1,
      observationTarget: 'canonical-worktree',
      passed: false,
      firstFailure: {
        name: 'tree-state', passed: false, status: 'failed',
        detail: 'Working tree has unexplained dirty paths: app.txt',
      },
    };
    const compatibilityGate = applySettlementVerdictGates({
      verdict: 'shipped',
      agentReportStatus: 'Shipped',
      verdictSource: 'inferred',
      postPublishAssertions: legacyStaleTreeEvidence,
    });
    assert.equal(compatibilityGate.verdict, 'shipped');
    assert.equal(compatibilityGate.ignoredUnsoundPostPublishFailure, true);
  } finally { f.close(); }
});

test('a clean published run passes and records all three assertions', async () => {
  const f = fixture('post-publish-happy-');
  try {
    f.publish();
    const result = await f.inspect();
    assert.equal(result.passed, true);
    assert.deepEqual(result.checks.map(item => [item.name, item.status]), [
      ['reachability', 'passed'],
      ['no-self-reversion', 'passed'],
      ['tree-state', 'passed'],
    ]);
    assert.equal(result.policy.defaultBranchScope, 'local');
    const gated = applySettlementVerdictGates({ verdict: 'shipped', postPublishAssertions: result });
    assert.equal(gated.verdict, 'shipped');
    assert.equal(gated.terminalReason.evidence.postPublishAssertions.passed, true);
  } finally { f.close(); }
});

test('a recorded integrated commit that never reached the canonical ref still fails reachability', async () => {
  const f = fixture('post-publish-unpublished-integration-');
  try {
    // Integration records a cherry-picked commit on a side branch and the
    // publication never lands it on master. The patch twin is genuine, so the
    // ONLY thing standing between this row and a false "shipped" is git
    // reachability -- which is exactly what must still refuse it.
    git(f.repo, ['switch', '-q', '-c', 'integrate/q6112']);
    writeFileSync(join(f.repo, 'other.txt'), 'upstream' + String.fromCharCode(10));
    git(f.repo, ['add', '--', 'other.txt']);
    git(f.repo, ['commit', '-q', '-m', 'upstream change']);
    git(f.repo, ['cherry-pick', f.runCommit]);
    const integratedCommit = git(f.repo, ['rev-parse', 'HEAD']).stdout;
    git(f.repo, ['switch', '-q', 'master']);

    const result = await f.inspect({
      attributionSource: 'recorded',
      verificationCommit: f.runCommit,
      integratedCommit,
      integrationMethod: 'cherry_pick',
    });
    assert.equal(result.passed, false);
    assert.equal(result.firstFailure.name, 'reachability');
    assert.equal(check(result, 'reachability').deliveryIdentity, 'integrated-patch-twin');
    assert.equal(check(result, 'reachability').unreachableCommits.at(0), integratedCommit);
    assert.equal(applySettlementVerdictGates({ verdict: 'shipped', postPublishAssertions: result }).verdict, 'partial');
  } finally { f.close(); }
});

test('an unrelated recorded integrated commit is not a patch twin and cannot stand in for delivery', async () => {
  const f = fixture('post-publish-unrelated-integration-');
  try {
    // A recorded integrated commit that does NOT carry the run's delta must not
    // borrow the run's delivery claim, even though it sits on the canonical ref.
    git(f.repo, ['switch', '-q', 'master']);
    writeFileSync(join(f.repo, 'other.txt'), 'unrelated' + String.fromCharCode(10));
    git(f.repo, ['add', '--', 'other.txt']);
    git(f.repo, ['commit', '-q', '-m', 'unrelated canonical work']);
    const unrelatedCommit = git(f.repo, ['rev-parse', 'HEAD']).stdout;

    const result = await f.inspect({
      attributionSource: 'recorded',
      verificationCommit: f.runCommit,
      integratedCommit: unrelatedCommit,
      integrationMethod: 'cherry_pick',
    });
    assert.equal(result.passed, false);
    assert.equal(check(result, 'reachability').deliveryIdentity, 'verification-commit',
      'a non-twin must fall back to the verification commit, never borrow canonical reachability');
    assert.equal(applySettlementVerdictGates({ verdict: 'shipped', postPublishAssertions: result }).verdict, 'partial');
  } finally { f.close(); }
});

test('#6096 verification and the post-publish assertions compose in one settlement gate', () => {
  const failedGit = {
    passed: false,
    branch: { runBranch: 'run/q6112', canonicalRef: 'refs/heads/master' },
    checks: [
      { name: 'reachability', passed: false, status: 'failed', detail: 'not reachable' },
      { name: 'no-self-reversion', passed: true, status: 'passed', detail: 'clean' },
      { name: 'tree-state', passed: true, status: 'passed', detail: 'clean' },
    ],
    firstFailure: { name: 'reachability', passed: false, status: 'failed', detail: 'not reachable' },
  };
  const prompt = '[Orbit] Prompt #6112 -- fixture\n\n## Verification\n- focused test passes';
  const result = applySettlementVerdictGates({
    verdict: 'shipped',
    promptText: prompt,
    existingTerminalReason: {
      state: 'PARTIAL',
      evidence: { verificationChecklist: [{ item: 'focused test passes', status: 'fail', evidence: '1 failed' }] },
    },
    postPublishAssertions: failedGit,
  });
  assert.equal(result.verdict, 'partial');
  assert.equal(result.terminalReason.state, 'NEEDS_RECOVERY');
  assert.equal(result.terminalReason.evidence.verificationChecklist[0].status, 'fail');
  assert.equal(result.terminalReason.evidence.postPublishAssertions.firstFailure.name, 'reachability');
});
