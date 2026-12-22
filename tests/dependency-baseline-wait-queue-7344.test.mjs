import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

test('dependency waits preserve lineage and recover a refused claim on the same row after upstream publication', {
  skip: !process.versions.electron,
}, async () => {
  const configDir = mkdtempSync(join(scratchRoot, 'dependency-baseline-wait-queue-7344-'));
  const projectsRoot = join(configDir, 'projects');
  mkdirSync(projectsRoot, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({
    projectsRoot,
    projects: {
      orbit: {
        path: resolve('.'),
        completion_log: 'COMPLETION_LOG.md',
        settings: { dispatchWithoutHumanApproval: false },
      },
    },
  }, null, 2));
  const priorConfigDir = process.env.ORBIT_CONFIG_DIR;
  const priorApprovalStamp = process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP;
  process.env.ORBIT_CONFIG_DIR = configDir;
  process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
  let queue;
  try {
    const {
      DEPENDENCY_BASELINE_WAIT_CODE,
      dependencyBaselineBlockerFromError,
      recheckDependencyBaselineWait,
      recheckDueDependencyBaselineWaits,
    } = await import('../src/dependency-baseline-wait.js');
    const {
      makeIsolationClaimHook,
      prepareRunClaimContextAsync,
      resolveDependencyContentCommits,
    } = await import('../src/worktree-run-isolation.js');
    const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
    queue = await import('../src/queue.js');
    await queue.initQueue();
    const first = queue.enqueue('orbit', '[Orbit] Prompt #120 — first leaf\ncomplexity: high\ndepends_on: #119');
    const db = queue.getDb();
    db.prepare("UPDATE prompts SET status = 'launch_failed', metadata = '{}' WHERE id = ?").run(first);
    const freshRetry = queue.createRetrySuccessor(first, { project: 'orbit', reason: 'fixture fresh-successor history' });
    assert.equal(freshRetry.ok, true);
    const retryLeaf = Number(freshRetry.newId);
    const second = queue.enqueue('orbit', '[Orbit] Prompt #121 — duplicate dependency leaf\ncomplexity: high\ndepends_on: #119');
    const legacyMetadata = JSON.stringify({ launchPreparation: {
      stage: 'claim-context', registered: false,
      reason: 'Dependency baseline blocked: #119 outcome commit is unavailable',
    } });
    db.prepare(`UPDATE prompts SET status = 'launch_failed', metadata = ?, root_queue_row_id = ? WHERE id IN (?, ?)`)
      .run(legacyMetadata, first, retryLeaf, second);
    const beforeCount = db.prepare('SELECT COUNT(*) AS count FROM prompts').get().count;
    const beforeBudget = db.prepare('SELECT launch_failure_count FROM prompts WHERE id = ?').get(second).launch_failure_count;
    const error = new Error('Dependency baseline blocked: missing #119 commit abc123');
    error.code = DEPENDENCY_BASELINE_WAIT_CODE;
    error.dependencies = [{ label: '#119', project: 'orbit', promptNumber: '119', queueRowId: 948, commit: 'abc123' }];
    error.missingDependencies = error.dependencies;
    error.baselineCommit = 'def456';
    const blocker = dependencyBaselineBlockerFromError(error);
    const recorded = queue.recordDependencyBaselineWait(second, { blocker, retryDelayMs: 1 });
    assert.equal(recorded.ok, true, JSON.stringify(recorded));
    assert.equal(recorded.retainedRowId, second);
    assert.equal(recorded.reconciled, true);
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(first).status, 'superseded');
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(retryLeaf).status, 'superseded');
    assert.equal(queue.getById(second).status, 'waiting');
    assert.equal(queue.getById(second).metadata.dependencyBaselineWait.registered, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM prompts').get().count, beforeCount);
    assert.equal(db.prepare('SELECT launch_failure_count FROM prompts WHERE id = ?').get(second).launch_failure_count, beforeBudget);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM prompt_dependency_baseline_reconciliation_audit').get().count, 1);

    for (let cycle = 0; cycle < 3; cycle += 1) {
      assert.equal(queue.recordDependencyBaselineWait(second, { blocker, retryDelayMs: 1 }).ok, true);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM prompts').get().count, beforeCount);
    assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM prompts
      WHERE root_queue_row_id = ? AND status IN ('pending','waiting','retrying','launch_failed','launching','running','finalizing')`).get(first).count, 1);

    // A separate connection models restart/readback: the typed wait and its
    // zero-budget state must already be durable before any process-local sweep.
    const reopened = new DatabaseSync(join(configDir, 'queue.db'), { readOnly: true });
    try {
      const persisted = reopened.prepare('SELECT status, metadata, launch_failure_count FROM prompts WHERE id = ?').get(second);
      assert.equal(persisted.status, 'waiting');
      assert.equal(JSON.parse(persisted.metadata).dependencyBaselineWait.code, DEPENDENCY_BASELINE_WAIT_CODE);
      assert.equal(persisted.launch_failure_count, beforeBudget);
    } finally {
      reopened.close();
    }

    await recheckDueDependencyBaselineWaits({
      rows: queue.getWaiting('orbit'),
      now: Date.parse(queue.getById(second).next_recheck_at),
      recheck: row => recheckDependencyBaselineWait({
        row,
        resolve: async () => ({ baselineCommit: 'ready119', dependencyCommits: blocker.dependencies }),
        release: entry => db.prepare("UPDATE prompts SET status = 'pending' WHERE id = ? AND status = 'waiting'")
          .run(entry.id).changes === 1,
      }),
    });
    assert.equal(queue.getById(second).status, 'pending');

    const git = (...args) => execFileSync('git', args, {
      cwd: projectsRoot, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, GIT_CONFIG_COUNT: '0' },
    }).trim();
    git('init', '-b', 'master');
    git('config', 'core.hooksPath', '.git/unused-test-hooks');
    git('config', 'user.name', 'Orbit Test');
    git('config', 'user.email', 'orbit-test@example.invalid');
    git('init', '--bare', join(configDir, 'origin.git'));
    git('remote', 'add', 'origin', join(configDir, 'origin.git'));
    git('commit', '--allow-empty', '-m', 'original outcome');
    const oldCommit = git('rev-parse', 'HEAD');
    git('push', '-u', 'origin', 'master');
    git('checkout', '-b', 'settling');
    writeFileSync(join(projectsRoot, 'dependency.txt'), 'updated outcome\n');
    git('add', '--', 'dependency.txt');
    git('commit', '-m', 'updated outcome');
    const newCommit = git('rev-parse', 'HEAD');
    const dependencyId = queue.enqueue('orbit', '[Orbit] Prompt #119 — shipped dependency\ncomplexity: high', null, 'pending');
    db.prepare(`UPDATE prompts SET prompt_number = '119', authoritative_prompt_number = '119',
      status = 'completed', verdict = 'shipped', report_status = 'shipped',
      launch_attempt_id = 'dependency-attempt', run_commit_hash = ?, commit_verified_hash = ? WHERE id = ?`)
      .run(oldCommit, oldCommit, dependencyId);
    const dependentId = queue.enqueue('orbit', '[Orbit] Prompt #122 — claim-hook race\ncomplexity: high\ndepends_on: #119', null, 'pending');
    const approvals = createNativeApprovalService({ db, confirmNative: async () => true });
    const approval = await approvals.execute(approvals.prepare({
      action: 'approve', project: 'orbit', rowIds: [dependentId],
    }));
    assert.equal(approval.ok, true, JSON.stringify(approval));
    const dependent = db.prepare('SELECT * FROM prompts WHERE id = ?').get(dependentId);
    const pinnedDependencies = resolveDependencyContentCommits({ db, candidateRow: dependent });
    db.prepare('UPDATE prompts SET run_commit_hash = ?, commit_verified_hash = ? WHERE id = ?')
      .run(newCommit, newCommit, dependencyId);
    const hook = makeIsolationClaimHook({
      slug: 'orbit',
      projectRoot: projectsRoot,
      canonicalRef: 'refs/heads/master',
      baselineCommit: oldCommit,
      repositoryAuthority: { root: projectsRoot },
      expectedQueueRowId: dependentId,
      dependencyCommits: pinnedDependencies,
    });
    const refused = queue.claimPromptForRunner(dependentId, { isolationClaimHook: hook });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'isolation-claim-hook-failed');
    assert.equal(refused.code, DEPENDENCY_BASELINE_WAIT_CODE);
    assert.match(refused.detail, /orbit#119 \(commitVerifiedHash, runCommitHash\)/);
    assert.equal(JSON.stringify(refused.error).includes(oldCommit), false);
    assert.equal(JSON.stringify(refused.error).includes(newCommit), false);
    assert.equal(refused.error?.dependencyStillSatisfied, true);
    const claimBlocker = dependencyBaselineBlockerFromError(refused.error, {
      stage: 'queue-claim',
      source: 'transactional-claim-hook',
    });
    const budgetBeforeClaimWait = queue.getById(dependentId).launch_failure_count;
    const claimWait = queue.recordLaunchDeferral(dependentId, {
      gate: 'queue-claim',
      reason: refused.detail,
      failureCode: refused.code,
      dependencyBlocker: claimBlocker,
      consumeRetryBudget: false,
      retryDelayMs: 1,
    });
    assert.equal(claimWait.ok, true, JSON.stringify(claimWait));
    const waitingAfterClaim = queue.getById(dependentId);
    assert.equal(waitingAfterClaim.status, 'waiting');
    assert.equal(waitingAfterClaim.launch_failure_count, budgetBeforeClaimWait);
    assert.match(waitingAfterClaim.error, /orbit#119 \(commitVerifiedHash, runCommitHash\)/);
    assert.deepEqual(waitingAfterClaim.metadata.dependencyBaselineWait.dependencies[0].changedFields,
      ['commitVerifiedHash', 'runCommitHash']);
    assert.equal(waitingAfterClaim.metadata.dependencyBaselineWait.lifecycleStage, 'queue-claim');

    // Replay an already parked row from before the typed claim evidence.
    const { launchPreparation } = waitingAfterClaim.metadata;
    db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify({
      ...waitingAfterClaim.metadata,
      dependencyBaselineWait: undefined,
      launchPreparation: { stage: launchPreparation.stage, reason: launchPreparation.reason, registered: false },
    }), dependentId);
    const projectEntry = {
      gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
      settings: { worktree: { isolation: 'required', dependencyMode: 'none', nativeRuntime: 'node', nativeModules: [] } },
    };
    const logs = [];
    const tick = now => recheckDueDependencyBaselineWaits({
      rows: queue.getWaiting('orbit'),
      now,
      log: message => logs.push(message),
      recheck: entry => recheckDependencyBaselineWait({
        row: entry,
        resolve: row => prepareRunClaimContextAsync({ db, projectRoot: projectsRoot, projectEntry, candidateRow: row }),
        release: row => queue.releaseFromWaiting(row.id),
        refresh: (row, blocker) => queue.recordDependencyBaselineWait(row.id, { blocker, now }),
      }),
    });
    const firstDue = Date.parse(waitingAfterClaim.next_recheck_at);
    db.prepare("UPDATE prompts SET status = 'finalizing', verdict = NULL, report_status = NULL WHERE id = ?").run(dependencyId);
    await tick(firstDue - 1);
    assert.deepEqual(logs, [], 'backoff prevents an early probe');
    await tick(firstDue + 120_001);
    const finalizingWait = queue.getById(dependentId);
    assert.equal(finalizingWait.status, 'waiting');
    assert.match(finalizingWait.error, /finalizing/i);
    assert.ok(Date.parse(finalizingWait.next_recheck_at) > firstDue + 120_001);
    assert.match(logs[0], new RegExp(`^\\[dependency-baseline-overdue\\].*"queueRowId":${dependentId}.*"overdueMs":120001`));
    assert.match(logs[1], /"state":"waiting"/);

    db.prepare("UPDATE prompts SET status = 'completed', verdict = 'shipped', report_status = 'shipped' WHERE id = ?").run(dependencyId);
    await tick(Date.parse(finalizingWait.next_recheck_at));
    const unpublishedWait = queue.getById(dependentId);
    assert.equal(unpublishedWait.status, 'waiting');
    assert.match(unpublishedWait.error, /commit is not on refs\/remotes\/origin\/master yet/);

    git('push', 'origin', 'settling:master');
    await tick(Date.parse(unpublishedWait.next_recheck_at));
    assert.match(logs.at(-1), /"state":"released"/);
    assert.equal(queue.getById(dependentId).status, 'pending');
    assert.equal(queue.getById(dependentId).error, null);
    const ready = await prepareRunClaimContextAsync({
      db, projectRoot: projectsRoot, projectEntry, candidateRow: queue.getById(dependentId),
    });
    assert.equal(ready.baselineCommit, newCommit);
    assert.equal(queue.claimPromptForRunner(dependentId, {
      isolationClaimHook: makeIsolationClaimHook({
        slug: 'orbit', projectRoot: projectsRoot, expectedQueueRowId: dependentId, ...ready,
      }),
    }).ok, true, 'the same row claims with the newly pinned identity');

    // Restore the legacy divergence fixture's starting lifecycle state; that
    // assertion below exercises its explicit operator-release behavior.
    db.prepare("UPDATE prompts SET status = 'waiting' WHERE id = ?").run(second);

    const localOnlyCommit = 'a'.repeat(40);
    const divergenceBlocker = {
      ...blocker,
      canonicalDivergence: {
        localRef: 'refs/heads/master',
        upstreamRef: 'refs/remotes/origin/master',
        localTip: localOnlyCommit,
        upstreamCommit: 'b'.repeat(40),
        localOnlyCommits: [{ hash: localOnlyCommit, subject: 'chore: stranded projection [orbit-auto]' }],
        repairAction: 'In the canonical checkout, merge origin/master into master, resolve conflicts, then push master.',
      },
    };
    assert.equal(queue.recordDependencyBaselineWait(second, { blocker: divergenceBlocker, retryDelayMs: 1 }).ok, true);
    const needsAttention = queue.getById(second);
    assert.equal(needsAttention.metadata.prelaunchDeferral.state, 'needs-attention');
    assert.equal(needsAttention.metadata.prelaunchDeferral.requiresAttention, true);
    assert.equal(needsAttention.next_recheck_at, null);
    await recheckDueDependencyBaselineWaits({
      rows: queue.getWaiting('orbit'),
      recheck: () => assert.fail('canonical divergence requires operator attention'),
    });
    assert.match(needsAttention.metadata.prelaunchDeferral.waitingReason, new RegExp(localOnlyCommit));
    assert.match(needsAttention.metadata.prelaunchDeferral.waitingReason, /stranded projection \[orbit-auto\]/);
    assert.doesNotMatch(needsAttention.metadata.prelaunchDeferral.waitingReason, /recheck automatically/i);

    // A divergence has no automatic exit: it requires an authoritative
    // approval after the canonical checkout is repaired.
    assert.equal(queue.releaseFromWaiting(second), false);
    assert.equal(queue.getById(second).status, 'waiting');
  } finally {
    try { queue?.getDb()?.close(); } catch { /* teardown */ }
    if (priorConfigDir == null) delete process.env.ORBIT_CONFIG_DIR;
    else process.env.ORBIT_CONFIG_DIR = priorConfigDir;
    if (priorApprovalStamp == null) delete process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP;
    else process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = priorApprovalStamp;
    rmSync(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
