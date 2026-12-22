// ============================================================================
// Orbit — #7191 integration-transaction tripwire probe
// ----------------------------------------------------------------------------
// Drives two production-shaped integrations (no injected runGit, so
// integrateRunCommitTransaction's own synchronous-subprocess fence is armed)
// against a fresh temporary repository, then prints the tripwire's violation
// count. The second integration exercises ensureIntegrationWorktree's
// reset --hard / clean -fdx / checkout --detach refresh branch.
//
// Usage:
//   node scripts/run-electron-node-script.mjs //     scripts/integration-transaction-tripwire-probe-7191.mjs
//
// Inside a queued Orbit run, clear GIT_CONFIG_COUNT / GIT_CONFIG_KEY_0 /
// GIT_CONFIG_VALUE_0 first: they point Git at that run's prompt-number
// commit-message guard, which refuses the fixture commits.
//
// It never touches the operator's Orbit instance, configuration or queue.
// ============================================================================
import assert from 'node:assert/strict';
import { spawnSync } from '../src/managed-child-process.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
// The runtime-selecting shim: node:sqlite under system Node, better-sqlite3
// under Electron. This probe must run under the Electron runner, so it needs
// the same selection the suites use rather than a hard-coded backend.
import { DatabaseSync } from '../tests/helpers/sqlite.mjs';

import {
  makeIsolationClaimHook,
  provisionRunWorktree,
  getRunLifecycle,
  transitionRunLifecycle,
  clearRunOwnerProcess,
} from '../src/worktree-run-isolation.js';
import {
  INTEGRATION_TRANSACTION_TRIPWIRE_MODE,
  integrateRunCommitTransaction,
} from '../src/worktree-run-integration.js';
import {
  serverThreadTripwireDiagnostics,
  setServerThreadTripwireSink,
} from '../src/server-thread-subprocess-tripwire.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';

process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = '1';
const ROOT = mkdtempSync(join(tmpdir(), 'orbit-7191-tripwire-probe-'));

function git(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' };
  delete env.GIT_INDEX_FILE;
  const count = Number.parseInt(String(env.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(count) && i < count; i += 1) {
    delete env[`GIT_CONFIG_KEY_${i}`];
    delete env[`GIT_CONFIG_VALUE_${i}`];
  }
  delete env.GIT_CONFIG_COUNT;
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env, encoding: 'utf8', windowsHide: true, timeout: 60_000,
  });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return String(r.stdout || '').trim();
}

const repo = join(ROOT, 'repo');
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

function startRun(rowId, content, subject) {
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'canary', 'running', '{}')").run(rowId);
  const baseline = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
  makeIsolationClaimHook({
    slug: 'canary', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline,
  })(db, rowId);
  const ownership = getRunLifecycle(db, rowId).ownership;
  provisionRunWorktree({ db, projectRoot: repo, ownership });
  transitionRunLifecycle(db, rowId, RUN_LIFECYCLE_STATES.RUNNING);
  writeFileSync(join(ownership.worktreePath, 'fixture.txt'), content);
  git(ownership.worktreePath, ['add', '--', 'fixture.txt']);
  git(ownership.worktreePath, ['commit', '-m', subject]);
  const runCommit = git(repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).toLowerCase();
  db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(runCommit, rowId);
  clearRunOwnerProcess(db, rowId);
  return { ownership, baseline, runCommit };
}

setServerThreadTripwireSink(message => console.log(message));

const outcomes = [];
try {
  // Two integrations: the first creates the integration worktree, the second
  // exercises the reset --hard / clean / checkout --detach refresh branch.
  for (const [rowId, content] of [[719151, 'first run\n'], [719152, 'second run\n']]) {
    startRun(rowId, content, `[Orbit] Prompt #7191 — tripwire probe ${rowId}`);
    const outcome = await integrateRunCommitTransaction({
      db, projectRoot: repo, queueRowId: rowId, promptNumber: 7191, cleanupBranch: true,
    });
    outcomes.push(`q${rowId}=${outcome.state}${outcome.error ? ` (${outcome.error})` : ''}`);
  }
} catch (error) {
  outcomes.push(`threw: ${error?.code || ''} ${error?.message || error}`);
}

const diagnostics = serverThreadTripwireDiagnostics();
console.log(`[7191-probe] mode=${INTEGRATION_TRANSACTION_TRIPWIRE_MODE}`);
console.log(`[7191-probe] outcomes: ${outcomes.join(', ')}`);
console.log(`[7191-probe] violationCount=${diagnostics.violationCount}`);
for (const violation of diagnostics.recentViolations) {
  console.log(`[7191-probe] violation region=${violation.region} mode=${violation.mode} kind=${violation.kind} command=${violation.command}`);
}
try { db.close(); } catch { /* already closed */ }
rmSync(ROOT, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
