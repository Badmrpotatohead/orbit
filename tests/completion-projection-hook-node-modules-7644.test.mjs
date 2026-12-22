// #7644 — root-cause regression test.
//
// Commit 52fea6b1b (#7590) made .githooks/pre-commit REFUSE (exit 1) the
// scope-guard / duplicate-function / performance-hotpath / prompt-status-
// writer checks whenever node_modules is missing from the committing
// worktree, instead of skipping them. Git resolves a *relative*
// core.hooksPath against each worktree's own checked-out tree, so once
// canonical HEAD carried that commit, every worktree's on-disk
// .githooks/pre-commit picked up the new refusal — including
// .worktrees/integration, the headless worktree projectCompletionEntry()
// (src/worktree-run-integration.js) creates purely to commit
// COMPLETION_LOG.md / COMPLETION_LOG.archive.md, which has never had (and
// must never get — see context/rules.md's linked-dependency mutation gate)
// node_modules installed.
//
// From the first run whose canonicalBase landed at or after 52fea6b1b, the
// `git commit` step inside projectCompletionEntry's integration worktree was
// refused, and — because that return path never called recordEvidence() —
// the row's metadata.worktreeProjection was left completely unset. Every
// finished run from #7607 on shipped invisibly: no COMPLETION_LOG.md entry,
// no recorded failure either.
//
// This test reads the REAL .githooks/pre-commit + scripts/precommit-scope-
// guard.mjs from the repo (not a reimplementation), so it fails against the
// unfixed hook and passes once the hook exempts completion-log-only commits
// from the node_modules requirement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  makeIsolationClaimHook,
  provisionRunWorktree,
  getRunLifecycle,
  clearRunOwnerProcess,
} from '../src/worktree-run-isolation.js';
import {
  integrateIsolatedRun,
  projectCompletionEntry,
} from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';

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

function rowMeta(db, rowId) {
  return JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(rowId).metadata);
}

// Installs the project's REAL pre-commit hook (an untracked absolute
// hooksPath, so the very setup commit that adds the tracked scope-guard stub
// does not itself have to pass a not-yet-installed hook) plus a trivial
// scope-guard stub so the hook's node_modules-gated refusal has something to
// gate. The fixture repo/worktrees never get a node_modules directory,
// mirroring projectCompletionEntry's real integration worktree.
function fixtureWithRealHook() {
  const root = mkdtempSync(join(TEST_ROOT, 'wt-proj-hook-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'a.txt'), 'alpha\n');
  writeFileSync(join(repo, 'COMPLETION_LOG.md'), '<!-- Orbit Compact Log — one line per entry, newest first -->\n<!-- Full notes: COMPLETION_LOG.archive.md -->\n<!-- Format: | #N | status | description | commit | date | -->\n\n| #5000 | ✅ | earlier work | abc5000 | 2026-08-01 |\n');
  writeFileSync(join(repo, 'COMPLETION_LOG.archive.md'), '# Historical archive\n\n## PROMPT #4999 — archived work\n\n---\n');
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  // Real scope-guard is a no-op stand-in — it only has to EXIST so the hook's
  // node_modules check gates on it. The actual node_modules requirement/
  // exemption logic under test lives entirely in .githooks/pre-commit.
  writeFileSync(join(repo, 'scripts', 'precommit-scope-guard.mjs'), 'process.exit(0);\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'base']);

  // Untracked absolute hooksPath: avoids the chicken-and-egg problem of the
  // hook-install commit needing to pass its own not-yet-active hook, and
  // (unlike a tracked .githooks/) stays constant across every checkout this
  // test performs, which is fine — this test targets the node_modules
  // exemption logic itself, not the separate "hooksPath resolves per
  // worktree checkout" timing mechanic that let old runs succeed in prod.
  const hooksDir = join(root, 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  const hookSource = readFileSync(join(PROJECT_ROOT, '.githooks', 'pre-commit'), 'utf8');
  const hookPath = join(hooksDir, 'pre-commit');
  writeFileSync(hookPath, hookSource);
  chmodSync(hookPath, 0o755);
  git(repo, ['config', 'core.hooksPath', hooksDir]);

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

function startAlreadyDoneRun({ db, repo, rowId }) {
  db.prepare("INSERT INTO prompts (id, project, status, metadata, report_status, report_summary) VALUES (?, 'canary', 'partial', '{}', 'Partial', 'Already fixed; no changes needed.')")
    .run(rowId);
  const baseline = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
  const hook = makeIsolationClaimHook({ slug: 'canary', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline });
  hook(db, rowId);
  const ownership = getRunLifecycle(db, rowId).ownership;
  provisionRunWorktree({ db, projectRoot: repo, ownership });
  // No commits in the run worktree — the run branch tip equals baseline, so
  // integration settles as 'already-done', matching startRun({ commits: [] })
  // in tests/worktree-completion-projection-phase3.test.mjs.
  const runCommit = git(repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).toLowerCase();
  db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = ?').run(runCommit, rowId);
  clearRunOwnerProcess(db, rowId);
}

test('#7644: a finished already-done run projects its completion-log entry even though the integration worktree has no node_modules', async () => {
  const { repo, db, close } = fixtureWithRealHook();
  try {
    startAlreadyDoneRun({ db, repo, rowId: 401 });
    const integrated = await integrateIsolatedRun({
      db, projectRoot: repo, queueRowId: 401, promptNumber: 7644,
      processExit: { exitCode: 0, signal: null, killedByMonitor: false },
    });
    assert.equal(integrated.state, 'already-done', JSON.stringify(integrated));

    const projected = await projectCompletionEntry({
      db, projectRoot: repo, queueRowId: 401, promptNumber: 7644,
      status: 'partial', filesChanged: [],
      notes: 'Already fixed; no changes needed.',
    });

    // FAILS on current master: the integration worktree's git commit is
    // refused by .githooks/pre-commit's node_modules-missing guard (it has
    // no node_modules), so this comes back retryable-failure instead.
    assert.equal(projected.state, 'projected', JSON.stringify(projected));
    assert.match(git(repo, ['show', 'refs/heads/master:COMPLETION_LOG.md']), /#7644/);

    // #7644 step 3: whatever the outcome, the row must always record one.
    const meta = rowMeta(db, 401);
    assert.equal(meta.worktreeProjection?.state, 'projected');
  } finally { close(); }
});

test('#7644: a retryable-failure projection outcome is still recorded on the row (never silently absent)', async () => {
  const { repo, db, close } = fixtureWithRealHook();
  try {
    startAlreadyDoneRun({ db, repo, rowId: 402 });
    const integrated = await integrateIsolatedRun({
      db, projectRoot: repo, queueRowId: 402, promptNumber: 7645,
      processExit: { exitCode: 0, signal: null, killedByMonitor: false },
    });
    assert.equal(integrated.state, 'already-done', JSON.stringify(integrated));

    // An impossible-to-satisfy log path forces a deterministic
    // retryable-failure regardless of the hook fix, pinning that this
    // outcome class is never left unrecorded (independent of the root-cause
    // hook mechanism fixed above).
    const projected = await projectCompletionEntry({
      db, projectRoot: repo, queueRowId: 402, promptNumber: 7645,
      status: 'partial', filesChanged: [], notes: 'forced failure',
      logRelativePath: '../escapes-the-repo.md',
    });
    assert.equal(projected.state, 'retryable-failure', JSON.stringify(projected));

    const meta = rowMeta(db, 402);
    assert.equal(meta.worktreeProjection?.state, 'retryable-failure');
    assert.ok(meta.worktreeProjection?.error, 'error reason must be recorded');
  } finally { close(); }
});

test('#7644: an ineligible (not-applicable) projection call still records its state', async () => {
  const { repo, db, close } = fixtureWithRealHook();
  try {
    db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (403, 'canary', 'completed', '{}')").run();
    const projected = await projectCompletionEntry({
      db, projectRoot: repo, queueRowId: 403, promptNumber: 7646,
      status: 'completed', filesChanged: [],
    });
    assert.equal(projected.state, 'not-applicable', JSON.stringify(projected));
    const meta = rowMeta(db, 403);
    assert.equal(meta.worktreeProjection?.state, 'not-applicable');
    assert.ok(meta.worktreeProjection?.reason, 'reason must be recorded');
  } finally { close(); }
});
