import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  decideExplicitNoneNoChange,
  isExplicitDurableExpectedOutcomeNone,
  matchesExplicitNoneMisclassification,
  resolveAuthoritativeNoChange,
  EXPLICIT_NONE_NO_CHANGE_MODE,
  AUTHORITATIVE_NO_CHANGE_HEADLINE,
} from '../src/authoritative-no-change.js';
import {
  makeIsolationClaimHook,
  provisionRunWorktree,
  getRunLifecycle,
  transitionRunLifecycle,
  clearRunOwnerProcess,
  defaultRunGit,
} from '../src/worktree-run-isolation.js';
import {
  integrateIsolatedRun,
  repairMisclassifiedExplicitNoneNoChange,
} from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import {
  createPublicationShadowRuntime,
  ensurePublicationShadowSchema,
  PUBLICATION_SHADOW_EVENTS,
  resolveRepositorySerializationIdentity,
} from '../src/publication-shadow.js';
import {
  configurePublicationShadowRuntime,
  resetPublicationShadowRuntimeForTests,
} from '../src/publication-shadow-adapters.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const TEST_ROOT = mkdtempSync(join(tmpdir(), 'orbit-6599-'));
const PREV_HOOKS = process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = '1';
after(() => {
  resetPublicationShadowRuntimeForTests();
  if (PREV_HOOKS == null) delete process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
  else process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = PREV_HOOKS;
  rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
});

function git(cwd, args, { allowFailure = false } = {}) {
  const childEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' };
  delete childEnv.GIT_INDEX_FILE;
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  if (!allowFailure) {
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.error?.message || result.stderr || result.stdout}`);
  }
  return { status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim(), args };
}

function fixture(prefix = 'explicit-none-') {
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
    reported_commit_hash TEXT, run_commit_hash TEXT, integrated_commit_hash TEXT,
    integration_method TEXT, integration_base_hash TEXT, integrated_at TEXT,
    integration_push_state TEXT, push_confirmed_at TEXT, push_result TEXT, push_error TEXT,
    expected_outcome TEXT, outcome_paths TEXT, terminal_reason TEXT, error TEXT, stderr TEXT,
    report_status TEXT, report_seen_at TEXT, report_summary TEXT, report_files TEXT,
    verdict TEXT, exit_code INTEGER, sandbox_session_id INTEGER, cwd_override TEXT,
    coordinator_id INTEGER
  )`);
  return {
    root,
    repo,
    db,
    baseline: git(repo, ['rev-parse', 'HEAD']).stdout.toLowerCase(),
    close() {
      try { db.close(); } catch {}
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function insertQ800Shaped(db, {
  id = 800,
  expectedOutcome = 'none',
  expectedOutcomeSource = 'explicit',
  reportStatus = 'Unchanged',
  reportSummary = 'Analyzed 1283 contacts. No writes.',
  status = 'running',
  error = null,
  terminalReason = null,
  commitVerified = null,
} = {}) {
  db.prepare(`INSERT INTO prompts
    (id, project, status, metadata, expected_outcome, report_status, report_seen_at, report_summary,
     error, terminal_reason, commit_verified_hash, exit_code)
    VALUES (?, 'reach', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(
    id,
    status,
    JSON.stringify({ expectedOutcomeSource }),
    expectedOutcome,
    reportStatus,
    reportStatus ? '2026-08-24T00:00:00.000Z' : null,
    reportSummary,
    error,
    terminalReason,
    commitVerified,
  );
}

function claimAndProvision(f, id) {
  const hook = makeIsolationClaimHook({
    slug: 'reach', projectRoot: f.repo, canonicalRef: 'refs/heads/master', baselineCommit: f.baseline,
  });
  hook(f.db, id);
  const ownership = getRunLifecycle(f.db, id).ownership;
  provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
  transitionRunLifecycle(f.db, id, RUN_LIFECYCLE_STATES.RUNNING);
  clearRunOwnerProcess(f.db, id);
  return ownership;
}

function trackingRunGit() {
  const calls = [];
  const runGit = (cwd, args, options = {}) => {
    calls.push(args);
    return defaultRunGit(cwd, args, options);
  };
  runGit.calls = calls;
  runGit.mutating = () => calls.filter(args => (
    ['cherry-pick', 'merge', 'commit', 'commit-tree', 'push', 'update-ref', 'branch'].includes(args[0])
    || (args[0] === 'update-ref')
    || args.includes('push')
  ));
  return runGit;
}

async function flushMicrotasks() {
  await new Promise(resolveWait => setImmediate(resolveWait));
  await new Promise(resolveWait => setImmediate(resolveWait));
}

test('#6599 source order: explicit-none decision runs before exact-candidate attribution', () => {
  const source = readFileSync(join(HERE, '..', 'src', 'worktree-run-integration.js'), 'utf8');
  const decisionAt = source.indexOf('const explicitNoneSettlement = await trySettleExplicitNoneBeforeAttribution');
  const errorAt = source.indexOf('if (!exactCandidate) return { state: \'error\', error: `no exact verified run commit attributed');
  assert.ok(decisionAt > 0, 'the explicit-none settlement call must exist');
  assert.ok(errorAt > 0, 'the exact-candidate error must still exist for commit-expecting runs');
  assert.ok(decisionAt < errorAt, 'explicit-none must be decided before exact-candidate attribution');
  const catchAll = readFileSync(join(HERE, '..', 'src', 'server.js'), 'utf8');
  assert.match(catchAll, /_postExitFailure = 'isolated-run-integration-failed'/);
  assert.match(catchAll, /mode !== 'explicit-none'/);
});

test('missing commit is not inferred as no-change without explicit durable none', () => {
  assert.equal(isExplicitDurableExpectedOutcomeNone({ expected_outcome: 'none' }, { expectedOutcomeSource: 'inferred' }), false);
  assert.equal(isExplicitDurableExpectedOutcomeNone({ expected_outcome: 'commit' }, { expectedOutcomeSource: 'explicit' }), false);
  assert.equal(isExplicitDurableExpectedOutcomeNone({ expected_outcome: 'none' }, { expectedOutcomeSource: 'explicit' }), true);
  const inferred = decideExplicitNoneNoChange({
    row: { expected_outcome: 'none' },
    metadata: { expectedOutcomeSource: 'inferred' },
    processExit: { exitCode: 0 },
    repositoryProof: { ok: true, citedCommit: 'a'.repeat(40), baselineCommit: 'a'.repeat(40) },
  });
  assert.equal(inferred.apply, false);
  assert.equal(inferred.reason, 'not-explicit-none');
});

test('q800-shaped explicit none + clean run settles already-done with zero integration or push', async () => {
  const f = fixture('q800-');
  const runGit = trackingRunGit();
  const shadowDb = new DatabaseSync(':memory:');
  ensurePublicationShadowSchema(shadowDb);
  const shadowIdentity = resolveRepositorySerializationIdentity({
    repositoryPath: f.repo,
    runGit: (cwd, args) => {
      const result = git(cwd, args, { allowFailure: true });
      return { ...result, ok: result.status === 0 };
    },
  });
  configurePublicationShadowRuntime(createPublicationShadowRuntime({
    db: shadowDb,
    enabled: true,
    readIdentity: () => shadowIdentity,
    hydrateIdentity: async () => shadowIdentity,
  }));
  try {
    insertQ800Shaped(f.db);
    claimAndProvision(f, 800);
    const outcome = await integrateIsolatedRun({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 800,
      promptNumber: 525,
      processExit: { exitCode: 0, signal: null, killedByMonitor: false },
      runGit,
      cleanupBranch: false,
    });
    assert.equal(outcome.state, 'already-done', JSON.stringify(outcome));
    assert.equal(outcome.mode, EXPLICIT_NONE_NO_CHANGE_MODE);
    assert.equal(outcome.diagnosticRunCommit, null);
    assert.equal(outcome.citedCommit, f.baseline);
    assert.deepEqual(runGit.mutating(), []);
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), f.baseline);

    const row = f.db.prepare('SELECT * FROM prompts WHERE id = 800').get();
    assert.equal(row.run_commit_hash, null);
    assert.equal(row.integrated_commit_hash, null);
    assert.equal(row.commit_verified_hash, null);
    assert.equal(row.integration_push_state, 'not-required');
    assert.equal(row.report_status, 'Unchanged');
    assert.equal(row.report_summary, 'Analyzed 1283 contacts. No writes.');
    const integration = JSON.parse(row.metadata).worktreeIntegration;
    assert.equal(integration.state, 'already-done');
    assert.equal(integration.mode, EXPLICIT_NONE_NO_CHANGE_MODE);
    assert.equal(integration.diagnosticRunCommit, null);
    assert.deepEqual(integration.changedPaths, []);
    assert.doesNotMatch(JSON.stringify(outcome), /no exact verified run commit attributed/);

    const noChange = resolveAuthoritativeNoChange({
      row,
      result: { exitCode: 0, completionReport: { status: 'Unchanged', summary: row.report_summary, files: [] } },
    });
    assert.equal(noChange.authoritative, true);
    assert.equal(noChange.status, 'completed');
    assert.equal(noChange.verdict, 'shipped');
    assert.equal(noChange.headline, AUTHORITATIVE_NO_CHANGE_HEADLINE);
    assert.equal(noChange.commit, null);

    await flushMicrotasks();
    const events = shadowDb.prepare('SELECT event_type FROM publication_shadow_events ORDER BY event_id').all().map(event => event.event_type);
    assert.ok(events.includes(PUBLICATION_SHADOW_EVENTS.TERMINAL_VERDICT_OBSERVED));
    assert.ok(events.includes(PUBLICATION_SHADOW_EVENTS.CANDIDATE_CONTAINED_UPSTREAM));
    const receipts = shadowDb.prepare('SELECT * FROM publication_shadow_receipts').all();
    assert.equal(receipts.length, 1);
    assert.equal(JSON.parse(receipts[0].receipt_json).diagnosticOnly, true);

    const replay = await integrateIsolatedRun({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 800,
      promptNumber: 525,
      processExit: { exitCode: 0, signal: null, killedByMonitor: false },
      runGit,
      cleanupBranch: false,
    });
    assert.equal(replay.state, 'already-done');
    assert.equal(replay.mode, EXPLICIT_NONE_NO_CHANGE_MODE);
    assert.equal(replay.replay, true);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM run_integration_transactions WHERE queue_row_id = 800').get().n, 1);
  } finally {
    resetPublicationShadowRuntimeForTests();
    try { shadowDb.close(); } catch {}
    f.close();
  }
});

test('shadow storage failure cannot change the explicit-none production result', async () => {
  const f = fixture('shadow-fail-');
  configurePublicationShadowRuntime({
    enabled: true,
    observe() { throw new Error('shadow storage unavailable'); },
  });
  try {
    insertQ800Shaped(f.db, { id: 801 });
    claimAndProvision(f, 801);
    const outcome = await integrateIsolatedRun({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 801,
      processExit: { exitCode: 0, signal: null },
      cleanupBranch: false,
    });
    assert.equal(outcome.state, 'already-done');
    assert.equal(outcome.mode, EXPLICIT_NONE_NO_CHANGE_MODE);
  } finally {
    resetPublicationShadowRuntimeForTests();
    f.close();
  }
});

test('fail-closed: missing report, signal, dirty worktree, staged, untracked required output, unreadable baseline', async () => {
  const cases = [
    {
      name: 'missing-report',
      setup(f, ownership) {
        f.db.prepare('UPDATE prompts SET report_status = NULL, report_seen_at = NULL, report_summary = NULL WHERE id = 810').run();
        return { processExit: { exitCode: 0 } };
      },
      reason: /structured-report-missing/,
    },
    {
      name: 'signal',
      setup() { return { processExit: { exitCode: 0, signal: 'SIGTERM' } }; },
      reason: /process-did-not-exit-cleanly/,
    },
    {
      name: 'dirty-worktree',
      setup(f, ownership) {
        writeFileSync(join(ownership.worktreePath, 'fixture.txt'), 'dirty\n');
        return { processExit: { exitCode: 0 } };
      },
      // An unstaged edit leads status with ` M fixture.txt`; it must not read as staged.
      reason: /dirty-worktree/,
    },
    {
      name: 'staged-changes',
      setup(f, ownership) {
        writeFileSync(join(ownership.worktreePath, 'staged.txt'), 'staged\n');
        git(ownership.worktreePath, ['add', '--', 'staged.txt']);
        return { processExit: { exitCode: 0 } };
      },
      reason: /staged-changes/,
    },
    {
      name: 'untracked-required-output',
      setup(f, ownership) {
        f.db.prepare("UPDATE prompts SET outcome_paths = ? WHERE id = 810").run(JSON.stringify(['required-audit.md']));
        writeFileSync(join(ownership.worktreePath, 'required-audit.md'), 'left behind\n');
        return { processExit: { exitCode: 0 } };
      },
      reason: /untracked-required-output/,
    },
  ];
  for (const item of cases) {
    const f = fixture(`${item.name}-`);
    try {
      insertQ800Shaped(f.db, { id: 810 });
      const ownership = claimAndProvision(f, 810);
      const extra = item.setup(f, ownership) || {};
      const before = f.db.prepare('SELECT metadata, run_commit_hash, integrated_commit_hash, integration_method FROM prompts WHERE id = 810').get();
      const outcome = await integrateIsolatedRun({
        db: f.db,
        projectRoot: f.repo,
        queueRowId: 810,
        processExit: extra.processExit || { exitCode: 0 },
        cleanupBranch: false,
      });
      assert.equal(outcome.state, 'error', item.name);
      assert.match(String(outcome.error || outcome.reason), item.reason, item.name);
      assert.doesNotMatch(String(outcome.error || ''), /no exact verified run commit attributed/, item.name);
      const after = f.db.prepare('SELECT metadata, run_commit_hash, integrated_commit_hash, integration_method FROM prompts WHERE id = 810').get();
      assert.equal(after.run_commit_hash, before.run_commit_hash, item.name);
      assert.equal(after.integrated_commit_hash, before.integrated_commit_hash, item.name);
      assert.equal(after.integration_method, before.integration_method, item.name);
      const meta = JSON.parse(after.metadata || '{}');
      assert.notEqual(meta.worktreeIntegration?.mode, EXPLICIT_NONE_NO_CHANGE_MODE, item.name);
      assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), f.baseline, item.name);
    } finally {
      f.close();
    }
  }
});

test('a commit-expecting run with no commit still fails honestly', async () => {
  const f = fixture('commit-expecting-');
  try {
    insertQ800Shaped(f.db, { id: 820, expectedOutcome: 'commit', expectedOutcomeSource: 'explicit', reportStatus: 'Shipped' });
    claimAndProvision(f, 820);
    const outcome = await integrateIsolatedRun({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 820,
      processExit: { exitCode: 0 },
      cleanupBranch: false,
    });
    assert.equal(outcome.state, 'error');
    assert.match(outcome.error, /no exact verified run commit attributed to q820/);
  } finally {
    f.close();
  }
});

test('Partial and Failed reports are not upgraded to Shipped no-change', async () => {
  for (const reportStatus of ['Partial', 'Failed']) {
    const f = fixture(`${reportStatus}-`);
    try {
      insertQ800Shaped(f.db, { id: 830, reportStatus, reportSummary: 'Did not finish.' });
      claimAndProvision(f, 830);
      const outcome = await integrateIsolatedRun({
        db: f.db,
        projectRoot: f.repo,
        queueRowId: 830,
        processExit: { exitCode: 0 },
        cleanupBranch: false,
      });
      assert.equal(outcome.state, 'already-done', reportStatus);
      assert.equal(outcome.authoritativeShippedNoChange, false, reportStatus);
      const row = f.db.prepare('SELECT * FROM prompts WHERE id = 830').get();
      assert.equal(row.report_status, reportStatus);
      const noChange = resolveAuthoritativeNoChange({
        row,
        result: { exitCode: 0, completionReport: { status: reportStatus, summary: 'Did not finish.', files: [] } },
      });
      assert.equal(noChange.authoritative, false, reportStatus);
      assert.notEqual(row.status, 'completed');
    } finally {
      f.close();
    }
  }
});

test('a non-none outcome is not converted to no-change even when the tree is clean', async () => {
  const f = fixture('file-write-');
  try {
    insertQ800Shaped(f.db, { id: 840, expectedOutcome: 'file_write', expectedOutcomeSource: 'explicit' });
    claimAndProvision(f, 840);
    const outcome = await integrateIsolatedRun({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 840,
      processExit: { exitCode: 0 },
      cleanupBranch: false,
    });
    assert.equal(outcome.state, 'error');
    assert.match(outcome.error, /no exact verified run commit attributed/);
  } finally {
    f.close();
  }
});

test('bounded repair accepts only the exact proven defect and preserves evidence', async () => {
  const f = fixture('repair-');
  try {
    const reason = JSON.stringify({
      state: 'WORKTREE_INTEGRATION_ERROR',
      headline: 'Isolated-run integration did not land: no exact verified run commit attributed to q800. The run branch is preserved; canonical was not advanced.',
      evidence: { outcome: 'error' },
    });
    insertQ800Shaped(f.db, {
      id: 800,
      status: 'failed',
      error: 'isolated-run-integration-failed',
      terminalReason: reason,
    });
    claimAndProvision(f, 800);
    const originalSummary = f.db.prepare('SELECT report_summary, report_status FROM prompts WHERE id = 800').get();

    insertQ800Shaped(f.db, {
      id: 801,
      status: 'failed',
      error: 'isolated-run-integration-failed',
      terminalReason: reason,
      reportStatus: null,
      reportSummary: null,
    });
    claimAndProvision(f, 801);

    insertQ800Shaped(f.db, {
      id: 802,
      expectedOutcome: 'commit',
      status: 'failed',
      error: 'isolated-run-integration-failed',
      terminalReason: reason,
    });
    claimAndProvision(f, 802);

    const dry = await repairMisclassifiedExplicitNoneNoChange({
      db: f.db, projectRoot: f.repo, project: 'reach', dryRun: true, limit: 25,
      processExit: { exitCode: 0, signal: null },
    });
    assert.deepEqual(dry.repaired, [800]);
    assert.ok(dry.refused.some(item => item.queueRowId === 801));
    assert.ok(!dry.repaired.includes(802));
    assert.equal(f.db.prepare('SELECT status, error FROM prompts WHERE id = 802').get().error, 'isolated-run-integration-failed');
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 800').get().status, 'failed');

    const first = await repairMisclassifiedExplicitNoneNoChange({
      db: f.db, projectRoot: f.repo, project: 'reach', limit: 25,
      processExit: { exitCode: 0, signal: null },
    });
    assert.deepEqual(first.repaired, [800]);
    const row = f.db.prepare('SELECT * FROM prompts WHERE id = 800').get();
    assert.equal(row.report_status, originalSummary.report_status);
    assert.equal(row.report_summary, originalSummary.report_summary);
    assert.equal(row.error, null);
    assert.equal(JSON.parse(row.metadata).worktreeIntegration.mode, EXPLICIT_NONE_NO_CHANGE_MODE);
    assert.equal(row.run_commit_hash, null);
    assert.equal(row.integrated_commit_hash, null);

    const secondScan = await repairMisclassifiedExplicitNoneNoChange({
      db: f.db, projectRoot: f.repo, project: 'reach', limit: 25,
      processExit: { exitCode: 0, signal: null },
    });
    assert.deepEqual(secondScan.repaired, []);
    const second = await repairMisclassifiedExplicitNoneNoChange({
      db: f.db, projectRoot: f.repo, project: 'reach', queueRowId: 800,
      processExit: { exitCode: 0, signal: null },
    });
    assert.deepEqual(second.repaired, []);
    assert.ok(second.refused.some(item => item.reason === 'already-repaired' && item.queueRowId === 800));

    const match = matchesExplicitNoneMisclassification({
      row: { expected_outcome: 'none', error: 'something else', terminal_reason: '{}' },
      metadata: { expectedOutcomeSource: 'explicit' },
    });
    assert.equal(match.matched, false);
  } finally {
    f.close();
  }
});

test('unreadable baseline fails closed without mutation', async () => {
  const f = fixture('unreadable-baseline-');
  const runGit = async (cwd, args, options = {}) => {
    if (args[0] === 'rev-parse' && String(args[2] || '').includes('^{commit}')) {
      return { ok: false, stdout: '', stderr: 'unknown revision' };
    }
    return defaultRunGit(cwd, args, options);
  };
  try {
    insertQ800Shaped(f.db, { id: 850 });
    claimAndProvision(f, 850);
    const before = f.db.prepare('SELECT metadata FROM prompts WHERE id = 850').get().metadata;
    const outcome = await integrateIsolatedRun({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 850,
      processExit: { exitCode: 0 },
      runGit,
      cleanupBranch: false,
    });
    assert.equal(outcome.state, 'error');
    assert.match(outcome.error, /unreadable-baseline|unreadable-canonical/);
    assert.equal(f.db.prepare('SELECT metadata FROM prompts WHERE id = 850').get().metadata, before);
  } finally {
    f.close();
  }
});
