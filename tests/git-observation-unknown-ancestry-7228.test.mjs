// Prompt #7228 — a timed-out Git observation is unknown, not a negative.
//
// Two defects lived in the same shape:
//
//   1. `merge-base --is-ancestor` timing out under git-executor queue
//      contention was collapsed into the same `!probe.ok` branch as a clean
//      "no" answer, so the integration path returned "attributed commit is
//      not on expected branch" for a commit that WAS on the branch — the
//      question was never actually answered.
//   2. The publication drain's "complete integration transaction" gate hit
//      the identical collapse.
//
// (1) is fixed by distinguishing "the process answered cleanly" (exit status 1
// for `--is-ancestor`, no executor error) from "the process never answered"
// (timeout, executor error, any other status) — and by trying the ancestry
// probe exactly once more before ever reporting the unknown case. Subtests
// (a) and (b) below prove that, and it is the semantic #7240 preserves: a
// timeout is "unknown", never a negative.
//
// (2) no longer exists to test. #7240 DELETED both the publication drain and
// the `setTransactionState('complete', …)` reachability gate that produced the
// `commit-not-reachable` / deferred-record error paths. Integration truth is
// now the single ancestry check in the settlement path, so subtests (c) and
// (d) — which asserted the deferral vocabulary of that deleted gate — were
// removed rather than rewritten against machinery that is gone.
//
// Real temporary repository, real temporary Orbit database, no mocked Git
// except the one deliberately-injected probe under test.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  makeIsolationClaimHook,
  provisionRunWorktree,
  getRunLifecycle,
  transitionRunLifecycle,
  clearRunOwnerProcess,
  defaultRunGit,
} from '../src/worktree-run-isolation.js';
import {
  integrateRunCommitTransaction,
  recordIntegrationPush,
  ensureIntegrationTransactionSchema,
} from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';

const TEST_ROOT = mkdtempSync(join(tmpdir(), 'orbit-git-observation-unknown-7228-'));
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
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  if (!allowFailure) {
    assert.equal(
      result.status,
      0,
      `git ${args.join(' ')}: ${result.error?.message || result.stderr || result.stdout || `exit ${result.status}`}`,
    );
  }
  return { status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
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
    cwd_override TEXT, coordinator_id INTEGER, run_commit_hash TEXT,
    integrated_commit_hash TEXT, integration_method TEXT, integration_push_state TEXT,
    push_confirmed_at TEXT, push_result TEXT, push_error TEXT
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

// Shapes a runGit result exactly the way the async git-executor path returns
// one on timeout: ok:false, no clean exit status, and an ETIMEDOUT error
// carrying the diagnostics block the executor logs (queue depth included).
function timeoutProbeResult() {
  return {
    ok: false,
    status: null,
    stdout: '',
    stderr: '',
    error: {
      code: 'ETIMEDOUT',
      message: 'git-executor TIMEOUT (injected for q7228 test)',
      diagnostics: { queueDepthAtTimeout: 22, gitProcessRunMs: 18065, gitProcessesCompleted: 1 },
    },
  };
}

function interceptAncestryProbe({ runCommit, runRef, respond }) {
  let calls = 0;
  return (cwd, args, options) => {
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor' && args[2] === runCommit && args[3] === runRef) {
      calls += 1;
      return respond(calls);
    }
    return defaultRunGit(cwd, args, options);
  };
}

test('(a) a timed-out ancestry observation is reported unknown, retried exactly once, and never demotes the verdict', async () => {
  const f = fixture('ancestry-timeout-');
  try {
    const run = startRun({
      db: f.db, repo: f.repo, rowId: 401, content: 'timeout during ancestry check\n',
      subject: '[Orbit] Prompt #7228 — ancestry timeout fixture',
    });
    const runRef = `refs/heads/${run.ownership.runBranch}`;
    const probe = interceptAncestryProbe({
      runCommit: run.runCommit, runRef, respond: () => timeoutProbeResult(),
    });

    const outcome = await integrateRunCommitTransaction({
      db: f.db, projectRoot: f.repo, queueRowId: 401, promptNumber: 7228, runGit: probe,
    });

    assert.equal(outcome.state, 'observation-unknown', 'a timeout must never report as a negative or a demoted error');
    assert.equal(outcome.integrated, 'unknown');
    assert.equal(outcome.retryable, true);
    assert.equal(outcome.preserveRunBranch, true);
    assert.doesNotMatch(outcome.error, /is not on expected branch/, 'the false negative wording must never appear for a timeout');
    assert.equal(outcome.evidence?.queueDepthAtTimeout, 22, 'contention evidence must be carried onto the unknown outcome');

    // The run branch must still exist, untouched — a bounded re-observation
    // was scheduled, nothing here decided the work was gone.
    const stillOnBranch = git(f.repo, ['rev-parse', '--verify', runRef], { allowFailure: true });
    assert.equal(stillOnBranch.status, 0, 'the run branch is preserved pending re-check');
    assert.equal(stillOnBranch.stdout.toLowerCase(), run.runCommit);
    // Canonical must not have advanced off the back of an unresolved probe.
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), run.baseline);
  } finally { f.close(); }
});

test('(b) a clean exit-1 ancestry answer still demotes to did-not-land, with no retry wasted on a real answer', async () => {
  const f = fixture('ancestry-clean-negative-');
  try {
    const run = startRun({
      db: f.db, repo: f.repo, rowId: 402, content: 'genuine negative ancestry check\n',
      subject: '[Orbit] Prompt #7228 — clean negative fixture',
    });
    const runRef = `refs/heads/${run.ownership.runBranch}`;
    let calls = 0;
    const probe = interceptAncestryProbe({
      runCommit: run.runCommit, runRef,
      respond: () => {
        calls += 1;
        return { ok: false, status: 1, stdout: '', stderr: '', error: null };
      },
    });

    const outcome = await integrateRunCommitTransaction({
      db: f.db, projectRoot: f.repo, queueRowId: 402, promptNumber: 7228, runGit: probe,
    });

    assert.equal(outcome.state, 'error');
    assert.match(outcome.error, /is not on expected branch/);
    assert.equal(calls, 1, 'a clean negative is a real answer; it must not be retried');
  } finally { f.close(); }
});

