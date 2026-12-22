// #6784 — settlement probes share the authoritative canonical-target resolver,
// and a recycled live run identity cannot hide a persisted integration that Git
// proves is already on canonical.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { deriveRunTruth } from '../src/run-truth.js';
import {
  clearRunOwnerProcess,
  getRunLifecycle,
  makeIsolationClaimHook,
  provisionRunWorktree,
  transitionRunLifecycle,
} from '../src/worktree-run-isolation.js';
import { integrateIsolatedRun } from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';

const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRATCH_ROOT = join(PROJECT_ROOT, '.orbit', 'tmp');
mkdirSync(SCRATCH_ROOT, { recursive: true });
const TEST_ROOT = realpathSync(mkdtempSync(join(SCRATCH_ROOT, 'settlement-6784-')));
const PREVIOUS_DISABLE_GIT_HOOKS = process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = '1';

after(() => {
  if (PREVIOUS_DISABLE_GIT_HOOKS == null) delete process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
  else process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = PREVIOUS_DISABLE_GIT_HOOKS;
  rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
});

function git(cwd, args, { allowFailure = false, input = undefined } = {}) {
  const childEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' };
  delete childEnv.GIT_INDEX_FILE;
  const configCount = Number.parseInt(String(childEnv.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(configCount) && i < configCount; i += 1) {
    delete childEnv[`GIT_CONFIG_KEY_${i}`];
    delete childEnv[`GIT_CONFIG_VALUE_${i}`];
  }
  delete childEnv.GIT_CONFIG_COUNT;
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000, input,
  });
  if (!allowFailure) {
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  }
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: String(result.stdout || '').trim(),
    stderr: String(result.stderr || '').trim(),
  };
}

function initRepository(prefix) {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'fixture.txt'), 'base\n');
  git(repo, ['add', '--', 'fixture.txt']);
  git(repo, ['commit', '-m', 'base']);
  return { root, repo, base: git(repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase() };
}

test('run-truth resolves literal HEAD through the authoritative default-branch resolver', async () => {
  const fixture = initRepository('canonical-head-');
  const remote = join(fixture.root, 'origin.git');
  mkdirSync(remote, { recursive: true });
  git(remote, ['init', '--bare', '--initial-branch=master']);
  git(fixture.repo, ['remote', 'add', 'origin', remote]);
  git(fixture.repo, ['push', '-u', 'origin', 'master']);
  git(fixture.repo, ['remote', 'set-head', 'origin', 'master']);

  git(fixture.repo, ['switch', '-c', 'run/q6784']);
  writeFileSync(join(fixture.repo, 'fixture.txt'), 'settled work\n');
  git(fixture.repo, ['add', '--', 'fixture.txt']);
  git(fixture.repo, ['commit', '-m', '[Orbit] Prompt #6784 — canonical probe fixture']);
  const runCommit = git(fixture.repo, ['rev-parse', 'HEAD']).stdout.toLowerCase();
  git(fixture.repo, ['switch', 'master']);
  git(fixture.repo, ['merge', '--ff-only', runCommit]);
  git(fixture.repo, ['switch', '-c', 'orbit/workspace']);

  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, status TEXT, metadata TEXT,
      commit_verified_hash TEXT, reported_commit_hash TEXT, run_commit_hash TEXT,
      integrated_commit_hash TEXT, initial_head TEXT
    );
    CREATE TABLE run_integration_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, queue_row_id INTEGER, project TEXT,
      canonical_ref TEXT, run_branch TEXT, run_commit_hash TEXT, state TEXT,
      integrated_commit_hash TEXT, completed_at TEXT, recovery_settled_at TEXT,
      conflict_files TEXT, stderr TEXT, created_at TEXT, updated_at TEXT,
      worker_pid INTEGER, worker_process_started_at TEXT, attempt_number INTEGER
    );
  `);
  db.prepare(`INSERT INTO prompts
    (id, project, prompt_number, status, metadata, commit_verified_hash, run_commit_hash, integrated_commit_hash, initial_head)
    VALUES (6784, 'fixture', '6784', 'partial', '{}', ?, ?, ?, ?)`)
    .run(runCommit, runCommit, runCommit, fixture.base);
  db.prepare(`INSERT INTO run_integration_transactions
    (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, state,
     integrated_commit_hash, completed_at, created_at, updated_at)
    VALUES (6784, 'fixture', 'HEAD', 'run/q6784', ?, 'complete', ?, 'fixture', 'fixture', 'fixture')`)
    .run(runCommit, runCommit);

  const calls = [];
  const runGit = async (cwd, args, options = {}) => {
    calls.push([...args]);
    return git(cwd, args, { allowFailure: true, input: options.input });
  };
  try {
    const [truth] = await deriveRunTruth(db, [db.prepare('SELECT * FROM prompts WHERE id = 6784').get()], {
      projectsBySlug: {
        fixture: {
          path: fixture.repo,
          settings: { worktree: { canonicalBranch: 'HEAD' } },
          gitPublish: { mode: 'commit-only', branch: 'HEAD', remote: 'origin' },
        },
      },
      runGit,
    });
    assert.equal(git(fixture.repo, ['branch', '--show-current']).stdout, 'orbit/workspace');
    assert.equal(truth.integrated, 'yes');
    assert.equal(truth.provenance.ref, 'refs/heads/master');
    assert.equal(calls.some(args => args.some(arg => String(arg).includes('refs/heads/HEAD'))), false);
  } finally {
    db.close();
  }
});

test('retry integration settles an ancestry-confirmed persisted transaction after run identity recycling', async () => {
  const fixture = initRepository('recycled-identity-');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, prompt_number TEXT, status TEXT NOT NULL,
    metadata TEXT, launch_state TEXT, commit_verified_hash TEXT, commit_verified_at TEXT,
    reported_commit_hash TEXT, run_commit_hash TEXT, integrated_commit_hash TEXT,
    integration_method TEXT, integration_base_hash TEXT, integrated_at TEXT,
    integration_push_state TEXT, push_confirmed_at TEXT, terminal_reason TEXT,
    sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER,
    completed_at TEXT, verdict TEXT, report_status TEXT, verdict_source TEXT,
    verdict_written_at TEXT, error TEXT, stderr TEXT, expected_outcome TEXT
  )`);
  db.prepare("INSERT INTO prompts (id, project, prompt_number, status, metadata) VALUES (6784, 'fixture', '6784', 'running', '{}')").run();

  const hook = makeIsolationClaimHook({
    slug: 'fixture', projectRoot: fixture.repo, canonicalRef: 'refs/heads/master', baselineCommit: fixture.base,
  });
  hook(db, 6784);
  const originalOwnership = getRunLifecycle(db, 6784).ownership;
  provisionRunWorktree({ db, projectRoot: fixture.repo, ownership: originalOwnership });
  transitionRunLifecycle(db, 6784, RUN_LIFECYCLE_STATES.RUNNING);
  writeFileSync(join(originalOwnership.worktreePath, 'fixture.txt'), 'run version\n');
  git(originalOwnership.worktreePath, ['add', '--', 'fixture.txt']);
  git(originalOwnership.worktreePath, ['commit', '-m', '[Orbit] Prompt #6784 — recycled identity fixture']);
  const runCommit = git(fixture.repo, ['rev-parse', `refs/heads/${originalOwnership.runBranch}`]).stdout.toLowerCase();
  db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = 6784').run(runCommit);
  clearRunOwnerProcess(db, 6784);

  writeFileSync(join(fixture.repo, 'fixture.txt'), 'canonical version\n');
  git(fixture.repo, ['add', '--', 'fixture.txt']);
  git(fixture.repo, ['commit', '-m', 'conflicting canonical work']);
  const blocked = await integrateIsolatedRun({ db, projectRoot: fixture.repo, queueRowId: 6784, promptNumber: 6784, cleanupBranch: false });
  assert.equal(blocked.state, 'conflict');

  git(fixture.repo, ['merge', '-s', 'ours', runCommit, '-m', 'retain persisted run in canonical history']);
  const canonicalTip = git(fixture.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
  const recorded = await integrateIsolatedRun({ db, projectRoot: fixture.repo, queueRowId: 6784, promptNumber: 6784, cleanupBranch: false });
  assert.equal(recorded.state, 'already-done');
  assert.equal(recorded.mode, 'commits-already-reachable');

  const recycledBranch = 'run/q6784-recycled';
  git(fixture.repo, ['branch', recycledBranch, canonicalTip]);
  const recycledOwnership = {
    ...originalOwnership,
    runBranch: recycledBranch,
    runToken: 'recycled-run-token',
    baselineCommit: canonicalTip,
  };
  db.prepare(`UPDATE worktree_run_lifecycle
    SET state = ?, ownership_json = ?, updated_at = 'fixture-recycled'
    WHERE queue_row_id = 6784`)
    .run(RUN_LIFECYCLE_STATES.CONFLICT, JSON.stringify(recycledOwnership));
  db.prepare("UPDATE prompts SET status = 'finalizing_blocked' WHERE id = 6784").run();

  const retried = await integrateIsolatedRun({
    db, projectRoot: fixture.repo, queueRowId: 6784, promptNumber: 6784,
    attributedCommit: runCommit, cleanupBranch: false,
  });
  assert.equal(retried.state, 'already-done');
  assert.equal(retried.mode, 'commits-already-reachable');
  assert.equal(retried.identitySource, 'persisted-integration-transaction');
  assert.equal(retried.ancestryProof.outcome, 'ancestor');
  assert.equal(getRunLifecycle(db, 6784).state, RUN_LIFECYCLE_STATES.INTEGRATED);
  const transaction = db.prepare(`SELECT run_branch, run_commit_hash, integrated_commit_hash, integration_method, state
    FROM run_integration_transactions WHERE queue_row_id = 6784`).get();
  assert.equal(transaction.run_branch, originalOwnership.runBranch);
  assert.equal(transaction.run_commit_hash, runCommit);
  assert.equal(transaction.integrated_commit_hash, canonicalTip);
  assert.equal(transaction.integration_method, 'commits_already_reachable');
  assert.equal(transaction.state, 'row_recorded');

  const absentCommit = 'f'.repeat(40);
  db.prepare(`UPDATE run_integration_transactions
    SET run_commit_hash = ?, integrated_commit_hash = ?
    WHERE queue_row_id = 6784`).run(absentCommit, absentCommit);
  db.prepare(`UPDATE worktree_run_lifecycle
    SET state = ?, ownership_json = ?, updated_at = 'fixture-contradiction'
    WHERE queue_row_id = 6784`)
    .run(RUN_LIFECYCLE_STATES.CONFLICT, JSON.stringify({ ...recycledOwnership, runToken: 'contradictory-run-token' }));
  await assert.rejects(() => integrateIsolatedRun({
    db, projectRoot: fixture.repo, queueRowId: 6784, promptNumber: 6784,
    attributedCommit: runCommit, cleanupBranch: false,
  }), /persisted integration identity mismatch for q6784/);
  assert.equal(getRunLifecycle(db, 6784).state, RUN_LIFECYCLE_STATES.CONFLICT);
  db.close();
});
