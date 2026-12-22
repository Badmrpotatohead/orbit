import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { recoverNonFastForwardPush } from '../src/auto-push-divergence-recovery.js';
import { buildPhase3BCanaryReadiness } from '../src/publication-authority-canary.js';
import {
  PRODUCT_PUBLICATION_AUTHORITY_STATE,
  ProductPublicationAuthorityStore,
  evaluateProductPublicationAuthorityEvidence,
  rollbackProductPublication,
} from '../src/product-publication-authority.js';
import { runSerializedPublication } from '../src/repository-publication-queue.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const D = 'd'.repeat(40);
const REPOSITORY = `git-common-dir:${'e'.repeat(64)}`;
const WORKTREE = resolve('.orbit/tmp/product-authority-worktree');
const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

function claim(overrides = {}) {
  return {
    repositoryIdentity: REPOSITORY,
    project: 'candidate',
    queueRowId: 667101,
    runId: 'run-667101',
    promptNumber: 6671,
    sourceCommit: A,
    targetRemote: 'origin',
    targetRef: 'refs/heads/master',
    ownerIdentity: 'orbit-owner-667101',
    worktreePath: WORKTREE,
    ...overrides,
  };
}

function contractEvidence(overrides = {}) {
  return {
    contract: 'product-publication-authority-v1',
    threatModel: 'trusted-same-operator-account-v1',
    repositoryIdentity: REPOSITORY,
    lease: {
      durableDatabaseBacked: true,
      project: 'candidate',
      queueRowId: 667101,
      runId: 'run-667101',
      sourceCommit: A,
      targetRemote: 'origin',
      targetRef: 'refs/heads/master',
      ownerIdentity: 'orbit-owner-667101',
      worktreePath: WORKTREE,
    },
    mutex: { serialized: true, repositoryIdentity: REPOSITORY },
    ownership: { isolatedWorktree: true, exactTargetIdentity: true, worktreePath: WORKTREE },
    quiescence: { verified: true, naturalLane: true },
    remoteHeadCas: { fetchedImmediatelyBeforePush: true, expectedRemoteHead: B, observedBefore: B, observedAfter: C, staleRejected: true },
    integratedReachability: { verified: true, integratedCommit: D, containsCommit: D, observedRemoteHead: C, remote: 'origin', ref: 'refs/heads/master' },
    receipts: { durable: true, agree: true, queueRowId: 667101, sourceCommit: A, integratedCommit: D, finalState: 'SHIPPED' },
    rollback: { executable: true, pathScoped: true, commitScoped: true, preservesUnrelatedHistory: true, preservesProductionData: true, targetRef: 'refs/heads/master', worktreePath: WORKTREE },
    ...overrides,
  };
}

test('durable database lease permits one publication claim and fails closed for a concurrent claimant', () => {
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'product-lease-6671-'));
  const dbPath = join(root, 'authority.sqlite');
  const firstDb = new Database(dbPath);
  const secondDb = new Database(dbPath);
  try {
    const first = new ProductPublicationAuthorityStore(firstDb).claim(claim());
    const second = new ProductPublicationAuthorityStore(secondDb).claim(claim({ queueRowId: 667102, runId: 'run-667102', ownerIdentity: 'other-owner' }));
    assert.equal(first.ok, true);
    assert.equal(second.ok, false);
    assert.equal(second.reason, 'publication-lease-held');
    assert.equal(second.lease.queueRowId, 667101);
  } finally {
    firstDb.close();
    secondDb.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('wrong worktree, target, queue row, run, or owner cannot authorize publication', () => {
  const db = new Database(':memory:');
  try {
    const store = new ProductPublicationAuthorityStore(db);
    const acquired = store.claim(claim());
    assert.equal(acquired.ok, true);
    for (const mismatch of [
      { worktreePath: resolve('.orbit/tmp/wrong-worktree') },
      { targetRef: 'refs/heads/not-master' },
      { queueRowId: 667102 },
      { runId: 'wrong-run' },
      { ownerIdentity: 'wrong-owner' },
    ]) {
      const result = store.authorize({ leaseId: acquired.lease.leaseId, ...claim(mismatch) });
      assert.equal(result.ok, false, JSON.stringify(mismatch));
      assert.equal(result.reason, 'publication-lease-identity-mismatch');
    }
  } finally {
    db.close();
  }
});

test('repository publication mutex serializes integration and publication turns', async () => {
  const root = mkdtempSync(join(scratchRoot, 'product-mutex-6671-'));
  mkdirSync(join(root, '.git'), { recursive: true });
  let active = 0;
  let maximum = 0;
  const publish = async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise(resolveWait => setTimeout(resolveWait, 20));
    active -= 1;
    return { state: 'published' };
  };
  try {
    const results = await Promise.all([
      runSerializedPublication({ repositoryRoot: root, queueRowId: 1, timeoutMs: 1_000, publish }),
      runSerializedPublication({ repositoryRoot: root, queueRowId: 2, timeoutMs: 1_000, publish }),
    ]);
    assert.deepEqual(results.map(result => result.ok), [true, true]);
    assert.equal(maximum, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('remote-head movement after fetch is rejected before push', async () => {
  const commands = [];
  const runGit = async args => {
    commands.push(args);
    if (args[0] === 'rev-parse' && args.at(-1) === 'refs/heads/master') return { status: 0, stdout: `${C}\n` };
    if (args[0] === 'fetch') return { status: 0, stdout: '' };
    if (args[0] === 'rev-parse' && args.at(-1) === 'origin/master') return { status: 0, stdout: `${A}\n` };
    if (args[0] === 'rev-list') return { status: 0, stdout: '1\t0\n' };
    if (args[0] === 'cat-file' || args[0] === 'merge-base') return { status: 0, stdout: '' };
    if (args[0] === 'ls-remote') return { status: 0, stdout: `${B}\trefs/heads/master\n` };
    if (args[0] === 'push') assert.fail('stale publication must not push');
    return { status: 0, stdout: '' };
  };
  const result = await recoverNonFastForwardPush({
    runGit,
    commit: C,
    remote: 'origin',
    branch: 'master',
    upstreamRef: 'origin/master',
    delaysMs: [],
  });
  assert.equal(result.ok, false);
  assert.equal(result.category, 'stale-remote-head');
  assert.equal(result.pushAttempted, false);
  assert.equal(result.remoteHeadCas.expectedRemoteHead, A);
  assert.equal(result.remoteHeadCas.observedBefore, B);
  assert.equal(commands.some(args => args[0] === 'push'), false);
});

test('integrated commit reachability and all three durable receipts must agree', () => {
  const db = new Database(':memory:');
  try {
    const store = new ProductPublicationAuthorityStore(db);
    const acquired = store.claim(claim());
    const common = { ...claim(), integratedCommit: D, finalState: 'SHIPPED' };
    const publication = {
      ...common,
      remoteHeadCas: { verified: true, expectedRemoteHead: B, observedBefore: B, observedAfter: C, staleRejected: true },
      integratedReachability: { verified: true, containsCommit: D, observedRemoteHead: C },
    };
    const accepted = store.recordReceiptSet({
      leaseId: acquired.lease.leaseId,
      publication,
      completion: { ...common },
      terminalSettlement: { ...common },
    });
    assert.equal(accepted.ok, true);
    assert.equal(accepted.receipts.length, 3);

    const mismatched = store.recordReceiptSet({
      leaseId: acquired.lease.leaseId,
      publication,
      completion: { ...common, queueRowId: 999 },
      terminalSettlement: { ...common },
    });
    assert.equal(mismatched.ok, false);
    assert.ok(mismatched.failures.includes('completion-identity-disagrees'));

    const unreachable = store.recordReceiptSet({
      leaseId: acquired.lease.leaseId,
      publication: { ...publication, integratedReachability: { verified: false, containsCommit: null, observedRemoteHead: C } },
      completion: { ...common },
      terminalSettlement: { ...common },
    });
    assert.equal(unreachable.ok, false);
    assert.ok(unreachable.failures.includes('integrated-commit-remote-reachability-unproven'));
  } finally {
    db.close();
  }
});

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function commitFile(cwd, path, contents, subject) {
  writeFileSync(join(cwd, path), contents);
  git(cwd, ['add', '--', path]);
  git(cwd, ['commit', '-q', '-m', subject]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

test('rollback advances only the selected ref with a path-scoped commit and preserves unrelated work', () => {
  const root = mkdtempSync(join(scratchRoot, 'product-rollback-6671-'));
  const db = new Database(':memory:');
  try {
    git(root, ['init', '-q', '--initial-branch=master']);
    git(root, ['config', 'user.name', 'Orbit Test']);
    git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
    writeFileSync(join(root, 'selected.txt'), 'base\n');
    writeFileSync(join(root, 'unrelated.txt'), 'preserve\n');
    git(root, ['add', '--', 'selected.txt', 'unrelated.txt']);
    git(root, ['commit', '-q', '-m', 'base']);
    const published = commitFile(root, 'selected.txt', 'published\n', 'publish selected path');
    git(root, ['branch', 'unrelated-ref', published]);
    const unrelatedBefore = git(root, ['rev-parse', 'refs/heads/unrelated-ref']);
    const rollbackCommit = commitFile(root, 'selected.txt', 'base\n', 'rollback selected path');
    git(root, ['checkout', '-q', '--detach', rollbackCommit]);
    git(root, ['update-ref', 'refs/heads/master', published, rollbackCommit]);
    const store = new ProductPublicationAuthorityStore(db);
    const acquired = store.claim(claim({ worktreePath: root }));
    const authorization = store.authorize({ leaseId: acquired.lease.leaseId, ...claim({ worktreePath: root }) });
    const refused = rollbackProductPublication({
      repositoryRoot: root, worktreePath: root, targetRef: 'refs/heads/master',
      publishedCommit: published, rollbackCommit, allowedPaths: ['selected.txt'],
    });
    assert.equal(refused.reason, 'rollback-authority-mismatch');

    const rolledBack = rollbackProductPublication({
      repositoryRoot: root,
      worktreePath: root,
      targetRef: 'refs/heads/master',
      publishedCommit: published,
      rollbackCommit,
      allowedPaths: ['selected.txt'],
      authorization,
      publicationTurnHeld: true,
    });
    assert.equal(rolledBack.ok, true);
    assert.deepEqual(rolledBack.changedPaths, ['selected.txt']);
    assert.equal(git(root, ['rev-parse', 'refs/heads/master']), rollbackCommit);
    assert.equal(git(root, ['rev-parse', 'refs/heads/unrelated-ref']), unrelatedBefore);
    assert.equal(git(root, ['show', `${rollbackCommit}:unrelated.txt`]), 'preserve');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('readiness proves product authority without claiming live Windows certification', () => {
  const proven = evaluateProductPublicationAuthorityEvidence(contractEvidence());
  assert.equal(proven.proven, true);
  assert.equal(proven.state, PRODUCT_PUBLICATION_AUTHORITY_STATE);
  assert.equal(proven.windowsBrokerCertification, 'DEFERRED_DEFENSE_IN_DEPTH');

  const lane = {
    repositoryIdentity: REPOSITORY,
    gitCommonDir: resolve('.git'),
    aliases: ['candidate'],
    orbitExcluded: false,
    workspaceGeneration: 1,
    authorityGeneration: 1,
    targetRemote: 'origin',
    targetRef: 'refs/heads/master',
    productPublicationAuthorityEvidence: contractEvidence(),
    workspaceAdmission: { admitted: true, generation: 1 },
    canonicalMigrationProof: { ok: true, preservationVerified: true, canonicalRefCheckedOut: false },
    requirements: { productPublicationAuthority: true, workspaceOwnership: true, canonicalMigration: true, targetIdentity: true, quiescent: true, aliasCoverage: true },
    blockers: [],
    eligible: true,
  };
  const readiness = buildPhase3BCanaryReadiness({ lanes: [lane] });
  assert.equal(readiness.state, 'QUALIFIED_NOT_CUT_OVER');
  assert.equal(readiness.productPublicationAuthorityState, PRODUCT_PUBLICATION_AUTHORITY_STATE);
  assert.equal(readiness.windowsBrokerCertification, 'DEFERRED_DEFENSE_IN_DEPTH');
  assert.equal(JSON.stringify(readiness).includes('WINDOWS_EXCLUSIVITY_PROVEN'), false);

  const wrongTarget = buildPhase3BCanaryReadiness({ lanes: [{ ...lane, targetRef: 'refs/heads/other' }] });
  assert.equal(wrongTarget.state, 'BLOCKED');
  assert.ok(wrongTarget.blockers.includes('product-publication-target-identity-mismatch'));

  const forbidden = evaluateProductPublicationAuthorityEvidence(contractEvidence({ windowsExclusivityProven: true }));
  assert.equal(forbidden.proven, false);
  assert.ok(forbidden.blockers.includes('forbidden-windows-exclusivity-product-claim'));
});
