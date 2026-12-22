// ============================================================================
// Orbit — completion projection must not depend on worktree cleanup progress,
// and must not require a completion-log ARCHIVE file that a fresh project has
// never had (board #22).
// ----------------------------------------------------------------------------
// Two order/shape assumptions in projectCompletionEntry silently swallow a
// run's completion-log entry:
//
//  (1) LIFECYCLE ORDER. Projection only accepts lifecycle INTEGRATED|CLEANED.
//      Integration itself calls cleanupIntegratedRunBranch BEFORE the finalizer
//      reaches projection, and every deferred cleanup outcome (non-clean
//      observation, expired slot lease, inconclusive inspection) parks the run
//      at CLEANUP_PENDING. Under a single-row test the cleanup wins cleanly and
//      lands on CLEANED, which is why the serial landing suite passes; under
//      parallel load the deferral is normal. Projection then returns
//      'not-applicable' — a state that schedules NO retry — and the entry never
//      lands, even though the integration result, the ownership record and the
//      integration worktree it actually uses are all still present.
//
//  (2) ARCHIVE PATHSPEC. Projection stages and commits with an explicit two-path
//      pathspec (active log + COMPLETION_LOG.archive.md). A fresh project has no
//      archive: the log has not been compacted, so nothing has ever written one.
//      `git add -- <log> <missing-archive>` is fatal ("pathspec did not match any
//      files"), so projection returns 'retryable-failure' and the finalizer logs
//      "scheduling retries" forever against a condition that never changes.
//
// Both are pinned here as invariants, not as implementation details: projection
// is downstream of integration and orthogonal to cleanup, and the archive is an
// OPTIONAL member of the completion-log family.
//
// Run with:
//   node scripts/run-electron-node-test.mjs tests/completion-projection-cleanup-race-6519.test.mjs
// ============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  clearRunOwnerProcess,
  getRunLifecycle,
  makeIsolationClaimHook,
  provisionRunWorktree,
  transitionRunLifecycle,
} from '../src/worktree-run-isolation.js';
import {
  integrateIsolatedRun,
  projectCompletionEntry,
} from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';

const PROJECT_ROOT = resolve('.');
const TEST_ROOT = join(PROJECT_ROOT, '.orbit-tmp');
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
  const result = spawnSync('git', args, {
    cwd, env: childEnv, encoding: 'utf8', windowsHide: process.platform === 'win32',
  });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

/**
 * @param {{ prefix?: string, withArchive?: boolean, compact?: boolean }} options
 *   withArchive:false reproduces a FRESH project — one that has never been
 *   compacted and therefore has no COMPLETION_LOG.archive.md at all.
 */
function fixture({ prefix = 'wt-proj-race-', withArchive = true, compact = true } = {}) {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'a.txt'), 'alpha\n');
  writeFileSync(join(repo, 'COMPLETION_LOG.md'), compact
    ? '<!-- Orbit Compact Log — one line per entry, newest first -->\n'
      + '<!-- Full notes: COMPLETION_LOG.archive.md -->\n'
      + '<!-- Format: | #N | status | description | commit | date | -->\n\n'
      + '| #5000 | ✅ | earlier work | abc5000 | 2026-08-01 |\n'
    : '# Completion Log — Fresh Project\nAppend entries here after every prompt ships.\n\n---\n\n');
  if (withArchive) {
    writeFileSync(join(repo, 'COMPLETION_LOG.archive.md'), '# Historical archive\n\n## PROMPT #4999 — archived work\n\n---\n');
  }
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
  const hook = makeIsolationClaimHook({
    slug: 'canary', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline,
  });
  hook(db, rowId);
  const ownership = getRunLifecycle(db, rowId).ownership;
  provisionRunWorktree({ db, projectRoot: repo, ownership });
  transitionRunLifecycle(db, rowId, RUN_LIFECYCLE_STATES.RUNNING);
  for (const { file, content, message } of commits) {
    writeFileSync(join(ownership.worktreePath, file), content);
    git(ownership.worktreePath, ['add', '--', file]);
    git(ownership.worktreePath, ['commit', '-m', message]);
  }
  const runCommit = git(repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).toLowerCase();
  db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(runCommit, rowId);
  clearRunOwnerProcess(db, rowId);
  return { ownership, baseline };
}

function rowMeta(db, rowId) {
  return JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(rowId).metadata);
}

// ── (1) cleanup order must not decide whether the entry lands ───────────────

test('a run parked at cleanup-pending still projects its completion-log entry', async () => {
  const { repo, db, close } = fixture({ prefix: 'wt-proj-cleanup-pending-' });
  try {
    startRun({
      db, repo, rowId: 601,
      commits: [{ file: 'a.txt', content: 'work 601\n', message: 'run 601 work #5601' }],
    });
    const integrated = await integrateIsolatedRun({
      db, projectRoot: repo, queueRowId: 601, promptNumber: 5601, description: 'cleanup-pending race',
    });
    assert.equal(integrated.state, 'integrated', JSON.stringify(integrated));

    // Exactly what a deferred cleanup leaves behind: the integration result and
    // the ownership record are intact, only the run worktree/branch teardown is
    // unfinished. This is the state parallel load produces routinely.
    transitionRunLifecycle(db, 601, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, {
      cleanupError: 'integration cleanup observed deferred: run worktree not clean',
      force: true,
    });
    assert.equal(getRunLifecycle(db, 601).state, RUN_LIFECYCLE_STATES.CLEANUP_PENDING);

    const projected = await projectCompletionEntry({
      db, projectRoot: repo, queueRowId: 601, promptNumber: 5601, description: 'cleanup-pending race',
      status: 'completed', filesChanged: ['a.txt'], runner: 'claude', model: 'test-model',
    });
    assert.equal(
      projected.state, 'projected',
      `a deferred CLEANUP is not a reason to drop the completion entry — projection is downstream of `
      + `INTEGRATION and orthogonal to teardown; got ${JSON.stringify(projected)}`,
    );
    const tip = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
    assert.equal(tip, projected.projectionCommit);
    assert.match(git(repo, ['show', `${tip}:COMPLETION_LOG.md`]), /#5601/);

    // Cleanup truth is untouched: projection never advances or masks teardown.
    assert.equal(getRunLifecycle(db, 601).state, RUN_LIFECYCLE_STATES.CLEANUP_PENDING);
    assert.equal(rowMeta(db, 601).worktreeProjection.projectionCommit, tip);
  } finally { close(); }
});

test('projection is still not-applicable for a run that never integrated, whatever its lifecycle', async () => {
  const { repo, db, close } = fixture({ prefix: 'wt-proj-no-integration-' });
  try {
    startRun({
      db, repo, rowId: 602,
      commits: [{ file: 'a.txt', content: 'work 602\n', message: 'run 602 work' }],
    });
    // Cleanup-pending WITHOUT an integration result must stay inert: widening the
    // lifecycle gate must not let projection invent canonical history.
    transitionRunLifecycle(db, 602, RUN_LIFECYCLE_STATES.CLEANUP_PENDING, {
      cleanupError: 'abandoned before integration', force: true,
    });
    const outcome = await projectCompletionEntry({
      db, projectRoot: repo, queueRowId: 602, promptNumber: 5602,
    });
    assert.equal(outcome.state, 'not-applicable', JSON.stringify(outcome));
    assert.equal(outcome.reason, 'no integration result');
    // #7644: a not-applicable outcome is now recorded too (never leaving the
    // row with no projection record at all), but it must never carry a
    // projectionCommit — that would invent canonical history for a run that
    // never integrated.
    const projection = rowMeta(db, 602).worktreeProjection;
    assert.equal(projection.state, 'not-applicable');
    assert.equal(projection.reason, 'no integration result');
    assert.equal(projection.projectionCommit, undefined);
  } finally { close(); }
});

// ── (2) the archive is an optional member of the log family ─────────────────

test('a fresh project with no completion-log archive projects instead of retrying forever', async () => {
  const { repo, db, close } = fixture({
    prefix: 'wt-proj-no-archive-', withArchive: false, compact: false,
  });
  try {
    assert.equal(
      existsSync(join(repo, 'COMPLETION_LOG.archive.md')), false,
      'fixture must reproduce a fresh project that has never been compacted',
    );
    startRun({
      db, repo, rowId: 603,
      commits: [{ file: 'a.txt', content: 'work 603\n', message: 'run 603 work #5603' }],
    });
    const integrated = await integrateIsolatedRun({
      db, projectRoot: repo, queueRowId: 603, promptNumber: 5603, description: 'fresh project projection',
    });
    assert.equal(integrated.state, 'integrated', JSON.stringify(integrated));

    const projected = await projectCompletionEntry({
      db, projectRoot: repo, queueRowId: 603, promptNumber: 5603, description: 'fresh project projection',
      status: 'completed', filesChanged: ['a.txt'], runner: 'claude', model: 'test-model',
    });
    assert.equal(
      projected.state, 'projected',
      `a missing COMPLETION_LOG.archive.md is the NORMAL shape of an uncompacted project, not a `
      + `retryable git failure; got ${JSON.stringify(projected)}`,
    );
    const tip = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
    assert.equal(tip, projected.projectionCommit);
    assert.match(git(repo, ['show', `${tip}:COMPLETION_LOG.md`]), /\*\*Queue Row ID:\*\*\s*q603/);

    // The projection commit carries the log and did not fabricate an archive.
    const touched = git(repo, ['show', '--name-only', '--format=', tip])
      .split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    assert.deepEqual(touched, ['COMPLETION_LOG.md'], `projection commit touched ${touched.join(', ')}`);
  } finally { close(); }
});
