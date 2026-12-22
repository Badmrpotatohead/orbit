import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from './helpers/sqlite.mjs';

import { claimPromptForRunnerWithDb } from '../src/queue.js';
import {
  clearRetryableRunOwnerProcess,
  clearRunOwnerProcess,
  defaultRunGitAsync,
  ensureRunLifecycleSchema,
  getRunLifecycle,
  makeIsolationClaimHook,
  provisionDependencyPool,
  provisionRunWorktree,
  recoverStaleRunBranch,
  retireUnregisteredRunOwnership,
  transitionRunLifecycle,
} from '../src/worktree-run-isolation.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import { countCapWorktrees } from '../src/worktree-run-isolation.js';
import {
  ensureIntegrationTransactionSchema,
  janitorIntegrationTransactions,
  listGenuinelyInFlightIntegrationTransactions,
} from '../src/worktree-run-integration.js';
import {
  recoverQueueRowBeforeClaim,
  runSettlementJanitor,
} from '../src/worktree-recovery-spine.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { insertClaimedLaunchAttempt } from '../src/launch-attempt-settlement.js';
import {
  SLOT_RECONCILER_FAILURE_POINTS,
  reconcileSlotOwnershipInvariant,
} from '../src/slot-ownership-reconciler.js';

function git(cwd, args, { allowFailure = false, env = {} } = {}) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: process.platform === 'win32',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
  });
  if (!allowFailure) assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return { status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
}

function promptsSchema(db) {
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT, prompt_number TEXT, content TEXT,
    sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER,
    claimed_by TEXT, launch_attempt_id TEXT, expected_worktree TEXT,
    launch_state TEXT, launch_stage TEXT, launch_stage_started_at TEXT,
    launch_stage_deadline_at TEXT, launch_stage_reason TEXT,
    lease_started_at TEXT, source_queue_id INTEGER, started_at TEXT,
    owner_pid INTEGER, owner_session_id TEXT, state_entered_at TEXT,
    state_deadline_at TEXT, next_recheck_at TEXT, error TEXT, stderr TEXT,
    completed_at TEXT, finalizing_started_at TEXT,
    commit_verified_hash TEXT, commit_verified_at TEXT, reported_commit_hash TEXT, terminal_reason TEXT
  ); CREATE TABLE subtasks (queue_entry_id INTEGER, worktree TEXT);`);
}

function fixture(prefix = 'orbit-6048-') {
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
  promptsSchema(db);
  return { root, repo, db, baseline: git(repo, ['rev-parse', 'HEAD']).stdout.toLowerCase(), close() { try { db.close(); } catch {} rmSync(root, { recursive: true, force: true }); } };
}

function ownershipHook(f, rowId, extra = {}) {
  return makeIsolationClaimHook({
    slug: 'orbit', projectRoot: f.repo, canonicalRef: 'refs/heads/master',
    baselineCommit: f.baseline, ...extra,
  })(f.db, rowId);
}

function terminalConflictFixture(rowId, { status = 'finalizing_blocked' } = {}) {
  const f = fixture(`orbit-6300-terminal-conflict-${rowId}-`);
  writeFileSync(join(f.repo, 'package.json'), '{"name":"terminal-conflict-pool","version":"1.0.0","type":"module"}\n');
  writeFileSync(join(f.repo, 'package-lock.json'), '{"lockfileVersion":3}\n');
  writeFileSync(join(f.repo, 'provision.mjs'), "import { mkdirSync } from 'node:fs'; mkdirSync('node_modules', { recursive: true });\n");
  git(f.repo, ['add', '--', 'package.json', 'package-lock.json', 'provision.mjs']);
  git(f.repo, ['commit', '-m', 'pool fixture']);
  f.baseline = git(f.repo, ['rev-parse', 'HEAD']).stdout.toLowerCase();
  const worktreeConfig = {
    dependencyMode: 'pool', canarySlots: 1, nativeModules: [],
    provision: { command: process.execPath, args: ['provision.mjs'], timeoutMs: 30_000 },
  };
  provisionDependencyPool({ db: f.db, slug: 'orbit', projectRoot: f.repo, baselineCommit: f.baseline, worktreeConfig });
  f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'orbit', 'launching', '{}')").run(rowId);
  const ownership = ownershipHook(f, rowId, { dependencyMode: 'pool', poolSlotLimit: 1 });
  const provisioned = provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership, worktreeConfig });
  assert.equal(provisioned.pooled, true);
  writeFileSync(join(ownership.worktreePath, 'canary-contended.md'), `losing work for q${rowId}\n`);
  git(ownership.worktreePath, ['add', '--', 'canary-contended.md']);
  git(ownership.worktreePath, ['commit', '-m', `conflict loser q${rowId}`]);
  const losingCommit = git(ownership.worktreePath, ['rev-parse', 'HEAD']).stdout.toLowerCase();
  f.db.prepare(`UPDATE prompts SET status = ?, owner_pid = NULL,
    terminal_reason = 'run_branch_conflict' WHERE id = ?`).run(status, rowId);
  f.db.prepare(`UPDATE worktree_run_lifecycle SET state = ?, owner_pid = NULL,
    owner_process_started_at = NULL WHERE queue_row_id = ?`).run(RUN_LIFECYCLE_STATES.CONFLICT, rowId);
  f.db.prepare(`UPDATE worktree_dependency_pool SET owner_pid = NULL,
    owner_process_started_at = NULL WHERE owner_queue_row_id = ?`).run(rowId);
  return { f, ownership, worktreeConfig, losingCommit };
}

async function fixtureSlotProtection({ candidate, detectWorktreeProcesses }) {
  const scan = await detectWorktreeProcesses({ worktreePath: candidate.worktreePath });
  return {
    rootedService: Array.isArray(scan?.processes) && scan.processes.length > 0,
    processes: scan?.processes || [],
    unintegrated: false,
    diagnostics: (scan?.diagnostics || []).map(item => item.error || String(item)),
  };
}

test('queue runner and both watchdogs share one dispatch claim and phase-0 recovery path', () => {
  const serverSource = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
  const spawnSource = readFileSync(join(process.cwd(), 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
  const spineSource = readFileSync(join(process.cwd(), 'src', 'worktree-recovery-spine.js'), 'utf8');
  const source = `${serverSource}\n${spawnSource}\n${spineSource}`;
  assert.match(source, /spawnClaudeCode\(slug, 'watchdog'\)/);
  assert.match(source, /spawnClaudeCode\(slug, 'stale-watchdog'\)/);
  assert.match(source, /(?:_runSettlementJanitor|runSettlementJanitor)\([\s\S]*?(?:const orphanRecovery = queueRecoverOrphanedLaunchLeases\(\)|reconcileSlotOwnershipInvariant)/);
  assert.match(source, /if \(preClaimRow\?\.id && _isolationClaimHook\)[\s\S]*?_recoverQueueRowBeforeClaim\(/);
  assert.match(source, /integrated_commit_not_on_origin/);
  assert.match(source, /_surfaceCompletedIntegrationReachability\(_settlementRecovery\)/);
});

test('claim-hook failure after slot assignment rolls the queue claim and slot back in the same transaction', () => {
  const db = new DatabaseSync(':memory:');
  promptsSchema(db);
  ensureRunLifecycleSchema(db);
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (1, 'orbit', 'pending', '{}')").run();
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, created_at, updated_at)
    VALUES ('orbit', 1, 'C:/fake/slot-1', 'available', 'x', 'x')`).run();
  const result = claimPromptForRunnerWithDb(db, 1, {
    source: 'queue-runner',
    isolationClaimHook(d, rowId) {
      d.prepare("UPDATE worktree_dependency_pool SET state = 'owned', owner_queue_row_id = ? WHERE slug = 'orbit' AND slot_id = 1").run(rowId);
      throw new Error('synthetic post-slot failure');
    },
  });
  assert.equal(result.ok, false);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 1').get().status, 'pending');
  const slot = db.prepare('SELECT state, owner_queue_row_id FROM worktree_dependency_pool WHERE slot_id = 1').get();
  assert.equal(slot.state, 'available');
  assert.equal(slot.owner_queue_row_id, null);
  db.close();
});

test('NULL lifecycle ownership older than 120 seconds is dead and retires', async () => {
  const f = fixture('orbit-6048-null-owner-');
  try {
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (2, 'orbit', 'retrying', '{}')").run();
    const ownership = ownershipHook(f, 2);
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
    f.db.prepare("UPDATE worktree_run_lifecycle SET owner_pid = NULL, owner_process_started_at = NULL, updated_at = '2000-01-01T00:00:00.000Z' WHERE queue_row_id = 2").run();
    const result = await retireUnregisteredRunOwnership({ db: f.db, projectRoot: f.repo, queueRowId: 2, now: Date.now(), nullOwnerGraceMs: 120_000 });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(getRunLifecycle(f.db, 2).state, RUN_LIFECYCLE_STATES.CLEANED);
  } finally { f.close(); }
});

test('q831 concurrent pre-claim recovery cannot abandon a newly active launch', async () => {
  const f = fixture('orbit-q831-preclaim-race-');
  try {
    const launchAttemptId = 'attempt-q831-active';
    f.db.prepare(`INSERT INTO prompts (id, project, status, metadata, launch_attempt_id)
      VALUES (831, 'orbit', 'launching', '{}', ?)`).run(launchAttemptId);
    insertClaimedLaunchAttempt(f.db, { queueRowId: 831, launchAttemptId });
    const hook = makeIsolationClaimHook({
      slug: 'orbit',
      projectRoot: f.repo,
      canonicalRef: 'refs/heads/master',
      baselineCommit: f.baseline,
    });
    hook(f.db, 831);
    const beforeLifecycle = getRunLifecycle(f.db, 831);
    const beforeAttempt = f.db.prepare(
      'SELECT launch_attempt_id, state FROM prompt_launch_attempts WHERE queue_row_id = 831',
    ).get();
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 831').get().status, 'launching');
    assert.equal(beforeAttempt.state, 'claimed');

    const recovered = await recoverQueueRowBeforeClaim({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 831,
      verifyOwner: async () => assert.fail('an active launch must not reach owner recovery'),
    });

    assert.deepEqual(recovered, {
      ok: true,
      retired: false,
      reason: 'row-no-longer-retryable',
      currentStatus: 'launching',
      activeLaunchAttemptId: beforeAttempt.launch_attempt_id,
    });
    const afterLifecycle = getRunLifecycle(f.db, 831);
    const afterAttempt = f.db.prepare(
      'SELECT launch_attempt_id, state FROM prompt_launch_attempts WHERE queue_row_id = 831',
    ).get();
    assert.equal(afterAttempt.state, 'claimed');
    assert.equal(afterAttempt.launch_attempt_id, beforeAttempt.launch_attempt_id);
    assert.equal(afterLifecycle.state, beforeLifecycle.state);
    assert.equal(afterLifecycle.ownership.runToken, beforeLifecycle.ownership.runToken);
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 831').get().status, 'launching');
  } finally { f.close(); }
});

test('q831 stale precheck cannot clear an owner after the row becomes active', () => {
  const f = fixture('orbit-q831-stale-owner-clear-');
  try {
    const rowId = 832;
    const launchAttemptId = 'attempt-q832-cross-process';
    f.db.prepare(`INSERT INTO prompts (id, project, status, metadata, launch_attempt_id)
      VALUES (?, 'orbit', 'launching', '{}', ?)`).run(rowId, launchAttemptId);
    insertClaimedLaunchAttempt(f.db, { queueRowId: rowId, launchAttemptId });
    const ownership = ownershipHook(f, rowId);
    const lifecycle = getRunLifecycle(f.db, rowId);

    const clear = clearRetryableRunOwnerProcess(f.db, rowId, {
      expectedOwnerPid: lifecycle.owner_pid,
      expectedOwnerProcessStartedAt: lifecycle.owner_process_started_at,
      expectedRunToken: ownership.runToken,
    });
    assert.deepEqual(clear, { ok: false, cleared: false, reason: 'row-no-longer-retryable' });
    assert.equal(getRunLifecycle(f.db, rowId).owner_pid, lifecycle.owner_pid,
      'a stale recovery precheck must not clear the active launch owner');

    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = ?').get(rowId).status, 'launching');
    assert.equal(f.db.prepare(`SELECT state FROM prompt_launch_attempts
      WHERE queue_row_id = ? AND launch_attempt_id = ?`).get(rowId, launchAttemptId).state, 'claimed');
    assert.equal(getRunLifecycle(f.db, rowId).ownership.runToken, ownership.runToken);
  } finally { f.close(); }
});

test('Prompt #6345: quarantined stale worktree is parked so the next pending row can claim', async () => {
  const f = fixture('orbit-6345-quarantine-');
  try {
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (40, 'orbit', 'pending', '{}'), (41, 'orbit', 'pending', '{}')").run();
    const ownership = ownershipHook(f, 40);
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
    mkdirSync(join(ownership.worktreePath, 'node_modules', 'unexpected'), { recursive: true });
    f.db.prepare("UPDATE worktree_run_lifecycle SET owner_pid = 999999, owner_process_started_at = '999999:1' WHERE queue_row_id = 40").run();

    const recovered = await recoverQueueRowBeforeClaim({
      db: f.db, projectRoot: f.repo, queueRowId: 40,
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.releasedFromDispatch, true);
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 40').get().status, 'finalizing_blocked');
    assert.equal(getRunLifecycle(f.db, 40).state, RUN_LIFECYCLE_STATES.ORPHANED);
    assert.equal(existsSync(ownership.worktreePath), true);

    const claimed = claimPromptForRunnerWithDb(f.db, 41, { source: 'queue-runner' });
    assert.equal(claimed.ok, true);
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 41').get().status, 'launching');
  } finally { f.close(); }
});

test('inline provisioning deletes empty stale refs, salvages committed refs, and never touches a running row', async () => {
  const f = fixture('orbit-6048-branches-');
  try {
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata, launch_attempt_id) VALUES (3, 'orbit', 'launching', '{}', 'a3')").run();
    const emptyOwnership = ownershipHook(f, 3);
    git(f.repo, ['branch', emptyOwnership.runBranch, f.baseline]);
    assert.equal(provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership: emptyOwnership }).worktreePath, emptyOwnership.worktreePath);

    f.db.prepare("INSERT INTO prompts (id, project, status, metadata, launch_attempt_id) VALUES (4, 'orbit', 'launching', '{}', 'a4')").run();
    const committedOwnership = ownershipHook(f, 4);
    const tree = git(f.repo, ['rev-parse', `${f.baseline}^{tree}`]).stdout;
    const commit = git(f.repo, ['commit-tree', tree, '-p', f.baseline, '-m', 'salvage me'], { env: {
      GIT_AUTHOR_NAME: 'Orbit Test', GIT_AUTHOR_EMAIL: 'orbit-test@example.invalid',
      GIT_COMMITTER_NAME: 'Orbit Test', GIT_COMMITTER_EMAIL: 'orbit-test@example.invalid',
    } }).stdout;
    git(f.repo, ['update-ref', `refs/heads/${committedOwnership.runBranch}`, commit]);
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership: committedOwnership });
    const branchRecovery = JSON.parse(f.db.prepare('SELECT metadata FROM prompts WHERE id = 4').get().metadata).worktreeRunBranchRecovery;
    assert.equal(branchRecovery.action, 'salvaged');
    assert.match(branchRecovery.branch, /^salvage\/q4-/);
    assert.equal(git(f.repo, ['rev-parse', branchRecovery.branch]).stdout, commit);
    assert.equal(git(f.repo, ['rev-parse', committedOwnership.runBranch]).stdout, f.baseline);

    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (5, 'orbit', 'running', '{}')").run();
    const runningOwnership = { ...committedOwnership, queueRowId: 5, runBranch: 'run/q5', worktreePath: join(f.repo, '.worktrees', 'run-q5') };
    git(f.repo, ['update-ref', 'refs/heads/run/q5', commit]);
    const untouched = await recoverStaleRunBranch({ db: f.db, projectRoot: f.repo, queueRowId: 5, ownership: runningOwnership });
    assert.equal(untouched.action, 'untouched-active');
    assert.equal(git(f.repo, ['rev-parse', 'run/q5']).stdout, commit);
  } finally { f.close(); }
});

test('dead exact-identity pool owner is released and the next dispatch claims and launches', async () => {
  const f = fixture('orbit-6048-dead-slot-');
  try {
    writeFileSync(join(f.repo, 'package.json'), '{"name":"recovery-pool","version":"1.0.0","type":"module"}\n');
    writeFileSync(join(f.repo, 'package-lock.json'), '{"lockfileVersion":3}\n');
    writeFileSync(join(f.repo, 'provision.mjs'), "import { mkdirSync } from 'node:fs'; mkdirSync('node_modules', { recursive: true });\n");
    git(f.repo, ['add', '--', 'package.json', 'package-lock.json', 'provision.mjs']);
    git(f.repo, ['commit', '-m', 'pool fixture']);
    f.baseline = git(f.repo, ['rev-parse', 'HEAD']).stdout.toLowerCase();
    const worktreeConfig = {
      dependencyMode: 'pool', canarySlots: 1, nativeModules: [],
      provision: { command: process.execPath, args: ['provision.mjs'], timeoutMs: 30_000 },
    };
    provisionDependencyPool({ db: f.db, slug: 'orbit', projectRoot: f.repo, baselineCommit: f.baseline, worktreeConfig });
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (30, 'orbit', 'retrying', '{}')").run();
    const staleOwnership = ownershipHook(f, 30, { dependencyMode: 'pool', poolSlotLimit: 1 });
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership: staleOwnership, worktreeConfig });
    f.db.prepare("UPDATE worktree_run_lifecycle SET owner_pid = 999999, owner_process_started_at = '999999:1' WHERE queue_row_id = 30").run();
    f.db.prepare("UPDATE worktree_dependency_pool SET owner_pid = 999999, owner_process_started_at = '999999:1' WHERE owner_queue_row_id = 30").run();

    const recovered = await recoverQueueRowBeforeClaim({
      db: f.db, projectRoot: f.repo, queueRowId: 30, worktreeConfig,
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
    });
    assert.equal(recovered.ok, true);
    assert.equal(f.db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = 1').get().state, 'available');

    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (31, 'orbit', 'launching', '{}')").run();
    const nextOwnership = ownershipHook(f, 31, { dependencyMode: 'pool', poolSlotLimit: 1 });
    assert.equal(nextOwnership.slotId, 1);
    const launched = provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership: nextOwnership, worktreeConfig });
    assert.equal(launched.pooled, true);
  } finally { f.close(); }
});

test('integration janitor closes abandoned terminal ordering debris and preserves an exact live worker', async () => {
  const db = new DatabaseSync(':memory:');
  promptsSchema(db);
  ensureIntegrationTransactionSchema(db);
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (10, 'orbit', 'partial', '{}'), (11, 'orbit', 'finalizing', '{}')").run();
  const insert = db.prepare(`INSERT INTO run_integration_transactions
    (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
     state, created_at, updated_at, worker_pid, worker_process_started_at)
    VALUES (?, 'orbit', 'refs/heads/master', ?, ?, ?, 'planned', ?, ?, ?, ?)`);
  insert.run(10, 'run/q10', 'a'.repeat(40), 'b'.repeat(40), '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', 101, '101:1');
  insert.run(11, 'run/q11', 'c'.repeat(40), 'd'.repeat(40), '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', 202, '202:2');
  const result = await janitorIntegrationTransactions({
    db,
    verifyOwner: async ({ pid }) => pid === 202 ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS : PROCESS_IDENTITY_RESULTS.DEAD,
  });
  assert.deepEqual(result.closed, [10]);
  assert.deepEqual(result.live, [11]);
  assert.equal(db.prepare('SELECT state FROM run_integration_transactions WHERE queue_row_id = 10').get().state, 'failed');
  assert.equal(db.prepare('SELECT completed_at FROM run_integration_transactions WHERE queue_row_id = 11').get().completed_at, null);
  assert.deepEqual(listGenuinelyInFlightIntegrationTransactions(db, 'orbit').map(row => row.queue_row_id), [11]);
  db.close();
});

test('terminal-owned dependency slot with no pid is released after a clear worktree scan', async () => {
  const db = new DatabaseSync(':memory:');
  promptsSchema(db);
  ensureRunLifecycleSchema(db);
  ensureIntegrationTransactionSchema(db);
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (12, 'orbit', 'failed', '{}')").run();
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token,
     owner_pid, owner_process_started_at, created_at, updated_at)
    VALUES ('orbit', 1, 'C:/fake/orphan-slot', 'owned', 12, 'dead-token', NULL, NULL, 'x', 'x')`).run();
  const result = await runSettlementJanitor({
    db,
    verifyOwner: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
    inspectSlotProtection: fixtureSlotProtection,
    prepareSlotRelease: async () => {},
    detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
  });
  assert.deepEqual(result.releasedOrphanSlots, [{ slug: 'orbit', slotId: 1 }]);
  const slot = db.prepare('SELECT state, owner_queue_row_id FROM worktree_dependency_pool WHERE slot_id = 1').get();
  assert.equal(slot.state, 'available');
  assert.equal(slot.owner_queue_row_id, null);
  db.close();
});

test('dead-owner finalizing_blocked conflict preserves the losing commit and releases its physical slot', async () => {
  const { f, ownership, worktreeConfig, losingCommit } = terminalConflictFixture(6077);
  const options = {
    db: f.db,
    projectRootsBySlug: { orbit: f.repo },
    worktreeConfigsBySlug: { orbit: worktreeConfig },
    checkCompletedIntegrationReachability: false,
    verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
    detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
  };
  try {
    const before = {
      prompt: f.db.prepare('SELECT status FROM prompts WHERE id = 6077').get().status,
      slot: { ...f.db.prepare(`SELECT state, owner_queue_row_id, owner_run_token, owner_pid,
        owner_process_started_at FROM worktree_dependency_pool WHERE slot_id = 1`).get() },
      lifecycle: getRunLifecycle(f.db, 6077).state,
    };
    assert.equal(before.prompt, 'finalizing_blocked');
    assert.equal(before.slot.state, 'owned');
    assert.equal(before.slot.owner_queue_row_id, 6077);
    assert.equal(before.lifecycle, RUN_LIFECYCLE_STATES.CONFLICT);

    const result = await runSettlementJanitor(options);
    assert.deepEqual(result.releasedOrphanSlots, [{ slug: 'orbit', slotId: 1 }]);
    assert.ok(result.slotOwnershipReconciliation.repaired.some(repair => repair.queueRowId === 6077));
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 6077').get().status, 'finalizing_blocked');
    const recoveryRefs = git(f.repo, ['for-each-ref', '--format=%(refname)', 'refs/orbit/recovery/q6077/']).stdout.split(/\r?\n/).filter(Boolean);
    assert.equal(recoveryRefs.length, 1);
    assert.equal(git(f.repo, ['rev-parse', `${recoveryRefs[0]}^{commit}`]).stdout.toLowerCase(), losingCommit);
    assert.equal(git(f.repo, ['rev-parse', `refs/heads/${ownership.runBranch}^{commit}`]).stdout.toLowerCase(), losingCommit);
    assert.equal(git(ownership.worktreePath, ['rev-parse', 'HEAD']).stdout.toLowerCase(), f.baseline);
    const reclaimedSlot = { ...f.db.prepare(`SELECT state, owner_queue_row_id, owner_run_token, owner_pid,
      owner_process_started_at FROM worktree_dependency_pool WHERE slot_id = 1`).get() };
    assert.deepEqual(reclaimedSlot, {
      state: 'available', owner_queue_row_id: null, owner_run_token: null,
      owner_pid: null, owner_process_started_at: null,
    });
    assert.equal(getRunLifecycle(f.db, 6077).state, RUN_LIFECYCLE_STATES.CLEANED);

    const second = await runSettlementJanitor(options);
    assert.deepEqual(second.releasedOrphanSlots, []);
    assert.equal(second.slotOwnershipReconciliation.repaired.length, 0);
    assert.equal(git(f.repo, ['rev-parse', `${recoveryRefs[0]}^{commit}`]).stdout.toLowerCase(), losingCommit);
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 6077').get().status, 'finalizing_blocked');
  } finally { f.close(); }
});

test('terminal conflict preservation failure retains ownership and all losing work', async () => {
  const { f, ownership, worktreeConfig, losingCommit } = terminalConflictFixture(6079);
  let failedRecoveryWrite = false;
  const failRecoveryRefWrite = async (cwd, args, options) => {
    if (args[0] === 'update-ref' && String(args[1] || '').startsWith('refs/orbit/recovery/q6079/')) {
      failedRecoveryWrite = true;
      return { ok: false, status: 1, stdout: '', stderr: 'synthetic recovery ref failure' };
    }
    return defaultRunGitAsync(cwd, args, options);
  };
  try {
    const result = await runSettlementJanitor({
      db: f.db,
      projectRootsBySlug: { orbit: f.repo },
      worktreeConfigsBySlug: { orbit: worktreeConfig },
      checkCompletedIntegrationReachability: false,
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
      detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
      runGit: failRecoveryRefWrite,
    });
    assert.equal(failedRecoveryWrite, true);
    assert.equal(result.slotOwnershipReconciliation.repaired.length, 0);
    assert.equal(result.slotOwnershipReconciliation.retained[0].reason, 'repair-failed');
    assert.equal(f.db.prepare(`SELECT divergence_class FROM worktree_slot_ownership_escalations
      WHERE queue_row_id = 6079 AND status = 'open'`).get().divergence_class, 'worktree-inspection-uncertain');
    const retainedSlot = { ...f.db.prepare(`SELECT state, owner_queue_row_id, owner_run_token
      FROM worktree_dependency_pool WHERE slot_id = 1`).get() };
    assert.deepEqual(retainedSlot, {
      state: 'owned', owner_queue_row_id: 6079, owner_run_token: ownership.runToken,
    });
    assert.equal(getRunLifecycle(f.db, 6079).state, RUN_LIFECYCLE_STATES.CONFLICT);
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 6079').get().status, 'finalizing_blocked');
    assert.equal(git(f.repo, ['rev-parse', `refs/heads/${ownership.runBranch}^{commit}`]).stdout.toLowerCase(), losingCommit);
    assert.equal(git(ownership.worktreePath, ['rev-parse', 'HEAD']).stdout.toLowerCase(), losingCommit);
  } finally { f.close(); }
});

test('terminal conflict repair failure points never discard the losing commit', async () => {
  for (const [index, failurePoint] of SLOT_RECONCILER_FAILURE_POINTS.entries()) {
    const rowId = 6080 + index;
    const { f, ownership, losingCommit } = terminalConflictFixture(rowId);
    let injected = false;
    try {
      await assert.rejects(reconcileSlotOwnershipInvariant({
        db: f.db,
        projectRootsBySlug: { orbit: f.repo },
        graceMs: 0,
        verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
        detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
        failureInjector(point) {
          if (!injected && point === failurePoint) {
            injected = true;
            throw new Error(`injected ${failurePoint}`);
          }
        },
      }), new RegExp(`injected ${failurePoint}`));
      assert.equal(injected, true, `${failurePoint} must be reachable`);
      assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = ?').get(rowId).status, 'finalizing_blocked');
      assert.equal(git(f.repo, ['rev-parse', `refs/heads/${ownership.runBranch}^{commit}`]).stdout.toLowerCase(), losingCommit);

      const slot = f.db.prepare(`SELECT state, owner_queue_row_id
        FROM worktree_dependency_pool WHERE slot_id = 1`).get();
      const lifecycle = getRunLifecycle(f.db, rowId);
      const retired = slot.state === 'available' && slot.owner_queue_row_id == null
        && lifecycle.state === RUN_LIFECYCLE_STATES.CLEANED;
      const retained = slot.state === 'owned' && Number(slot.owner_queue_row_id) === rowId
        && lifecycle.state === RUN_LIFECYCLE_STATES.CONFLICT;
      assert.equal(retired || retained, true, `${failurePoint} must leave an atomic ownership pair`);

      const worktreeHead = git(ownership.worktreePath, ['rev-parse', 'HEAD']).stdout.toLowerCase();
      if (worktreeHead !== losingCommit) {
        const recoveryRefs = git(f.repo, ['for-each-ref', '--format=%(refname)', `refs/orbit/recovery/q${rowId}/`]).stdout.split(/\r?\n/).filter(Boolean);
        assert.ok(recoveryRefs.some(ref => git(f.repo, ['rev-parse', `${ref}^{commit}`]).stdout.toLowerCase() === losingCommit),
          `${failurePoint} must preserve the detached losing commit on a recovery ref`);
      }
    } finally { f.close(); }
  }
});

test('dependency pool reclaim proves identity, bounds null owners, blocks rooted processes, and logs evidence', async () => {
  const db = new DatabaseSync(':memory:');
  promptsSchema(db);
  ensureRunLifecycleSchema(db);
  ensureIntegrationTransactionSchema(db);
  const old = '2000-01-01T00:00:00.000Z';
  const recent = new Date().toISOString();
  for (const [id, status] of [[62011, 'running'], [62012, 'running'], [62013, 'running'], [62014, 'running'], [62015, 'failed']]) {
    db.prepare('INSERT INTO prompts (id, project, status, metadata) VALUES (?, ?, ?, ?)').run(id, 'orbit', status, '{}');
  }
  const insert = db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token,
     owner_pid, owner_process_started_at, created_at, updated_at)
    VALUES ('orbit', ?, ?, 'owned', ?, ?, ?, ?, ?, ?)`);
  insert.run(1, '/pool/dead', 62011, 'dead', 111, '111:start', old, old);
  insert.run(2, '/pool/null-expired', 62012, 'null-expired', null, null, old, old);
  insert.run(3, '/pool/live', 62013, 'live', 333, '333:start', old, old);
  insert.run(4, '/pool/rooted', 62014, 'rooted', 444, '444:start', old, old);
  insert.run(5, '/pool/null-terminal', 62015, 'null-terminal', null, null, recent, recent);

  const identityCalls = [];
  const logs = [];
  const result = await runSettlementJanitor({
    db,
    now: Date.now(),
    nullOwnerGraceMs: 120_000,
    verifyOwner: async request => {
      identityCalls.push(request);
      if (request.pid === 333) return PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS;
      if (request.pid === 111) return PROCESS_IDENTITY_RESULTS.PID_REUSED;
      return PROCESS_IDENTITY_RESULTS.DEAD;
    },
    inspectSlotProtection: fixtureSlotProtection,
    prepareSlotRelease: async () => {},
    detectWorktreeProcesses: async ({ worktreePath }) => worktreePath === '/pool/rooted'
      ? { processes: [{ pid: 9879, command: 'electron', cwd: worktreePath }], diagnostics: [] }
      : { processes: [], diagnostics: [] },
    log: message => logs.push(message),
  });

  assert.deepEqual(result.releasedOrphanSlots, [
    { slug: 'orbit', slotId: 1 },
    { slug: 'orbit', slotId: 2 },
    { slug: 'orbit', slotId: 5 },
  ]);
  const states = db.prepare('SELECT slot_id, state, owner_queue_row_id, owner_pid FROM worktree_dependency_pool ORDER BY slot_id').all()
    .map(row => ({ ...row }));
  assert.deepEqual(states, [
    { slot_id: 1, state: 'available', owner_queue_row_id: null, owner_pid: null },
    { slot_id: 2, state: 'available', owner_queue_row_id: null, owner_pid: null },
    { slot_id: 3, state: 'owned', owner_queue_row_id: 62013, owner_pid: 333 },
    { slot_id: 4, state: 'owned', owner_queue_row_id: 62014, owner_pid: 444 },
    { slot_id: 5, state: 'available', owner_queue_row_id: null, owner_pid: null },
  ]);
  assert.ok(identityCalls.some(call => call.pid === 111 && call.expectedStartedAt === '111:start'));
  assert.ok(identityCalls.some(call => call.pid === 333 && call.expectedStartedAt === '333:start'));
  assert.ok(logs.some(line => line.includes('repaired slug=orbit slot=1 queue=62011')));
  assert.ok(logs.some(line => line.includes('repaired slug=orbit slot=2 queue=62012')));
  assert.ok(logs.some(line => line.includes('repaired slug=orbit slot=5 queue=62015')));
  assert.ok(result.slotOwnershipReconciliation.divergenceCounts['dead-owner-pid'] >= 2);
  assert.ok(result.slotOwnershipReconciliation.divergenceCounts['null-owner-pid'] >= 2);
  assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM worktree_slot_ownership_escalations
    WHERE status = 'open' AND divergence_class = 'rooted-service' AND slot_id = 4`).get().count, 1);
  db.close();
});

test('live owner keeps a finalizing_blocked dependency slot', async () => {
  const db = new DatabaseSync(':memory:');
  promptsSchema(db);
  ensureRunLifecycleSchema(db);
  ensureIntegrationTransactionSchema(db);
  db.prepare(`INSERT INTO prompts (id, project, status, metadata, owner_pid)
    VALUES (6078, 'orbit', 'finalizing_blocked', '{}', 4242)`).run();
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token,
     owner_pid, owner_process_started_at, created_at, updated_at)
    VALUES ('orbit', 1, 'C:/fake/live-slot', 'owned', 6078, 'live-blocked-owner',
      4242, '4242:1', 'x', 'x')`).run();

  const result = await runSettlementJanitor({
    db,
    verifyOwner: async () => PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS,
  });

  assert.deepEqual(result.releasedOrphanSlots, []);
  assert.deepEqual(result.restoredLifecycles, []);
  const retainedSlot = db.prepare('SELECT state, owner_queue_row_id FROM worktree_dependency_pool WHERE slot_id = 1').get();
  assert.equal(retainedSlot.state, 'owned');
  assert.equal(retainedSlot.owner_queue_row_id, 6078);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 6078').get().status, 'finalizing_blocked');
  db.close();
});

test('terminal partial row with a missing lifecycle is cleaned instead of retaining a capacity row', async () => {
  const f = fixture('orbit-6048-resume-');
  try {
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata, prompt_number, content) VALUES (20, 'orbit', 'partial', '{}', '6048', 'resume fixture')").run();
    const ownership = ownershipHook(f, 20);
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
    transitionRunLifecycle(f.db, 20, RUN_LIFECYCLE_STATES.RUNNING);
    writeFileSync(join(ownership.worktreePath, 'recovered.txt'), 'recovered\n');
    git(ownership.worktreePath, ['add', '--', 'recovered.txt']);
    git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #6048 — recovered']);
    const runCommit = git(f.repo, ['rev-parse', ownership.runBranch]).stdout.toLowerCase();
    f.db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = 20').run(runCommit);
    f.db.prepare('DELETE FROM worktree_run_lifecycle WHERE queue_row_id = 20').run();

    writeFileSync(join(f.repo, 'canonical-moved.txt'), 'new tip\n');
    git(f.repo, ['add', '--', 'canonical-moved.txt']);
    git(f.repo, ['commit', '-m', 'move canonical tip']);
    const movedTip = git(f.repo, ['rev-parse', 'master']).stdout.toLowerCase();

    ensureIntegrationTransactionSchema(f.db);
    f.db.prepare(`INSERT INTO run_integration_transactions
      (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
       state, created_at, updated_at, worker_pid, worker_process_started_at)
      VALUES (20, 'orbit', 'refs/heads/master', ?, ?, ?, 'planned',
        '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', 999999, '999999:1')`)
      .run(ownership.runBranch, runCommit, f.baseline);

    const result = await runSettlementJanitor({
      db: f.db,
      projectRootsBySlug: { orbit: f.repo },
      worktreeConfigsBySlug: { orbit: { dependencyMode: 'none', nativeModules: [] } },
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
    });
    assert.deepEqual(result.restoredLifecycles, [20]);
    assert.deepEqual(result.cleanedTerminalLifecycles, [20]);
    const tx = f.db.prepare('SELECT * FROM run_integration_transactions WHERE queue_row_id = 20').get();
    assert.equal(tx.attempt_number, 1);
    assert.ok(tx.completed_at, 'terminal row transaction is closed in the same janitor poll');
    assert.equal(getRunLifecycle(f.db, 20).state, RUN_LIFECYCLE_STATES.CLEANED);
    assert.equal(git(f.repo, ['rev-parse', 'master']).stdout.toLowerCase(), movedTip);
  } finally { f.close(); }
});

test('evidence-incomplete row with a missing lifecycle is cleaned on the next settlement pass', async () => {
  const f = fixture('orbit-6048-manual-twin-');
  try {
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata, prompt_number, content) VALUES (21, 'orbit', 'evidence_incomplete', '{}', '6048', 'manual twin fixture')").run();
    const ownership = ownershipHook(f, 21);
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
    writeFileSync(join(ownership.worktreePath, 'manually-landed.txt'), 'landed once\n');
    git(ownership.worktreePath, ['add', '--', 'manually-landed.txt']);
    git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #6048 — manual twin']);
    const runCommit = git(f.repo, ['rev-parse', ownership.runBranch]).stdout.toLowerCase();
    f.db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = 21').run(runCommit);

    writeFileSync(join(f.repo, 'canonical-before-manual.txt'), 'move first\n');
    git(f.repo, ['add', '--', 'canonical-before-manual.txt']);
    git(f.repo, ['commit', '-m', 'move canonical before manual integration']);
    git(f.repo, ['cherry-pick', runCommit]);
    const manuallyIntegratedTip = git(f.repo, ['rev-parse', 'master']).stdout.toLowerCase();
    f.db.prepare('DELETE FROM worktree_run_lifecycle WHERE queue_row_id = 21').run();

    ensureIntegrationTransactionSchema(f.db);
    f.db.prepare(`INSERT INTO run_integration_transactions
      (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
       state, created_at, updated_at, completed_at, attempt_number)
      VALUES (21, 'orbit', 'refs/heads/master', ?, ?, ?, 'failed',
        '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', 1)`)
      .run(ownership.runBranch, runCommit, f.baseline);

    const result = await runSettlementJanitor({
      db: f.db,
      projectRootsBySlug: { orbit: f.repo },
      worktreeConfigsBySlug: { orbit: { dependencyMode: 'none', nativeModules: [] } },
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
    });
    assert.deepEqual(result.restoredLifecycles, [21]);
    assert.deepEqual(result.cleanedTerminalLifecycles, [21]);
    assert.equal(git(f.repo, ['rev-parse', 'master']).stdout.toLowerCase(), manuallyIntegratedTip);
    assert.equal(getRunLifecycle(f.db, 21).state, RUN_LIFECYCLE_STATES.CLEANED);
  } finally { f.close(); }
});

test('terminal finalizing lifecycle cleans, while conflict stays preserved and does not consume capacity', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    promptsSchema(db);
    ensureRunLifecycleSchema(db);
    ensureIntegrationTransactionSchema(db);
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (40, 'orbit', 'completed', '{}'), (41, 'orbit', 'failed', '{}')").run();
    const insert = db.prepare(`INSERT INTO worktree_run_lifecycle
      (queue_row_id, slug, state, ownership_json, created_at, updated_at)
      VALUES (?, 'orbit', ?, '{}', 'x', 'x')`);
    insert.run(40, 'finalizing');
    insert.run(41, 'conflict');
    const result = await runSettlementJanitor({ db });
    assert.deepEqual(result.cleanedTerminalLifecycles, [40]);
    assert.equal(getRunLifecycle(db, 40).state, RUN_LIFECYCLE_STATES.CLEANED);
    assert.equal(getRunLifecycle(db, 41).state, RUN_LIFECYCLE_STATES.CONFLICT);
    assert.equal(countCapWorktrees(db, 'orbit'), 0);
  } finally { db.close(); }
});

test('closed integration transaction is excluded from the next janitor pass', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    promptsSchema(db);
    ensureIntegrationTransactionSchema(db);
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (50, 'orbit', 'completed', '{}')").run();
    db.prepare(`INSERT INTO run_integration_transactions
      (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
       state, created_at, updated_at)
      VALUES (50, 'orbit', 'refs/heads/master', 'run/q50', ?, ?, 'planned', 'x', 'x')`)
      .run('a'.repeat(40), 'b'.repeat(40));
    const first = await janitorIntegrationTransactions({ db });
    const second = await janitorIntegrationTransactions({ db });
    assert.deepEqual(first.closed, [50]);
    assert.deepEqual(second.closed, []);
    assert.ok(db.prepare('SELECT completed_at FROM run_integration_transactions WHERE queue_row_id = 50').get().completed_at);
  } finally { db.close(); }
});

test('completed integration missing from origin is flagged, reopened, and keeps its run branch until origin contains it', async () => {
  const f = fixture('orbit-6059-origin-reachability-');
  try {
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata, prompt_number, content) VALUES (60, 'orbit', 'completed', '{}', '6059', 'origin reachability fixture')").run();
    const ownership = ownershipHook(f, 60);
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
    transitionRunLifecycle(f.db, 60, RUN_LIFECYCLE_STATES.RUNNING);
    writeFileSync(join(ownership.worktreePath, 'landed-locally.txt'), 'not remote yet\n');
    git(ownership.worktreePath, ['add', '--', 'landed-locally.txt']);
    git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #6059 — reachability fixture']);
    const runCommit = git(f.repo, ['rev-parse', ownership.runBranch]).stdout.toLowerCase();
    git(f.repo, ['update-ref', 'refs/heads/master', runCommit, f.baseline]);
    git(f.repo, ['update-ref', 'refs/remotes/origin/master', f.baseline]);

    ensureIntegrationTransactionSchema(f.db);
    f.db.prepare(`UPDATE prompts SET run_commit_hash = ?, integrated_commit_hash = ?,
      integration_method = 'fast_forward', integration_push_state = 'pushed', push_confirmed_at = 'legacy-confirmation'
      WHERE id = 60`).run(runCommit, runCommit);
    f.db.prepare(`INSERT INTO run_integration_transactions
      (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
       integrated_commit_hash, integration_method, state, created_at, updated_at, completed_at)
      VALUES (60, 'orbit', 'refs/heads/master', ?, ?, ?, ?, 'fast_forward', 'complete', 'x', 'x', 'x')`)
      .run(ownership.runBranch, runCommit, f.baseline, runCommit);

    const missing = await runSettlementJanitor({
      db: f.db,
      projectRootsBySlug: { orbit: f.repo },
      auditAllCompletedIntegrations: true,
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
    });
    assert.equal(missing.completedIntegrationReachability.length, 1);
    assert.equal(missing.completedIntegrationReachability[0].reachable, false);
    assert.equal(missing.completedIntegrationReachability[0].reason, 'integrated-commit-not-on-origin-canonical');
    assert.equal(git(f.repo, ['show-ref', '--verify', '--quiet', 'refs/heads/run/q60'], { allowFailure: true }).status, 0, 'unpublished run branch remains reachable');
    const reopened = f.db.prepare('SELECT state, completed_at FROM run_integration_transactions WHERE queue_row_id = 60').get();
    assert.equal(reopened.state, 'row_recorded');
    assert.equal(reopened.completed_at, null);
    assert.equal(f.db.prepare('SELECT push_confirmed_at FROM prompts WHERE id = 60').get().push_confirmed_at, null);
    assert.equal(getRunLifecycle(f.db, 60).state, RUN_LIFECYCLE_STATES.CLEANED, 'terminal capacity is released without deleting the branch');

    git(f.repo, ['update-ref', 'refs/remotes/origin/master', runCommit, f.baseline]);
    const published = await runSettlementJanitor({
      db: f.db,
      projectRootsBySlug: { orbit: f.repo },
      verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
    });
    assert.equal(published.completedIntegrationReachability[0].reachable, true);
    assert.ok(f.db.prepare('SELECT push_confirmed_at FROM prompts WHERE id = 60').get().push_confirmed_at);
    assert.equal(f.db.prepare('SELECT state FROM run_integration_transactions WHERE queue_row_id = 60').get().state, 'complete');
    assert.notEqual(git(f.repo, ['show-ref', '--verify', '--quiet', 'refs/heads/run/q60'], { allowFailure: true }).status, 0, 'published branch is retired after remote containment');
  } finally { f.close(); }
});
