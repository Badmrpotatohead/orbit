// Prompt #5960 — an isolated run's own commit must be integrated (not stranded)
// even when its expected_outcome is not 'commit', and slot cleanup must never
// abandon a run branch that still holds unintegrated work.
//
// Ground truth from the incident (blc #1124 / queue row 204): a db_change run
// committed on run/q204, integration never ran (zero transactions), the finalizer
// classified the run's OWN commit as CONCURRENT_CHANGE_UNATTRIBUTED, and slot
// cleanup reported the slot "returned healthy" while deleting the working copy —
// leaving the commit reachable only via `git log --all`.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  makeIsolationClaimHook,
  provisionRunWorktree,
  provisionDependencyPool,
  getRunLifecycle,
  transitionRunLifecycle,
  clearRunOwnerProcess,
  cleanupRunWorktree,
  listDependencyPoolSlots,
  countAvailableDependencyPoolSlots,
} from '../src/worktree-run-isolation.js';
import { integrateIsolatedRun } from '../src/worktree-run-integration.js';
import { buildRunEvidenceFromRunBranch, compareRepositorySnapshot, createRepositorySnapshot, OVERLAP_OUTCOME } from '../src/repository-snapshot.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';

const TEST_ROOT = mkdtempSync(join(tmpdir(), 'orbit-5960-'));
const PREV_HOOKS = process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = '1';
after(() => {
  if (PREV_HOOKS == null) delete process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
  else process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = PREV_HOOKS;
  rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
});

function git(cwd, args, { allowFailure = false } = {}) {
  const childEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' };
  delete childEnv.GIT_INDEX_FILE;
  const configCount = Number.parseInt(String(childEnv.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(configCount) && i < configCount; i += 1) {
    delete childEnv[`GIT_CONFIG_KEY_${i}`];
    delete childEnv[`GIT_CONFIG_VALUE_${i}`];
  }
  delete childEnv.GIT_CONFIG_COUNT;
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  if (!allowFailure) {
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.error?.message || result.stderr || result.stdout}`);
  }
  return { status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
}

function baseRepo(prefix) {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'fixture.txt'), 'base\n');
  git(repo, ['add', '--', 'fixture.txt']);
  git(repo, ['commit', '-m', 'base']);
  const baselineCommit = git(repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
  return { root, repo, baselineCommit };
}

const PROMPTS_DDL = `CREATE TABLE prompts (
  id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, metadata TEXT,
  launch_state TEXT, commit_verified_hash TEXT, commit_verified_at TEXT,
  reported_commit_hash TEXT, run_commit_hash TEXT, integrated_commit_hash TEXT,
  integration_method TEXT, integration_base_hash TEXT, integrated_at TEXT,
  integration_push_state TEXT,
  push_confirmed_at TEXT, expected_outcome TEXT, terminal_reason TEXT,
  sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER
)`;

test('DEFECT 1: a db_change isolated run that commits is integrated off its run branch tip — a real transaction lands and canonical contains the work', async () => {
  const { root, repo, baselineCommit } = baseRepo('defect1-');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(PROMPTS_DDL);
    // expected_outcome db_change and NO commit hash recorded on the row — exactly
    // the state that made the finalizer skip integration and misclassify the work.
    db.prepare("INSERT INTO prompts (id, project, status, metadata, expected_outcome) VALUES (204, 'canary', 'running', '{}', 'db_change')").run();
    const hook = makeIsolationClaimHook({ slug: 'canary', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit });
    hook(db, 204);
    const ownership = getRunLifecycle(db, 204).ownership;
    provisionRunWorktree({ db, projectRoot: repo, ownership });
    transitionRunLifecycle(db, 204, RUN_LIFECYCLE_STATES.RUNNING);

    // The run does real work and commits it on its own run branch.
    writeFileSync(join(ownership.worktreePath, 'audit.md'), 'db_change audit result\n');
    git(ownership.worktreePath, ['add', '--', 'audit.md']);
    git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #5960 — db_change work']);
    const runCommit = git(repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).stdout.toLowerCase();
    clearRunOwnerProcess(db, 204);

    // No reported/verified/run commit hash was ever recorded on the row.
    const before = db.prepare('SELECT commit_verified_hash, reported_commit_hash, run_commit_hash FROM prompts WHERE id = 204').get();
    assert.equal(before.commit_verified_hash, null);
    assert.equal(before.reported_commit_hash, null);
    assert.equal(before.run_commit_hash, null);

    const outcome = await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: 204, promptNumber: 5960 });
    assert.equal(outcome.state, 'integrated', JSON.stringify(outcome));

    // FC1: run_integration_transactions is non-zero for this row.
    const txCount = db.prepare('SELECT COUNT(*) AS n FROM run_integration_transactions WHERE queue_row_id = 204').get().n;
    assert.equal(txCount, 1, 'exactly one integration transaction must have been recorded');

    // The commit is reachable from the canonical ref.
    assert.ok(git(repo, ['merge-base', '--is-ancestor', runCommit, 'refs/heads/master'], { allowFailure: true }).status === 0,
      'the run commit must be reachable from canonical after integration');

    // The fallback attribution is auditable in row metadata.
    const meta = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = 204').get().metadata);
    assert.equal(meta.worktreeRunBranchTipAttribution?.runCommit, runCommit);
    assert.equal(meta.worktreeRunBranchTipAttribution?.runBranch, ownership.runBranch);
  } finally {
    try { db.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test('FC2 / ALSO: the run branch\'s own commits are attributed as owned — never CONCURRENT_CHANGE_UNATTRIBUTED', async () => {
  const { root, repo, baselineCommit } = baseRepo('fc2-');
  const db = new DatabaseSync(':memory:');
  const snapshotsDir = join(root, 'snapshots');
  mkdirSync(snapshotsDir, { recursive: true });
  try {
    db.exec(PROMPTS_DDL);
    db.prepare("INSERT INTO prompts (id, project, status, metadata, expected_outcome) VALUES (205, 'canary', 'running', '{}', 'db_change')").run();
    const hook = makeIsolationClaimHook({ slug: 'canary', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit });
    hook(db, 205);
    const ownership = getRunLifecycle(db, 205).ownership;
    provisionRunWorktree({ db, projectRoot: repo, ownership });

    // Baseline snapshot is captured against the run worktree (as the finalizer does),
    // BEFORE the run commits.
    const snapshot = await createRepositorySnapshot({
      repositoryRoot: ownership.worktreePath, snapshotsDir, rootQueueRowId: 205, authoritativePromptNumber: 5960,
    });

    writeFileSync(join(ownership.worktreePath, 'audit.md'), 'db_change audit result\n');
    git(ownership.worktreePath, ['add', '--', 'audit.md']);
    git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #5960 — db_change work']);

    // Without run evidence, the run's own committed path reads as an unattributed
    // concurrent change (the incident).
    const withoutEvidence = await compareRepositorySnapshot({ snapshot, repositoryRoot: ownership.worktreePath, runEvidence: {} });
    assert.equal(withoutEvidence.outcome, OVERLAP_OUTCOME.CONCURRENT_CHANGE_UNATTRIBUTED, 'sanity: empty evidence reproduces the incident');

    // With run-branch evidence it is attributed as owned; no unattributed outcome.
    const runEvidence = await buildRunEvidenceFromRunBranch({
      repositoryRoot: ownership.worktreePath, baselineCommit, runBranch: ownership.runBranch,
    });
    assert.ok(runEvidence['audit.md'], 'the committed path must have run-branch evidence');
    const withEvidence = await compareRepositorySnapshot({ snapshot, repositoryRoot: ownership.worktreePath, runEvidence });
    assert.notEqual(withEvidence.outcome, OVERLAP_OUTCOME.CONCURRENT_CHANGE_UNATTRIBUTED);
    const auditClass = withEvidence.classifications.find(c => c.path === 'audit.md');
    assert.equal(auditClass?.owned, true, 'the run\'s own committed path must be owned=true');
  } finally {
    try { db.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

// ── DEFECT 2: cleanup must refuse to abandon an unintegrated run branch ──────
function poolFixture() {
  const { root, repo, baselineCommit } = baseRepo('defect2-');
  // Dependency-pool provisioning needs a package manifest + a provision command.
  writeFileSync(join(repo, 'package.json'), '{"name":"pool-fixture","version":"1.0.0","type":"module"}\n');
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n');
  writeFileSync(join(repo, 'provision.mjs'), `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    for (const name of ['better-sqlite3', 'node-pty']) {
      const dir = join(process.cwd(), 'node_modules', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'native-binding.node'), name + ':' + process.cwd());
      writeFileSync(join(dir, 'index.js'), 'module.exports = { healthy: true };\\n');
    }
  `);
  git(repo, ['add', '--', 'package.json', 'package-lock.json', 'provision.mjs']);
  git(repo, ['commit', '-m', 'pool fixture']);
  const newBaseline = git(repo, ['rev-parse', 'HEAD']).stdout.toLowerCase();
  const db = new DatabaseSync(':memory:');
  db.exec(PROMPTS_DDL);
  const worktreeConfig = {
    isolation: 'required', dependencyMode: 'pool',
    provision: { command: process.execPath, args: ['provision.mjs'], timeoutMs: 30_000 }, prepare: null,
  };
  return {
    root, repo, projectRoot: repo, slug: 'canary', db, baselineCommit: newBaseline, worktreeConfig,
    close() { try { db.close(); } catch {} rmSync(root, { recursive: true, force: true }); },
  };
}

test('#6845: process-exit cleanup returns a slot while its run branch preserves an unintegrated commit', async () => {
  const f = poolFixture();
  try {
    provisionDependencyPool(f);
    const availableBefore = countAvailableDependencyPoolSlots(f.db, 'canary');
    assert.ok(availableBefore >= 1);

    f.db.prepare("INSERT INTO prompts (id, project, status, metadata, expected_outcome) VALUES (206, 'canary', 'running', '{}', 'db_change')").run();
    const hook = makeIsolationClaimHook({ slug: 'canary', projectRoot: f.repo, canonicalRef: 'refs/heads/master', baselineCommit: f.baselineCommit, dependencyMode: 'pool' });
    const ownership = hook(f.db, 206);
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
    transitionRunLifecycle(f.db, 206, RUN_LIFECYCLE_STATES.RUNNING);

    // The run commits real work on its run branch, but is NEVER integrated.
    writeFileSync(join(ownership.worktreePath, 'audit.md'), 'work that must not be abandoned\n');
    git(ownership.worktreePath, ['add', '--', 'audit.md']);
    git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #5960 — uninterated db_change work']);
    const runCommit = git(f.repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).stdout.toLowerCase();
    clearRunOwnerProcess(f.db, 206);
    const availableWhileOwned = countAvailableDependencyPoolSlots(f.db, 'canary');

    // The sweep path: cleanupRunWorktree → returnDependencyPoolSlot with a dead owner.
    const result = await cleanupRunWorktree({
      db: f.db, projectRoot: f.repo, queueRowId: 206, worktreeConfig: f.worktreeConfig, ownerIsLive: () => false,
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.returned, true, JSON.stringify(result));
    const slot = listDependencyPoolSlots(f.db, 'canary').find(s => s.slot_id === ownership.slotId);
    assert.equal(slot.state, 'available', 'the exited process must return the slot');
    assert.equal(slot.owner_queue_row_id, null, 'the exited row must release ownership');
    assert.equal(countAvailableDependencyPoolSlots(f.db, 'canary'), availableWhileOwned + 1);

    assert.equal(getRunLifecycle(f.db, 206).state, RUN_LIFECYCLE_STATES.CLEANED);

    const preservation = f.db.prepare(`SELECT detail FROM worktree_isolation_telemetry
      WHERE queue_row_id = 206 AND event_type = 'cleanup-branch-preserved' ORDER BY id DESC LIMIT 1`).get();
    assert.ok(preservation?.detail, 'branch preservation must remain visible after slot return');
    assert.match(preservation.detail, new RegExp(ownership.runBranch.replace('/', '\\/')));
    assert.ok(preservation.detail.includes(runCommit.slice(0, 12)));
    assert.equal(f.db.prepare('SELECT terminal_reason FROM prompts WHERE id = 206').get().terminal_reason, null);

    // The work is still recoverable: branch ref and commit survive.
    assert.equal(git(f.repo, ['rev-parse', `refs/heads/${ownership.runBranch}`], { allowFailure: true }).stdout.toLowerCase(), runCommit);
    assert.equal(git(f.repo, ['cat-file', '-t', runCommit], { allowFailure: true }).stdout, 'commit');
  } finally {
    f.close();
  }
});

test('DEFECT 2 (converse): once the run branch is integrated, the same slot returns cleanly', async () => {
  const f = poolFixture();
  try {
    provisionDependencyPool(f);
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata, expected_outcome) VALUES (207, 'canary', 'running', '{}', 'db_change')").run();
    const hook = makeIsolationClaimHook({ slug: 'canary', projectRoot: f.repo, canonicalRef: 'refs/heads/master', baselineCommit: f.baselineCommit, dependencyMode: 'pool' });
    const ownership = hook(f.db, 207);
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
    transitionRunLifecycle(f.db, 207, RUN_LIFECYCLE_STATES.RUNNING);
    writeFileSync(join(ownership.worktreePath, 'audit.md'), 'integrated work\n');
    git(ownership.worktreePath, ['add', '--', 'audit.md']);
    git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #5960 — integrated db_change work']);
    clearRunOwnerProcess(f.db, 207);

    // Integration records and advances canonical. Process exit owns the separate
    // physical slot return, independent of verdict settlement.
    const outcome = await integrateIsolatedRun({
      db: f.db, projectRoot: f.repo, queueRowId: 207, promptNumber: 5960,
      worktreeConfig: f.worktreeConfig,
    });
    assert.equal(outcome.state, 'integrated', JSON.stringify(outcome));
    assert.equal(getRunLifecycle(f.db, 207).state, RUN_LIFECYCLE_STATES.INTEGRATED);
    const cleanup = await cleanupRunWorktree({
      db: f.db, projectRoot: f.repo, queueRowId: 207, worktreeConfig: f.worktreeConfig, ownerIsLive: () => false,
    });
    assert.equal(cleanup.ok, true, JSON.stringify(cleanup));
    assert.equal(getRunLifecycle(f.db, 207).state, RUN_LIFECYCLE_STATES.CLEANED);
    // The durable branch ref may remain, but the physical slot is reusable.
    assert.equal(git(f.repo, ['branch', '--list', ownership.runBranch], { allowFailure: true }).stdout, ownership.runBranch);
    assert.ok(countAvailableDependencyPoolSlots(f.db, 'canary') >= 1);
  } finally {
    f.close();
  }
});

// 2026-08-18 — the guard above has a third case it never handled. Both of its
// integration tests are ANCESTRY tests: the branch tip must be reachable from
// the canonical ref, or prompts.integrated_commit_hash must have been recorded
// and be reachable. A recovery performed by hand satisfies neither. The work
// lands under a NEW hash and nothing writes that column, so the guard reported
// "never integrated" for work that was already shipped and pinned the slot
// permanently. Two Orbit slots were held this way, and because the documented
// recovery recipe IS a cherry-pick, every recovery poisoned the slot it ran in.
test('a run branch integrated by hand (cherry-pick, no recorded hash) releases its slot', async () => {
  const f = poolFixture();
  try {
    provisionDependencyPool(f);
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata, expected_outcome) VALUES (208, 'canary', 'running', '{}', 'db_change')").run();
    const hook = makeIsolationClaimHook({ slug: 'canary', projectRoot: f.repo, canonicalRef: 'refs/heads/master', baselineCommit: f.baselineCommit, dependencyMode: 'pool' });
    const ownership = hook(f.db, 208);
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
    transitionRunLifecycle(f.db, 208, RUN_LIFECYCLE_STATES.RUNNING);

    writeFileSync(join(ownership.worktreePath, 'recovered.md'), 'work that was recovered by hand\n');
    git(ownership.worktreePath, ['add', '--', 'recovered.md']);
    git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #5960b — work recovered by hand']);
    const runCommit = git(f.repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).stdout.toLowerCase();

    // The operator recovery: cherry-pick onto canonical. New hash, and NOTHING
    // records it — exactly `git cherry-pick -x` run from a terminal.
    git(f.repo, ['cherry-pick', runCommit]);
    const landedAs = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    assert.notEqual(landedAs, runCommit, 'a cherry-pick must produce a different hash or this proves nothing');
    assert.equal(
      f.db.prepare('SELECT integrated_commit_hash FROM prompts WHERE id = 208').get()?.integrated_commit_hash ?? null,
      null,
      'a hand recovery records no integrated hash — that is the whole point',
    );

    // Both old tiers fail here; patch identity is the only test that sees it.
    assert.notEqual(
      git(f.repo, ['merge-base', '--is-ancestor', runCommit, 'refs/heads/master'], { allowFailure: true }).status,
      0,
      'ancestry must NOT see the work — this is the false negative being fixed',
    );
    assert.ok(
      git(f.repo, ['cherry', 'refs/heads/master', `refs/heads/${ownership.runBranch}`]).stdout.startsWith('-'),
      'patch identity MUST see the work',
    );

    clearRunOwnerProcess(f.db, 208);
    const result = await cleanupRunWorktree({
      db: f.db, projectRoot: f.repo, queueRowId: 208, worktreeConfig: f.worktreeConfig, ownerIsLive: () => false,
    });

    assert.notEqual(result.unintegratedRunBranch, true, `slot must not be pinned: ${JSON.stringify(result)}`);
    const slot = listDependencyPoolSlots(f.db, 'canary').find(s => s.slot_id === ownership.slotId);
    assert.notEqual(slot.state, 'cleanup-pending', 'the slot must be reclaimable, not cleanup-pending');

    // The content really is on canonical — the release is correct, not merely permissive.
    assert.equal(git(f.repo, ['cat-file', '-e', `refs/heads/master:recovered.md`], { allowFailure: true }).status, 0);
  } finally {
    f.close();
  }
});
