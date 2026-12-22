import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { gitExecutorDiagnostics, resetGitExecutorForTests, runGitInWorker } from '../src/git-executor.js';
import { getRecentHeavyOp } from '../src/heavy-op-breadcrumb.js';
import { buildNeedsYouInventory } from '../src/needs-you.js';
import {
  ensureRunLifecycleSchema,
  makeIsolationClaimHook,
  provisionRunWorktree,
} from '../src/worktree-run-isolation.js';
import { ensureIntegrationTransactionSchema } from '../src/worktree-run-integration.js';
import {
  SETTLEMENT_RECONCILIATION_MAX_ATTEMPTS,
  SETTLEMENT_TRANSIENT_RETRY_POLICY,
  settleVerifiedDeadOwnerRows,
} from '../src/worktree-recovery-spine.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';

function git(cwd, args, { allowFailure = false } = {}) {
  // RULING (Mac merge / prompt-number authority): this fixture's commits model
  // q6205 recovery, but the host worktree hook correctly enforces the active
  // q6568 owner. Disable host hooks only for this disposable repository so the
  // Needs You reconciliation assertions continue to exercise their own policy.
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: process.platform === 'win32',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (!allowFailure) assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return { status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
}

function fixture(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '--', 'base.txt']);
  git(repo, ['commit', '-m', 'base']);
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, status TEXT, verdict TEXT, metadata TEXT,
    prompt_number TEXT, content TEXT, owner_pid INTEGER, owner_process_started_at TEXT,
    reported_commit_hash TEXT, commit_verified_hash TEXT, commit_verified_at TEXT,
    terminal_reason TEXT, completed_at TEXT
  ); CREATE TABLE subtasks (queue_entry_id INTEGER, worktree TEXT);`);
  ensureRunLifecycleSchema(db);
  ensureIntegrationTransactionSchema(db);
  const baseline = git(repo, ['rev-parse', 'HEAD']).stdout.toLowerCase();
  return {
    root, repo, db, baseline,
    close() { try { db.close(); } catch {} rmSync(root, { recursive: true, force: true }); },
  };
}

function createDeadOwnerRun(f, rowId) {
  f.db.prepare(`INSERT INTO prompts (id, project, status, verdict, metadata, prompt_number, content)
    VALUES (?, 'orbit', 'partial', 'partial', '{}', '6205', '[Orbit] Prompt #6205 — fixture')`).run(rowId);
  const ownership = makeIsolationClaimHook({
    slug: 'orbit', projectRoot: f.repo, canonicalRef: 'refs/heads/master', baselineCommit: f.baseline,
  })(f.db, rowId);
  provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
  f.db.prepare(`UPDATE prompts SET owner_pid = 999999, owner_process_started_at = '999999:1' WHERE id = ?`).run(rowId);
  f.db.prepare(`UPDATE worktree_run_lifecycle
    SET owner_pid = 999999, owner_process_started_at = '999999:1' WHERE queue_row_id = ?`).run(rowId);
  return ownership;
}

function settleOptions(f, logs = []) {
  return {
    db: f.db,
    projectRootsBySlug: { orbit: f.repo },
    projectsBySlug: { orbit: { path: f.repo, canonicalBranch: 'master' } },
    verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
    completeEndedRun: async (id) => {
      f.db.prepare("UPDATE prompts SET verdict = 'shipped', status = 'completed' WHERE id = ?").run(id);
      return { ok: true };
    },
    log: line => logs.push(line),
  };
}

test('#6205 bounds an equivalent-content hash, admits one Needs You item, and resumes only for changed inputs', async (t) => {
  const f = fixture('orbit-6205-equivalent-');
  const logs = [];
  try {
    const ownership = createDeadOwnerRun(f, 584);
    writeFileSync(join(ownership.worktreePath, 'recovered.txt'), 'same bytes\n');
    git(ownership.worktreePath, ['add', '--', 'recovered.txt']);
    git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #6205 — original identity']);
    const recordedHash = git(f.repo, ['rev-parse', ownership.runBranch]).stdout.toLowerCase();

    writeFileSync(join(f.repo, 'canonical-move.txt'), 'canonical moved\n');
    git(f.repo, ['add', '--', 'canonical-move.txt']);
    git(f.repo, ['commit', '-m', 'move canonical before recovery']);
    git(f.repo, ['cherry-pick', recordedHash]);
    const equivalentHash = git(f.repo, ['rev-parse', 'master']).stdout.toLowerCase();
    assert.notEqual(equivalentHash, recordedHash);
    f.db.prepare(`UPDATE prompts SET reported_commit_hash = ?, commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP
      WHERE id = 584`).run(recordedHash, recordedHash);

    const heartbeatGaps = [];
    let lastHeartbeat = Date.now();
    const heartbeat = setInterval(() => {
      const now = Date.now();
      heartbeatGaps.push(now - lastHeartbeat);
      lastHeartbeat = now;
    }, 10);
    for (let attempt = 1; attempt <= SETTLEMENT_RECONCILIATION_MAX_ATTEMPTS + 1; attempt += 1) {
      await settleVerifiedDeadOwnerRows(settleOptions(f, logs));
    }
    clearInterval(heartbeat);

    const state = f.db.prepare(`SELECT * FROM settlement_reconciliation_attempts
      WHERE queue_row_id = 584 AND recorded_hash = ? ORDER BY id DESC LIMIT 1`).get(recordedHash);
    assert.equal(state.attempt_count, SETTLEMENT_RECONCILIATION_MAX_ATTEMPTS);
    assert.equal(state.state, 'unreconcilable');
    assert.match(state.detail, /recorded commit unreachable; equivalent content may have landed under a different hash/);
    assert.equal(logs.filter(line => line.includes('surfaced once in Needs You')).length, 1);
    assert.equal(f.db.prepare(`SELECT COUNT(*) AS count FROM autonomy_stall_incidents
      WHERE condition_id = 'settlement-reconciliation-unreconcilable' AND cleared_at IS NULL`).get().count, 1);
    const incidents = f.db.prepare(`SELECT * FROM autonomy_stall_incidents
      WHERE condition_id = 'settlement-reconciliation-unreconcilable' AND cleared_at IS NULL`).all();
    const inventory = buildNeedsYouInventory({ incidents });
    // RULING (#6530, Mac Needs You merge): Ask Apollo is deliberately not a
    // resolving action, so an unreconcilable reconciliation alarm without a
    // safe repair button belongs in System activity rather than Needs You.
    // Keep the exact reference assertion so the bounded alarm cannot disappear.
    assert.equal(inventory.needsYou.length, 0);
    assert.equal(inventory.reference.length, 1);
    assert.equal(inventory.reference[0].queueRowId, 584);
    assert.equal(inventory.reference[0].conditionId, 'settlement-reconciliation-unreconcilable');
    assert.equal(inventory.reference[0].admission.classification, 'informational');
    assert.equal(git(f.repo, ['rev-parse', ownership.runBranch]).stdout.toLowerCase(), recordedHash, 'recorded run ref is never repointed');
    assert.equal(f.db.prepare('SELECT commit_verified_hash FROM prompts WHERE id = 584').get().commit_verified_hash, recordedHash);
    assert.ok(heartbeatGaps.length > 0);
    assert.ok(Math.max(...heartbeatGaps) < 250, `worker-backed reconciliation blocked heartbeat for ${Math.max(...heartbeatGaps)}ms`);
    assert.match(getRecentHeavyOp(5_000)?.label || '', /^settlement-reconciliation:q584:/);

    git(f.repo, ['commit', '--allow-empty', '-m', 'move canonical input']);
    await settleVerifiedDeadOwnerRows(settleOptions(f, logs));
    const generationsAfterRefMove = f.db.prepare(`SELECT COUNT(*) AS count FROM settlement_reconciliation_attempts
      WHERE queue_row_id = 584 AND recorded_hash = ?`).get(recordedHash).count;
    assert.equal(generationsAfterRefMove, 2);
    assert.equal(f.db.prepare(`SELECT COUNT(*) AS count FROM autonomy_stall_incidents
      WHERE condition_id = 'settlement-reconciliation-unreconcilable' AND cleared_at IS NULL`).get().count, 0);
    for (let attempt = 2; attempt <= SETTLEMENT_RECONCILIATION_MAX_ATTEMPTS + 1; attempt += 1) {
      await settleVerifiedDeadOwnerRows(settleOptions(f, logs));
    }
    assert.equal(f.db.prepare(`SELECT COUNT(*) AS count FROM autonomy_stall_incidents
      WHERE condition_id = 'settlement-reconciliation-unreconcilable' AND cleared_at IS NULL`).get().count, 1,
    'an older generation must not clear the current generation alarm on later cycles');

    const changedHash = 'f'.repeat(40);
    f.db.prepare('UPDATE prompts SET reported_commit_hash = ?, commit_verified_hash = ? WHERE id = 584').run(changedHash, changedHash);
    await settleVerifiedDeadOwnerRows(settleOptions(f, logs));
    assert.equal(f.db.prepare(`SELECT attempt_count FROM settlement_reconciliation_attempts
      WHERE queue_row_id = 584 AND recorded_hash = ?`).get(changedHash).attempt_count, 1);
    assert.equal(f.db.prepare('SELECT commit_verified_hash FROM prompts WHERE id = 584').get().commit_verified_hash, changedHash);
    t.diagnostic(JSON.stringify({
      bound: SETTLEMENT_RECONCILIATION_MAX_ATTEMPTS,
      boundedAttemptCount: state.attempt_count,
      needsYouCount: inventory.needsYou.length,
      maxHeartbeatGapMs: Math.max(...heartbeatGaps),
      originalRecordedHash: recordedHash,
      equivalentCanonicalHash: equivalentHash,
      generationsAfterRefMove,
      changedHashAttemptCount: 1,
      heavyOpLabel: getRecentHeavyOp(5_000)?.label || null,
    }));
  } finally {
    await resetGitExecutorForTests();
    f.close();
  }
});

test('#6205 a normally reconcilable dead-owner row still lands and settles', async (t) => {
  const f = fixture('orbit-6205-landable-');
  try {
    const ownership = createDeadOwnerRun(f, 585);
    writeFileSync(join(ownership.worktreePath, 'landable.txt'), 'land me\n');
    git(ownership.worktreePath, ['add', '--', 'landable.txt']);
    git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #6205 — landable']);
    const recordedHash = git(f.repo, ['rev-parse', ownership.runBranch]).stdout.toLowerCase();
    f.db.prepare(`UPDATE prompts SET reported_commit_hash = ?, commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP
      WHERE id = 585`).run(recordedHash, recordedHash);
    writeFileSync(join(f.repo, 'unrelated.txt'), 'canonical-only\n');
    git(f.repo, ['add', '--', 'unrelated.txt']);
    git(f.repo, ['commit', '-m', 'unrelated canonical move']);

    const result = await settleVerifiedDeadOwnerRows(settleOptions(f));
    assert.equal(result.settled.length, 1, JSON.stringify(result));
    const row = f.db.prepare(`SELECT status, verdict, commit_verified_hash, integrated_commit_hash
      FROM prompts WHERE id = 585`).get();
    assert.equal(row.status, 'completed');
    assert.equal(row.verdict, 'shipped');
    assert.equal(row.commit_verified_hash, recordedHash);
    assert.match(row.integrated_commit_hash, /^[0-9a-f]{40}$/);
    assert.equal(git(f.repo, ['merge-base', '--is-ancestor', recordedHash, 'master']).status, 0);
    t.diagnostic(JSON.stringify({
      settledRows: result.settled.length,
      verdict: row.verdict,
      recordedHashPreserved: row.commit_verified_hash === recordedHash,
      integratedCommit: row.integrated_commit_hash,
    }));
  } finally {
    await resetGitExecutorForTests();
    f.close();
  }
});

test('#6567 worker budget evidence survives in the retry row and the next sweep still self-heals', async (t) => {
  const f = fixture('orbit-6567-budget-evidence-');
  try {
    const ownership = createDeadOwnerRun(f, 6567);
    writeFileSync(join(ownership.worktreePath, 'recovery-budget.txt'), 'recover me\n');
    git(ownership.worktreePath, ['add', '--', 'recovery-budget.txt']);
    git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #6567 — recovery budget evidence']);
    const recordedHash = git(f.repo, ['rev-parse', ownership.runBranch]).stdout.toLowerCase();
    f.db.prepare(`UPDATE prompts SET reported_commit_hash = ?, commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP
      WHERE id = 6567`).run(recordedHash, recordedHash);

    const slowArgs = ['-c', 'alias.wait=!powershell -NoProfile -Command Start-Sleep -Milliseconds 250', 'wait'];
    // Fixture knob, recalibrated 2026-08-29 (round-7 false-partial fix): the
    // settlement path no longer runs a `git diff baseline..runBranchTip` when
    // GT3 recorded the run's SHAs, so the same work now fits inside the old
    // 1,000ms budget and nothing was preserved. The subject under test is what
    // happens WHEN the budget is exceeded; every assertion below is unchanged.
    // Only the threshold that produces that precondition moves.
    const budgetMs = 400;
    const contendingJobs = Array.from({ length: 3 }, () => runGitInWorker(f.repo, slowArgs, {
      timeout: 30_000,
      label: 'settlement-contention-fixture',
    }));
    const directProbeGit = async (cwd, args) => {
      const result = git(cwd, args, { allowFailure: true });
      return { ...result, ok: result.status === 0 };
    };

    const failed = await settleVerifiedDeadOwnerRows({
      ...settleOptions(f),
      runGit: directProbeGit,
      workerBudgetMs: budgetMs,
    });
    assert.equal(failed.settled.length, 0);
    assert.equal(failed.preserved[0].reason, 'worker-budget-exceeded');
    const attempt = f.db.prepare(`SELECT * FROM settlement_reconciliation_attempts
      WHERE queue_row_id = 6567 AND recorded_hash = ?`).get(recordedHash);
    assert.equal(attempt.state, 'retryable');
    assert.equal(attempt.reason, 'worker-budget-exceeded');
    assert.equal(attempt.retry_policy, SETTLEMENT_TRANSIENT_RETRY_POLICY);
    const measuredDiagnostics = JSON.parse(attempt.diagnostics_json);
    assert.equal(measuredDiagnostics.taskName, 'land-verified-dead-owner-run-branch');
    assert.equal(measuredDiagnostics.lane, 'recovery');
    assert.ok(measuredDiagnostics.repositoryQueueDepthAheadAtEnqueue >= 3);
    assert.ok(measuredDiagnostics.queueWaitMs >= 100);
    assert.ok(measuredDiagnostics.workerWaitMs >= measuredDiagnostics.queueWaitMs);
    assert.ok(Number.isFinite(measuredDiagnostics.gitProcessRunMs));
    assert.ok(measuredDiagnostics.gitProcessRunMs > 0);
    assert.ok(measuredDiagnostics.gitProcessesCompleted > 0);
    assert.ok(Number.isFinite(measuredDiagnostics.taskNonGitRunMs));
    assert.equal(typeof measuredDiagnostics.blockedOnGitLock, 'boolean');

    const recoveryStartedAtMs = performance.now();
    const recovered = await settleVerifiedDeadOwnerRows({ ...settleOptions(f), runGit: directProbeGit });
    const recoveryRunMs = Math.round(performance.now() - recoveryStartedAtMs);
    assert.equal(recovered.settled.length, 1, JSON.stringify(recovered));
    assert.ok(recoveryRunMs < 30_000, `recovery exceeded its run budget (${recoveryRunMs}ms)`);
    const reconciledAttempt = f.db.prepare(`SELECT * FROM settlement_reconciliation_attempts
      WHERE queue_row_id = 6567 AND recorded_hash = ?`).get(recordedHash);
    assert.equal(reconciledAttempt.state, 'reconciled');
    assert.equal(reconciledAttempt.diagnostics_json, null);
    assert.equal(reconciledAttempt.retry_policy, null);
    assert.equal(git(f.repo, ['merge-base', '--is-ancestor', recordedHash, 'master']).status, 0);
    const defaultJobsRemainingAfterRecovery = gitExecutorDiagnostics().pendingByLabel['settlement-contention-fixture'] || 0;
    assert.ok(defaultJobsRemainingAfterRecovery > 0,
      'the recovery lane should settle before the same-repository default backlog drains');
    await Promise.all(contendingJobs);
    t.diagnostic(JSON.stringify({
      budgetExceeded: measuredDiagnostics,
      retryPolicy: attempt.retry_policy,
      nextSweepSettledRows: recovered.settled.length,
      recoveryRunMs,
      defaultJobsRemainingAfterRecovery,
    }));
  } finally {
    await resetGitExecutorForTests();
    await new Promise(resolveDelay => setTimeout(resolveDelay, 2_500));
    f.close();
  }
});
