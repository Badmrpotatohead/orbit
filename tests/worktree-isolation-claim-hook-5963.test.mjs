// #5963 — the isolation claim hook must never silently produce no ownership,
// and both isolation modes must degrade with a supported exit instead of a dead
// end. This suite pins the three defects at their sources, without a git repo:
// the claim hook does no git for dependencyMode:'none', so a fake canonicalRef /
// baselineCommit + an in-memory DB exercise the exact production statements.
//
// Regression fixture — the observed q215 (#1127) loop under worktree isolation:
//   isolation-enabled project claimed row q215 without a run-ownership record
//   (claim hook bypassed?)                                  ← DEFECT 1
//   required → WORKTREE_PROVISIONING_PAUSED, no exit but SQL ← DEFECT 2
//   preferred → pending_approval → pending → launching → pending_approval …
//               repeating forever on every operator approval  ← DEFECT 3
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  makeIsolationClaimHook,
  evaluateRowProvisioningFailureStreak,
  getRunLifecycle,
  ensureRunLifecycleSchema,
  runWorktreePathForRow,
} from '../src/worktree-run-isolation.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import {
  claimPromptForRunnerWithDb,
  getQueueProjectPauseStateWithDb,
  setQueueProjectPauseStateWithDb,
} from '../src/queue.js';

const FAKE_REF = 'refs/heads/master';
const FAKE_BASELINE = 'a'.repeat(40);

function makePromptsSchema(db) {
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
      sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER,
      claimed_by TEXT, launch_attempt_id TEXT, expected_worktree TEXT,
      launch_state TEXT, launch_stage TEXT, launch_stage_started_at TEXT,
      launch_stage_deadline_at TEXT, launch_stage_reason TEXT,
      lease_started_at TEXT, source_queue_id INTEGER, started_at TEXT,
      owner_pid INTEGER, owner_session_id TEXT, state_entered_at TEXT,
      state_deadline_at TEXT, next_recheck_at TEXT, error TEXT, stderr TEXT
    );
    CREATE TABLE subtasks (queue_entry_id INTEGER, worktree TEXT);
  `);
}

function freshDb() {
  const db = new DatabaseSync(':memory:');
  makePromptsSchema(db);
  return db;
}

function hookFor(db) {
  ensureRunLifecycleSchema(db);
  return makeIsolationClaimHook({ slug: 'blc', projectRoot: '/fake/blc', canonicalRef: FAKE_REF, baselineCommit: FAKE_BASELINE });
}

// A db proxy that turns any prepared statement whose SQL matches `drop` into a
// no-op run() — used to simulate a write that "does not land" so the hook's
// read-back guard has something to catch.
function dbWithDroppedWrite(db, drop) {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'prepare') {
        return (sql) => (drop.test(sql)
          ? { run: () => ({ changes: 0 }), get: () => undefined, all: () => [] }
          : target.prepare(sql));
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// ── DEFECT 1 — the claim path can no longer return no ownership AND no error ──

test('DEFECT 1: the row handed back by the claim carries the ownership the hook reserved', () => {
  const db = freshDb();
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (215, 'blc', 'pending', '{}')").run();

  const result = claimPromptForRunnerWithDb(db, 215, { source: 'test', isolationClaimHook: hookFor(db) });
  assert.equal(result.ok, true);

  // The regression: `row` was SELECTed BEFORE the hook ran, so before #5963 the
  // returned row's metadata had NO worktreeRunOwnership even though the DB did —
  // the exact "silent nothing" (no ownership + no claim error) that the
  // downstream guard could only label "claim hook bypassed?".
  const returnedMeta = typeof result.row.metadata === 'string' ? JSON.parse(result.row.metadata) : result.row.metadata;
  assert.ok(returnedMeta.worktreeRunOwnership, 'returned row must carry the reserved ownership');
  assert.equal(returnedMeta.worktreeRunOwnership.runBranch, 'run/q215');
  assert.equal(returnedMeta.worktreeRunOwnership.baselineCommit, FAKE_BASELINE);

  // And it matches the persisted DB record + a PROVISIONING lifecycle row.
  const dbMeta = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = 215').get().metadata);
  assert.equal(dbMeta.worktreeRunOwnership.runToken, returnedMeta.worktreeRunOwnership.runToken);
  assert.equal(getRunLifecycle(db, 215).state, RUN_LIFECYCLE_STATES.PROVISIONING);
  assert.equal(returnedMeta.worktreeRunOwnership.worktreePath, runWorktreePathForRow('/fake/blc', 215));
});

test('DEFECT 1: hook FAILS LOUDLY when its ownership metadata write does not land (never silent nothing)', () => {
  const db = freshDb();
  ensureRunLifecycleSchema(db);
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (215, 'blc', 'pending', '{}')").run();
  const hook = makeIsolationClaimHook({ slug: 'blc', projectRoot: '/fake/blc', canonicalRef: FAKE_REF, baselineCommit: FAKE_BASELINE });

  // Metadata UPDATE silently drops → read-back cannot confirm ownership → THROW.
  const dropMetadata = dbWithDroppedWrite(db, /UPDATE prompts SET metadata = \? WHERE id = \?/);
  assert.throws(() => hook(dropMetadata, 215), /run-ownership metadata write did not land/);
});

test('DEFECT 1: hook FAILS LOUDLY when its lifecycle row does not land', () => {
  const db = freshDb();
  ensureRunLifecycleSchema(db);
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (215, 'blc', 'pending', '{}')").run();
  const hook = makeIsolationClaimHook({ slug: 'blc', projectRoot: '/fake/blc', canonicalRef: FAKE_REF, baselineCommit: FAKE_BASELINE });

  const dropLifecycle = dbWithDroppedWrite(db, /INSERT INTO[\s\S]*worktree_run_lifecycle/);
  assert.throws(() => hook(dropLifecycle, 215), /run-lifecycle row did not land/);
});

test('DEFECT 1: a hook that throws rolls the claim back — row stays claimable, no partial evidence', () => {
  const db = freshDb();
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (216, 'blc', 'pending', '{}')").run();
  ensureRunLifecycleSchema(db);

  const result = claimPromptForRunnerWithDb(db, 216, {
    source: 'test',
    isolationClaimHook: () => { throw new Error('synthetic hook failure'); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'isolation-claim-hook-failed');
  const row = db.prepare('SELECT status, metadata FROM prompts WHERE id = 216').get();
  assert.equal(row.status, 'pending');
  assert.equal(JSON.parse(row.metadata).worktreeRunOwnership, undefined);
  assert.equal(getRunLifecycle(db, 216), null);
});

// ── DEFECT 3 — preferred converges instead of looping on every approval ──────

test('DEFECT 3: identical failures become stable on the second attempt (q215 approval loop terminates)', () => {
  const STABLE_AFTER = 2;
  // The observed q215 loop: the SAME provisioning failure re-fires after every
  // operator approval. Model each approval→launch→fail as one evaluation.
  const signature = 'WORKTREE_ISOLATION_HOLD:isolation-enabled project claimed row q215 without a run-ownership record (claim hook bypassed?)';
  let prior = null;
  const counts = [];
  let convergedAt = null;
  for (let approval = 1; approval <= 10 && convergedAt == null; approval += 1) {
    const r = evaluateRowProvisioningFailureStreak(prior, { signature, stableAfter: STABLE_AFTER });
    counts.push(r.count);
    prior = r;
    if (r.converged) convergedAt = approval;
  }
  assert.deepEqual(counts, [1, 2], 'one automatic retry is allowed before the stable cause is escalated');
  assert.equal(convergedAt, 2, 'same stage plus same reason twice is stable');
});

test('DEFECT 3: a genuinely different failure resets the streak (its own gate budget)', () => {
  const first = evaluateRowProvisioningFailureStreak({ signature: 'sigA', count: 2 }, { signature: 'sigA', max: 3 });
  assert.equal(first.count, 3);
  assert.equal(first.converged, true);
  // Different underlying failure → fresh count, not immediately converged.
  const changed = evaluateRowProvisioningFailureStreak({ signature: 'sigA', count: 3 }, { signature: 'sigB', max: 3 });
  assert.equal(changed.count, 1);
  assert.equal(changed.converged, false);
});

test('DEFECT 3: stableAfter is clamped to two so a first failure remains transient', () => {
  const first = evaluateRowProvisioningFailureStreak(null, { signature: 's', stableAfter: 0 });
  assert.equal(first.count, 1);
  assert.equal(first.converged, false);
  const second = evaluateRowProvisioningFailureStreak(first, { signature: 's', stableAfter: 0 });
  assert.equal(second.count, 2);
  assert.equal(second.converged, true);
});

// ── DEFECT 2 — a system pause has a supported, non-SQL exit ───────────────────

test('DEFECT 2: a user Resume alone CANNOT clear a system provisioning pause (the trap)', () => {
  const db = freshDb();
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (215, 'blc', 'pending', '{}')").run();

  // required-mode provisioning failure pauses the project via the system column.
  setQueueProjectPauseStateWithDb(db, 'blc', {
    systemPaused: true,
    systemReason: { type: 'worktree-provisioning', state: 'WORKTREE_PROVISIONING_PAUSED' },
    source: 'system-pause',
  });
  let state = getQueueProjectPauseStateWithDb(db, 'blc');
  assert.equal(state.systemPaused, true);
  assert.equal(state.paused, true);

  // The old Resume path wrote ONLY the user column — a system pause survives it,
  // so the button appeared to do nothing.
  setQueueProjectPauseStateWithDb(db, 'blc', { userPaused: false });
  state = getQueueProjectPauseStateWithDb(db, 'blc');
  assert.equal(state.systemPaused, true, 'a user resume must not silently clear a system pause');
  assert.equal(state.paused, true);

  // …and while system-paused, dispatch is genuinely blocked (work still stops).
  const blocked = claimPromptForRunnerWithDb(db, 215, { source: 'test' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'project-pause');
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 215').get().status, 'pending');
});

test('DEFECT 2: clearing the system column IS the supported exit — no SQLite surgery', () => {
  const db = freshDb();
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (215, 'blc', 'pending', '{}')").run();
  setQueueProjectPauseStateWithDb(db, 'blc', {
    systemPaused: true,
    systemReason: { type: 'worktree-provisioning', state: 'WORKTREE_PROVISIONING_PAUSED' },
    source: 'system-pause',
  });

  // #5963 — Resume now also clears the system column via this same setter path
  // (clearQueuePauseState → setQueueProjectPauseState{systemPaused:false}).
  const cleared = setQueueProjectPauseStateWithDb(db, 'blc', { systemPaused: false, source: 'system-recovery' });
  assert.equal(cleared.systemPaused, false);
  assert.equal(cleared.paused, false);

  // Dispatch resumes.
  const ok = claimPromptForRunnerWithDb(db, 215, { source: 'test' });
  assert.equal(ok.ok, true);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 215').get().status, 'launching');
});
