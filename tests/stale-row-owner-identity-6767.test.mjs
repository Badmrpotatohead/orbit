import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  bindRunOwnerProcess,
  getRunLifecycle,
  makeIsolationClaimHook,
  retireUnregisteredRunOwnership,
} from '../src/worktree-run-isolation.js';
import {
  PROCESS_IDENTITY_RESULTS,
  verifyProcessIdentity,
} from '../src/process-identity-authority.js';
import { advanceLaunchDeferral } from '../src/launch-preflight-policy.js';

const TEST_ROOT = join(resolve('.'), '.orbit', 'tmp');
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

function fixture(queueRowId) {
  const root = mkdtempSync(join(TEST_ROOT, 'stale-owner-6767-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '--', 'base.txt']);
  git(repo, ['commit', '-m', 'base']);

  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
    sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER,
    claimed_by TEXT, launch_attempt_id TEXT, expected_worktree TEXT,
    launch_state TEXT, launch_stage TEXT, launch_stage_started_at TEXT,
    launch_stage_deadline_at TEXT, launch_stage_reason TEXT,
    lease_started_at TEXT, source_queue_id INTEGER, started_at TEXT,
    owner_pid INTEGER, owner_session_id TEXT, state_entered_at TEXT,
    state_deadline_at TEXT, next_recheck_at TEXT, error TEXT, stderr TEXT
  )`);
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'orbit', 'pending', '{}')").run(queueRowId);
  const baselineCommit = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
  const ownership = makeIsolationClaimHook({
    slug: 'orbit',
    projectRoot: repo,
    canonicalRef: 'refs/heads/master',
    baselineCommit,
    dependencyMode: 'none',
  })(db, queueRowId);
  assert.equal(ownership.queueRowId, queueRowId);

  return {
    db,
    repo,
    close() {
      try { db.close(); } catch { /* teardown only */ }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function identityVerifier({ observedStartedAt = null, missingReason = null }) {
  return request => verifyProcessIdentity({
    ...request,
    killImpl: () => {},
    inspectImpl: async () => missingReason
      ? { ok: false, reason: missingReason }
      : { ok: true, startedAt: observedStartedAt },
  });
}

test('dead recorded owner is retired when the identity inspector proves the pid is absent', async () => {
  const f = fixture(676701);
  try {
    bindRunOwnerProcess(f.db, 676701, 52124, '52124:2026-08-27T20:00:00.000Z');
    const result = await retireUnregisteredRunOwnership({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 676701,
      verifyOwner: identityVerifier({ missingReason: 'not-found' }),
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.absentNoop, true);
    assert.equal(getRunLifecycle(f.db, 676701).state, 'cleaned');
  } finally { f.close(); }
});

test('reused recorded owner pid is retired when start-time identity differs', async () => {
  const f = fixture(676702);
  try {
    bindRunOwnerProcess(f.db, 676702, 65676, '65676:2026-08-27T20:00:00.000Z');
    const result = await retireUnregisteredRunOwnership({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 676702,
      verifyOwner: identityVerifier({ observedStartedAt: '2026-08-27T21:00:00.000Z' }),
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.absentNoop, true);
    assert.equal(getRunLifecycle(f.db, 676702).state, 'cleaned');
  } finally { f.close(); }
});

test('genuinely live recorded owner still blocks retirement', async () => {
  const f = fixture(676703);
  try {
    const startedAt = '2026-08-27T20:00:00.000Z';
    bindRunOwnerProcess(f.db, 676703, 42424, `42424:${startedAt}`);
    const result = await retireUnregisteredRunOwnership({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 676703,
      verifyOwner: identityVerifier({ observedStartedAt: startedAt }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.liveOwner, true);
    assert.equal(result.ownerIdentity, PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS);
    assert.equal(getRunLifecycle(f.db, 676703).state, 'cleanup-pending');
  } finally { f.close(); }
});

test('unknown recorded owner identity fails closed without being mislabeled live', async () => {
  const f = fixture(676704);
  try {
    bindRunOwnerProcess(f.db, 676704, 43434, '43434:2026-08-27T20:00:00.000Z');
    const result = await retireUnregisteredRunOwnership({
      db: f.db,
      projectRoot: f.repo,
      queueRowId: 676704,
      verifyOwner: identityVerifier({ missingReason: 'INSPECTOR_REQUEST_TIMEOUT' }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.liveOwner, false);
    assert.equal(result.unknownOwner, true);
    assert.equal(result.ownerIdentity, PROCESS_IDENTITY_RESULTS.UNKNOWN);
    assert.match(result.error, /identity is unknown/i);
    assert.equal(getRunLifecycle(f.db, 676704).state, 'cleanup-pending');
  } finally { f.close(); }
});

test('six unknown-identity deferrals preserve the finite retry budget', () => {
  let state = null;
  const outcomes = Array.from({ length: 6 }, (_, offset) => {
    state = advanceLaunchDeferral(state, {
      gate: 'stale-row-ownership',
      reason: 'recorded owner process identity is unknown',
      retryDelayMs: 1,
      consumeRetryBudget: false,
      now: new Date(3_000 + offset),
    });
    return state;
  });
  assert.deepEqual(outcomes.map(item => item.count), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(outcomes.map(item => item.retryBudgetCount), [0, 0, 0, 0, 0, 0]);
  assert.equal(outcomes.every(item => item.surfaced === false), true);
});
