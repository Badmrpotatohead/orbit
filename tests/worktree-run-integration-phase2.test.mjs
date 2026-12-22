import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  makeIsolationClaimHook,
  provisionRunWorktree,
  getRunLifecycle,
  transitionRunLifecycle,
  clearRunOwnerProcess,
  listDependencyPoolSlots,
  provisionDependencyPool,
  defaultRunGit,
} from '../src/worktree-run-isolation.js';
import {
  acquireIntegrationMutex,
  ensureIntegrationWorktree,
  inspectIntegrationWorktree,
  integrateRunCommitTransaction,
  integrateIsolatedRun,
  integrationWorktreePathFor,
  cleanupIntegratedRunBranch,
  recordIntegrationPush,
  retryIntegrationPush,
  retryRetryableIntegrations,
  recoverInterruptedIntegration,
  recoverAppliedIntegrationAfterError,
  ensureIntegrationTransactionSchema,
  recordVerifiedIntegrationTwin,
} from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import { readStoredRunIntegrationRows } from '../src/run-truth.js';

const TEST_ROOT = mkdtempSync(join(tmpdir(), 'orbit-worktree-integration-'));
const PREVIOUS_DISABLE_GIT_HOOKS = process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = '1';
after(() => {
  if (PREVIOUS_DISABLE_GIT_HOOKS == null) delete process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
  else process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = PREVIOUS_DISABLE_GIT_HOOKS;
  rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
});

function git(cwd, args, { allowFailure = false, env = {} } = {}) {
  const childEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off', ...env };
  delete childEnv.GIT_INDEX_FILE;
  const configCount = Number.parseInt(String(childEnv.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(configCount) && i < configCount; i += 1) {
    delete childEnv[`GIT_CONFIG_KEY_${i}`];
    delete childEnv[`GIT_CONFIG_VALUE_${i}`];
  }
  delete childEnv.GIT_CONFIG_COUNT;
  const started = performance.now();
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  const elapsedMs = performance.now() - started;
  if (elapsedMs > 5_000) {
    console.error(`[release-gate-diagnostic] slow git phase=${args[0] || 'unknown'} durationMs=${Math.round(elapsedMs)} status=${result.status ?? 'none'} error=${result.error?.code || 'none'}`);
  }
  if (!allowFailure) {
    assert.equal(
      result.status,
      0,
      `git ${args.join(' ')}: ${result.error?.message || result.stderr || result.stdout || `exit ${result.status}`}`,
    );
  }
  return { status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
}

function patchIdForCommit(root, commit) {
  const patch = git(root, ['show', '--pretty=format:', '--no-ext-diff', '--binary', commit]).stdout;
  const result = spawnSync('git', ['patch-id', '--stable'], {
    cwd: root,
    input: patch,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr || 'git patch-id failed');
  return String(result.stdout || '').trim().split(/\s+/)[0] || null;
}

function fixture(prefix = 'run-integration-') {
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
    cwd_override TEXT, coordinator_id INTEGER
  )`);
  return {
    repo,
    db,
    close() {
      try { db.close(); } catch {}
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function startRun({ db, repo, rowId, content, subject }) {
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'canary', 'running', '{}')").run(rowId);
  const baseline = git(repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
  const hook = makeIsolationClaimHook({
    slug: 'canary', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline,
  });
  hook(db, rowId);
  const ownership = getRunLifecycle(db, rowId).ownership;
  provisionRunWorktree({ db, projectRoot: repo, ownership });
  transitionRunLifecycle(db, rowId, RUN_LIFECYCLE_STATES.RUNNING);
  writeFileSync(join(ownership.worktreePath, 'fixture.txt'), content);
  git(ownership.worktreePath, ['add', '--', 'fixture.txt']);
  git(ownership.worktreePath, ['commit', '-m', subject]);
  const runCommit = git(repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).stdout.toLowerCase();
  db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = ?').run(runCommit, rowId);
  clearRunOwnerProcess(db, rowId);
  return { ownership, baseline, runCommit };
}

test('project flow test runs against the detached candidate before accepting integration', async t => {
  for (const scenario of ['fail', 'pass', 'absent', 'already-reachable']) {
    await t.test(scenario, async () => {
      const f = fixture();
      try {
        const rowId = 8645;
        if (scenario === 'pass') {
          writeFileSync(join(f.repo, 'package.json'), JSON.stringify({ scripts: { 'test:e2e': 'node check.cjs' } }));
          writeFileSync(join(f.repo, 'check.cjs'), "process.exit(require('fs').readFileSync('fixture.txt','utf8') === 'candidate' ? 0 : 9)");
          git(f.repo, ['add', 'package.json', 'check.cjs']);
          git(f.repo, ['commit', '-m', 'declare project flow test']);
        }
        const { baseline, runCommit } = startRun({ ...f, rowId, content: 'candidate', subject: 'configured flow test' });
        const fails = scenario === 'fail' || scenario === 'already-reachable';
        if (scenario === 'already-reachable') git(f.repo, ['merge', '--ff-only', runCommit]);
        const verify = scenario === 'pass' ? { command: 'npm', args: ['run', 'test:e2e'] }
          : { command: 'node', args: ['-e', "process.exit(require('fs').readFileSync('fixture.txt','utf8') === 'candidate' ? 7 : 9)"] };
        const worktree = scenario === 'absent' ? {} : { verify };
        const result = await integrateIsolatedRun({ db: f.db, projectRoot: f.repo, queueRowId: rowId,
          projectConfig: { settings: { worktree } }, cleanupBranch: false });
        assert.equal(result.state, fails ? 'verification-failed' : 'integrated', JSON.stringify(result));
        const checked = result.verification.verifyRun;
        if (scenario === 'absent') assert.equal(checked, null);
        else assert.deepEqual(checked, { ...verify, status: fails ? 7 : 0 });
        if (fails) {
          assert.deepEqual(result.verification.problems, ['configured verification failed (node): exit 7']);
          const recovery = await recoverInterruptedIntegration({ db: f.db, projectRoot: f.repo, queueRowId: rowId });
          assert.equal(recovery.state, 'verification-failed');
        }
        assert.equal(git(f.repo, ['rev-parse', 'master']).stdout, scenario === 'fail' ? baseline : runCommit);
      } finally { f.close(); }
    });
  }
});

test('integration schema migration treats legacy outcome states as log-only observations', () => {
  const f = fixture();
  try {
    f.db.exec(`CREATE TABLE run_integration_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, queue_row_id INTEGER NOT NULL UNIQUE,
      project TEXT NOT NULL, canonical_ref TEXT NOT NULL, run_branch TEXT NOT NULL,
      run_commit_hash TEXT NOT NULL, observed_canonical_tip TEXT NOT NULL,
      integrated_commit_hash TEXT, integration_method TEXT, state TEXT NOT NULL,
      conflict_files TEXT, stderr TEXT, push_error TEXT, created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, completed_at TEXT
    )`);
    const insert = f.db.prepare(`INSERT INTO run_integration_transactions
      (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip, state, created_at, updated_at)
      VALUES (?, 'canary', 'refs/heads/master', 'run/q', 'abc', 'def', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
    insert.run(201, 'branch_cleaned');
    insert.run(202, 'row_recorded');
    insert.run(203, 'planned');

    ensureIntegrationTransactionSchema(f.db);

    const rows = f.db.prepare(`SELECT queue_row_id, state, mutex_state, state_authority,
      outcome_log, recovery_settled_at FROM run_integration_transactions ORDER BY queue_row_id`).all();
    assert.ok(rows[0].recovery_settled_at, 'branch-cleaned rows are backfilled');
    assert.ok(rows[1].recovery_settled_at, 'row-recorded rows are backfilled');
    assert.equal(rows[2].recovery_settled_at, null, 'planned rows remain eligible for recovery');
    assert.deepEqual(rows.map(row => row.mutex_state), [null, null, 'planned']);
    assert.deepEqual(rows.map(row => row.state_authority), ['log', 'log', 'mutex']);
    assert.deepEqual(rows.slice(0, 2).map(row => JSON.parse(row.outcome_log)[0].event), [
      'logged_branch_cleaned',
      'logged_row_recorded',
    ]);

    const legacy = readStoredRunIntegrationRows(f.db, 'by-queue-row', { queueRowId: 201 })[0];
    assert.equal(legacy.state, null, 'legacy branch_cleaned is not exposed as mutex state');
    assert.equal(legacy.logged_state, 'branch_cleaned');
    assert.equal(legacy.state_authority, 'log');
  } finally {
    f.close();
  }
});

test('verified integration twins normalize abbreviated commit evidence to one full run hash', async () => {
  const f = fixture('verified-twin-full-hash-');
  try {
    const run = startRun({
      db: f.db,
      repo: f.repo,
      rowId: 204,
      content: 'verified twin\n',
      subject: '[Orbit] Prompt #6498 — verified twin fixture',
    });
    f.db.prepare('UPDATE prompts SET reported_commit_hash = ? WHERE id = 204').run(run.runCommit.slice(0, 9));

    writeFileSync(join(f.repo, 'canonical.txt'), 'newer canonical work\n');
    git(f.repo, ['add', '--', 'canonical.txt']);
    git(f.repo, ['commit', '-m', '[Orbit] Prompt #6498 — canonical twin base']);
    git(f.repo, ['cherry-pick', run.runCommit]);
    const integratedCommit = git(f.repo, ['rev-parse', 'master']).stdout.toLowerCase();

    const recorded = await recordVerifiedIntegrationTwin({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 204,
      integratedCommit,
      patchIdForCommit,
      cleanupBranch: false,
    });
    assert.equal(recorded.state, 'integrated');
    const row = f.db.prepare(`SELECT reported_commit_hash, commit_verified_hash, run_commit_hash,
      integrated_commit_hash, integration_method FROM prompts WHERE id = 204`).get();
    assert.equal(row.reported_commit_hash, run.runCommit);
    assert.equal(row.commit_verified_hash, run.runCommit);
    assert.equal(row.run_commit_hash, run.runCommit);
    assert.equal(row.integrated_commit_hash, integratedCommit);
    assert.equal(row.integration_method, 'cherry_pick');
  } finally { f.close(); }
});

test('interrupted completion projection cannot block the next integration worktree refresh', async () => {
  const f = fixture('interrupted-projection-');
  try {
    const firstTip = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    const integrationWorktree = await ensureIntegrationWorktree({ projectRoot: f.repo, tipCommit: firstTip });
    writeFileSync(join(integrationWorktree, 'COMPLETION_LOG.md'), '# interrupted projection\n');
    git(integrationWorktree, ['add', '--', 'COMPLETION_LOG.md']);

    const interrupted = await inspectIntegrationWorktree({ integrationWorktree });
    assert.equal(interrupted.ok, true, 'generated completion projection remains reconstructible');
    assert.deepEqual(interrupted.ignored, ['COMPLETION_LOG.md']);

    writeFileSync(join(f.repo, 'next.txt'), 'next canonical tip\n');
    git(f.repo, ['add', '--', 'next.txt']);
    git(f.repo, ['commit', '-m', '[Orbit] Prompt #6498 — interrupted projection fixture']);
    const nextTip = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();

    const refreshed = await ensureIntegrationWorktree({ projectRoot: f.repo, tipCommit: nextTip });
    assert.equal(git(refreshed, ['rev-parse', 'HEAD']).stdout.toLowerCase(), nextTip);
    assert.equal(existsSync(join(refreshed, 'COMPLETION_LOG.md')), false, 'stale generated projection is removed');
    assert.equal((await inspectIntegrationWorktree({ integrationWorktree: refreshed })).ok, true);
  } finally { f.close(); }
});

test('a live-pid planned transaction on a finalizing_blocked row does not head-of-line block the next integration', async () => {
  const f = fixture('blocked-order-skip-');
  try {
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (301, 'canary', 'finalizing_blocked', '{}')").run();
    ensureIntegrationTransactionSchema(f.db);
    f.db.prepare(`INSERT INTO run_integration_transactions
      (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
       state, created_at, updated_at, worker_pid, worker_process_started_at)
      VALUES (301, 'canary', 'refs/heads/master', 'run/q301', ?, ?, 'planned',
        '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', ?, 'live-server-process')`)
      .run('a'.repeat(40), git(f.repo, ['rev-parse', 'master']).stdout.toLowerCase(), process.pid);
    const run = startRun({
      db: f.db, repo: f.repo, rowId: 302, content: 'not blocked\n',
      subject: '[Orbit] Prompt #6092 — ordering skip fixture',
    });
    const lines = [];
    const outcome = await integrateRunCommitTransaction({
      db: f.db, projectRoot: f.repo, queueRowId: 302, promptNumber: 6092,
      mutexTimeoutMs: 500, log: line => lines.push(line),
    });

    assert.equal(outcome.state, 'integrated');
    // RULING (#6552, log-and-lock transactions): the retired timing pin treated
    // an integration as a partial-policy failure when current finalization and
    // Git preparation legitimately take longer than one second. The assertions
    // below prove the non-vacuous contract: finalizing_blocked is skipped,
    // q302 integrates, and the parked transaction remains untouched.
    assert.ok(lines.includes('[integration-order] skipping q301: row is finalizing_blocked'));
    assert.equal(git(f.repo, ['merge-base', '--is-ancestor', run.runCommit, 'master'], { allowFailure: true }).status, 0);
    assert.equal(f.db.prepare('SELECT state FROM run_integration_transactions WHERE queue_row_id = 301').get().state, 'planned', 'operator-blocked transaction is not auto-resolved');
  } finally { f.close(); }
});

test('deterministic integration timeout names the genuinely in-flight head row and status', async () => {
  const f = fixture('active-order-timeout-');
  try {
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (303, 'canary', 'finalizing', '{}')").run();
    ensureIntegrationTransactionSchema(f.db);
    f.db.prepare(`INSERT INTO run_integration_transactions
      (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
       state, created_at, updated_at, worker_pid, worker_process_started_at)
      VALUES (303, 'canary', 'refs/heads/master', 'run/q303', ?, ?, 'planned',
        '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', ?, 'live-server-process')`)
      .run('b'.repeat(40), git(f.repo, ['rev-parse', 'master']).stdout.toLowerCase(), process.pid);
    startRun({
      db: f.db, repo: f.repo, rowId: 304, content: 'waits behind active head\n',
      subject: '[Orbit] Prompt #6092 — timeout diagnosis fixture',
    });

    await assert.rejects(
      integrateRunCommitTransaction({
        db: f.db, projectRoot: f.repo, queueRowId: 304, promptNumber: 6092,
        mutexTimeoutMs: 25,
      }),
      /Timed out waiting for deterministic integration order: blocked behind q303 \(finalizing\)/,
    );
  } finally { f.close(); }
});

test('a timeout injected after canonical CAS preserves a shipped settlement after exact reachability verification', async () => {
  const f = fixture('post-merge-timeout-');
  try {
    const run = startRun({
      db: f.db, repo: f.repo, rowId: 305, content: 'landed before timeout\n',
      subject: '[Orbit] Prompt #6092 — post-merge settlement fixture',
    });
    let injected = false;
    const timeoutAfterCas = (cwd, args, options) => {
      const result = defaultRunGit(cwd, args, options);
      const published = git(f.repo, ['merge-base', '--is-ancestor', run.runCommit, 'refs/heads/master'], { allowFailure: true }).status === 0;
      if (!injected && result.ok && args[0] === 'status' && published) {
        injected = true;
        throw new Error('injected timeout after merge');
      }
      return result;
    };

    let integrationError = null;
    try {
      await integrateRunCommitTransaction({
        db: f.db, projectRoot: f.repo, queueRowId: 305, promptNumber: 6092,
        runGit: timeoutAfterCas,
      });
    } catch (error) {
      integrationError = error;
    }
    assert.match(integrationError?.message || '', /injected timeout after merge/);
    assert.equal(git(f.repo, ['merge-base', '--is-ancestor', run.runCommit, 'master'], { allowFailure: true }).status, 0, 'fixture must prove the merge applied before settlement');

    const recovered = await recoverAppliedIntegrationAfterError({
      db: f.db, projectRoot: f.repo, queueRowId: 305, error: integrationError,
    });
    assert.equal(recovered?.state, 'integrated');
    assert.equal(recovered?.settlementVerdict, 'shipped');
    assert.equal(recovered?.result?.implementationCommit, run.runCommit);
    assert.equal(f.db.prepare('SELECT integrated_commit_hash FROM prompts WHERE id = 305').get().integrated_commit_hash, run.runCommit);
  } finally { f.close(); }
});

test('a crash after applying is persisted but recovers to planned when Git proves no publication', async () => {
  const f = fixture('applying-crash-recovery-');
  try {
    startRun({
      db: f.db, repo: f.repo, rowId: 306, content: 'crash before publication\n',
      subject: '[Orbit] Program C Phase 02 — applying crash fixture',
    });
    await assert.rejects(
      integrateRunCommitTransaction({
        db: f.db,
        projectRoot: f.repo,
        queueRowId: 306,
        onIntegrationPoint(point) {
          if (point === 'candidate-persisted') throw new Error('injected crash before canonical publication');
        },
      }),
      /injected crash before canonical publication/,
    );
    assert.equal(
      f.db.prepare('SELECT mutex_state FROM run_integration_transactions WHERE queue_row_id = 306').get().mutex_state,
      'applying',
    );

    const recovered = await recoverInterruptedIntegration({
      db: f.db, projectRoot: f.repo, queueRowId: 306,
    });
    assert.equal(recovered.state, 'not-advanced');
    assert.equal(
      f.db.prepare('SELECT mutex_state FROM run_integration_transactions WHERE queue_row_id = 306').get().mutex_state,
      'planned',
    );
  } finally { f.close(); }
});

test('explicit no-upstream settlement records confirmation before becoming complete', () => {
  const f = fixture('no-upstream-settlement-');
  try {
    const canonicalTip = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (204, 'canary', 'finalizing', '{}')").run();
    ensureIntegrationTransactionSchema(f.db);
    f.db.prepare(`INSERT INTO run_integration_transactions
      (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
       integrated_commit_hash, integration_method, state, created_at, updated_at)
      VALUES (204, 'canary', 'refs/heads/master', 'run/q204', ?, ?, ?, 'fast_forward', 'row_recorded', 'x', 'x')`)
      .run(canonicalTip, canonicalTip, canonicalTip);
    f.db.prepare(`UPDATE prompts SET integrated_commit_hash = ?, integration_push_state = 'integrated-awaiting-push'
      WHERE id = 204`).run(canonicalTip);

    const result = recordIntegrationPush({ db: f.db, projectRoot: f.repo, queueRowId: 204, pushed: false, pushRequired: false });
    assert.equal(result.state, 'complete');
    const row = f.db.prepare('SELECT integration_push_state, push_confirmed_at FROM prompts WHERE id = 204').get();
    assert.equal(row.integration_push_state, 'not-required');
    assert.ok(row.push_confirmed_at, 'the explicit publication exemption is durably timestamped');
    assert.equal(f.db.prepare('SELECT state FROM run_integration_transactions WHERE queue_row_id = 204').get().state, 'complete');
  } finally { f.close(); }
});

test('fast-forward keeps its run ref until publication is confirmed, then cleans normally', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.repo, 'human-untracked.txt'), 'keep me\n');
    const run = startRun({ db: f.db, repo: f.repo, rowId: 101, content: 'fast-forward\n', subject: '[Orbit] Prompt #5001 — fixture' });
    const outcome = await integrateIsolatedRun({ db: f.db, projectRoot: f.repo, queueRowId: 101, promptNumber: 5001 });
    assert.equal(outcome.state, 'integrated');
    assert.equal(outcome.integrationMethod, 'fast_forward');
    assert.equal(outcome.result.implementationCommit, run.runCommit);
    assert.equal(outcome.result.integrationCommit, run.runCommit);
    const row = f.db.prepare('SELECT * FROM prompts WHERE id = 101').get();
    assert.equal(row.commit_verified_hash, run.runCommit, 'agent-reported verified hash is retained');
    assert.equal(row.run_commit_hash, run.runCommit);
    assert.equal(row.integrated_commit_hash, run.runCommit);
    assert.equal(row.integration_method, 'fast_forward');
    assert.equal(row.integration_base_hash, run.baseline);
    assert.ok(row.integrated_at);
    assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8').trim(), 'fast-forward', 'clean canonical file is projected to the integrated tip');
    assert.equal(existsSync(join(f.repo, 'human-untracked.txt')), true, 'untracked operator file survives projection');
    assert.equal(git(f.repo, ['show-ref', '--verify', '--quiet', 'refs/heads/run/q101'], { allowFailure: true }).status, 0);
    assert.equal(outcome.cleanup.reason, 'push-not-confirmed');
    assert.equal(f.db.prepare('SELECT state FROM run_integration_transactions WHERE queue_row_id = 101').get().state, 'row_recorded');
    const deferredPush = recordIntegrationPush({ db: f.db, projectRoot: f.repo, queueRowId: 101, pushed: false, error: 'offline' });
    assert.equal(deferredPush.state, 'integrated-awaiting-push');
    assert.equal(git(f.repo, ['show-ref', '--verify', '--quiet', 'refs/heads/run/q101'], { allowFailure: true }).status, 0, 'failed push keeps the run branch alive');
    assert.equal(f.db.prepare('SELECT completed_at FROM run_integration_transactions WHERE queue_row_id = 101').get().completed_at, null);
    const retriedPush = await retryIntegrationPush({ db: f.db, projectRoot: f.repo, queueRowId: 101, publish: async hash => ({ ok: hash === run.runCommit }) });
    assert.equal(retriedPush.state, 'complete');
    const publishedRow = f.db.prepare('SELECT push_confirmed_at FROM prompts WHERE id = 101').get();
    assert.ok(publishedRow.push_confirmed_at, 'complete integration records durable push confirmation');
    const cleanup = await cleanupIntegratedRunBranch({ db: f.db, projectRoot: f.repo, queueRowId: 101, ownerIsLive: async () => false });
    assert.equal(cleanup.ok, true, JSON.stringify(cleanup));
    assert.notEqual(git(f.repo, ['show-ref', '--verify', '--quiet', 'refs/heads/run/q101'], { allowFailure: true }).status, 0);
    assert.equal(f.db.prepare('SELECT state FROM run_integration_transactions WHERE queue_row_id = 101').get().state, 'complete');
  } finally { f.close(); }
});

test('cleanup removes an ordinary completed worktree with only generated rule-file drift', async () => {
  const f = fixture('managed-rules-cleanup-');
  try {
    const run = startRun({ db: f.db, repo: f.repo, rowId: 111, content: 'managed rules cleanup\n', subject: '[Orbit] Prompt #5011 — fixture' });
    const outcome = await integrateIsolatedRun({ db: f.db, projectRoot: f.repo, queueRowId: 111, promptNumber: 5011 });
    assert.equal(outcome.state, 'integrated');
    assert.equal(recordIntegrationPush({ db: f.db, projectRoot: f.repo, queueRowId: 111, pushed: false, pushRequired: false }).ok, true);

    writeFileSync(join(run.ownership.worktreePath, 'ORBIT.md'), 'generated execution rules\n');
    writeFileSync(join(run.ownership.worktreePath, 'AGENTS.md'), 'generated interactive rules\n');
    writeFileSync(join(run.ownership.worktreePath, 'CLAUDE.md'), 'generated interactive rules\n');

    const cleanup = await cleanupIntegratedRunBranch({ db: f.db, projectRoot: f.repo, queueRowId: 111, ownerIsLive: async () => false });
    assert.equal(cleanup.ok, true, JSON.stringify(cleanup));
    assert.equal(cleanup.branchDeleted, true, JSON.stringify(cleanup));
    assert.equal(existsSync(run.ownership.worktreePath), false, 'managed rule files must not retain a completed run worktree');
  } finally { f.close(); }
});

test('provisioned ready run integrates without an invalid lifecycle transition', async () => {
  const f = fixture('ready-run-integration-');
  try {
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (108, 'canary', 'running', '{}')").run();
    const baseline = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    const hook = makeIsolationClaimHook({
      slug: 'canary', projectRoot: f.repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline,
    });
    hook(f.db, 108);
    const ownership = getRunLifecycle(f.db, 108).ownership;
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
    assert.equal(getRunLifecycle(f.db, 108).state, RUN_LIFECYCLE_STATES.READY);

    writeFileSync(join(ownership.worktreePath, 'fixture.txt'), 'ready integration\n');
    git(ownership.worktreePath, ['add', '--', 'fixture.txt']);
    git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #6076 — ready integration fixture']);
    const runCommit = git(f.repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).stdout.toLowerCase();
    f.db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = 108').run(runCommit);
    clearRunOwnerProcess(f.db, 108);

    const outcome = await integrateRunCommitTransaction({
      db: f.db, projectRoot: f.repo, queueRowId: 108, promptNumber: 6076,
    });
    assert.equal(outcome.state, 'integrated');
    assert.equal(outcome.result.implementationCommit, runCommit);
  } finally { f.close(); }
});

test('a published verified implementation outranks a later empty run head as already landed', async () => {
  const f = fixture('published-verified-before-empty-head-');
  try {
    const origin = join(resolve(f.repo, '..'), 'origin.git');
    mkdirSync(origin, { recursive: true });
    git(origin, ['init', '--bare', '--initial-branch=master']);
    git(f.repo, ['remote', 'add', 'origin', origin]);
    git(f.repo, ['push', '-u', 'origin', 'master']);
    const run = startRun({
      db: f.db,
      repo: f.repo,
      rowId: 123,
      content: 'published verified implementation\n',
      subject: '[Orbit] Prompt #6947 — published implementation fixture',
    });
    git(f.repo, ['merge', '--ff-only', run.runCommit]);
    git(f.repo, ['push', 'origin', 'master']);
    git(run.ownership.worktreePath, ['commit', '--allow-empty', '-m', 'later empty run head']);
    const emptyRunHead = git(f.repo, ['rev-parse', `refs/heads/${run.ownership.runBranch}`]).stdout.toLowerCase();
    assert.notEqual(emptyRunHead, run.runCommit);

    ensureIntegrationTransactionSchema(f.db);
    f.db.prepare('UPDATE prompts SET run_commit_hash = ? WHERE id = 123').run(emptyRunHead);
    const outcome = await integrateIsolatedRun({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 123,
      promptNumber: 6947,
      cleanupBranch: false,
      processExit: { exitCode: 0, signal: null, killedByMonitor: false },
      projectConfig: {
        path: f.repo,
        gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
      },
    });

    assert.equal(outcome.state, 'already-done');
    assert.equal(outcome.mode, 'commits-already-reachable');
    assert.equal(outcome.diagnosticRunCommit, run.runCommit);
    const row = f.db.prepare('SELECT run_commit_hash, commit_verified_hash, integrated_commit_hash, integration_method FROM prompts WHERE id = 123').get();
    assert.equal(row.run_commit_hash, run.runCommit);
    assert.equal(row.commit_verified_hash, run.runCommit);
    assert.equal(row.integrated_commit_hash, run.runCommit);
    assert.equal(row.integration_method, 'commits_already_reachable');
  } finally { f.close(); }
});

test('Prompt #7385: a run pushed before settlement fast-forwards the registered checkout', async () => {
  const f = fixture('published-before-settlement-7385-');
  try {
    const origin = join(resolve(f.repo, '..'), 'origin-7385.git');
    mkdirSync(origin, { recursive: true });
    git(origin, ['init', '--bare', '--initial-branch=master']);
    git(f.repo, ['remote', 'add', 'origin', origin]);
    git(f.repo, ['push', '-u', 'origin', 'master']);
    const run = startRun({
      db: f.db,
      repo: f.repo,
      rowId: 7385,
      content: 'published before settlement\n',
      subject: '[Orbit] Prompt #7385 — published-before-settlement fixture',
    });
    git(run.ownership.worktreePath, ['push', 'origin', `${run.runCommit}:refs/heads/master`]);
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), run.baseline);
    assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8'), 'base\n');

    const outcome = await integrateIsolatedRun({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 7385,
      promptNumber: 7385,
      cleanupBranch: false,
      processExit: { exitCode: 0, signal: null, killedByMonitor: false },
      projectConfig: {
        path: f.repo,
        gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
      },
    });

    assert.equal(outcome.state, 'already-done');
    assert.equal(outcome.canonicalWorktreeSync?.lastReconciliationAction, 'fast-forwarded');
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), run.runCommit);
    assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8').replace(/\r\n/g, '\n'), 'published before settlement\n');
  } finally { f.close(); }
});

test('Prompt #7385: dirty canonical files block catch-up with a visible reason and preserved bytes', async () => {
  const f = fixture('dirty-published-before-settlement-7385-');
  try {
    const origin = join(resolve(f.repo, '..'), 'origin-dirty-7385.git');
    mkdirSync(origin, { recursive: true });
    git(origin, ['init', '--bare', '--initial-branch=master']);
    git(f.repo, ['remote', 'add', 'origin', origin]);
    git(f.repo, ['push', '-u', 'origin', 'master']);
    const run = startRun({
      db: f.db,
      repo: f.repo,
      rowId: 7386,
      content: 'remote version\n',
      subject: '[Orbit] Prompt #7385 — dirty checkout fixture',
    });
    git(run.ownership.worktreePath, ['push', 'origin', `${run.runCommit}:refs/heads/master`]);
    writeFileSync(join(f.repo, 'fixture.txt'), 'operator bytes\n');

    const outcome = await integrateIsolatedRun({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 7386,
      promptNumber: 7385,
      cleanupBranch: false,
      processExit: { exitCode: 0, signal: null, killedByMonitor: false },
      projectConfig: {
        path: f.repo,
        gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
      },
    });

    assert.equal(outcome.state, 'already-done');
    assert.equal(outcome.canonicalWorktreeSync?.preservationReason, 'dirty-behind');
    assert.match(outcome.canonicalWorktreeSync?.error || '', /dirty.*fixture\.txt/i);
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), run.baseline);
    assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8'), 'operator bytes\n');
    const alarm = f.db.prepare("SELECT * FROM autonomy_stall_incidents WHERE condition_id = 'canonical-checkout-behind' AND cleared_at IS NULL").get();
    assert.ok(alarm?.alarmed_at);
    assert.match(alarm.diagnosis, /did not advance.*dirty/i);
  } finally { f.close(); }
});

test('an empty run commit stays diagnostic on its run branch and resolves already-done without advancing canonical', async () => {
  const f = fixture('empty-run-integration-');
  try {
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (107, 'canary', 'running', '{}')").run();
    const baseline = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    const hook = makeIsolationClaimHook({
      slug: 'canary', projectRoot: f.repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline,
    });
    hook(f.db, 107);
    const ownership = getRunLifecycle(f.db, 107).ownership;
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
    transitionRunLifecycle(f.db, 107, RUN_LIFECYCLE_STATES.RUNNING);
    git(ownership.worktreePath, ['commit', '--allow-empty', '-m', '[Orbit] Prompt #5007 — already present']);
    const emptyRunCommit = git(f.repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).stdout.toLowerCase();
    assert.notEqual(emptyRunCommit, baseline);
    assert.equal(git(f.repo, ['rev-parse', `${emptyRunCommit}^{tree}`]).stdout, git(f.repo, ['rev-parse', `${emptyRunCommit}^1^{tree}`]).stdout);
    f.db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = 107').run(emptyRunCommit);
    clearRunOwnerProcess(f.db, 107);

    const outcome = await integrateIsolatedRun({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 107,
      promptNumber: 5007,
      cleanupBranch: false,
      processExit: { exitCode: 0, signal: null, killedByMonitor: false },
    });
    assert.equal(outcome.state, 'already-done');
    assert.equal(outcome.mode, 'no-new-commits');
    assert.equal(outcome.diagnosticRunCommit, emptyRunCommit);
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), baseline);
    assert.equal(git(f.repo, ['show-ref', '--verify', '--quiet', `refs/heads/${ownership.runBranch}`], { allowFailure: true }).status, 0);

    const row = f.db.prepare('SELECT * FROM prompts WHERE id = 107').get();
    const integration = JSON.parse(row.metadata).worktreeIntegration;
    assert.equal(integration.state, 'already-done');
    assert.equal(integration.mode, 'no-new-commits');
    assert.deepEqual(integration.changedPaths, []);
    assert.equal(integration.diagnosticRunCommit, emptyRunCommit);
    assert.equal(row.run_commit_hash, null);
    assert.equal(row.integrated_commit_hash, null);
    assert.equal(row.commit_verified_hash, null);
    assert.equal(row.reported_commit_hash, null);
  } finally { f.close(); }
});

test('pooled integration returns the exact dependency slot instead of leaking it as owned', async () => {
  const f = fixture('pooled-run-integration-');
  try {
    writeFileSync(join(f.repo, 'package.json'), '{"name":"pooled-integration","version":"1.0.0","type":"module"}\n');
    writeFileSync(join(f.repo, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{"name":"pooled-integration","version":"1.0.0"}}}\n');
    for (const ruleFile of ['AGENTS.md', 'ORBIT.md', 'CLAUDE.md']) {
      writeFileSync(join(f.repo, ruleFile), `baseline ${ruleFile}\n`);
    }
    writeFileSync(join(f.repo, 'provision.mjs'), `
      import { mkdirSync, writeFileSync } from 'node:fs';
      mkdirSync('node_modules', { recursive: true });
      writeFileSync('node_modules/pool-marker.txt', process.cwd());
    `);
    git(f.repo, ['add', '--', 'package.json', 'package-lock.json', 'provision.mjs', 'AGENTS.md', 'ORBIT.md', 'CLAUDE.md']);
    git(f.repo, ['commit', '-m', 'pool dependencies']);
    const baseline = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    const worktreeConfig = {
      isolation: 'preferred',
      dependencyMode: 'pool',
      canarySlots: 1,
      nativeRuntime: 'node',
      nativeModules: [],
      provision: { command: process.execPath, args: ['provision.mjs'], timeoutMs: 30_000 },
      prepare: null,
    };
    provisionDependencyPool({
      db: f.db,
      slug: 'canary',
      projectRoot: f.repo,
      baselineCommit: baseline,
      worktreeConfig,
    });
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (106, 'canary', 'running', '{}')").run();
    const hook = makeIsolationClaimHook({
      slug: 'canary',
      projectRoot: f.repo,
      canonicalRef: 'refs/heads/master',
      baselineCommit: baseline,
      dependencyMode: 'pool',
      poolSlotLimit: 1,
    });
    const ownership = hook(f.db, 106);
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership, worktreeConfig });
    transitionRunLifecycle(f.db, 106, RUN_LIFECYCLE_STATES.RUNNING);
    writeFileSync(join(ownership.worktreePath, 'fixture.txt'), 'pooled integration\n');
    git(ownership.worktreePath, ['add', '--', 'fixture.txt']);
    git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #5006 — pooled fixture']);
    for (const ruleFile of ['AGENTS.md', 'ORBIT.md', 'CLAUDE.md']) {
      writeFileSync(join(ownership.worktreePath, ruleFile), `Orbit-generated ${ruleFile}\n`);
    }
    const runCommit = git(f.repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).stdout.toLowerCase();
    f.db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = 106')
      .run(runCommit);
    clearRunOwnerProcess(f.db, 106);

    const outcome = await integrateIsolatedRun({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 106,
      promptNumber: 5006,
      worktreeConfig,
    });
    assert.equal(outcome.state, 'integrated');
    assert.equal(outcome.cleanup.reason, 'push-not-confirmed');
    assert.equal(getRunLifecycle(f.db, 106).state, RUN_LIFECYCLE_STATES.INTEGRATED);
    assert.equal(git(f.repo, ['show-ref', '--verify', '--quiet', 'refs/heads/run/q106'], { allowFailure: true }).status, 0);
    assert.equal(recordIntegrationPush({ db: f.db, projectRoot: f.repo, queueRowId: 106, pushed: true }).ok, true);
    const publishedCleanup = await cleanupIntegratedRunBranch({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 106,
      worktreeConfig,
      ownerIsLive: async () => false,
    });
    assert.equal(publishedCleanup.ok, true, JSON.stringify(publishedCleanup));
    assert.equal(getRunLifecycle(f.db, 106).state, RUN_LIFECYCLE_STATES.CLEANED);
    const slot = listDependencyPoolSlots(f.db, 'canary')[0];
    assert.equal(slot.state, 'available');
    assert.equal(slot.owner_queue_row_id, null);
    assert.equal(slot.owner_run_token, null);
    assert.notEqual(git(f.repo, ['show-ref', '--verify', '--quiet', 'refs/heads/run/q106'], { allowFailure: true }).status, 0);

    // A delayed/retried integration cleanup may arrive after the warm slot has
    // already been returned and claimed by the next run. It must complete
    // idempotently without stealing or resetting the new owner's slot.
    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (107, 'canary', 'running', '{}')").run();
    const nextBaseline = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    const nextHook = makeIsolationClaimHook({
      slug: 'canary',
      projectRoot: f.repo,
      canonicalRef: 'refs/heads/master',
      baselineCommit: nextBaseline,
      dependencyMode: 'pool',
      poolSlotLimit: 1,
    });
    const nextOwnership = nextHook(f.db, 107);
    assert.equal(nextOwnership.slotId, 1);

    const retryCleanup = await cleanupIntegratedRunBranch({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 106,
      worktreeConfig,
    });
    assert.equal(retryCleanup.ok, true, JSON.stringify(retryCleanup));
    const reusedSlot = listDependencyPoolSlots(f.db, 'canary')[0];
    assert.equal(reusedSlot.state, 'owned');
    assert.equal(reusedSlot.owner_queue_row_id, 107);
    assert.equal(reusedSlot.owner_run_token, nextOwnership.runToken);
  } finally { f.close(); }
});

function multiCommitRun(f, { mergeTip = false, ignoredLog = false } = {}) {
  const run = startRun({
    db: f.db, repo: f.repo, rowId: 123, content: 'run change\n',
    subject: '[Orbit] Prompt #8048 — create audit and probe',
  });
  const wt = run.ownership.worktreePath;
  writeFileSync(join(wt, 'audit.md'), 'initial audit\n');
  writeFileSync(join(wt, 'probe.mjs'), 'export const probe = true;\n');
  if (ignoredLog) writeFileSync(join(wt, 'COMPLETION_LOG.md'), 'run log\n');
  git(wt, ['add', '--', 'audit.md', 'probe.mjs', ...(ignoredLog ? ['COMPLETION_LOG.md'] : [])]);
  git(wt, ['commit', '--amend', '--no-edit']);
  const contentCommit = git(wt, ['rev-parse', 'HEAD']).stdout;

  writeFileSync(join(f.repo, 'intermediate.txt'), 'intermediate canonical work\n');
  git(f.repo, ['add', '--', 'intermediate.txt']);
  git(f.repo, ['commit', '-m', 'intermediate canonical work']);
  const intermediate = git(f.repo, ['rev-parse', 'HEAD']).stdout;
  git(wt, ['merge', '--no-ff', '-m', 'merge intermediate target', intermediate]);
  const mergeCommit = git(wt, ['rev-parse', 'HEAD']).stdout;
  writeFileSync(join(wt, 'audit.md'), 'edited audit\n');
  git(wt, ['add', '--', 'audit.md']);
  git(wt, ['commit', '-m', '[Orbit] Prompt #8048 — edit audit']);
  const editingCommit = git(wt, ['rev-parse', 'HEAD']).stdout;
  const commits = [contentCommit, mergeCommit, editingCommit];
  let patchBase = intermediate;
  if (mergeTip) {
    writeFileSync(join(f.repo, 'intermediate-two.txt'), 'second canonical update\n');
    git(f.repo, ['add', '--', 'intermediate-two.txt']);
    git(f.repo, ['commit', '-m', 'second canonical update']);
    patchBase = git(f.repo, ['rev-parse', 'HEAD']).stdout;
    git(wt, ['merge', '--no-ff', '-m', '[Orbit] Prompt #8048 — merge newer target', patchBase]);
    commits.push(git(wt, ['rev-parse', 'HEAD']).stdout);
  }
  const runCommit = git(wt, ['rev-parse', 'HEAD']).stdout;
  f.db.prepare('UPDATE prompts SET commit_verified_hash = ? WHERE id = 123').run(runCommit);
  writeFileSync(join(f.repo, 'canonical-later.txt'), 'later canonical work\n');
  if (ignoredLog) writeFileSync(join(f.repo, 'COMPLETION_LOG.md'), 'canonical log\n');
  git(f.repo, ['add', '--', 'canonical-later.txt', ...(ignoredLog ? ['COMPLETION_LOG.md'] : [])]);
  git(f.repo, ['commit', '-m', 'advance canonical beyond merged target']);
  return { ...run, runCommit, patchBase, commits };
}

for (const shape of [
  { name: 'editing tip', mergeTip: false, ignoredLog: false },
  { name: 'merge tip above earlier run commits', mergeTip: true, ignoredLog: false },
  { name: 'ignored log in an earlier commit', mergeTip: false, ignoredLog: true },
]) {
  test(`#8048 integrates the entire q12630-shaped run: ${shape.name}`, async () => {
    const f = fixture('multi-commit-net-change-');
    try {
      const run = multiCommitRun(f, shape);
      const author = git(f.repo, ['show', '-s', '--format=%an|%ae|%aI', run.runCommit]).stdout;
      const canonicalBefore = git(f.repo, ['rev-parse', 'HEAD']).stdout;
      const outcome = await integrateRunCommitTransaction({
        db: f.db, projectRoot: f.repo, queueRowId: 123, cleanupBranch: false,
      });
      assert.equal(outcome.state, 'integrated', JSON.stringify(outcome));
      assert.equal(outcome.integrationMethod, 'cherry_pick');
      assert.equal(outcome.verification.attributedRunParent, run.patchBase);
      const integrated = outcome.result.integrationCommit;
      assert.equal(git(f.repo, ['rev-parse', `${integrated}^`]).stdout, canonicalBefore);
      assert.equal(git(f.repo, ['show', 'master:audit.md']).stdout, 'edited audit');
      assert.equal(git(f.repo, ['show', 'master:probe.mjs']).stdout, 'export const probe = true;');
      assert.equal(git(f.repo, ['show', 'master:canonical-later.txt']).stdout, 'later canonical work');
      assert.equal(git(f.repo, ['show', '-s', '--format=%an|%ae|%aI', integrated]).stdout, author);
      const message = git(f.repo, ['show', '-s', '--format=%B', integrated]).stdout;
      for (const commit of run.commits) {
        assert.ok(message.includes(`${commit} ${git(f.repo, ['show', '-s', '--format=%s', commit]).stdout}`));
      }
      const tx = f.db.prepare('SELECT * FROM run_integration_transactions WHERE queue_row_id = 123').get();
      const evidence = JSON.parse(tx.publication_evidence);
      assert.equal(evidence.runCommit, run.runCommit);
      assert.equal(evidence.attributedRunParent, run.patchBase);
      assert.deepEqual(evidence.runCommits.map(commit => commit.hash).sort(), [...run.commits].sort());
      assert.deepEqual(JSON.parse(tx.verification_evidence).runCommits, evidence.runCommits);
      const row = f.db.prepare('SELECT * FROM prompts WHERE id = 123').get();
      assert.equal(row.run_commit_hash, run.runCommit);
      assert.equal(row.integrated_commit_hash, integrated);
      assert.deepEqual(JSON.parse(row.metadata).worktreeIntegration.runCommits, evidence.runCommits);
      if (shape.ignoredLog) {
        assert.equal(git(f.repo, ['show', 'master:COMPLETION_LOG.md']).stdout, 'canonical log');
        assert.deepEqual(JSON.parse(row.metadata).worktreeIntegration.ignoredRunLogPaths, ['COMPLETION_LOG.md']);
      }
      assert.equal((await inspectIntegrationWorktree({ integrationWorktree: integrationWorktreePathFor(f.repo) })).ok, true);
    } finally { f.close(); }
  });
}

for (const forceApply of [false, true]) {
  test(`#8048 genuine multi-commit conflict retains the run and clean worktree (${forceApply ? 'apply' : 'preflight'})`, async () => {
    const f = fixture('multi-commit-conflict-');
    try {
      const run = multiCommitRun(f);
      writeFileSync(join(f.repo, 'fixture.txt'), 'canonical conflicting change\n');
      git(f.repo, ['add', '--', 'fixture.txt']);
      git(f.repo, ['commit', '-m', 'genuine conflict with earlier run commit']);
      const canonicalBefore = git(f.repo, ['rev-parse', 'HEAD']).stdout;
      const commands = [];
      const runGit = (cwd, args, options) => {
        commands.push(args);
        // Force the real three-way apply to encounter the conflict as well as
        // testing the normal merge-tree preflight refusal in the other case.
        if (forceApply && args[0] === 'merge-tree') return { ok: true, status: 0, stdout: '', stderr: '' };
        return defaultRunGit(cwd, args, options);
      };
      const outcome = await integrateRunCommitTransaction({ db: f.db, projectRoot: f.repo, queueRowId: 123, runGit });
      assert.equal(outcome.state, 'conflict', JSON.stringify(outcome));
      assert.equal(outcome.reason, 'run_branch_conflict');
      assert.deepEqual(outcome.conflictFiles, ['fixture.txt']);
      assert.equal(outcome.cleanAbort, true);
      assert.equal(git(f.repo, ['rev-parse', 'master']).stdout, canonicalBefore);
      assert.equal(git(f.repo, ['rev-parse', `refs/heads/${run.ownership.runBranch}`]).stdout, run.runCommit);
      const row = f.db.prepare('SELECT * FROM prompts WHERE id = 123').get();
      assert.equal(row.status, 'finalizing_blocked');
      assert.deepEqual(JSON.parse(row.terminal_reason).evidence.conflictingPaths, ['fixture.txt']);
      const wt = integrationWorktreePathFor(f.repo);
      assert.equal((await inspectIntegrationWorktree({ integrationWorktree: wt })).ok, true);
      assert.equal(git(wt, ['rev-parse', 'HEAD']).stdout, canonicalBefore);
      assert.equal(git(wt, ['status', '--porcelain']).stdout, '');
      if (forceApply) {
        assert.ok(commands.some(args => args[0] === 'apply'));
        assert.ok(commands.some(args => args[0] === 'reset' && args[1] === '--hard'));
        assert.ok(!commands.some(args => args[0] === 'cherry-pick'));
      }
    } finally { f.close(); }
  });
}

test('#8048 an empty editing tip cannot hide earlier unintegrated work', async () => {
  const f = fixture('empty-tip-earlier-work-');
  try {
    const run = multiCommitRun(f);
    git(run.ownership.worktreePath, ['commit', '--allow-empty', '-m', '[Orbit] Prompt #8048 — empty follow-up']);
    const tip = git(run.ownership.worktreePath, ['rev-parse', 'HEAD']).stdout;
    f.db.prepare('UPDATE prompts SET commit_verified_hash = ? WHERE id = 123').run(tip);
    const outcome = await integrateRunCommitTransaction({ db: f.db, projectRoot: f.repo, queueRowId: 123 });
    assert.equal(outcome.state, 'integrated', JSON.stringify(outcome));
    assert.equal(git(f.repo, ['show', 'master:audit.md']).stdout, 'edited audit');
    assert.equal(git(f.repo, ['show', 'master:probe.mjs']).stdout, 'export const probe = true;');
  } finally { f.close(); }
});

for (const { upstream, publishedEarlier, name } of [
  { upstream: false, publishedEarlier: false, name: 'local tip' },
  { upstream: true, publishedEarlier: false, name: 'upstream tip' },
  { upstream: true, publishedEarlier: true, name: 'upstream earlier commit' },
]) {
test(`#8048 patch-equivalent commits cannot hide unintegrated run work (${name})`, async () => {
  const f = fixture('equivalent-tip-earlier-work-');
  try {
    const run = startRun({ db: f.db, repo: f.repo, rowId: 123, content: 'temporary\n', subject: '[Orbit] Prompt #8048 — earlier file' });
    writeFileSync(join(run.ownership.worktreePath, 'fixture.txt'), 'base\n');
    writeFileSync(join(run.ownership.worktreePath, 'earlier.txt'), 'earlier run work\n');
    git(run.ownership.worktreePath, ['add', '--', 'fixture.txt', 'earlier.txt']);
    git(run.ownership.worktreePath, ['commit', '--amend', '--no-edit']);
    const earlier = git(run.ownership.worktreePath, ['rev-parse', 'HEAD']).stdout;
    writeFileSync(join(run.ownership.worktreePath, 'fixture.txt'), 'tip change\n');
    git(run.ownership.worktreePath, ['add', '--', 'fixture.txt']);
    git(run.ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #8048 — tip edit']);
    const tip = git(run.ownership.worktreePath, ['rev-parse', 'HEAD']).stdout;
    f.db.prepare('UPDATE prompts SET commit_verified_hash = ? WHERE id = 123').run(tip);
    git(f.repo, ['cherry-pick', publishedEarlier ? earlier : tip], publishedEarlier
      ? { env: { GIT_COMMITTER_NAME: 'Canonical Publisher' } } : {});
    if (upstream) {
      const origin = join(resolve(f.repo, '..'), 'origin.git');
      mkdirSync(origin, { recursive: true });
      git(origin, ['init', '--bare', '--initial-branch=master']);
      git(f.repo, ['remote', 'add', 'origin', origin]);
      git(f.repo, ['push', '-u', 'origin', 'master']);
      if (publishedEarlier) {
        const equivalent = git(f.repo, ['cherry', 'origin/master', tip]).stdout;
        assert.ok(equivalent.split(/\r?\n/).includes(`- ${earlier}`), 'earlier work is patch-equivalent, not ancestry-reachable');
        assert.ok(equivalent.split(/\r?\n/).includes(`+ ${tip}`), 'the editing tip is still unpublished');
      }
    }
    const outcome = await integrateRunCommitTransaction({ db: f.db, projectRoot: f.repo, queueRowId: 123 });
    assert.equal(outcome.state, 'integrated', JSON.stringify(outcome));
    assert.equal(git(f.repo, ['show', 'master:earlier.txt']).stdout, 'earlier run work');
    assert.equal(git(f.repo, ['show', 'master:fixture.txt']).stdout, 'tip change');
  } finally { f.close(); }
});
}

test('#8048 an already-reachable run retains its publication settlement', async () => {
  const f = fixture('reachable-run-settlement-');
  try {
    const run = startRun({ db: f.db, repo: f.repo, rowId: 123, content: 'landed work\n', subject: '[Orbit] Prompt #8048 — landed run' });
    git(f.repo, ['merge', '--ff-only', run.runCommit]);
    const outcome = await integrateRunCommitTransaction({ db: f.db, projectRoot: f.repo, queueRowId: 123, cleanupBranch: false });
    assert.equal(outcome.state, 'already-done');
    assert.equal(outcome.mode, 'commits-already-reachable');
    const row = f.db.prepare('SELECT * FROM prompts WHERE id = 123').get();
    assert.equal(row.run_commit_hash, run.runCommit);
    assert.equal(row.integrated_commit_hash, run.runCommit);
    assert.equal(row.integration_method, 'commits_already_reachable');
  } finally { f.close(); }
});

test('diverged canonical tip applies the run net change and preserves author identity/date', async () => {
  const f = fixture();
  try {
    const run = startRun({ db: f.db, repo: f.repo, rowId: 102, content: 'run change\n', subject: '[Orbit] Prompt #5002 — fixture' });
    const launchAttemptId = '9f85b897-7e0f-4ac9-ae3e-05eee3fb4a46';
    f.db.exec('ALTER TABLE prompts ADD COLUMN launch_attempt_id TEXT');
    f.db.prepare('UPDATE prompts SET launch_attempt_id=? WHERE id=102').run(launchAttemptId);
    writeFileSync(join(f.repo, 'canonical.txt'), 'newer work\n');
    git(f.repo, ['add', '--', 'canonical.txt']);
    git(f.repo, ['commit', '-m', 'newer canonical work']);
    const base = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    const author = git(f.repo, ['show', '-s', '--format=%an|%ae|%aI', run.runCommit]).stdout;
    const outcome = await integrateIsolatedRun({ db: f.db, projectRoot: f.repo, queueRowId: 102, promptNumber: 5002 });
    assert.equal(outcome.state, 'integrated');
    assert.equal(outcome.integrationMethod, 'cherry_pick');
    assert.notEqual(outcome.result.integrationCommit, run.runCommit);
    assert.equal(git(f.repo, ['show', '-s', '--format=%(trailers:key=Orbit-Run-Id,valueonly)', outcome.result.integrationCommit]).stdout, launchAttemptId);
    assert.equal(git(f.repo, ['show', '-s', '--format=%an|%ae|%aI', outcome.result.integrationCommit]).stdout, author);
    assert.equal(git(f.repo, ['rev-parse', `${outcome.result.integrationCommit}^`]).stdout.toLowerCase(), base);
    assert.equal(git(f.repo, ['show', `${outcome.result.integrationCommit}:fixture.txt`]).stdout, 'run change');
    assert.equal(git(f.repo, ['show', `${outcome.result.integrationCommit}:canonical.txt`]).stdout, 'newer work');
    const row = f.db.prepare('SELECT * FROM prompts WHERE id = 102').get();
    assert.equal(row.run_commit_hash, run.runCommit);
    assert.equal(row.integrated_commit_hash, outcome.result.integrationCommit);
    assert.equal(row.integration_method, 'cherry_pick');
  } finally { f.close(); }
});

test('diverged attributed merge selects canonical parent 2 and applies only prompt-owned changes', async () => {
  const f = fixture('merge-mainline-finalization-');
  try {
    writeFileSync(join(f.repo, 'shared.txt'), 'baseline\n');
    writeFileSync(join(f.repo, 'COMPLETION_LOG.md'), '# Canonical log\n');
    git(f.repo, ['add', '--', 'shared.txt', 'COMPLETION_LOG.md']);
    git(f.repo, ['commit', '-m', 'merge fixture baseline']);

    f.db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (122, 'canary', 'running', '{}')").run();
    const baseline = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    const hook = makeIsolationClaimHook({
      slug: 'canary', projectRoot: f.repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline,
    });
    hook(f.db, 122);
    const ownership = getRunLifecycle(f.db, 122).ownership;
    provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
    transitionRunLifecycle(f.db, 122, RUN_LIFECYCLE_STATES.RUNNING);

    writeFileSync(join(f.repo, 'shared.txt'), 'upstream\n');
    writeFileSync(join(f.repo, 'upstream.txt'), 'canonical parent two\n');
    git(f.repo, ['add', '--', 'shared.txt', 'upstream.txt']);
    git(f.repo, ['commit', '-m', 'upstream moved during run']);
    const upstreamParent = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();

    git(ownership.worktreePath, ['merge', '--no-commit', '--no-ff', upstreamParent]);
    writeFileSync(join(ownership.worktreePath, 'fixture.txt'), 'prompt-owned merge result\n');
    writeFileSync(join(ownership.worktreePath, 'COMPLETION_LOG.md'), '# Canonical log\nrun-authored entry\n');
    git(ownership.worktreePath, ['add', '--', 'fixture.txt', 'COMPLETION_LOG.md']);
    git(ownership.worktreePath, ['commit', '-m', '[Orbit] Prompt #6628 — merge mainline fixture']);
    const runCommit = git(f.repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).stdout.toLowerCase();
    const parents = git(f.repo, ['show', '-s', '--format=%P', runCommit]).stdout.split(/\s+/);
    assert.deepEqual(parents, [baseline, upstreamParent]);
    f.db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = 122').run(runCommit);
    clearRunOwnerProcess(f.db, 122);

    writeFileSync(join(f.repo, 'shared.txt'), 'newer canonical value\n');
    writeFileSync(join(f.repo, 'canonical-later.txt'), 'must survive integration\n');
    git(f.repo, ['add', '--', 'shared.txt', 'canonical-later.txt']);
    git(f.repo, ['commit', '-m', 'canonical moved again']);
    const canonicalBefore = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();

    const outcome = await integrateIsolatedRun({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 122,
      promptNumber: 6628,
    });
    assert.equal(outcome.state, 'integrated', JSON.stringify(outcome));
    assert.equal(outcome.integrationMethod, 'cherry_pick');
    assert.equal(outcome.verification.attributedRunParent, upstreamParent);
    assert.equal(git(f.repo, ['rev-parse', `${outcome.result.integrationCommit}^`]).stdout.toLowerCase(), canonicalBefore);
    assert.equal(git(f.repo, ['show', 'refs/heads/master:fixture.txt']).stdout, 'prompt-owned merge result');
    assert.equal(git(f.repo, ['show', 'refs/heads/master:shared.txt']).stdout, 'newer canonical value');
    assert.equal(git(f.repo, ['show', 'refs/heads/master:upstream.txt']).stdout, 'canonical parent two');
    assert.equal(git(f.repo, ['show', 'refs/heads/master:canonical-later.txt']).stdout, 'must survive integration');
    assert.equal(git(f.repo, ['show', 'refs/heads/master:COMPLETION_LOG.md']).stdout, '# Canonical log');
    assert.deepEqual(outcome.verification.changedPaths, ['fixture.txt']);
    const row = f.db.prepare('SELECT status, integration_method, terminal_reason FROM prompts WHERE id = 122').get();
    assert.equal(row.integration_method, 'cherry_pick');
    assert.notEqual(row.status, 'finalizing_blocked');
  } finally { f.close(); }
});

test('run-authored completion logs are excluded and left for canonical projection', async () => {
  const f = fixture('completion-log-exclusion-');
  try {
    writeFileSync(join(f.repo, 'COMPLETION_LOG.md'), '# Canonical log\n');
    git(f.repo, ['add', '--', 'COMPLETION_LOG.md']);
    git(f.repo, ['commit', '-m', 'canonical completion log']);
    const run = startRun({
      db: f.db,
      repo: f.repo,
      rowId: 107,
      content: 'implementation plus log\n',
      subject: '[Orbit] Prompt #5007 — completion projection fixture',
    });
    writeFileSync(join(run.ownership.worktreePath, 'COMPLETION_LOG.md'), '# Canonical log\nrun-authored entry\n');
    git(run.ownership.worktreePath, ['add', '--', 'COMPLETION_LOG.md']);
    git(run.ownership.worktreePath, ['commit', '--amend', '--no-edit']);
    const amended = git(f.repo, ['rev-parse', 'refs/heads/run/q107']).stdout.toLowerCase();
    f.db.prepare('UPDATE prompts SET commit_verified_hash = ? WHERE id = 107').run(amended);

    const outcome = await integrateIsolatedRun({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 107,
      promptNumber: 5007,
    });
    assert.equal(outcome.state, 'integrated');
    assert.equal(outcome.integrationMethod, 'cherry_pick');
    assert.equal(git(f.repo, ['show', 'refs/heads/master:COMPLETION_LOG.md']).stdout, '# Canonical log');
    assert.equal(git(f.repo, ['show', 'refs/heads/master:fixture.txt']).stdout, 'implementation plus log');
    assert.deepEqual(outcome.verification.changedPaths, ['fixture.txt']);
    const metadata = JSON.parse(f.db.prepare('SELECT metadata FROM prompts WHERE id = 107').get().metadata);
    assert.deepEqual(metadata.worktreeIntegration.ignoredRunLogPaths, ['COMPLETION_LOG.md']);
  } finally { f.close(); }
});

test('selective integration applies a run patch larger than the 64KB retained-output clamp', async () => {
  const f = fixture('large-selective-integration-patch-');
  try {
    writeFileSync(join(f.repo, 'COMPLETION_LOG.md'), '# Canonical log\n');
    git(f.repo, ['add', '--', 'COMPLETION_LOG.md']);
    git(f.repo, ['commit', '-m', 'canonical completion log']);
    const largeContent = 'large selective integration payload\n'.repeat(4000);
    const run = startRun({
      db: f.db,
      repo: f.repo,
      rowId: 119,
      content: largeContent,
      subject: '[Orbit] Prompt #6570 — large selective integration patch',
    });
    writeFileSync(join(run.ownership.worktreePath, 'COMPLETION_LOG.md'), '# Canonical log\nrun-authored entry\n');
    git(run.ownership.worktreePath, ['add', '--', 'COMPLETION_LOG.md']);
    git(run.ownership.worktreePath, ['commit', '--amend', '--no-edit']);
    const amended = git(f.repo, ['rev-parse', 'refs/heads/run/q119']).stdout.toLowerCase();
    f.db.prepare('UPDATE prompts SET commit_verified_hash = ? WHERE id = 119').run(amended);
    const patch = git(f.repo, ['diff', '--binary', `${amended}^`, amended]);
    assert.ok(patch.stdout.length > 64 * 1024, `expected over-clamp patch, got ${patch.stdout.length}`);

    const outcome = await integrateIsolatedRun({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 119,
      promptNumber: 6570,
    });

    assert.equal(outcome.state, 'integrated', JSON.stringify(outcome));
    assert.equal(outcome.integrationMethod, 'cherry_pick');
    assert.equal(git(f.repo, ['show', 'refs/heads/master:fixture.txt']).stdout, largeContent.trimEnd());
    assert.equal(git(f.repo, ['show', 'refs/heads/master:COMPLETION_LOG.md']).stdout, '# Canonical log');
  } finally { f.close(); }
});

test('staged per-node completion logs do not block integration and are recorded on the transaction', async () => {
  const f = fixture('staged-completion-log-hygiene-');
  try {
    writeFileSync(join(f.repo, 'COMPLETION_LOG.ChrisPC.md'), '# Canonical node log\n');
    writeFileSync(join(f.repo, 'COMPLETION_LOG.ChrisPC.archive.md'), '# Canonical node archive\n');
    git(f.repo, ['add', '--', 'COMPLETION_LOG.ChrisPC.md', 'COMPLETION_LOG.ChrisPC.archive.md']);
    git(f.repo, ['commit', '-m', 'canonical per-node completion logs']);
    const run = startRun({
      db: f.db,
      repo: f.repo,
      rowId: 111,
      content: 'staged log hygiene\n',
      subject: '[Orbit] Prompt #5011 — staged log hygiene',
    });
    const integrationWorktree = await ensureIntegrationWorktree({ projectRoot: f.repo, tipCommit: run.baseline });
    writeFileSync(join(integrationWorktree, 'COMPLETION_LOG.ChrisPC.md'), '# Canonical node log\nignored staged edit\n');
    writeFileSync(join(integrationWorktree, 'COMPLETION_LOG.ChrisPC.archive.md'), '# Canonical node archive\nignored staged edit\n');
    git(integrationWorktree, ['add', '--', 'COMPLETION_LOG.ChrisPC.md', 'COMPLETION_LOG.ChrisPC.archive.md']);

    const outcome = await integrateIsolatedRun({ db: f.db, projectRoot: f.repo, queueRowId: 111, promptNumber: 5011 });

    assert.equal(outcome.state, 'integrated');
    const transaction = f.db.prepare('SELECT ignored_paths FROM run_integration_transactions WHERE queue_row_id = 111').get();
    assert.deepEqual(JSON.parse(transaction.ignored_paths), [
      'COMPLETION_LOG.ChrisPC.archive.md',
      'COMPLETION_LOG.ChrisPC.md',
    ]);
  } finally { f.close(); }
});

test('unstaged completion logs are ignored, while genuine dirt and MERGE_HEAD still block', async () => {
  const f = fixture('completion-log-hygiene-');
  try {
    writeFileSync(join(f.repo, 'COMPLETION_LOG.ChrisPC.md'), '# Canonical node log\n');
    writeFileSync(join(f.repo, 'COMPLETION_LOG.ChrisPC.archive.md'), '# Canonical node archive\n');
    git(f.repo, ['add', '--', 'COMPLETION_LOG.ChrisPC.md', 'COMPLETION_LOG.ChrisPC.archive.md']);
    git(f.repo, ['commit', '-m', 'canonical per-node completion logs']);
    const wt = await ensureIntegrationWorktree({ projectRoot: f.repo, tipCommit: git(f.repo, ['rev-parse', 'HEAD']).stdout });
    writeFileSync(join(wt, 'COMPLETION_LOG.ChrisPC.md'), '# Canonical node log\nun-staged edit\n');
    writeFileSync(join(wt, 'COMPLETION_LOG.ChrisPC.archive.md'), '# Canonical node archive\nun-staged edit\n');

    const ignored = await inspectIntegrationWorktree({ integrationWorktree: wt });
    assert.equal(ignored.ok, true);
    assert.deepEqual(ignored.dirty, []);
    assert.deepEqual(ignored.ignored, [
      'COMPLETION_LOG.ChrisPC.archive.md',
      'COMPLETION_LOG.ChrisPC.md',
    ]);

    writeFileSync(join(wt, 'must-block.txt'), 'genuine dirt\n');
    const dirty = await inspectIntegrationWorktree({ integrationWorktree: wt });
    assert.equal(dirty.ok, false);
    assert.deepEqual(dirty.dirty, ['?? must-block.txt']);
    assert.deepEqual(dirty.ignored, [
      'COMPLETION_LOG.ChrisPC.archive.md',
      'COMPLETION_LOG.ChrisPC.md',
    ]);
    rmSync(join(wt, 'must-block.txt'));

    const mergeHead = resolve(wt, git(wt, ['rev-parse', '--git-path', 'MERGE_HEAD']).stdout);
    writeFileSync(mergeHead, `${git(f.repo, ['rev-parse', 'HEAD']).stdout}\n`);
    const inProgress = await inspectIntegrationWorktree({ integrationWorktree: wt });
    assert.equal(inProgress.ok, false);
    assert.deepEqual(inProgress.dirty, []);
    assert.deepEqual(inProgress.ignored, [
      'COMPLETION_LOG.ChrisPC.archive.md',
      'COMPLETION_LOG.ChrisPC.md',
    ]);
    assert.deepEqual(inProgress.inProgress, ['MERGE_HEAD']);
    rmSync(mergeHead, { force: true });
  } finally { f.close(); }
});

test('conflict cleanly blocks finalization and retains the run branch', async () => {
  const f = fixture();
  try {
    const run = startRun({ db: f.db, repo: f.repo, rowId: 103, content: 'run version\n', subject: '[Orbit] Prompt #5003 — fixture' });
    writeFileSync(join(f.repo, 'fixture.txt'), 'canonical version\n');
    git(f.repo, ['add', '--', 'fixture.txt']);
    git(f.repo, ['commit', '-m', 'conflicting canonical work']);
    const canonicalBefore = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    const outcome = await integrateIsolatedRun({ db: f.db, projectRoot: f.repo, queueRowId: 103, promptNumber: 5003 });
    assert.equal(outcome.state, 'conflict');
    assert.equal(outcome.reason, 'run_branch_conflict');
    assert.equal(outcome.cleanAbort, true);
    assert.deepEqual(outcome.conflictFiles, ['fixture.txt']);
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), canonicalBefore);
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/run/q103']).stdout.toLowerCase(), run.runCommit);
    const row = f.db.prepare('SELECT status, integrated_commit_hash, terminal_reason FROM prompts WHERE id = 103').get();
    // RULING (#6422, "Delete finalize waiting states"): a merge conflict is
    // no longer degraded to terminal partial. It remains FINALIZING_BLOCKED so
    // the preserved run branch can be reconciled without hiding operator work.
    assert.equal(row.status, 'finalizing_blocked');
    assert.equal(row.integrated_commit_hash, null);
    assert.equal(JSON.parse(row.terminal_reason).state, 'FINALIZING_BLOCKED');
    assert.equal(JSON.parse(row.terminal_reason).reason, 'run_branch_conflict');
    assert.match(JSON.parse(row.terminal_reason).headline, /kept safely for review/);
    const hygiene = await inspectIntegrationWorktree({ integrationWorktree: integrationWorktreePathFor(f.repo) });
    assert.equal(hygiene.ok, true);
    assert.equal(f.db.prepare('SELECT state FROM run_integration_transactions WHERE queue_row_id = 103').get().state, 'failed');
  } finally { f.close(); }
});

for (const parkedState of [RUN_LIFECYCLE_STATES.CONFLICT, RUN_LIFECYCLE_STATES.CLEANUP_PENDING]) {
test(`a parked ${parkedState} run reconciles upstream publication despite divergent local canonical`, async () => {
  const f = fixture('published-run-conflict-');
  try {
    const run = startRun({ db: f.db, repo: f.repo, rowId: 106, content: 'run version\n', subject: '[Orbit] Prompt #6827 — published conflict fixture' });
    writeFileSync(join(f.repo, 'fixture.txt'), 'local conflicting version\n');
    git(f.repo, ['add', '--', 'fixture.txt']);
    git(f.repo, ['commit', '-m', 'local conflicting canonical work']);
    const blocked = await integrateIsolatedRun({ db: f.db, projectRoot: f.repo, queueRowId: 106, promptNumber: 6827 });
    assert.equal(blocked.state, 'conflict');
    transitionRunLifecycle(f.db, 106, parkedState, { force: true });
    writeFileSync(join(f.repo, 'fixture.txt'), 'operator edits must survive\n');
    writeFileSync(join(f.repo, 'operator-notes.txt'), 'untracked operator notes\n');
    // q11240 shape: the checkout remains divergent, but the canonical remote
    // gains the complete run commit before the parked row is re-evaluated.
    git(f.repo, ['update-ref', 'refs/remotes/origin/master', run.runCommit]);

    const settlements = [];
    const retry = await retryRetryableIntegrations({
      db: f.db, projectRoot: f.repo, project: 'canary',
      settle: ({ row, outcome }) => {
        settlements.push({ id: row.id, outcome });
        f.db.prepare("UPDATE prompts SET status = 'completed', terminal_reason = NULL WHERE id = ?").run(row.id);
        return true;
      },
    });

    assert.deepEqual(retry.reconciledBlocked, [106]);
    assert.equal(settlements[0].outcome.state, 'already-done');
    assert.equal(settlements[0].outcome.mode, 'commits-already-reachable');
    assert.equal(getRunLifecycle(f.db, 106).state, RUN_LIFECYCLE_STATES.INTEGRATED);
    const row = f.db.prepare('SELECT status, terminal_reason, metadata, integrated_commit_hash FROM prompts WHERE id = 106').get();
    assert.equal(row.status, 'completed');
    assert.equal(row.terminal_reason, null);
    assert.equal(row.integrated_commit_hash, run.runCommit);
    assert.equal(JSON.parse(row.metadata).worktreeIntegration.derivedPublicationTruth.rule, 'entry-commit-on-upstream');
    assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8'), 'operator edits must survive\n');
    assert.equal(readFileSync(join(f.repo, 'operator-notes.txt'), 'utf8'), 'untracked operator notes\n');
    assert.equal(git(f.repo, ['show-ref', '--verify', '--quiet', 'refs/salvage/q106'], { allowFailure: true }).status, 1, 'already-integrated work has no salvage ref for unlanded changes');
  } finally { f.close(); }
});
}

test('a blocked run remains retryable after resource cleanup was deferred', async () => {
  const f = fixture('cleanup-pending-integration-');
  try {
    const run = startRun({ db: f.db, repo: f.repo, rowId: 1492, content: 'preserved implementation\n', subject: '[Orbit] Prompt #7011 — cleanup recovery fixture' });
    f.db.prepare("UPDATE prompts SET status = 'finalizing_blocked' WHERE id = 1492").run();
    transitionRunLifecycle(f.db, 1492, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, { force: true });
    const observed = await integrateRunCommitTransaction({ db: f.db, projectRoot: f.repo, queueRowId: 1492, reconcileOnly: true, cleanupBranch: false });
    assert.equal(observed.state, 'still-blocked');
    assert.equal(getRunLifecycle(f.db, 1492).state, RUN_LIFECYCLE_STATES.CLEANUP_PENDING);
    const retry = await integrateRunCommitTransaction({ db: f.db, projectRoot: f.repo, queueRowId: 1492, promptNumber: 7011, cleanupBranch: false });
    assert.equal(retry.state, 'integrated');
    assert.equal(retry.result.implementationCommit, run.runCommit);
    assert.equal(getRunLifecycle(f.db, 1492).state, RUN_LIFECYCLE_STATES.INTEGRATED);
    assert.equal(git(f.repo, ['merge-base', '--is-ancestor', run.runCommit, 'master']).status, 0);
  } finally { f.close(); }
});

test('cleanup bookkeeping never authorizes integration of an active or cancelled run', async () => {
  for (const status of ['running', 'pending_approval', 'cancelled']) {
    const f = fixture('cleanup-pending-refusal-');
    try {
      startRun({ db: f.db, repo: f.repo, rowId: 1492, content: 'held implementation\n', subject: '[Orbit] Prompt #7011 — held fixture' });
      f.db.prepare('UPDATE prompts SET status = ? WHERE id = 1492').run(status);
      transitionRunLifecycle(f.db, 1492, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, { force: true });
      const before = git(f.repo, ['rev-parse', 'master']).stdout;
      const outcome = await integrateRunCommitTransaction({ db: f.db, projectRoot: f.repo, queueRowId: 1492, cleanupBranch: false });
      assert.equal(outcome.state, 'error');
      assert.equal(git(f.repo, ['rev-parse', 'master']).stdout, before);
      assert.equal(getRunLifecycle(f.db, 1492).state, RUN_LIFECYCLE_STATES.CLEANUP_PENDING);
    } finally { f.close(); }
  }
});

test('strict preflight refuses a dirty integration worktree before canonical mutation', async () => {
  const f = fixture();
  try {
    startRun({ db: f.db, repo: f.repo, rowId: 104, content: 'run version\n', subject: '[Orbit] Prompt #5004 — fixture' });
    const canonicalBefore = git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase();
    const wt = await ensureIntegrationWorktree({ projectRoot: f.repo, tipCommit: canonicalBefore });
    writeFileSync(join(wt, 'dirty.txt'), 'must block\n');
    const outcome = await integrateIsolatedRun({ db: f.db, projectRoot: f.repo, queueRowId: 104 });
    assert.equal(outcome.state, 'error');
    assert.match(outcome.error, /not clean/);
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), canonicalBefore);
    assert.equal(readFileSync(join(wt, 'dirty.txt'), 'utf8'), 'must block\n');
  } finally { f.close(); }
});

test('startup recovery heals master_updated truth, records the row, and resumes cleanup idempotently', async () => {
  const f = fixture();
  try {
    const run = startRun({ db: f.db, repo: f.repo, rowId: 105, content: 'recovery\n', subject: '[Orbit] Prompt #5005 — fixture' });
    const outcome = await integrateIsolatedRun({ db: f.db, projectRoot: f.repo, queueRowId: 105, cleanupBranch: false });
    assert.equal(outcome.state, 'integrated');
    f.db.prepare("UPDATE run_integration_transactions SET state = 'master_updated' WHERE queue_row_id = 105").run();
    f.db.prepare('UPDATE prompts SET integrated_commit_hash = NULL, integration_method = NULL, integration_base_hash = NULL, integrated_at = NULL WHERE id = 105').run();
    transitionRunLifecycle(f.db, 105, RUN_LIFECYCLE_STATES.FINALIZING, { force: true });
    const healed = await recoverInterruptedIntegration({ db: f.db, projectRoot: f.repo, queueRowId: 105 });
    assert.equal(healed.state, 'healed');
    const row = f.db.prepare('SELECT run_commit_hash, integrated_commit_hash FROM prompts WHERE id = 105').get();
    assert.equal(row.run_commit_hash, run.runCommit);
    assert.equal(row.integrated_commit_hash, outcome.result.integrationCommit);
    assert.equal((await recoverInterruptedIntegration({ db: f.db, projectRoot: f.repo, queueRowId: 105 })).state, 'healed');
  } finally { f.close(); }
});

test('integration mutex serializes project writers', async () => {
  const f = fixture();
  try {
    const releaseFirst = await acquireIntegrationMutex(f.repo, { timeoutMs: 2_000, pollMs: 10 });
    let acquired = false;
    const second = acquireIntegrationMutex(f.repo, { timeoutMs: 2_000, pollMs: 10 }).then(release => { acquired = true; return release; });
    await new Promise(resolveWait => setTimeout(resolveWait, 40));
    assert.equal(acquired, false);
    releaseFirst();
    const releaseSecond = await second;
    assert.equal(acquired, true);
    releaseSecond();
  } finally { f.close(); }
});

test('integration mutex refuses a second writer while the first still owns the lock', async () => {
  const f = fixture('double-integration-refusal-');
  try {
    const releaseFirst = await acquireIntegrationMutex(f.repo, { timeoutMs: 2_000, pollMs: 10 });
    await assert.rejects(
      acquireIntegrationMutex(f.repo, { timeoutMs: 40, pollMs: 5 }),
      /Timed out waiting for the serialized worktree-integration mutex/,
    );
    releaseFirst();
  } finally { f.close(); }
});

function markRetryableIntegrationFailure(db, rowId, { cancelled = false } = {}) {
  db.prepare(`UPDATE prompts SET status = ?, terminal_reason = ? WHERE id = ?`).run(
    cancelled ? 'cancelled' : 'failed',
    JSON.stringify({
      state: 'WORKTREE_INTEGRATION_ERROR', retryable: true,
      headline: 'Integration worktree was temporarily dirty.',
    }),
    rowId,
  );
}

test('retry sweep leaves a dirty integration worktree untouched, then integrates and settles once clean', async () => {
  const f = fixture('retryable-integration-');
  try {
    const run = startRun({ db: f.db, repo: f.repo, rowId: 108, content: 'retry me\n', subject: '[Orbit] Prompt #6009 — retry fixture' });
    markRetryableIntegrationFailure(f.db, 108);
    const wt = await ensureIntegrationWorktree({ projectRoot: f.repo, tipCommit: run.baseline });
    writeFileSync(join(wt, 'dirty.txt'), 'hold integration\n');
    const dirty = await retryRetryableIntegrations({ db: f.db, projectRoot: f.repo, project: 'canary' });
    assert.deepEqual(dirty.attempted, []);
    assert.equal(dirty.skipped[0].reason, 'integration-worktree-not-clean');
    assert.equal(JSON.parse(f.db.prepare('SELECT metadata FROM prompts WHERE id = 108').get().metadata).worktreeIntegrationRetry, undefined, 'dirty precondition must not consume an attempt');
    assert.equal(f.db.prepare('SELECT terminal_reason FROM prompts WHERE id = 108').get().terminal_reason.includes('WORKTREE_INTEGRATION_ERROR'), true);

    rmSync(join(wt, 'dirty.txt'));
    let settled = 0;
    const clean = await retryRetryableIntegrations({
      db: f.db, projectRoot: f.repo, project: 'canary',
      settle: () => { settled += 1; },
    });
    assert.deepEqual(clean.attempted, [108]);
    assert.deepEqual(clean.settled, [108]);
    assert.equal(settled, 1);
    const row = f.db.prepare('SELECT integrated_commit_hash, metadata FROM prompts WHERE id = 108').get();
    assert.ok(row.integrated_commit_hash);
    assert.equal(JSON.parse(row.metadata).worktreeIntegrationRetry.attempts, 1);
    const rerun = await retryRetryableIntegrations({ db: f.db, projectRoot: f.repo, project: 'canary' });
    assert.deepEqual(rerun.attempted, [], 'an integrated row is idempotently excluded');
  } finally { f.close(); }
});

test('retry sweep terminalizes a real conflict and never auto-integrates a cancelled row', async () => {
  const f = fixture('retryable-conflict-');
  try {
    const conflict = startRun({ db: f.db, repo: f.repo, rowId: 109, content: 'run version\n', subject: '[Orbit] Prompt #6009 — conflict fixture' });
    markRetryableIntegrationFailure(f.db, 109);
    writeFileSync(join(f.repo, 'fixture.txt'), 'canonical version\n');
    git(f.repo, ['add', '--', 'fixture.txt']);
    git(f.repo, ['commit', '-m', 'canonical conflict']);
    const outcome = await retryRetryableIntegrations({ db: f.db, projectRoot: f.repo, project: 'canary' });
    assert.deepEqual(outcome.attempted, [109]);
    const blocked = f.db.prepare('SELECT status, terminal_reason FROM prompts WHERE id = 109').get();
    // RULING (#6422): retry conflicts preserve the same finalizing_blocked
    // contract as initial conflicts; a partial verdict would retire the run.
    assert.equal(blocked.status, 'finalizing_blocked');
    assert.equal(JSON.parse(blocked.terminal_reason).state, 'FINALIZING_BLOCKED');
    assert.match(JSON.parse(blocked.terminal_reason).headline, /conflict/i);
    assert.equal(git(f.repo, ['rev-parse', `refs/heads/${conflict.ownership.runBranch}`]).stdout.toLowerCase(), conflict.runCommit);
    assert.equal((await inspectIntegrationWorktree({ integrationWorktree: integrationWorktreePathFor(f.repo) })).inProgress.includes('MERGE_HEAD'), false);

    const cancelled = startRun({ db: f.db, repo: f.repo, rowId: 110, content: 'cancelled work\n', subject: '[Orbit] Prompt #6009 — cancelled fixture' });
    markRetryableIntegrationFailure(f.db, 110, { cancelled: true });
    const rerun = await retryRetryableIntegrations({ db: f.db, projectRoot: f.repo, project: 'canary' });
    assert.equal(rerun.attempted.includes(110), false);
    assert.equal(git(f.repo, ['rev-parse', `refs/heads/${cancelled.ownership.runBranch}`]).stdout.toLowerCase(), cancelled.runCommit);
  } finally { f.close(); }
});

// #8260: update-ref bypasses Git's checked-out branch protection. A failed
// listing must never be treated as proof that no worktree has the branch.
test('integration branch cleanup refuses an unreadable worktree authority', async () => {
  const f = fixture('unreadable-worktree-authority-');
  try {
    const run = startRun({ db: f.db, repo: f.repo, rowId: 8260, content: 'integrated\n', subject: '[Orbit] Prompt #8260 — fixture' });
    const outcome = await integrateIsolatedRun({ db: f.db, projectRoot: f.repo, queueRowId: 8260, promptNumber: 8260 });
    assert.equal(outcome.state, 'integrated');
    recordIntegrationPush({ db: f.db, projectRoot: f.repo, queueRowId: 8260, pushed: false, pushRequired: false });
    const cleanup = await cleanupIntegratedRunBranch({ db: f.db, projectRoot: f.repo, queueRowId: 8260,
      worktreeConfig: { workspaceBranch: 'operator' }, ownerIsLive: async () => false,
      runGit: async (cwd, args, options) => args[0] === 'worktree' && args[1] === 'list'
        ? { ok: false, status: 1, stdout: '', stderr: 'injected worktree list failure' }
        : defaultRunGit(cwd, args, options) });
    assert.equal(cleanup.ok, false);
    assert.equal(cleanup.reason, 'worktree-authority-unreadable');
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/run/q8260']).stdout, run.runCommit);
    assert.equal(git(run.ownership.worktreePath, ['symbolic-ref', '--short', 'HEAD']).stdout, 'run/q8260');
  } finally { f.close(); }
});
