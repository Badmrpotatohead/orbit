import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  integrateIsolatedRun,
  projectCompletionEntry,
} from '../src/worktree-run-integration.js';
import {
  clearRunOwnerProcess,
  defaultRunGit,
  getRunLifecycle,
  makeIsolationClaimHook,
  provisionRunWorktree,
  transitionRunLifecycle,
} from '../src/worktree-run-isolation.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';

const PROJECT_ROOT = resolve('.');
const TEST_ROOT = join(PROJECT_ROOT, '.orbit', 'tmp');
const BURST_SIZE = 4;
mkdirSync(TEST_ROOT, { recursive: true });

function git(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_INDEX_FILE;
  const result = spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: process.platform === 'win32',
  });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function fixture() {
  const root = mkdtempSync(join(TEST_ROOT, 'projection-cas-burst-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'app.txt'), 'base\n');
  writeFileSync(
    join(repo, 'COMPLETION_LOG.md'),
    '<!-- Orbit Compact Log — one line per entry, newest first -->\n'
      + '<!-- Full notes: COMPLETION_LOG.archive.md -->\n'
      + '<!-- Format: | #N | status | description | commit | date | -->\n\n',
  );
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
  return {
    repo,
    db,
    close() {
      try { db.close(); } catch { /* ignore */ }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function startRun({ db, repo, rowId }) {
  db.prepare("INSERT INTO prompts (id, project, status, metadata, report_status) VALUES (?, 'canary', 'completed', '{}', 'Shipped')")
    .run(rowId);
  const baseline = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
  const hook = makeIsolationClaimHook({
    slug: 'canary',
    projectRoot: repo,
    canonicalRef: 'refs/heads/master',
    baselineCommit: baseline,
  });
  hook(db, rowId);
  const ownership = getRunLifecycle(db, rowId).ownership;
  provisionRunWorktree({ db, projectRoot: repo, ownership });
  transitionRunLifecycle(db, rowId, RUN_LIFECYCLE_STATES.RUNNING);
  writeFileSync(join(ownership.worktreePath, `run-${rowId}.txt`), `work for ${rowId}\n`);
  git(ownership.worktreePath, ['add', '--', `run-${rowId}.txt`]);
  git(ownership.worktreePath, ['commit', '-m', `run ${rowId} work`]);
  const runCommit = git(repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).toLowerCase();
  db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(runCommit, rowId);
  clearRunOwnerProcess(db, rowId);
}

function landedRows(repo, rowIds) {
  const log = git(repo, ['show', 'refs/heads/master:COMPLETION_LOG.md']);
  return rowIds.filter(rowId => new RegExp(`^\\| #${rowId} \\|`, 'm').test(log));
}

test('a projection burst waits out ordinary canonical-writer contention and lands every entry', {
  timeout: 120_000,
}, async () => {
  const { repo, db, close } = fixture();
  const rowIds = Array.from({ length: BURST_SIZE }, (_, index) => 65610 + index);
  const indexLock = join(repo, '.git', 'index.lock');
  const hooksDir = join(repo, '.orbit-hooks');
  const writerLockEnv = 'ORBIT_TEST_CANONICAL_WRITER_LOCK';
  const previousDisableHooks = process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
  try {
    for (const rowId of rowIds) {
      startRun({ db, repo, rowId });
      const integrated = await integrateIsolatedRun({
        db,
        projectRoot: repo,
        queueRowId: rowId,
        promptNumber: rowId,
        description: `burst row ${rowId}`,
      });
      assert.equal(integrated.state, 'integrated', JSON.stringify(integrated));
    }

    // Every real projection commit starts a short-lived competing canonical
    // writer. The Git hook owns the checkout's actual index lock, independently
    // of this process's event loop, before publication begins. HEAD retries the
    // same locked merge immediately, calls it a heal failure, and circuit-opens
    // before the writer can finish. A contention-aware publisher waits it out.
    mkdirSync(hooksDir, { recursive: true });
    const postCommitHook = join(hooksDir, 'post-commit');
    writeFileSync(postCommitHook, [
      '#!/bin/sh',
      `printf '{"writer":"integration-burst"}' > "$${writerLockEnv}"`,
      `(cd / && node -e "setTimeout(() => require('node:fs').rmSync(process.argv[1], { force: true }), 5000)" "$${writerLockEnv}") >/dev/null 2>&1 &`,
      '',
    ].join('\n'));
    chmodSync(postCommitHook, 0o755);
    git(repo, ['config', 'core.hooksPath', hooksDir]);
    process.env[writerLockEnv] = indexLock;
    delete process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;

    const logs = new Map(rowIds.map(rowId => [rowId, []]));
    const outcomes = await Promise.all(rowIds.map(rowId => projectCompletionEntry({
      db,
      projectRoot: repo,
      queueRowId: rowId,
      promptNumber: rowId,
      description: `burst projection ${rowId}`,
      status: 'completed',
      filesChanged: [`run-${rowId}.txt`],
      runner: 'codex',
      model: 'burst-test',
      maxCasRetryDurationMs: 20_000,
      log: line => logs.get(rowId).push(line),
      syncCanonicalWorktree: async () => ({ syncedPaths: [], skippedPaths: [] }),
    })));

    const landed = landedRows(repo, rowIds);
    const circuitOpen = outcomes.filter(outcome => outcome.diagnostics?.circuitBreakerState === 'open');
    const evidence = JSON.stringify({
      burstSize: BURST_SIZE,
      landedCount: landed.length,
      circuitOpenCount: circuitOpen.length,
      outcomes: outcomes.map((outcome, index) => ({
        rowId: rowIds[index],
        state: outcome.state,
        code: outcome.code || null,
        reason: outcome.reason || outcome.error || null,
        attempts: outcome.diagnostics?.casAttemptCount,
        competingWriters: outcome.diagnostics?.competingCanonicalCommits || [],
      })),
    });
    console.log(`[completion-projection-cas-burst] ${evidence}`);

    assert.equal(landed.length, BURST_SIZE, evidence);
    assert.equal(circuitOpen.length, 0, evidence);
    assert.ok(outcomes.every(outcome => outcome.state !== 'not-applicable'), evidence);
    const contended = outcomes.find(outcome => outcome.diagnostics?.casAttemptCount > 1);
    assert.ok(contended, evidence);
    assert.match(contended.reason, /attempt \d+/i, evidence);
    assert.match(contended.reason, /competing writer [a-f0-9]{12,40}/i, evidence);
  } finally {
    delete process.env[writerLockEnv];
    if (previousDisableHooks == null) delete process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
    else process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = previousDisableHooks;
    rmSync(indexLock, { force: true });
    close();
  }
});
