// #7603 — Antigravity integration must never block the server's event loop.
//
// Measured 2026-09-17 on the Orbit repository: one integration spent
//   ~5.8-7.0s `git worktree add` checkout of the full tree,
//   ~1.0-1.3s `git worktree remove --force` on the removal path,
//   0.05-0.6s per read (`rev-parse`, `merge-base --is-ancestor`, `show-ref`,
//            `worktree list`, `diff --name-only`, `status`),
//   0.2-1.4s per `commit`/`merge`,
// all of it inside `spawnSync` on the main thread. The 30s freeze capture taken
// after two missed /api/health probes put 16.6s of it in
//   src/antigravity-isolation.js runGit <- integrateAntigravityRun.
//
// This test drives the real integration against a fixture repository whose
// `pre-commit` hook sleeps, so the slow step is a real Git subprocess instead of a
// stubbed runner: under the synchronous runner each integration commit froze the
// loop for the whole sleep, and under the worker-backed runner the timer
// scheduled here keeps firing while the integration (and the removal in its
// `finally`) runs.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  ANTIGRAVITY_CLAIM_STATES,
  cleanupAntigravityWorktree,
  integrateAntigravityRun,
  provisionAntigravityWorktree,
  reserveAntigravityRunClaim,
} from '../src/antigravity-isolation.js';

// Measured 2026-09-17: the hook sleeps 1000ms. The synchronous runner produced a
// 1000ms+ main-thread block per commit; the worker-backed runner kept the longest
// block under 250ms on this machine (including worker start-up). 600ms is the
// bound with margin on both sides, and it is asserted together with a live-tick
// count so a loop that merely stopped dispatching timers cannot pass.
const SLOW_GIT_SLEEP_MS = 1_000;
const MAX_EVENT_LOOP_LAG_MS = 600;
const TICK_INTERVAL_MS = 10;
const MIN_TICKS_DURING_WORK = 20;

function git(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-agy-nonblocking-'));
  const repo = join(root, 'repo');
  const sandboxes = join(root, 'sandboxes');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  writeFileSync(join(repo, 'shared.txt'), 'base\n');
  git(repo, ['add', '--', 'base.txt', 'shared.txt']);
  git(repo, ['commit', '-m', 'base']);

  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, metadata TEXT,
    run_commit_hash TEXT, integrated_commit_hash TEXT, integration_method TEXT,
    integration_base_hash TEXT, integrated_at TEXT, integration_push_state TEXT
  )`);
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (41, 'orbit-test', 'running', '{}')").run();

  return {
    root,
    repo,
    sandboxes,
    db,
    close: () => {
      try { db.close(); } catch { /* ignore */ }
      rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    },
  };
}

/** A real Git subprocess that really is slow, for every commit in the fixture. */
function installSlowCommitHook(repo) {
  const hookPath = join(repo, '.git', 'hooks', 'pre-commit');
  mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
  writeFileSync(hookPath, `#!/bin/sh\nsleep ${SLOW_GIT_SLEEP_MS / 1000}\n`, 'utf8');
  try { chmodSync(hookPath, 0o755); } catch { /* Windows has no exec bit */ }
  return hookPath;
}

/**
 * Sample the event loop while `work` runs.
 *
 * `maxLagMs` is the longest gap between two timer callbacks. `ticksDuring` counts
 * callbacks that ran BETWEEN the start and the end of the work, which is the
 * property that fails when synchronous git blocks the loop: the callbacks then
 * pile up and all arrive after the work finished.
 */
async function measureEventLoop(work) {
  const gaps = [];
  const ticks = [];
  let previous = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    gaps.push(now - previous);
    ticks.push(now);
    previous = now;
  }, TICK_INTERVAL_MS);
  const startedAt = Date.now();
  let result;
  try {
    result = await work();
  } finally {
    clearInterval(timer);
  }
  const endedAt = Date.now();
  return {
    result,
    startedAt,
    endedAt,
    durationMs: endedAt - startedAt,
    ticksDuring: ticks.filter(at => at > startedAt + 2 && at < endedAt - 2).length,
    // No callback at all means the loop never came back to the timer during the
    // work: report that as the whole window rather than as a zero-length gap.
    maxLagMs: gaps.length ? Math.max(...gaps) : (endedAt - startedAt),
  };
}

test('#7603 — a timer keeps firing while an Antigravity run integrates and is cleaned up', async () => {
  const f = fixture();
  try {
    const reservation = reserveAntigravityRunClaim({
      db: f.db, queueRowId: 41, sessionId: 's41', slug: 'orbit-test',
      canonicalRoot: f.repo, sandboxRoot: f.sandboxes,
    });
    assert.equal(reservation.ok, true, `claim refused: ${reservation.reason}`);
    const claim = reservation.claim;
    provisionAntigravityWorktree({ canonicalRoot: f.repo, claim });
    writeFileSync(join(claim.worktree_path, 'run-output.txt'), 'antigravity output\n');
    git(claim.worktree_path, ['add', '--', 'run-output.txt']);
    git(claim.worktree_path, ['commit', '-m', '[Orbit] Prompt #7603 — fixture run']);

    // From here on the fixture's git really is slow: the integration commit and
    // the completion-log registration commit each sleep in `pre-commit`.
    installSlowCommitHook(f.repo);

    // The measured window also covers the removal of the integration worktree,
    // which integrateAntigravityRun performs in its `finally` through
    // removeOwnedWorktree.
    const integration = await measureEventLoop(() => integrateAntigravityRun({
      db: f.db,
      canonicalRoot: f.repo,
      claim,
      promptNumber: 7603,
      description: 'nonblocking fixture',
      integrationRoot: f.sandboxes,
    }));
    assert.equal(integration.result.ok, true,
      `integration failed: ${integration.result.error || integration.result.state}`);
    assert.equal(integration.result.state, 'integrated');
    assert.ok(integration.durationMs >= SLOW_GIT_SLEEP_MS,
      `the slow git step never ran: integration finished in ${integration.durationMs}ms`);
    assert.ok(integration.ticksDuring >= MIN_TICKS_DURING_WORK,
      `only ${integration.ticksDuring} timer callbacks ran during ${integration.durationMs}ms of integration`
      + ` (max gap ${integration.maxLagMs}ms) — the event loop was blocked`);
    assert.ok(integration.maxLagMs < MAX_EVENT_LOOP_LAG_MS,
      `the event loop was blocked for ${integration.maxLagMs}ms during integration`
      + ` (bound ${MAX_EVENT_LOOP_LAG_MS}ms)`);
    console.log(`[#7603] integration: ${integration.durationMs}ms wall,`
      + ` max event-loop gap ${integration.maxLagMs}ms, ${integration.ticksDuring} timer ticks during it`);

    // The removal authority retains a tree whose queue row is still active or whose
    // owner process still looks alive, so the fixture is put in the state a finished
    // run leaves behind: a terminal row and no registered owner.
    f.db.prepare("UPDATE prompts SET status = 'complete' WHERE id = 41").run();
    const removalClaim = { ...claim, owner_pid: null, owner_process_started_at: null };
    const cleanup = await measureEventLoop(() => cleanupAntigravityWorktree({
      db: f.db,
      canonicalRoot: f.repo,
      claim: removalClaim,
      terminalState: ANTIGRAVITY_CLAIM_STATES.COMPLETE,
    }));
    assert.equal(cleanup.result.ok, true, `cleanup failed: ${cleanup.result.reason || cleanup.result.error}`);
    assert.ok(cleanup.maxLagMs < MAX_EVENT_LOOP_LAG_MS,
      `the event loop was blocked for ${cleanup.maxLagMs}ms during removal`
      + ` (bound ${MAX_EVENT_LOOP_LAG_MS}ms)`);

    // The integration facts are unchanged by the switch to the worker-backed runner.
    const row = f.db.prepare('SELECT * FROM prompts WHERE id = 41').get();
    assert.equal(row.run_commit_hash, integration.result.runHead);
    assert.equal(f.db.prepare('SELECT state FROM runner_launch_claims WHERE queue_row_id = 41').get().state,
      ANTIGRAVITY_CLAIM_STATES.COMPLETE);
  } finally {
    f.close();
  }
});
