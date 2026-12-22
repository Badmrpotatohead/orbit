import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { seedGit, gitAsync, gitAsyncWithInput } from './helpers/git.mjs';
import { claimPromptForRunnerWithDb } from '../src/queue.js';
import { claimPreparedIsolationRow } from '../src/spawn/spawn-claude-code.js';
import { ensureRunLifecycleSchema, makeIsolationClaimHook, recoverStaleRunBranch,
  recoverStaleRunBranchAsync, POOL_OWNER_MARKER } from '../src/worktree-run-isolation.js';
import { PROCESS_IDENTITY_RESULTS as ID } from '../src/process-identity-authority.js';
import { ensureDispatchApprovalSchema } from '../src/dispatch-approval-authority.js';
import { createNativeApprovalService } from '../src/native-approval-authority.js';

const scratch = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratch, { recursive: true });
const git = (cwd, args) => seedGit(cwd, args);
const runGit = async (cwd, args, options = {}) => {
  let r;
  try {
    r = options.input == null ? await gitAsync(cwd, args, options.env || {})
      : await gitAsyncWithInput(cwd, args, { input: options.input, extraEnv: options.env || {} });
    r = { ...r, status: 0 };
  } catch (error) { r = { ...error, status: error.code || 1 }; }
  return { ok: r.status === 0, status: r.status,
    stdout: options.trimOutput === false ? r.stdout : String(r.stdout || '').trim(), stderr: String(r.stderr || '') };
};

async function fixture(t, { owner = null, markerRow = 8317, pid = 999999 } = {}) {
  const root = mkdtempSync(join(scratch, 'failed-claim-8317-'));
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  writeFileSync(join(root, 'seed.txt'), 'seed\n');
  git(root, ['add', 'seed.txt']); git(root, ['commit', '-m', 'baseline']);
  const baseline = git(root, ['rev-parse', 'HEAD']);
  const path = join(root, '.worktrees', 'dependency-pool', 'slot-1');
  git(root, ['worktree', 'add', '-b', 'run/q8317', path, baseline]);
  const marker = { queueRowId: markerRow, runToken: 'failed-attempt', slotId: 1, ownerPid: pid };
  writeFileSync(join(path, POOL_OWNER_MARKER), JSON.stringify(marker));
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT, content TEXT, prompt_number TEXT,
    review_ack INTEGER, review_skipped INTEGER, review_status TEXT, pre_approved INTEGER,
    sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER,
    claimed_by TEXT, launch_attempt_id TEXT, expected_worktree TEXT,
    launch_state TEXT, launch_stage TEXT, launch_stage_started_at TEXT,
    launch_stage_deadline_at TEXT, launch_stage_reason TEXT, launch_stage_event_loop_hold_ms REAL,
    lease_started_at TEXT, source_queue_id INTEGER, started_at TEXT,
    owner_pid INTEGER, owner_session_id TEXT, state_entered_at TEXT,
    state_deadline_at TEXT, next_recheck_at TEXT, error TEXT, stderr TEXT);
    CREATE TABLE subtasks (queue_entry_id INTEGER, worktree TEXT);`);
  db.exec("INSERT INTO prompts (id, project, status, metadata) VALUES (8317, 'orbit', 'pending', '{}'), (8318, 'orbit', 'pending', '{}')");
  ensureRunLifecycleSchema(db);
  ensureDispatchApprovalSchema(db);
  const approvals = createNativeApprovalService({ db, confirmNative: async () => true });
  const approved = await approvals.execute(approvals.prepare({ action: 'approve', project: 'orbit', rowIds: [8317, 8318] }));
  assert.equal(approved.ok, true, JSON.stringify(approved));
  db.prepare(`INSERT INTO worktree_dependency_pool (slug, slot_id, worktree_path, state,
    owner_queue_row_id, owner_pid, owner_run_token, created_at, updated_at)
    VALUES ('orbit', 1, ?, 'available', ?, ?, ?, 'old', 'old')`)
    .run(path, owner, owner ? pid : null, owner ? marker.runToken : null);
  const ownership = { slug: 'orbit', queueRowId: 8317, runBranch: 'run/q8317', baselineCommit: baseline, worktreePath: path, slotId: 1 };
  const options = { db, projectRoot: root, queueRowId: 8317, ownership, runGit,
    verifyOwner: async ({ pid: ownerPid }) => ownerPid === process.pid ? ID.LIVE_SAME_PROCESS : ID.DEAD,
    detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
    detectPersistentServices: async () => ({ services: [], diagnostics: [] }), log() {} };
  return { root, path, db, baseline, ownership, options };
}

describe('failed-claim pool recovery', { concurrency: 4 }, () => {
for (const recover of [recoverStaleRunBranch, recoverStaleRunBranchAsync]) {
  for (const owner of [null, 8317]) {
    test(`${recover.name}: dead ${owner ? 'owned' : 'ownerless'} baseline slot is reclaimed and retry claims it`, async t => {
      const f = await fixture(t, { owner });
      // Orbit scaffold changes must not turn a baseline-only checkout into a hold.
      writeFileSync(join(f.path, 'AGENTS.md'), 'generated Orbit scaffold\n');
      const result = await recover(f.options);
      assert.equal(result.action, 'deleted', JSON.stringify(result));
      assert.doesNotMatch(git(f.root, ['worktree', 'list', '--porcelain']), /branch refs\/heads\/run\/q8317/);
      assert.equal(f.db.prepare('SELECT state FROM worktree_dependency_pool').get().state, 'available');
      const hook = makeIsolationClaimHook({ slug: 'orbit', projectRoot: f.root,
        canonicalRef: 'refs/heads/master', baselineCommit: f.baseline,
        expectedQueueRowId: 8317, dependencyMode: 'pool', poolSlotLimit: 1 });
      const retry = claimPromptForRunnerWithDb(f.db, 8317, { isolationClaimHook: hook });
      assert.equal(retry.ok, true, JSON.stringify(retry));
      assert.equal(f.db.prepare('SELECT owner_queue_row_id FROM worktree_dependency_pool').get().owner_queue_row_id, 8317);
    });
  }
  for (const kind of recover === recoverStaleRunBranchAsync
    ? ['commits', 'live-marker', 'live-db', 'different-row', 'unknown-owner', 'rooted-process'] : []) {
    test(`${recover.name}: preserves ${kind}`, async t => {
      const f = await fixture(t, { markerRow: kind === 'different-row' ? 8318 : 8317,
        pid: kind === 'live-marker' ? process.pid : 999999,
        owner: kind === 'live-db' ? 8317 : null });
      if (kind === 'live-db') f.db.prepare('UPDATE worktree_dependency_pool SET owner_pid = ?').run(process.pid);
      if (kind === 'unknown-owner') f.options.verifyOwner = async () => ID.UNKNOWN;
      if (kind === 'rooted-process') f.options.detectWorktreeProcesses = async () => ({ processes: [{ pid: 123 }], diagnostics: [] });
      if (kind === 'commits') {
        writeFileSync(join(f.path, 'keep.txt'), 'valuable commit\n');
        git(f.path, ['add', 'keep.txt']); git(f.path, ['commit', '-m', 'keep task work']);
      }
      const tip = git(f.path, ['rev-parse', 'HEAD']);
      const marker = readFileSync(join(f.path, POOL_OWNER_MARKER), 'utf8');
      const result = await recover(f.options);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.match(result.reason, /branch checked out/);
      assert.equal(git(f.path, ['symbolic-ref', 'HEAD']), 'refs/heads/run/q8317');
      assert.equal(git(f.path, ['rev-parse', 'HEAD']), tip);
      assert.equal(readFileSync(join(f.path, POOL_OWNER_MARKER), 'utf8'), marker);
    });
  }
}

test('rolled-back claim releases its checkout before returning; prepared A never scans B', async t => {
  const f = await fixture(t);
  const hook = makeIsolationClaimHook({ slug: 'orbit', projectRoot: f.root, canonicalRef: 'refs/heads/master',
    baselineCommit: f.baseline, expectedQueueRowId: 8317, dependencyMode: 'pool', poolSlotLimit: 1 });
  const claimedIds = [];
  let released = false;
  const result = await claimPreparedIsolationRow({ candidateRow: { id: 8317 },
    claimOptions: { isolationClaimHook: (db, id) => { hook(db, id); throw new Error('forced failed claim'); } },
    claimById: (id, options) => {
      claimedIds.push(id);
      const claim = claimPromptForRunnerWithDb(f.db, id, options);
      assert.equal(claim.reason, 'isolation-claim-hook-failed');
      assert.match(claim.detail, /forced failed claim/);
      assert.equal(f.db.prepare('SELECT owner_queue_row_id FROM worktree_dependency_pool').get().owner_queue_row_id, null);
      options.onClaimRejected({ id }, claim);
      return claim.row;
    },
    releaseRolledBackClaim: async row => {
      assert.equal(row.id, 8317);
      assert.equal((await recoverStaleRunBranchAsync(f.options)).action, 'deleted');
      released = true;
    },
  });
  assert.equal(result, null);
  assert.equal(released, true);
  assert.deepEqual(claimedIds, [8317]);
  assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 8318').get().status, 'pending');
  assert.doesNotMatch(git(f.root, ['worktree', 'list', '--porcelain']), /branch refs\/heads\/run\/q8317/);
});

test('claim context for A refuses B before reserving a slot or writing ownership', async t => {
  const f = await fixture(t);
  const hook = makeIsolationClaimHook({ slug: 'orbit', projectRoot: f.root, canonicalRef: 'refs/heads/master',
    baselineCommit: f.baseline, expectedQueueRowId: 8317, dependencyMode: 'pool', poolSlotLimit: 1 });
  const result = claimPromptForRunnerWithDb(f.db, 8318, { isolationClaimHook: hook });
  assert.equal(result.ok, false);
  assert.match(result.detail, /prepared for q8317, not q8318/);
  assert.equal(f.db.prepare('SELECT owner_queue_row_id FROM worktree_dependency_pool').get().owner_queue_row_id, null);
  assert.equal(f.db.prepare('SELECT * FROM worktree_run_lifecycle WHERE queue_row_id = 8318').get(), undefined);
  assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 8318').get().status, 'pending');
});

test('same-row fallback waits for rolled-back slot release before claiming again', async () => {
  const events = [];
  const primary = () => {};
  const fallback = () => {};
  const row = await claimPreparedIsolationRow({ candidateRow: { id: 8317 },
    claimOptions: { isolationClaimHook: primary, isolationClaimFallbackHook: fallback,
      onIsolationClaimFallback() { events.push('fallback'); } },
    claimById(id, options) {
      assert.equal(id, 8317);
      assert.equal(options.isolationClaimFallbackHook, null);
      if (options.isolationClaimHook === primary) {
        events.push('rollback');
        options.onClaimRejected({ id }, {
          reason: 'isolation-claim-hook-failed',
          code: 'POOL_SLOT_UNAVAILABLE',
        });
        return null;
      }
      assert.equal(options.isolationClaimHook, fallback);
      events.push('claim');
      return { id };
    },
    async releaseRolledBackClaim() {
      await new Promise(resolve => setImmediate(resolve));
      events.push('release');
    },
  });
  assert.equal(row.id, 8317);
  assert.deepEqual(events, ['rollback', 'release', 'fallback', 'claim']);
});

test('refused rollback cleanup prevents a fallback claim', async () => {
  let attempts = 0;
  const row = await claimPreparedIsolationRow({ candidateRow: { id: 8317 },
    claimOptions: { isolationClaimHook() {}, isolationClaimFallbackHook() {},
      onIsolationClaimFallback() { assert.fail('A preservation refusal must stop fallback.'); } },
    claimById(id, options) {
      attempts += 1;
      options.onClaimRejected({ id }, { reason: 'isolation-claim-hook-failed' });
      return null;
    },
    releaseRolledBackClaim: async () => ({ ok: false, reason: 'branch checked out: run/q8317' }),
  });
  assert.equal(row, null);
  assert.equal(attempts, 1);
});

test('dependency baseline refusal never falls through to a plain-worktree claim', async t => {
  for (const dependencyStillSatisfied of [true, false]) {
    await t.test(dependencyStillSatisfied ? 'changed identity' : 'unsettled dependency', async () => {
      let attempts = 0;
      let rejected = null;
      const row = await claimPreparedIsolationRow({ candidateRow: { id: 8317 },
        claimOptions: { isolationClaimHook() {}, isolationClaimFallbackHook() {},
          onIsolationClaimFallback() { assert.fail('Dependency refusal requires a fresh baseline.'); },
          onClaimRejected(_row, result) { rejected = result; } },
        claimById(id, options) {
          attempts += 1;
          options.onClaimRejected({ id }, {
            reason: 'isolation-claim-hook-failed',
            code: 'DEPENDENCY_BASELINE_BLOCKED',
            error: { dependencyStillSatisfied },
          });
          return null;
        },
        releaseRolledBackClaim: async () => ({ ok: true }),
      });
      assert.equal(row, null);
      assert.equal(attempts, 1);
      assert.equal(rejected?.code, 'DEPENDENCY_BASELINE_BLOCKED');
    });
  }
});
});
