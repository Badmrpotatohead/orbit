// #8335 — measured 2026-10-21: Orbit restarted at 04:43:54Z and the first
// isolated-run integration for `orbit` (q12993, 05:11:53Z) was refused by the
// publication writer gate with `authority_unavailable / repository identity
// hydration pending`. The run publishes from its lifecycle repositoryRoot
// (the physical checkout), which is not the configured path the gate hydrates at startup
// (C:\Sivants Projects\Orbit is a junction to D:), so the gate had never read
// that path; the refusal itself started the read. Integration treated the
// deferral as a verdict and the row settled FAILED. Ten minutes later the same
// gate permitted q12991's publication from the same path.
//
// Contract proved here:
//   1. the integration waits for the hydration the refusal started and re-asks
//      the same gate once (#7577's existing wait-and-re-ask) and lands;
//   2. if the gate still defers, the row is parked (finalizing_blocked +
//      retryable WORKTREE_INTEGRATION_ERROR), never failed, and the existing
//      retry sweep publishes it once hydration completes — exactly once;
//   3. a permanent refusal still fails.
import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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
  integrateRunCommitTransaction,
  retryRetryableIntegrations,
  isIdentityHydrationDeferral,
  isPublicationIdentityPendingReason,
  PUBLICATION_IDENTITY_PENDING_HEADLINE,
  PUBLICATION_IDENTITY_PENDING_REASON,
} from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import {
  configurePublicationWriterGateRuntime,
  publicationWriterGateRuntime,
  resetPublicationWriterGateRuntimeForTests,
  waitForPublicationWriterGateHydration,
  IDENTITY_HYDRATION_PENDING_REASON,
  WRITER_GATE_RESULTS,
} from '../src/publication-writer-gate.js';

const TEST_ROOT = mkdtempSync(join(tmpdir(), 'orbit-hydration-pending-8335-'));
const PREVIOUS_DISABLE_GIT_HOOKS = process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = '1';
after(() => {
  if (PREVIOUS_DISABLE_GIT_HOOKS == null) delete process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
  else process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = PREVIOUS_DISABLE_GIT_HOOKS;
  rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
});
afterEach(() => resetPublicationWriterGateRuntimeForTests());

function git(cwd, args, { allowFailure = false } = {}) {
  const childEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' };
  delete childEnv.GIT_INDEX_FILE;
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  if (!allowFailure) {
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.error?.message || result.stderr || result.stdout || `exit ${result.status}`}`);
  }
  return { status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
}

function fixture(prefix) {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  const repo = resolve(join(root, 'repo'));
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
    cwd_override TEXT, coordinator_id INTEGER, error TEXT, completed_at TEXT, verdict TEXT
  )`);
  return {
    repo,
    db,
    close() {
      try { db.close(); } catch {}
      rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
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

const transient = repo => ({
  ok: false, status: 'identity-unavailable', repositoryPath: repo,
  reason: 'git task:resolve-repository-serialization-identity timed out after 30000ms',
});
const contradiction = repo => ({
  ok: false, status: 'invalid-repository', repositoryPath: repo, reason: 'not a git repository',
});
const resolvedIdentity = repo => ({
  ok: true,
  status: 'resolved',
  repositoryPath: repo,
  repositoryIdentity: `git-common-dir:${createHash('sha256').update(repo.toLowerCase()).digest('hex')}`,
  comparisonKey: join(repo, '.git').toLowerCase(),
  gitCommonDir: join(repo, '.git'),
  bare: false,
});

/**
 * Configure the real writer gate for one project. `plan` holds the identity
 * resolver's successive answers (functions so an answer can be delayed); once
 * it is empty the repository resolves. The startup hydration consumes plan[0].
 */
async function configureGate(db, repo, plan) {
  const calls = [];
  configurePublicationWriterGateRuntime({
    db,
    projects: { canary: { path: repo } },
    identityResolver: async request => {
      calls.push(request);
      const next = plan.shift();
      return next ? await next() : resolvedIdentity(repo);
    },
  });
  await waitForPublicationWriterGateHydration();
  return calls;
}

function canonicalPublications() {
  return publicationWriterGateRuntime().store.snapshot().completions
    .filter(entry => entry.detail.outcome === 'canonical-publication-complete');
}

test('hydration pending: the integration waits for the read the refusal started, re-asks once, and lands', async () => {
  const f = fixture('wait-and-reask-');
  try {
    const calls = await configureGate(f.db, f.repo, [
      async () => transient(f.repo), // startup hydration could not answer
      async () => { await new Promise(r => setTimeout(r, 50)); return resolvedIdentity(f.repo); },
    ]);
    const run = startRun({ db: f.db, repo: f.repo, rowId: 8335, content: 'hydrated\n', subject: '[Orbit] Prompt #8335 — wait fixture' });
    const lines = [];
    const outcome = await integrateRunCommitTransaction({ db: f.db, projectRoot: f.repo, queueRowId: 8335, log: line => lines.push(line) });

    assert.equal(outcome.state, 'integrated', JSON.stringify(outcome));
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), run.runCommit);
    assert.equal(calls.length, 2, 'one startup hydration and the one the refusal started');
    const observed = lines.find(line => line.includes('writer gate deferred (repository identity hydration pending'));
    assert.ok(observed, `the wait must be logged:\n${lines.join('\n')}`);
    assert.match(observed, /hydration complete, re-asked result=published/);
    assert.equal(canonicalPublications().length, 1, 'exactly one canonical publication');
    const row = f.db.prepare('SELECT status, terminal_reason FROM prompts WHERE id = 8335').get();
    assert.notEqual(row.status, 'failed');
    assert.notEqual(row.status, 'finalizing_blocked');
  } finally { f.close(); }
});

test('still pending after the wait: the row is parked (not failed), then the retry sweep publishes it exactly once', async () => {
  const f = fixture('deferred-then-sweep-');
  try {
    await configureGate(f.db, f.repo, [
      async () => transient(f.repo), // startup
      async () => transient(f.repo), // hydration started by the first refusal
      async () => transient(f.repo), // hydration started by the re-ask
    ]);
    const run = startRun({ db: f.db, repo: f.repo, rowId: 12993, content: 'held work\n', subject: '[Orbit] Prompt #8333 — held fixture' });
    const lines = [];
    const held = await integrateRunCommitTransaction({ db: f.db, projectRoot: f.repo, queueRowId: 12993, log: line => lines.push(line) });

    assert.equal(held.state, 'publication-deferred', JSON.stringify(held));
    assert.equal(held.retryable, true);
    assert.equal(isIdentityHydrationDeferral(held.writerGate), true);
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), run.baseline, 'canonical must not advance');
    assert.equal(git(f.repo, ['rev-parse', `refs/heads/${run.ownership.runBranch}`]).stdout.toLowerCase(), run.runCommit, 'run branch preserved');

    const parked = f.db.prepare('SELECT status, verdict, error, terminal_reason FROM prompts WHERE id = 12993').get();
    assert.equal(parked.status, 'finalizing_blocked', 'parked, never failed');
    assert.equal(parked.verdict ?? null, null, 'no verdict is written while waiting');
    assert.equal(parked.error, PUBLICATION_IDENTITY_PENDING_HEADLINE, 'plain visible status');
    const reason = JSON.parse(parked.terminal_reason);
    assert.equal(reason.state, 'WORKTREE_INTEGRATION_ERROR');
    assert.equal(reason.reason, PUBLICATION_IDENTITY_PENDING_REASON);
    assert.equal(reason.retryable, true);
    assert.equal(isPublicationIdentityPendingReason(reason), true);
    assert.equal(getRunLifecycle(f.db, 12993).state, RUN_LIFECYCLE_STATES.CONFLICT);
    assert.ok(lines.some(line => line.includes('publication deferred, not failed')), lines.join('\n'));
    assert.equal(canonicalPublications().length, 0);

    // Production returns the pool slot after a parked integration; a blocked
    // slot leaves the lifecycle cleanup-pending (q12993 did exactly this).
    transitionRunLifecycle(f.db, 12993, RUN_LIFECYCLE_STATES.CLEANUP_PENDING);
    // The hydration started by the re-ask finishes; the next one resolves.
    await waitForPublicationWriterGateHydration();

    const settlements = [];
    const sweepLines = [];
    const retry = await retryRetryableIntegrations({
      db: f.db, projectRoot: f.repo, project: 'canary', log: line => sweepLines.push(line),
      settle: ({ row, outcome }) => {
        settlements.push({ id: row.id, state: outcome.state });
        f.db.prepare("UPDATE prompts SET status = 'completed', terminal_reason = NULL, error = NULL WHERE id = ?").run(row.id);
        return true;
      },
    });
    assert.deepEqual(retry.attempted, [12993], JSON.stringify(retry));
    assert.deepEqual(retry.settled, [12993], `${JSON.stringify(retry)}\n${sweepLines.join('\n')}`);
    assert.deepEqual(retry.reconciledBlocked, [], 'a publication-pending row is retried, not reconciled read-only');
    assert.deepEqual(settlements, [{ id: 12993, state: 'integrated' }]);
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), run.runCommit);
    assert.ok(f.db.prepare('SELECT integrated_commit_hash FROM prompts WHERE id = 12993').get().integrated_commit_hash);
    assert.equal(canonicalPublications().length, 1);

    const again = await retryRetryableIntegrations({ db: f.db, projectRoot: f.repo, project: 'canary', settle: () => { throw new Error('must not settle twice'); } });
    assert.deepEqual(again.attempted, [], 'an integrated row is not attempted again');
    assert.equal(canonicalPublications().length, 1, 'no double publication');
    assert.equal(git(f.repo, ['rev-list', '--count', `${run.baseline}..refs/heads/master`]).stdout, '1');
  } finally { f.close(); }
});

test('a permanent writer-gate refusal still fails the integration and is not parked', async () => {
  const f = fixture('permanent-refusal-');
  try {
    await configureGate(f.db, f.repo, [
      async () => contradiction(f.repo),
      async () => contradiction(f.repo),
      async () => contradiction(f.repo),
    ]);
    const run = startRun({ db: f.db, repo: f.repo, rowId: 8336, content: 'refused\n', subject: '[Orbit] Prompt #8335 — refusal fixture' });
    const lines = [];
    const outcome = await integrateRunCommitTransaction({ db: f.db, projectRoot: f.repo, queueRowId: 8336, log: line => lines.push(line) });

    assert.equal(outcome.state, 'error', JSON.stringify(outcome));
    assert.match(outcome.error, /identity_contradiction/);
    assert.equal(isIdentityHydrationDeferral(outcome.writerGate), false);
    assert.equal(lines.some(line => line.includes('writer gate deferred')), false, 'no wait for a permanent refusal');
    const row = f.db.prepare('SELECT status, terminal_reason FROM prompts WHERE id = 8336').get();
    assert.notEqual(row.status, 'finalizing_blocked');
    assert.equal(isPublicationIdentityPendingReason(row.terminal_reason ? JSON.parse(row.terminal_reason) : null), false);
    assert.notEqual(getRunLifecycle(f.db, 8336).state, RUN_LIFECYCLE_STATES.CONFLICT);
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']).stdout.toLowerCase(), run.baseline);
  } finally { f.close(); }
});

test('only the hydration deferral is transient; every other refusal shape is a verdict', () => {
  const deferral = { enforced: true, result: WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE, reason: IDENTITY_HYDRATION_PENDING_REASON, deferred: true };
  assert.equal(isIdentityHydrationDeferral(deferral), true);
  assert.equal(isIdentityHydrationDeferral({ ...deferral, deferred: false }), false);
  assert.equal(isIdentityHydrationDeferral({ ...deferral, reason: 'durable-lane-mode-missing' }), false);
  assert.equal(isIdentityHydrationDeferral({ enforced: true, result: WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, reason: 'not a git repository' }), false);
  assert.equal(isIdentityHydrationDeferral({ enforced: true, result: WRITER_GATE_RESULTS.PROPOSAL_ONLY, reason: 'legacy writer disabled for authority lane' }), false);
  assert.equal(isIdentityHydrationDeferral({ enforced: false, result: 'runtime_not_configured' }), false);
  assert.equal(isIdentityHydrationDeferral(null), false);
});

test('server exit handling parks publication-deferred like the other held integration states', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.ok(source.includes("['conflict', 'dependency-manifest-incompatible', 'release-gated', 'publication-deferred'].includes(_isoIntegrationOutcome?.state)"));
  const branch = source.indexOf("_isoIntegrationOutcome.state === 'publication-deferred'");
  const catchAll = source.indexOf("_postExitFailure = 'isolated-run-integration-failed'");
  assert.ok(branch > 0 && branch < catchAll, 'the deferred branch must precede the catch-all that settles failed');
});
