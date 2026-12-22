// Prompt #6693 — settlement landing sweep fairness and transient cooldown.
//
// Measured 2026-08-25 on production: q10978 (the newest terminal candidate)
// consumed the single landing attempt of four consecutive hourly sweeps with
// worker-budget-exceeded failures, because id-DESC ordering always handed the
// newest row the whole window and every canonical-tip move minted a fresh
// attempt tuple. Rows behind it (q10941 among them) starved.
//
// Two contracts:
// 1. Rotation — the landing budget goes to the least-recently-attempted
//    eligible row; never-attempted rows outrank all previously attempted ones.
// 2. Transient cooldown — repeated transient worker failures on the same
//    (row, recorded hash) back off exponentially across canonical-tip changes.
//    An operator-pinned row bypasses the cooldown.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  ensureRunLifecycleSchema,
  makeIsolationClaimHook,
  provisionRunWorktree,
} from '../src/worktree-run-isolation.js';
import { ensureIntegrationTransactionSchema } from '../src/worktree-run-integration.js';
import {
  SETTLEMENT_TRANSIENT_COOLDOWN_BASE_MS,
  SETTLEMENT_TRANSIENT_COOLDOWN_MAX_MS,
  ensureSettlementReconciliationSchema,
  settleVerifiedDeadOwnerRows,
} from '../src/worktree-recovery-spine.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';

function git(cwd, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: process.platform === 'win32',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (!allowFailure) assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return { status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
}

function fixture(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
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
    id INTEGER PRIMARY KEY, project TEXT, status TEXT, verdict TEXT, metadata TEXT,
    prompt_number TEXT, content TEXT, owner_pid INTEGER, owner_process_started_at TEXT,
    reported_commit_hash TEXT, commit_verified_hash TEXT, commit_verified_at TEXT,
    terminal_reason TEXT, completed_at TEXT
  ); CREATE TABLE subtasks (queue_entry_id INTEGER, worktree TEXT);`);
  ensureRunLifecycleSchema(db);
  ensureIntegrationTransactionSchema(db);
  const baseline = git(repo, ['rev-parse', 'HEAD']).stdout.toLowerCase();
  return {
    root, repo, db, baseline,
    close() { try { db.close(); } catch {} rmSync(root, { recursive: true, force: true }); },
  };
}

function createDeadOwnerRun(f, rowId) {
  f.db.prepare(`INSERT INTO prompts (id, project, status, verdict, metadata, prompt_number, content)
    VALUES (?, 'orbit', 'partial', 'partial', '{}', '6693', '[Orbit] Prompt #6693 — fixture')`).run(rowId);
  const ownership = makeIsolationClaimHook({
    slug: 'orbit', projectRoot: f.repo, canonicalRef: 'refs/heads/master', baselineCommit: f.baseline,
  })(f.db, rowId);
  provisionRunWorktree({ db: f.db, projectRoot: f.repo, ownership });
  f.db.prepare(`UPDATE prompts SET owner_pid = 999999, owner_process_started_at = '999999:1' WHERE id = ?`).run(rowId);
  f.db.prepare(`UPDATE worktree_run_lifecycle
    SET owner_pid = 999999, owner_process_started_at = '999999:1' WHERE queue_row_id = ?`).run(rowId);
  return ownership;
}

// One committed run branch whose recorded hash can never become reachable on
// canonical: canonical moves first, then the same content is cherry-picked
// onto master under a guaranteed-new hash (the moved parent forces it — a
// cherry-pick onto an identical parent within the same second can reproduce
// the identical commit id and make the row genuinely already-on-canonical).
// This is the deterministic-failure shape proven by the #6205 suite.
function createUnlandableEvidence(f, rowId, fileName) {
  const ownership = createDeadOwnerRun(f, rowId);
  writeFileSync(join(ownership.worktreePath, fileName), `${fileName} bytes\n`);
  git(ownership.worktreePath, ['add', '--', fileName]);
  git(ownership.worktreePath, ['commit', '-m', `[Orbit] Prompt #6693 — ${fileName}`]);
  const recordedHash = git(f.repo, ['rev-parse', ownership.runBranch]).stdout.toLowerCase();
  writeFileSync(join(f.repo, `canonical-move-${rowId}.txt`), `canonical moved before q${rowId} recovery\n`);
  git(f.repo, ['add', '--', `canonical-move-${rowId}.txt`]);
  git(f.repo, ['commit', '-m', `move canonical before q${rowId} recovery`]);
  git(f.repo, ['cherry-pick', recordedHash]);
  f.db.prepare(`UPDATE prompts SET reported_commit_hash = ?, commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP
    WHERE id = ?`).run(recordedHash, recordedHash, rowId);
  return { ownership, recordedHash };
}

function settleOptions(f, overrides = {}) {
  return {
    db: f.db,
    projectRootsBySlug: { orbit: f.repo },
    projectsBySlug: { orbit: { path: f.repo, canonicalBranch: 'master' } },
    verifyOwner: async () => PROCESS_IDENTITY_RESULTS.DEAD,
    completeEndedRun: async (id) => {
      f.db.prepare("UPDATE prompts SET verdict = 'shipped', status = 'completed' WHERE id = ?").run(id);
      return { ok: true };
    },
    log: () => {},
    ...overrides,
  };
}

// Which rows the reconciler was actually consulted for, regardless of how the
// attempt ended — rotation is about WHO gets the budget, not the outcome.
function attemptedRowIds(f) {
  return f.db.prepare(`SELECT DISTINCT queue_row_id FROM settlement_reconciliation_attempts
    ORDER BY queue_row_id`).all().map(row => Number(row.queue_row_id));
}

test('#6693 rotation: a failing newest row cannot consume every pass while an older row is never attempted', async () => {
  const f = fixture('orbit-6693-rotation-');
  try {
    createUnlandableEvidence(f, 700, 'older-row.txt');
    createUnlandableEvidence(f, 701, 'newer-row.txt');

    await settleVerifiedDeadOwnerRows(settleOptions(f));
    assert.deepEqual(attemptedRowIds(f), [701],
      'first pass spends its single landing attempt on the newest never-attempted row');

    await settleVerifiedDeadOwnerRows(settleOptions(f));
    assert.deepEqual(attemptedRowIds(f), [700, 701],
      'second pass must rotate to the never-attempted older row instead of regrinding the newest one');
  } finally {
    f.close();
  }
});

test('#6693 transient cooldown: repeated worker failures on one recorded hash back off across canonical-tip changes', async () => {
  const f = fixture('orbit-6693-cooldown-');
  try {
    const { recordedHash } = createUnlandableEvidence(f, 720, 'cooldown-row.txt');
    ensureSettlementReconciliationSchema(f.db);
    const staleTip = 'f'.repeat(40);
    const base = Date.now();
    const seededLastAttempt = new Date(base - 5 * 60_000).toISOString();
    // Two prior transient failures recorded under an older canonical tip. The
    // production specimen: every tip move minted a fresh tuple, so the tuple
    // for the CURRENT tip never exists when the sweep looks.
    f.db.prepare(`INSERT INTO settlement_reconciliation_attempts
      (queue_row_id, recorded_hash, canonical_ref, canonical_tip, attempt_count, state, reason, first_attempt_at, last_attempt_at)
      VALUES (720, ?, 'refs/heads/master', ?, 2, 'retryable', 'worker-budget-exceeded', ?, ?)`).run(
      recordedHash, staleTip, seededLastAttempt, seededLastAttempt,
    );
    const tuplesForCurrentTip = () => f.db.prepare(`SELECT COUNT(*) AS c FROM settlement_reconciliation_attempts
      WHERE queue_row_id = 720 AND canonical_tip != ?`).get(staleTip).c;

    const cooled = await settleVerifiedDeadOwnerRows(settleOptions(f, { now: base }));
    assert.equal(tuplesForCurrentTip(), 0,
      'within the cooldown window the sweep must not consult the reconciler for this row again');
    const cooldownItem = cooled.preserved.find(item => item.queueRowId === 720);
    assert.equal(cooldownItem?.reason, 'reconciliation-transient-cooldown');
    assert.equal(cooldownItem?.transientAttempts, 2);
    assert.ok(cooldownItem?.nextEligibleAt, 'the skip names when the row becomes eligible again');

    const afterCooldown = base + 2 * SETTLEMENT_TRANSIENT_COOLDOWN_BASE_MS + 6 * 60_000;
    await settleVerifiedDeadOwnerRows(settleOptions(f, { now: afterCooldown }));
    assert.equal(tuplesForCurrentTip(), 1,
      'past the cooldown window the sweep retries and records the attempt for the current tip');

    // Operator pin bypasses the cooldown: refresh the transient timestamp so a
    // routine pass would skip, then ask about the row explicitly.
    f.db.prepare(`UPDATE settlement_reconciliation_attempts SET last_attempt_at = ?
      WHERE queue_row_id = 720 AND canonical_tip = ?`).run(new Date().toISOString(), staleTip);
    const beforePin = f.db.prepare(`SELECT SUM(attempt_count) AS n FROM settlement_reconciliation_attempts
      WHERE queue_row_id = 720 AND canonical_tip != ?`).get(staleTip).n;
    await settleVerifiedDeadOwnerRows(settleOptions(f, { now: Date.now(), onlyQueueRowId: 720 }));
    const afterPin = f.db.prepare(`SELECT SUM(attempt_count) AS n FROM settlement_reconciliation_attempts
      WHERE queue_row_id = 720 AND canonical_tip != ?`).get(staleTip).n;
    assert.ok(Number(afterPin) > Number(beforePin),
      'an operator-pinned row is attempted immediately even inside the cooldown window');

    assert.ok(SETTLEMENT_TRANSIENT_COOLDOWN_MAX_MS >= SETTLEMENT_TRANSIENT_COOLDOWN_BASE_MS);
  } finally {
    f.close();
  }
});
