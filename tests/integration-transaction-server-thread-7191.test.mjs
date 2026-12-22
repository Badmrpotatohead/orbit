// #7191 — integrateRunCommitTransaction must not hold the server thread.
//
// #7185 converted the reconciler entry points and ensureIntegrationWorktree but
// deliberately left this transaction's own Git synchronous (see
// context/performance/launch-containment-verification.md §5.2). The measurement
// here is the one that matters to an operator: while a single integration is
// running with a deliberately slow Git, does the server still answer?
//
// The instrument is a real HTTP server answering /api/health, polled every
// 20 ms. A synchronous Git call on the server thread delays the response by the
// whole life of the child; an awaited one does not. Test 1 proves the
// instrument can see a block at all, so test 2's clean result cannot be vacuous.
//
// Test 2 fails on the unmodified module for exactly the defect being fixed: the
// transaction and its helpers read the injected asynchronous runGit's return
// value synchronously, so `result.ok` is undefined, the strict hygiene probe
// refuses, and the integration never reaches 'integrated'.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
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
  defaultRunGitAsync,
} from '../src/worktree-run-isolation.js';
import {
  ensureIntegrationWorktree,
  integrateRunCommitTransaction,
} from '../src/worktree-run-integration.js';
// Namespace import on purpose: the fence constant does not exist on the
// pre-#7191 module, and a missing NAMED import is a link-time SyntaxError. This
// way the same file can be run against the unmodified module to reproduce the
// baseline failure it was written to catch.
import * as integrationModule from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';

const TEST_ROOT = mkdtempSync(join(tmpdir(), 'orbit-integration-server-thread-7191-'));
const PREVIOUS_DISABLE_GIT_HOOKS = process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = '1';
after(() => {
  if (PREVIOUS_DISABLE_GIT_HOOKS == null) delete process.env.ORBIT_TEST_DISABLE_GIT_HOOKS;
  else process.env.ORBIT_TEST_DISABLE_GIT_HOOKS = PREVIOUS_DISABLE_GIT_HOOKS;
  rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
});

// The measured ceiling. A worker round trip costs single-digit milliseconds; a
// synchronous `git reset --hard` on this path cost 33 s in the 2026-09-04/05
// overnight run.
const MAX_EVENT_LOOP_HOLD_MS = 250;
const SLOW_RESET_MS = 5_000;

function git(cwd, args) {
  const childEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' };
  delete childEnv.GIT_INDEX_FILE;
  const configCount = Number.parseInt(String(childEnv.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(configCount) && i < configCount; i += 1) {
    delete childEnv[`GIT_CONFIG_KEY_${i}`];
    delete childEnv[`GIT_CONFIG_VALUE_${i}`];
  }
  delete childEnv.GIT_CONFIG_COUNT;
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 60_000,
  });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

/**
 * A real /api/health endpoint plus the poller that watches it. `maxLatencyMs`
 * is how long the busiest single response took, which is the operator-visible
 * definition of an event-loop hold.
 */
async function startHealthProbe() {
  const server = createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, at: Date.now() }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const samples = [];
  let stopped = false;
  const poll = async () => {
    while (!stopped) {
      const started = performance.now();
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`);
        await response.json();
        samples.push(performance.now() - started);
      } catch { /* a refused poll during teardown is not a measurement */ }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const loop = poll();
  return {
    async stop() {
      stopped = true;
      await loop;
      await new Promise(resolve => server.close(resolve));
      return {
        sampleCount: samples.length,
        maxLatencyMs: samples.length ? Math.round(Math.max(...samples)) : 0,
      };
    },
  };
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
    cwd_override TEXT, coordinator_id INTEGER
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

function startRun({ db, repo, rowId, content, subject }) {
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'canary', 'running', '{}')").run(rowId);
  const baseline = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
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
  const runCommit = git(repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).toLowerCase();
  db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(runCommit, rowId);
  clearRunOwnerProcess(db, rowId);
  return { ownership, baseline, runCommit };
}

test('the health probe sees a synchronous hold on the server thread', async () => {
  const probe = await startHealthProbe();
  // Deliberately hold the thread the way a synchronous child process does.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
  const observed = await probe.stop();
  assert.ok(observed.sampleCount > 0, 'the probe must have taken measurements');
  assert.ok(
    observed.maxLatencyMs > MAX_EVENT_LOOP_HOLD_MS,
    `the instrument must detect an 800 ms hold; observed ${observed.maxLatencyMs} ms`,
  );
});

test('an integration with a 5 s Git reset never holds the event loop', async () => {
  const f = fixture('slow-reset-');
  let slowResetCount = 0;
  let slowestResetMs = 0;
  const run = startRun({
    db: f.db, repo: f.repo, rowId: 719101,
    content: 'converted run\n',
    subject: '[Orbit] Prompt #7191 — slow-reset integration fixture',
  });
  // Register the integration worktree first so the transaction takes the
  // refresh branch, which is where the measured reset --hard lives. Fixture
  // construction is deliberately outside the measured window: provisioning a
  // run worktree is synchronous by design and is not what this test is about.
  await ensureIntegrationWorktree({ projectRoot: f.repo, tipCommit: run.baseline });
  const probe = await startHealthProbe();
  try {
    // One deliberately slow `reset --hard`, executed off the calling thread.
    const slowGit = async (cwd, args, options = {}) => {
      if (args[0] === 'reset' && args[1] === '--hard' && slowResetCount === 0) {
        slowResetCount += 1;
        const started = performance.now();
        await new Promise(resolve => setTimeout(resolve, SLOW_RESET_MS));
        slowestResetMs = performance.now() - started;
      }
      return await defaultRunGitAsync(cwd, args, options);
    };

    const outcome = await integrateRunCommitTransaction({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 719101,
      promptNumber: 7191,
      runGit: slowGit,
      cleanupBranch: false,
    });

    assert.equal(outcome.state, 'integrated', `integration did not land: ${outcome.error || outcome.reason || ''}`);
    assert.equal(outcome.result.implementationCommit, run.runCommit);
    assert.equal(slowResetCount, 1, 'the slow reset must actually have run');
    assert.ok(slowestResetMs >= SLOW_RESET_MS, `the slow reset must have taken ${SLOW_RESET_MS} ms, took ${Math.round(slowestResetMs)}`);
  } finally {
    const observed = await probe.stop();
    f.close();
    // Printed so the evidence document can cite the measured number rather than
    // only the threshold it stayed under.
    console.log(`[7191] /api/health during integration: ${observed.sampleCount} polls, worst ${observed.maxLatencyMs} ms, slow reset ${Math.round(slowestResetMs)} ms`);
    assert.ok(observed.sampleCount > 100, `the probe must have polled throughout; ${observed.sampleCount} samples`);
    assert.ok(
      observed.maxLatencyMs <= MAX_EVENT_LOOP_HOLD_MS,
      `/api/health must stay responsive during integration; worst response ${observed.maxLatencyMs} ms`,
    );
  }
});

test('the transaction ships with its synchronous-subprocess fence armed', () => {
  assert.equal(
    integrationModule.INTEGRATION_TRANSACTION_TRIPWIRE_MODE,
    'enforce',
    'the #7191 tripwire must ship in enforce mode, not report mode',
  );
});
