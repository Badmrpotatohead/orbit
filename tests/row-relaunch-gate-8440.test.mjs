import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { claimPromptForRunnerWithDb } from '../src/queue.js';
import { claimPreparedIsolationRow } from '../src/spawn/spawn-claude-code.js';
import { salvagePoolSlotBeforeReuseAsync } from '../src/worktree-run-isolation.js';
import { rowCleanupPending } from '../src/row-cleanup-gate.js';
import { ensureDispatchApprovalSchema } from '../src/dispatch-approval-authority.js';
import { createNativeApprovalService } from '../src/native-approval-authority.js';

const scratch = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratch, { recursive: true });

function releasedRow(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT, content TEXT, prompt_number TEXT,
      review_ack INTEGER, review_skipped INTEGER, review_status TEXT, pre_approved INTEGER,
      sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER,
      claimed_by TEXT, launch_attempt_id TEXT, expected_worktree TEXT,
      launch_state TEXT, launch_stage TEXT, launch_stage_started_at TEXT,
      launch_stage_deadline_at TEXT, launch_stage_reason TEXT, launch_stage_event_loop_hold_ms REAL,
      lease_started_at TEXT, source_queue_id INTEGER, started_at TEXT,
      owner_pid INTEGER, owner_session_id TEXT, state_entered_at TEXT,
      state_deadline_at TEXT, next_recheck_at TEXT, error TEXT, stderr TEXT);
    CREATE TABLE subtasks (queue_entry_id INTEGER, worktree TEXT);`);
  db.exec("INSERT INTO prompts (id, project, status, metadata, prompt_number) VALUES (8440, 'orbit', 'pending', '{}', '8440')");
  ensureDispatchApprovalSchema(db);
  return db;
}

test('watchdog and queue-runner claim one released row only after its salvage settles', async (t) => {
  const db = releasedRow(t);
  const approvals = createNativeApprovalService({ db, confirmNative: async () => true });
  const approved = await approvals.execute(approvals.prepare({
    action: 'approve', project: 'orbit', rowIds: [8440],
  }));
  assert.equal(approved.ok, true, JSON.stringify(approved));

  let releaseSalvage;
  const salvageGate = new Promise((resolve) => { releaseSalvage = resolve; });
  let salvageCalls = 0;
  const salvage = salvagePoolSlotBeforeReuseAsync({
    db,
    slotId: 1,
    queueRowId: 8440,
    projectRoot: join(scratch, 'row-relaunch-8440-missing'),
    worktreePath: join(scratch, 'row-relaunch-8440-slot'),
    log() {},
    runGit: async () => {
      salvageCalls += 1;
      if (salvageCalls === 1) await salvageGate;
      return { ok: true, status: 0, stdout: '', stderr: '' };
    },
  });
  const salvageSettled = salvage.then(() => 'settled', () => 'settled');

  assert.equal(rowCleanupPending(8440), true);
  for (const source of ['watchdog', 'queue-runner']) {
    const refused = claimPromptForRunnerWithDb(db, 8440, { source });
    assert.equal(refused.ok, false, source);
    assert.equal(refused.reason, 'row-cleanup-in-flight', source);
  }
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 8440').get().status, 'pending');

  const launches = [];
  const claimById = (id, options) => {
    assert.equal(rowCleanupPending(id), false);
    const result = claimPromptForRunnerWithDb(db, id, options);
    if (!result.ok) options.onClaimRejected?.({ id }, result);
    else launches.push(options.source);
    return result.row || null;
  };
  const raced = Promise.all(['watchdog', 'queue-runner'].map((source) => claimPreparedIsolationRow({
    candidateRow: { id: 8440 },
    claimOptions: { source },
    claimById,
    releaseRolledBackClaim: async () => ({ ok: true }),
  })));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(launches.length, 0);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 8440').get().status, 'pending');

  releaseSalvage();
  const [claimed, settlement] = await Promise.all([raced, salvageSettled]);
  const winners = claimed.filter(Boolean);
  assert.equal(settlement, 'settled');
  assert.equal(rowCleanupPending(8440), false);
  assert.equal(winners.length, 1);
  assert.equal(launches.length, 1);
  assert.ok(launches[0] === 'watchdog' || launches[0] === 'queue-runner');
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 8440').get().status, 'launching');
});
