// #6710 — a blocked row whose EXACT run commit later becomes reachable from
// canonical (an operator ours-merge, a history-preserving integration) resolves
// as already-done with mode commits-already-reachable. That mode is delivered
// work, not diagnostic residue: the row must record the run and integrated
// commit identity so settlePublishedBlockedIntegration can corroborate the
// transaction. Before #6710 the recorder NULLed the row identity for every
// already-done mode, and such rows refused settlement forever with
// missing-integrated-commit (q10941, 2026-08-26). The other modes (no new
// commits, patch twins) keep the NULLing contract unchanged.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  makeIsolationClaimHook,
  provisionRunWorktree,
  getRunLifecycle,
  transitionRunLifecycle,
  clearRunOwnerProcess,
} from '../src/worktree-run-isolation.js';
import {
  integrateIsolatedRun,
  retryRetryableIntegrations,
} from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';

const TEST_ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-already-reachable-')));
const PREVIOUS_DISABLE_GIT_HOOKS = process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = '1';
after(() => {
  if (PREVIOUS_DISABLE_GIT_HOOKS == null) delete process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
  else process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = PREVIOUS_DISABLE_GIT_HOOKS;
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
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  }
  return { status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
}

function fixture(prefix) {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'fixture.txt'), 'base\n');
  git(repo, ['add', '--', 'fixture.txt']);
  git(repo, ['commit', '-m', 'base']);
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, metadata TEXT,
    launch_state TEXT, commit_verified_hash TEXT, commit_verified_at TEXT,
    reported_commit_hash TEXT, terminal_reason TEXT, sandbox_session_id INTEGER,
    cwd_override TEXT, coordinator_id INTEGER,
    completed_at TEXT, verdict TEXT, report_status TEXT, verdict_source TEXT,
    verdict_written_at TEXT, integration_push_state TEXT, push_confirmed_at TEXT
  )`);
  return {
    repo,
    db,
    close() {
      try { db.close(); } catch { /* already closed */ }
      rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    },
  };
}

async function blockRun({ db, repo, rowId, promptNumber }) {
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'canary', 'running', '{}')").run(rowId);
  const baseline = git(repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
  const hook = makeIsolationClaimHook({
    slug: 'canary', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline,
  });
  hook(db, rowId);
  const ownership = getRunLifecycle(db, rowId).ownership;
  provisionRunWorktree({ db, projectRoot: repo, ownership });
  transitionRunLifecycle(db, rowId, RUN_LIFECYCLE_STATES.RUNNING);
  writeFileSync(join(ownership.worktreePath, 'fixture.txt'), 'run version\n');
  git(ownership.worktreePath, ['add', '--', 'fixture.txt']);
  git(ownership.worktreePath, ['commit', '-m', `[Orbit] Prompt #${promptNumber} — blocked fixture`]);
  const runCommit = git(repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).stdout.toLowerCase();
  db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = ?').run(runCommit, rowId);
  clearRunOwnerProcess(db, rowId);
  // Canonical rewrites the same line, so integration parks at run_branch_conflict.
  writeFileSync(join(repo, 'fixture.txt'), 'canonical version\n');
  git(repo, ['add', '--', 'fixture.txt']);
  git(repo, ['commit', '-m', 'conflicting canonical work']);
  const outcome = await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: rowId, promptNumber });
  assert.equal(outcome.state, 'conflict');
  assert.equal(getRunLifecycle(db, rowId).state, RUN_LIFECYCLE_STATES.CONFLICT);
  return { ownership, runCommit };
}

test('an exact run commit made reachable out-of-band settles with real row identity', async () => {
  const f = fixture('exact-reachable-');
  try {
    const run = await blockRun({ db: f.db, repo: f.repo, rowId: 401, promptNumber: 6710 });
    // The operator preserves the evidence with a history-only merge: the exact
    // run commit becomes an ancestor of canonical while canonical's tree wins.
    git(f.repo, ['merge', '-s', 'ours', run.runCommit, '-m', 'retain preserved run in history']);
    const canonicalTip = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();

    const settledRows = [];
    const sweep = await retryRetryableIntegrations({
      db: f.db, projectRoot: f.repo, project: 'canary',
      settle: ({ row, outcome }) => {
        settledRows.push({ id: row.id, state: outcome.state, mode: outcome.mode, row });
        f.db.prepare("UPDATE prompts SET status = 'completed' WHERE id = ?").run(row.id);
      },
    });
    assert.deepEqual(sweep.reconciledBlocked, [401]);
    assert.equal(settledRows.length, 1);
    assert.equal(settledRows[0].state, 'already-done');
    assert.equal(settledRows[0].mode, 'commits-already-reachable');
    assert.equal(getRunLifecycle(f.db, 401).state, RUN_LIFECYCLE_STATES.INTEGRATED);

    // #6710: the settle callback and every later settlement gate must see the
    // delivered identity on the row itself, not only in the transaction.
    const row = f.db.prepare('SELECT * FROM prompts WHERE id = 401').get();
    assert.equal(row.run_commit_hash, run.runCommit);
    assert.equal(row.integrated_commit_hash, canonicalTip);
    assert.equal(row.integration_method, 'commits_already_reachable');
    assert.equal(row.integration_push_state, 'integrated-awaiting-push');
    assert.ok(row.integrated_at, 'integrated_at is stamped');
  } finally { f.close(); }
});

test('a patch twin landed under a rewritten hash still records no row identity', async () => {
  const f = fixture('patch-twin-');
  try {
    const run = await blockRun({ db: f.db, repo: f.repo, rowId: 402, promptNumber: 6710 });
    // The same CHANGE lands under a different hash: revert + cherry-pick.
    writeFileSync(join(f.repo, 'fixture.txt'), 'base\n');
    git(f.repo, ['add', '--', 'fixture.txt']);
    git(f.repo, ['commit', '-m', 'revert conflicting canonical work']);
    git(f.repo, ['cherry-pick', run.runCommit]);

    const settledRows = [];
    const sweep = await retryRetryableIntegrations({
      db: f.db, projectRoot: f.repo, project: 'canary',
      settle: ({ row, outcome }) => {
        settledRows.push({ state: outcome.state, mode: outcome.mode });
        f.db.prepare("UPDATE prompts SET status = 'completed' WHERE id = ?").run(row.id);
      },
    });
    assert.deepEqual(sweep.reconciledBlocked, [402]);
    assert.equal(settledRows[0].mode, 'patch-already-reachable');
    // The exact delivered hash is unknown for a twin, so the NULLing contract
    // holds: nothing enters fields projections read as delivered work.
    const row = f.db.prepare('SELECT * FROM prompts WHERE id = 402').get();
    assert.equal(row.run_commit_hash, null);
    assert.equal(row.integrated_commit_hash, null);
    assert.equal(row.integration_push_state, 'not-required');
  } finally { f.close(); }
});
