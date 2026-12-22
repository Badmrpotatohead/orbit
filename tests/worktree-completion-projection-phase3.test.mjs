// Worktree isolation Phase 3 — completion projection post-integration.
// Covers: the A—M—P plus DB-evidence shape, spec acceptance test 8 (run-authored
// COMPLETION_LOG copies ignored at integration; shared projection later),
// verdict independence, idempotence, and the isolated prompt-template variant.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  makeIsolationClaimHook,
  provisionRunWorktree,
  getRunLifecycle,
  transitionRunLifecycle,
  defaultRunGit,
  listIsolationTelemetry,
  clearRunOwnerProcess,
} from '../src/worktree-run-isolation.js';
import {
  integrateIsolatedRun,
  projectCompletionAfterIntegration,
  projectCompletionEntry,
  buildCompletionLogEntry,
} from '../src/worktree-run-integration.js';
import { recordTerminalCompletionLogDisposition } from '../src/completion-log-accounting.js';
import { ensureCompletionEvidenceSchema } from '../src/completion-evidence.js';
import { appendMainEntry, completionBlocksWithIdentity } from '../src/completion-log.js';
import { registerBuildSourceCheckout, unregisterBuildSourceCheckout } from '../src/build-source-immutability.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import { appendCompletionReportRequirement, COMPLETION_REPORT_BLOCK, ISOLATED_COMPLETION_REPORT_BLOCK } from '../src/prompt-preamble.js';

const PROJECT_ROOT = resolve('.');
const TEST_ROOT = join(PROJECT_ROOT, '.orbit', 'tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function git(cwd, args, env = {}) {
  const childEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete childEnv.GIT_INDEX_FILE;
  const configCount = Number.parseInt(String(childEnv.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(configCount) && i < configCount; i += 1) {
    delete childEnv[`GIT_CONFIG_KEY_${i}`];
    delete childEnv[`GIT_CONFIG_VALUE_${i}`];
  }
  delete childEnv.GIT_CONFIG_COUNT;
  Object.assign(childEnv, env);
  const result = spawnSync('git', args, { cwd, env: childEnv, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function fixture(prefix = 'wt-proj-') {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'a.txt'), 'alpha\n');
  writeFileSync(join(repo, 'COMPLETION_LOG.md'), '<!-- Orbit Compact Log — one line per entry, newest first -->\n<!-- Full notes: COMPLETION_LOG.archive.md -->\n<!-- Format: | #N | status | description | commit | date | -->\n\n| #5000 | ✅ | earlier work | abc5000 | 2026-08-01 |\n');
  writeFileSync(join(repo, 'COMPLETION_LOG.archive.md'), '# Historical archive\n\n## PROMPT #4999 — archived work\n\n---\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'base']);
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
      sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER,
      commit_verified_hash TEXT, commit_verified_at TEXT, reported_commit_hash TEXT,
      terminal_reason TEXT, launch_state TEXT, report_status TEXT, report_summary TEXT
    );
  `);
  const close = () => {
    try { db.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  };
  return { root, repo, db, close };
}

function startRun({ db, repo, rowId, commits = [], status = 'completed' }) {
  db.prepare("INSERT INTO prompts (id, project, status, metadata, report_status) VALUES (?, 'canary', ?, '{}', ?)")
    .run(rowId, status, status === 'completed' ? 'Shipped' : status);
  const baseline = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
  const hook = makeIsolationClaimHook({ slug: 'canary', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline });
  hook(db, rowId);
  const ownership = getRunLifecycle(db, rowId).ownership;
  provisionRunWorktree({ db, projectRoot: repo, ownership });
  transitionRunLifecycle(db, rowId, RUN_LIFECYCLE_STATES.RUNNING);
  for (const { file, content, files, message } of commits) {
    const changes = Array.isArray(files) ? files : [{ file, content }];
    for (const change of changes) writeFileSync(join(ownership.worktreePath, change.file), change.content);
    git(ownership.worktreePath, ['add', '--', ...changes.map(change => change.file)]);
    git(ownership.worktreePath, ['commit', '-m', message]);
  }
  const runCommit = git(repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).toLowerCase();
  db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = ?').run(runCommit, rowId);
  clearRunOwnerProcess(db, rowId);
  return { ownership, baseline };
}

function rowMeta(db, rowId) {
  return JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(rowId).metadata);
}

function installHybridCompletionFixture(repo, count = 173) {
  const compact = readFileSync(join(repo, 'COMPLETION_LOG.md'), 'utf8');
  const leaked = Array.from({ length: count }, (_, index) => {
    const number = 6000 + index;
    return [
      `## PROMPT #${number} — leaked completion ${number}`,
      '**Status:** ✅ Shipped',
      `**Date:** 2026-08-15T12:${String(index % 60).padStart(2, '0')}:00.000Z`,
      `**Commit:** ${number.toString(16).padStart(8, 'a')}`,
      `**Queue Row ID:** q${number}`,
      '**Notes:** Preserved fixture evidence.',
      '',
      '---',
      '',
    ].join('\n');
  }).join('');
  writeFileSync(join(repo, 'COMPLETION_LOG.md'), `${leaked}${compact}`);
  appendFileSync(join(repo, 'COMPLETION_LOG.archive.md'), '\n## PROMPT #4998 — populated archive evidence\n\n---\n');
  git(repo, ['add', '--', 'COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md']);
  git(repo, ['commit', '-m', 'fixture: degraded hybrid completion log']);
}

// ── A—M—P shape ──────────────────────────────────────────────────────────────

test('an integrated terminal row automatically projects the configured shared log', async () => {
  const { repo, db, close } = fixture();
  try {
    startRun({ db, repo, rowId: 201, commits: [{ file: 'a.txt', content: 'work A\n', message: '[Canary] Prompt #7293 — automatic completion projection' }] });
    const integrated = await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: 201, promptNumber: 7293, description: 'A-M-P shape' });
    assert.equal(integrated.state, 'integrated', JSON.stringify(integrated));
    const M = integrated.result.integrationCommit;
    const A = integrated.result.implementationCommit;
    const beforeProjection = git(repo, ['show', `${M}:COMPLETION_LOG.md`]);
    assert.doesNotMatch(beforeProjection, /#7293/, 'reproduces the recovered run before projection');
    const recoveryMeta = rowMeta(db, 201);
    recoveryMeta.worktreeProjection = { source: 'db', projectionCommit: null };
    db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(recoveryMeta), 201);
    const projected = await projectCompletionAfterIntegration({
      integrationOutcome: integrated,
      db, projectRoot: repo, queueRowId: 201, promptNumber: 7293, description: 'A-M-P shape',
      status: 'completed', filesChanged: ['a.txt'], runner: 'claude', model: 'test-model', sourceNode: 'CanaryNode',
    });
    assert.equal(projected.state, 'projected');
    assert.equal(projected.source, 'shared-log+db');
    assert.match(projected.projectionCommit, /^[a-f0-9]{40}$/);

    // The implementation remains M/A; P contains only the shared projection.
    const tip = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
    assert.equal(tip, projected.projectionCommit);
    assert.notEqual(tip, M);
    assert.equal(M, A);
    assert.match(git(repo, ['show', `${tip}:COMPLETION_LOG.md`]), /^\| #7293 \| (?:✅|⚠️) \|/m);
    assert.match(git(repo, ['show', `${tip}:COMPLETION_LOG.archive.md`]), /## PROMPT #7293/);
    assert.match(git(repo, ['show', `${tip}:COMPLETION_LOG.archive.md`]), /\*\*Source Node:\*\* CanaryNode/);
    const evidence = db.prepare('SELECT * FROM prompt_completion_evidence WHERE queue_row_id = 201').get();
    assert.equal(evidence.commit_hash, A);
    assert.equal(JSON.parse(evidence.evidence_json).integrationCommit, M);
    // Metadata: verdict-side integration record untouched; DB projection separate.
    const meta = rowMeta(db, 201);
    assert.equal(meta.worktreeIntegration.integrationCommit, M, 'verdict evidence still references M');
    assert.equal(meta.worktreeProjection.source, 'shared-log+db');
    assert.equal(meta.worktreeProjection.projectionCommit, tip);
  } finally { close(); }
});

test('eligible build-source completion projection still writes the shared completion log through the integration worktree', async () => {
  const { repo, db, close } = fixture('wt-proj-build-source-');
  try {
    startRun({ db, repo, rowId: 256, commits: [{ file: 'a.txt', content: 'immutable build source\n', message: 'run 256 work #5256' }] });
    const integrated = await integrateIsolatedRun({
      db,
      projectRoot: repo,
      queueRowId: 256,
      promptNumber: 5256,
      description: 'build-source completion projection',
    });
    assert.equal(integrated.state, 'integrated', JSON.stringify(integrated));
    const beforeCanonical = git(repo, ['rev-parse', 'refs/heads/master']);
    registerBuildSourceCheckout(repo, { source: 'test-release-config' });

    const projected = await projectCompletionEntry({
      db,
      projectRoot: repo,
      queueRowId: 256,
      promptNumber: 5256,
      description: 'build-source completion projection',
      status: 'completed',
      filesChanged: ['a.txt'],
      sourceNode: 'PC-Builder',
    });

    assert.equal(projected.state, 'projected');
    assert.equal(projected.source, 'shared-log+db');
    assert.notEqual(git(repo, ['rev-parse', 'refs/heads/master']), beforeCanonical);
    assert.match(git(repo, ['show', 'refs/heads/master:COMPLETION_LOG.md']), /^\| #5256 \| (?:✅|⚠️) \|/m);
    assert.match(git(repo, ['show', 'refs/heads/master:COMPLETION_LOG.archive.md']), /## PROMPT #5256/);
    assert.equal(rowMeta(db, 256).worktreeProjection.source, 'shared-log+db');
    assert.equal(db.prepare('SELECT source FROM prompt_completion_evidence WHERE queue_row_id = 256').get().source, 'isolated-worktree-integration');
  } finally {
    unregisterBuildSourceCheckout(repo);
    close();
  }
});

test('authoritative already-done integration projects no-change evidence without a shipped commit', async () => {
  const { repo, db, close } = fixture('wt-proj-no-change-');
  try {
    startRun({ db, repo, rowId: 202, commits: [] });
    db.prepare('UPDATE prompts SET report_status = ?, report_summary = ? WHERE id = ?').run(
      'Partial',
      'The requested fix already exists and no changes were needed; 11 tests passed.',
      202,
    );
    const integrated = await integrateIsolatedRun({
      db,
      projectRoot: repo,
      queueRowId: 202,
      promptNumber: 5202,
      processExit: { exitCode: 0, signal: null, killedByMonitor: false },
    });
    assert.equal(integrated.state, 'already-done');

    const projected = await projectCompletionEntry({
      db,
      projectRoot: repo,
      queueRowId: 202,
      promptNumber: 5202,
      status: 'partial',
      filesChanged: [],
      notes: 'The requested fix already exists and no changes were needed; 11 tests passed.',
    });
    assert.equal(projected.state, 'projected');
    const evidence = db.prepare('SELECT * FROM prompt_completion_evidence WHERE queue_row_id = 202').get();
    assert.equal(evidence.status, 'completed');
    assert.equal(evidence.final_state, 'ALREADY_DONE');
    assert.equal(evidence.commit_hash, 'none');
    const detail = JSON.parse(evidence.evidence_json);
    assert.equal(detail.terminalReason.state, 'ALREADY_DONE');
    assert.equal(detail.authoritativeNoChange.authoritative, true);
  } finally { close(); }
});

// ── acceptance 8: run-authored log copy ignored at integration ───────────────

test('selective integration drops a run-authored log edit from the exact attributed commit', async () => {
  const { repo, db, close } = fixture();
  try {
    startRun({
      db, repo, rowId: 211,
      commits: [{
        files: [
          { file: 'a.txt', content: 'real work 211\n' },
          { file: 'COMPLETION_LOG.md', content: 'AGENT-AUTHORED LOG — must never reach canonical\n' },
        ],
        message: 'run 211 work #5211',
      }],
    });
    const integrated = await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: 211, promptNumber: 5211 });
    assert.equal(integrated.state, 'integrated');
    assert.equal(rowMeta(db, 211).worktreeIntegration.integrationMethod, 'cherry_pick');

    // The completion log is not part of the canonical integration candidate.
    const postIntegrationLog = git(repo, ['show', 'refs/heads/master:COMPLETION_LOG.md']);
    assert.doesNotMatch(postIntegrationLog, /AGENT-AUTHORED/);
    // The real work DID land.
    assert.match(git(repo, ['show', 'refs/heads/master:a.txt']), /real work 211/);

    // The post-integration writer records DB evidence and shared Markdown.
    const projected = await projectCompletionEntry({
      db, projectRoot: repo, queueRowId: 211, promptNumber: 5211,
      status: 'completed', filesChanged: ['a.txt'], sourceNode: 'CanaryNode',
    });
    assert.equal(projected.state, 'projected');
    const finalLog = git(repo, ['show', 'refs/heads/master:COMPLETION_LOG.md']);
    assert.match(finalLog, /^\| #5211 \| (?:✅|⚠️) \|/m);
    assert.doesNotMatch(finalLog, /AGENT-AUTHORED/);
    assert.match(git(repo, ['show', 'refs/heads/master:COMPLETION_LOG.archive.md']), /## PROMPT #5211/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompt_completion_evidence WHERE queue_row_id = 211').get().n, 1);
  } finally { close(); }
});

test('run-log conflict is excluded before apply so real work integrates without a false conflict', async () => {
  const { repo, db, close } = fixture();
  try {
    startRun({
      db, repo, rowId: 212,
      commits: [{
        files: [
          { file: 'a.txt', content: 'work 212\n' },
          { file: 'COMPLETION_LOG.md', content: 'RUN LOG REWRITE\n' },
        ],
        message: 'run 212 work',
      }],
    });
    // Canonical log churns after the baseline (q9598 shape, same hunk).
    const sideWt = join(repo, '.worktrees', 'churn');
    git(repo, ['worktree', 'add', '--detach', sideWt, 'refs/heads/master']);
    writeFileSync(join(sideWt, 'COMPLETION_LOG.md'), '# Log\n\n## PROMPT #5210 — canonical churn\n\n---\n');
    git(sideWt, ['add', '--', 'COMPLETION_LOG.md']);
    git(sideWt, ['commit', '-m', 'chore: completion log for prompt #5210 [orbit-auto]']);
    git(repo, ['update-ref', 'refs/heads/master', git(sideWt, ['rev-parse', 'HEAD'])]);
    git(repo, ['worktree', 'remove', sideWt, '--force']);

    const rebases = [];
    const spyGit = (cwd, args, opts) => {
      if (args[0] === 'rebase') rebases.push(args);
      return defaultRunGit(cwd, args, opts);
    };
    const integrated = await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: 212, runGit: spyGit });
    assert.equal(integrated.state, 'integrated', JSON.stringify(integrated));
    assert.equal(rebases.length, 0, 'selective apply never rewrites the run commit');
    const logNow = git(repo, ['show', 'refs/heads/master:COMPLETION_LOG.md']);
    assert.match(logNow, /#5210/, 'canonical log churn preserved');
    assert.doesNotMatch(logNow, /RUN LOG REWRITE/);
    assert.match(git(repo, ['show', 'refs/heads/master:a.txt']), /work 212/);
  } finally { close(); }
});

// ── projection failure never rewrites the verdict; retryable ─────────────────

test('shared-log projection leaves the verdict intact and is idempotent', async () => {
  const { repo, db, close } = fixture();
  try {
    startRun({ db, repo, rowId: 221, commits: [{ file: 'a.txt', content: 'v work\n', message: 'run 221 work' }], status: 'completed' });
    const integrated = await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: 221, promptNumber: 5221 });
    assert.equal(integrated.state, 'integrated');
    const statusBefore = db.prepare('SELECT status FROM prompts WHERE id = 221').get().status;
    const integrationBefore = JSON.stringify(rowMeta(db, 221).worktreeIntegration);
    const tipBefore = git(repo, ['rev-parse', 'refs/heads/master']);

    const projected = await projectCompletionEntry({ db, projectRoot: repo, queueRowId: 221, promptNumber: 5221, sourceNode: 'CanaryNode' });
    assert.equal(projected.state, 'projected');
    assert.equal(projected.source, 'shared-log+db');
    // Nothing verdict-side changed; only the completion projection advances Git.
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 221').get().status, statusBefore);
    assert.equal(JSON.stringify(rowMeta(db, 221).worktreeIntegration), integrationBefore);
    assert.equal(getRunLifecycle(db, 221).state, 'integrated');
    assert.notEqual(git(repo, ['rev-parse', 'refs/heads/master']), tipBefore);
    assert.equal(rowMeta(db, 221).worktreeProjection.source, 'shared-log+db');
    const again = await projectCompletionEntry({ db, projectRoot: repo, queueRowId: 221, promptNumber: 5221, sourceNode: 'CanaryNode' });
    assert.equal(again.state, 'already-projected');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompt_completion_evidence WHERE queue_row_id = 221').get().n, 1);
  } finally { close(); }
});

test('DB evidence failure is retryable and never rewrites an integrated verdict', async () => {
  const { repo, db, close } = fixture();
  try {
    startRun({ db, repo, rowId: 222, commits: [{ file: 'a.txt', content: 'db failure work\n', message: 'run 222 work' }], status: 'completed' });
    assert.equal((await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: 222, promptNumber: 5222 })).state, 'integrated');
    const statusBefore = db.prepare('SELECT status FROM prompts WHERE id = 222').get().status;
    ensureCompletionEvidenceSchema(db);
    db.exec(`
      CREATE TRIGGER fail_completion_evidence_222
      BEFORE INSERT ON prompt_completion_evidence
      BEGIN
        SELECT RAISE(ABORT, 'simulated DB evidence failure');
      END;
    `);
    const failed = await projectCompletionEntry({ db, projectRoot: repo, queueRowId: 222, promptNumber: 5222 });
    assert.equal(failed.state, 'retryable-failure');
    assert.equal(failed.source, 'shared-log+db');
    assert.match(failed.error, /simulated DB evidence failure/);
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 222').get().status, statusBefore);
    // #7644: a retryable-failure is now recorded too (never leaving the row
    // with no projection record at all), but never with a projectionCommit —
    // that would claim success that never happened.
    const failedProjection = rowMeta(db, 222).worktreeProjection;
    assert.equal(failedProjection.state, 'retryable-failure');
    assert.match(failedProjection.error, /simulated DB evidence failure/);
    assert.equal(failedProjection.projectionCommit, undefined);
    db.exec('DROP TRIGGER fail_completion_evidence_222');
    const healed = await projectCompletionEntry({ db, projectRoot: repo, queueRowId: 222, promptNumber: 5222 });
    assert.equal(healed.state, 'already-projected');
    assert.equal(healed.healed, true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompt_completion_evidence WHERE queue_row_id = 222').get().n, 1);
  } finally { close(); }
});

test('shared-log commit failure emits a reason and leaves the terminal verdict intact', async () => {
  const { repo, db, close } = fixture('wt-proj-write-failure-');
  try {
    startRun({ db, repo, rowId: 223, commits: [{ file: 'a.txt', content: 'write failure work\n', message: 'run 223 work' }], status: 'completed' });
    assert.equal((await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: 223, promptNumber: 5223 })).state, 'integrated');
    const statusBefore = db.prepare('SELECT status FROM prompts WHERE id = 223').get().status;
    const canonicalLogBefore = git(repo, ['show', 'refs/heads/master:COMPLETION_LOG.md']);
    const canonicalArchiveBefore = git(repo, ['show', 'refs/heads/master:COMPLETION_LOG.archive.md']);
    const failingGit = (cwd, args, options) => {
      if (args[0] === 'commit') {
        return { ok: false, status: 1, stdout: '', stderr: 'simulated read-only completion log' };
      }
      return defaultRunGit(cwd, args, options);
    };
    const failed = await projectCompletionEntry({
      db, projectRoot: repo, queueRowId: 223, promptNumber: 5223, runGit: failingGit,
    });
    assert.equal(failed.state, 'retryable-failure');
    assert.match(failed.error, /shared completion projection commit failed/);
    assert.match(failed.error, /simulated read-only completion log/);

    const logs = [];
    const records = [];
    recordTerminalCompletionLogDisposition({
      written: false,
      project: 'canary',
      promptNumber: 5223,
      queueRowId: 223,
      reason: failed.error,
      record: (flags, classes) => records.push({ flags, classes }),
      log: line => logs.push(line),
    });
    assert.match(logs[0], /DID NOT WRITE — shared completion projection commit failed/);
    assert.match(records[0].flags[0].detail, /simulated read-only completion log/);
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 223').get().status, statusBefore);
    assert.equal(git(repo, ['show', 'refs/heads/master:COMPLETION_LOG.md']), canonicalLogBefore,
      'a failed projection commit must not publish a newly written compact row');
    assert.equal(git(repo, ['show', 'refs/heads/master:COMPLETION_LOG.archive.md']), canonicalArchiveBefore,
      'a failed projection commit must not publish a newly written archive block');
    assert.equal(git(repo, ['status', '--porcelain', '--', 'COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md']), '',
      'a failed projection commit must leave the canonical completion-log family clean');
  } finally { close(); }
});

test('shared-log projection preserves a concurrent canonical advance', async () => {
  const { repo, db, close } = fixture();
  try {
    startRun({ db, repo, rowId: 231, commits: [{ file: 'a.txt', content: 'cas work\n', message: 'run 231 work' }] });
    assert.equal((await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: 231 })).state, 'integrated');
    const sideWt = join(repo, '.worktrees', 'racer2');
    defaultRunGit(repo, ['worktree', 'add', '--detach', sideWt, 'refs/heads/master']);
    appendFileSync(join(sideWt, 'a.txt'), 'racer line\n');
    defaultRunGit(sideWt, ['add', '--', 'a.txt']);
    defaultRunGit(sideWt, ['commit', '-m', 'racer before DB projection']);
    const racedTip = defaultRunGit(sideWt, ['rev-parse', 'HEAD']).stdout;
    defaultRunGit(repo, ['update-ref', 'refs/heads/master', racedTip]);
    defaultRunGit(repo, ['worktree', 'remove', sideWt, '--force']);
    const projected = await projectCompletionEntry({ db, projectRoot: repo, queueRowId: 231, promptNumber: 5231, sourceNode: 'CanaryNode' });
    assert.equal(projected.state, 'projected');
    const tip = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
    assert.notEqual(tip, racedTip);
    assert.doesNotThrow(() => git(repo, ['merge-base', '--is-ancestor', racedTip, tip]));
    assert.match(git(repo, ['show', `${tip}:a.txt`]), /racer line/, 'racer commit survives the projection CAS');
    assert.match(git(repo, ['show', `${tip}:COMPLETION_LOG.md`]), /^\| #5231 \|/m);
    assert.match(git(repo, ['show', `${tip}:COMPLETION_LOG.archive.md`]), /#5231/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompt_completion_evidence WHERE queue_row_id = 231').get().n, 1);
  } finally { close(); }
});

test('173-block hybrid heal is prepared once and replayed across first-CAS contention within dev budgets', async () => {
  const { repo, db, close } = fixture('wt-proj-contention-6444-');
  const loopDelay = monitorEventLoopDelay({ resolution: 5 });
  try {
    installHybridCompletionFixture(repo, 173);
    startRun({ db, repo, rowId: 6444, commits: [{ file: 'a.txt', content: 'contention work\n', message: 'run 6444 work' }] });
    assert.equal((await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: 6444, promptNumber: 6444 })).state, 'integrated');

    const raceWorktree = join(repo, '.worktrees', 'projection-racer');
    git(repo, ['worktree', 'add', '--detach', raceWorktree, 'refs/heads/master']);
    writeFileSync(join(raceWorktree, 'racer.txt'), 'competing canonical work\n');
    git(raceWorktree, ['add', '--', 'racer.txt']);
    git(raceWorktree, ['commit', '-m', 'competing canonical commit']);
    const competingTip = git(raceWorktree, ['rev-parse', 'HEAD']).toLowerCase();
    git(repo, ['worktree', 'remove', raceWorktree, '--force']);

    let canonicalTipProbes = 0;
    let raceInserted = false;
    const racingGit = (cwd, args, options) => {
      const result = defaultRunGit(cwd, args, options);
      if (cwd === repo
          && args[0] === 'rev-parse'
          && String(args[2] || '') === 'refs/heads/master^{commit}'
          && result.ok
          && ++canonicalTipProbes === 2) {
        raceInserted = true;
        defaultRunGit(repo, ['update-ref', 'refs/heads/master', competingTip]);
        defaultRunGit(repo, ['reset', '--hard', competingTip]);
      }
      return result;
    };

    loopDelay.enable();
    await new Promise(resolveImmediate => setImmediate(resolveImmediate));
    const projected = await projectCompletionEntry({
      db,
      projectRoot: repo,
      queueRowId: 6444,
      promptNumber: 6444,
      description: 'Bound completion projection contention',
      notes: 'Intended new completion evidence.',
      runGit: racingGit,
      maxCasRetries: 3,
      maxCasRetryDurationMs: 10_000,
      syncCanonicalWorktree: async () => ({ syncedPaths: [], skippedPaths: [] }),
    });
    await new Promise(resolveImmediate => setImmediate(resolveImmediate));
    loopDelay.disable();

    assert.equal(raceInserted, true, 'fixture inserts a competing canonical commit before first publication');
    assert.equal(projected.state, 'projected', JSON.stringify(projected));
    assert.equal(projected.diagnostics.healRuns, 1, 'one logical projection performs one expensive hybrid heal');
    assert.equal(projected.diagnostics.blocksInspected, 173);
    assert.equal(projected.diagnostics.blocksAdopted, 173);
    assert.equal(projected.diagnostics.reusedPreparedHeal, true, 'prepared commit is replayed, not reconstructed');
    assert.equal(projected.diagnostics.casAttemptCount, 2);
    assert.ok(projected.diagnostics.gitCommandCount <= 35, `git command bound exceeded: ${projected.diagnostics.gitCommandCount}`);
    assert.ok(projected.diagnostics.eventLoopHoldTimeMs < 500,
      `single main-thread hold exceeded dev budget: ${projected.diagnostics.eventLoopHoldTimeMs}ms`);
    assert.ok(Number(loopDelay.max) / 1e6 < 500,
      `event-loop delay exceeded dev budget: ${Number(loopDelay.max) / 1e6}ms`);

    const tip = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
    assert.doesNotThrow(() => git(repo, ['merge-base', '--is-ancestor', competingTip, tip]));
    const finalActive = git(repo, ['show', `${tip}:COMPLETION_LOG.md`]);
    const finalArchive = git(repo, ['show', `${tip}:COMPLETION_LOG.archive.md`]);
    assert.match(finalActive, /^\| #6444 \|/m, 'final canonical index contains intended completion');
    assert.match(finalArchive, /## PROMPT #6444/, 'final canonical archive contains intended completion evidence');
    assert.doesNotMatch(finalActive, /^## PROMPT #6\d+/m, 'hybrid full blocks were removed from the active index');
    const archiveIds = completionBlocksWithIdentity(finalArchive).map(block => block.id);
    assert.equal(new Set(archiveIds).size, archiveIds.length, 'every completion block appears at most once');
    assert.equal(git(repo, ['status', '--porcelain']), '', 'canonical fixture checkout remains clean');
    assert.equal(git(join(repo, '.worktrees', 'integration'), ['status', '--porcelain']), '', 'integration worktree remains clean');
  } finally {
    loopDelay.disable();
    close();
  }
});

test('incompatible completion-family contention uses one cheap semantic replay without repeating the hybrid heal', async () => {
  const { repo, db, close } = fixture('wt-proj-family-contention-6444-');
  try {
    installHybridCompletionFixture(repo, 3);
    startRun({ db, repo, rowId: 6447, commits: [{ file: 'a.txt', content: 'family contention work\n', message: 'run 6447 work' }] });
    assert.equal((await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: 6447, promptNumber: 6447 })).state, 'integrated');

    const raceWorktree = join(repo, '.worktrees', 'family-racer');
    git(repo, ['worktree', 'add', '--detach', raceWorktree, 'refs/heads/master']);
    appendMainEntry(join(raceWorktree, 'COMPLETION_LOG.md'), buildCompletionLogEntry({
      promptNumber: 6448,
      description: 'Competing completion projection',
      status: 'completed',
      implementationCommit: 'd'.repeat(40),
      queueRowId: 6448,
      notes: 'Competing evidence must survive.',
    }));
    git(raceWorktree, ['add', '--', 'COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md']);
    git(raceWorktree, ['commit', '-m', 'chore: competing completion projection']);
    const competingTip = git(raceWorktree, ['rev-parse', 'HEAD']).toLowerCase();
    git(repo, ['worktree', 'remove', raceWorktree, '--force']);

    let canonicalTipProbes = 0;
    const racingGit = (cwd, args, options) => {
      const result = defaultRunGit(cwd, args, options);
      if (cwd === repo
          && args[0] === 'rev-parse'
          && String(args[2] || '') === 'refs/heads/master^{commit}'
          && result.ok
          && ++canonicalTipProbes === 2) {
        defaultRunGit(repo, ['update-ref', 'refs/heads/master', competingTip]);
        defaultRunGit(repo, ['reset', '--hard', competingTip]);
      }
      return result;
    };

    const projected = await projectCompletionEntry({
      db, projectRoot: repo, queueRowId: 6447, promptNumber: 6447,
      description: 'Semantic family replay', notes: 'Prepared evidence must survive.',
      runGit: racingGit,
      syncCanonicalWorktree: async () => ({ syncedPaths: [], skippedPaths: [] }),
    });
    assert.equal(projected.state, 'projected', JSON.stringify(projected));
    assert.equal(projected.diagnostics.healRuns, 1);
    assert.equal(projected.diagnostics.semanticReplayCount, 1);
    assert.equal(projected.diagnostics.reusedPreparedHeal, true);
    const tip = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
    const active = git(repo, ['show', `${tip}:COMPLETION_LOG.md`]);
    const archive = git(repo, ['show', `${tip}:COMPLETION_LOG.archive.md`]);
    assert.match(active, /^\| #6447 \|/m);
    assert.match(active, /^\| #6448 \|/m);
    assert.match(archive, /## PROMPT #6447/);
    assert.match(archive, /## PROMPT #6448/);
    const ids = completionBlocksWithIdentity(archive).map(block => block.id);
    assert.equal(new Set(ids).size, ids.length);
  } finally { close(); }
});

test('repeated no-progress publication failures open the completion-heal circuit breaker once', async () => {
  const { repo, db, close } = fixture('wt-proj-breaker-6444-');
  try {
    installHybridCompletionFixture(repo, 3);
    startRun({ db, repo, rowId: 6446, commits: [{ file: 'a.txt', content: 'breaker work\n', message: 'run 6446 work' }] });
    assert.equal((await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: 6446, promptNumber: 6446 })).state, 'integrated');
    const operatorLogs = [];
    const refusingGit = (cwd, args, options) => {
      if (args.includes('merge') && args.includes('--ff-only')) {
        return { ok: false, status: 1, stdout: '', stderr: 'simulated identical publication contention' };
      }
      return defaultRunGit(cwd, args, options);
    };
    const first = await projectCompletionEntry({
      db, projectRoot: repo, queueRowId: 6446, promptNumber: 6446,
      runGit: refusingGit, maxCasRetries: 5, log: line => operatorLogs.push(line),
      syncCanonicalWorktree: async () => ({ syncedPaths: [], skippedPaths: [] }),
    });
    assert.equal(first.code, 'COMPLETION_HEAL_CIRCUIT_OPEN');
    assert.equal(first.diagnostics.circuitBreakerState, 'open');
    assert.equal(first.diagnostics.healRuns, 1);
    assert.equal(first.diagnostics.casAttemptCount, 2, 'breaker opens before the broader retry bound');
    assert.equal(operatorLogs.filter(line => line.includes('CIRCUIT OPEN')).length, 1, 'one actionable operator error emitted');

    const second = await projectCompletionEntry({
      db, projectRoot: repo, queueRowId: 6446, promptNumber: 6446,
      runGit: refusingGit, maxCasRetries: 5, log: line => operatorLogs.push(line),
    });
    assert.equal(second.code, 'COMPLETION_HEAL_CIRCUIT_OPEN');
    assert.equal(second.diagnostics.healRuns, 0, 'open breaker stops before another heal');
    assert.equal(second.diagnostics.gitCommandCount, 1, 'open breaker performs only the canonical progress probe');
    assert.equal(operatorLogs.filter(line => line.includes('CIRCUIT OPEN')).length, 1, 'operator error is not duplicated');
    assert.equal(git(join(repo, '.worktrees', 'integration'), ['status', '--porcelain']), '', 'failed retry leaves integration worktree clean');

    const explicit = await projectCompletionEntry({
      db, projectRoot: repo, queueRowId: 6446, promptNumber: 6446,
      explicitRetry: true,
      syncCanonicalWorktree: async () => ({ syncedPaths: [], skippedPaths: [] }),
    });
    assert.equal(explicit.state, 'projected', 'an explicit operator retry clears the breaker');
    assert.equal(explicit.diagnostics.healRuns, 1);
  } finally { close(); }
});

test('projection on a not-integrated run is not-applicable (never invents canonical history)', async () => {
  const { repo, db, close } = fixture();
  try {
    startRun({ db, repo, rowId: 241, commits: [{ file: 'a.txt', content: 'x\n', message: 'run 241' }] });
    const outcome = await projectCompletionEntry({ db, projectRoot: repo, queueRowId: 241, promptNumber: 5241 });
    assert.equal(outcome.state, 'not-applicable');
  } finally { close(); }
});

// ── prompt template ──────────────────────────────────────────────────────────

test('prompt template: isolated projects get the projection variant — no COMPLETION_LOG write instructions; shared-tree template unchanged', () => {
  const shared = appendCompletionReportRequirement('Task body.', { assignedPromptNumber: '5250' });
  assert.match(shared, /prepend this entry to COMPLETION_LOG\.archive\.md/);
  assert.match(shared, /completion_report/);

  const isolated = appendCompletionReportRequirement('Task body.', { assignedPromptNumber: '5250', isolatedWorktreeRun: true });
  assert.match(isolated, /Do NOT write COMPLETION_LOG\.md or COMPLETION_LOG\.archive\.md/);
  assert.doesNotMatch(isolated, /prepend this entry to COMPLETION_LOG\.archive\.md/);
  assert.match(isolated, /Orbit projects the entry after isolated-worktree integration/);
  // Steps 1/2/5 survive intact in both variants (STEP 3 — developer
  // integration — was inserted between commit and the completion-log step,
  // which pushed the final report step from STEP 4 to STEP 5).
  for (const variant of [shared, isolated]) {
    assert.match(variant, /STEP 1 — Implement the task completely/);
    assert.match(variant, /STEP 2 — Commit your work/);
    assert.match(variant, /STEP 3 — Integrate\./);
    assert.match(variant, /STEP 5 — End with exactly this report structure/);
    assert.match(variant, /<completion_report>/);
  }
  assert.notEqual(COMPLETION_REPORT_BLOCK, ISOLATED_COMPLETION_REPORT_BLOCK);
});

test('buildCompletionLogEntry: entry matches the log convention and cites both identities', () => {
  const entry = buildCompletionLogEntry({
    promptNumber: 5299, description: 'Entry shape', status: 'partial',
    implementationCommit: 'aaaa111122223333aaaa111122223333aaaa1111',
    integrationCommit: 'bbbb111122223333bbbb111122223333bbbb1111',
    filesChanged: ['x.js', 'y.js'], queueRowId: 999, runner: 'codex', model: 'gpt-x',
  });
  assert.match(entry, /## PROMPT #5299 — Entry shape/);
  assert.match(entry, /\*\*Status:\*\* ⚠️ Partial/);
  assert.match(entry, /\*\*Commit:\*\* aaaa1111/);
  assert.match(entry, /\*\*Queue Row ID:\*\* q999/);
  assert.match(entry, /bbbb11112222/);
});
