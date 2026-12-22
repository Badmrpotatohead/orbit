// #7229 — a quarantined worktree must not manufacture a Partial verdict or a
// fake agent report. writeTerminalIntegrationConflict (src/blocked-finalization-write.js)
// used to COALESCE a missing verdict/report_status/verdict_source to
// 'partial'/'Partial'/'inferred'. That is a false Partial on a row whose only
// launch attempt never registered a process (the q11691 shape): status
// finalizing_blocked, verdict partial, report_status "Partial", but
// report_seen_at NULL, no commit, and zero prompt_verdict_history rows.
//
// This suite reconstructs q11691 and checks the writer no longer invents
// anything, that a row which already carries a real verdict/report is left
// byte-for-byte untouched, and that verdict_write_seq is not bumped when no
// verdict is written (this writer no longer touches the verdict at all, so
// there is nothing to bump — see #7229 note in blocked-finalization-write.js).
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { writeTerminalIntegrationConflict } from '../src/blocked-finalization-write.js';

const PROMPTS_SCHEMA = `
  CREATE TABLE prompts (
    id INTEGER PRIMARY KEY,
    project TEXT,
    status TEXT,
    verdict TEXT,
    completed_at TEXT,
    terminal_reason TEXT,
    launch_state TEXT,
    report_status TEXT,
    report_seen_at TEXT,
    verdict_source TEXT,
    verdict_written_at TEXT,
    state_deadline_at TEXT,
    next_recheck_at TEXT,
    finalizing_deadline_at TEXT,
    finalizing_started_at TEXT,
    cancelled_by_user INTEGER,
    owner_pid INTEGER,
    owner_session_id TEXT,
    run_commit_hash TEXT,
    launch_stage TEXT,
    verdict_write_seq INTEGER
  );
  CREATE TABLE prompt_verdict_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    queue_row_id INTEGER,
    event_type TEXT,
    old_verdict TEXT,
    new_verdict TEXT,
    message TEXT,
    transition_key TEXT,
    write_seq INTEGER
  );
`;

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(PROMPTS_SCHEMA);
  return db;
}

function historyCount(db, id) {
  return db.prepare('SELECT COUNT(*) AS n FROM prompt_verdict_history WHERE queue_row_id = ?').get(id).n;
}

test('#7229a — q11691 reconstruction: launch-released row with no process, no report, no commit is quarantined honestly', () => {
  const db = makeDb();
  // The row's only attempt (59caf2a6...) ended launch_released at the
  // project launch deadline: owner_pid 0/NULL, no report ever arrived, no
  // commit, launch_stage spawn_retry_backoff.
  db.prepare(`
    INSERT INTO prompts (id, project, status, verdict, report_status, report_seen_at,
                          verdict_source, run_commit_hash, owner_pid, launch_stage, verdict_write_seq)
    VALUES (11691, 'orbit', 'pending', NULL, NULL, NULL, NULL, NULL, NULL, 'spawn_retry_backoff', 0)
  `).run();

  const written = writeTerminalIntegrationConflict(db, 11691, {
    state: 'WORKTREE_QUARANTINED',
    reason: 'live claude.exe (pid 65456) rooted in dependency-pool slot-3',
    retryable: false,
    evidence: { blockingProcesses: [{ pid: 65456, command: 'claude.exe' }] },
  }, { now: '2026-09-05T10:59:36.000Z' });

  assert.equal(written.changed, true);
  const row = db.prepare('SELECT * FROM prompts WHERE id = 11691').get();
  assert.equal(row.status, 'finalizing_blocked');
  assert.equal(row.verdict, null, 'no verdict may be invented for a row that never registered a process');
  assert.equal(row.report_status, null, 'no agent report may be invented either');
  assert.equal(row.verdict_source, null);
  assert.equal(row.terminal_reason && JSON.parse(row.terminal_reason).state, 'WORKTREE_QUARANTINED');
  assert.equal(JSON.parse(row.terminal_reason).retryable, false);
  assert.equal(row.verdict_write_seq, 0, 'no verdict changed, so the sequence must not bump');
  assert.equal(historyCount(db, 11691), 0, 'no verdict history event may be invented for a verdict that was never written');
  db.close();
});

test('#7229b — a row that already carries a real verdict and report keeps them byte-for-byte', () => {
  const db = makeDb();
  db.prepare(`
    INSERT INTO prompts (id, project, status, verdict, report_status, report_seen_at,
                          verdict_source, run_commit_hash, verdict_write_seq)
    VALUES (500, 'orbit', 'finalizing', 'shipped', 'Shipped', '2026-09-01T00:00:00.000Z',
            'agent_report', 'abc1234def5678', 3)
  `).run();

  writeTerminalIntegrationConflict(db, 500, {
    state: 'INTEGRATION_CONFLICT',
    headline: 'a later conflict was recorded after the report landed',
  }, { now: '2026-09-01T01:00:00.000Z' });

  const row = db.prepare('SELECT * FROM prompts WHERE id = 500').get();
  assert.equal(row.status, 'finalizing_blocked');
  assert.equal(row.verdict, 'shipped');
  assert.equal(row.report_status, 'Shipped');
  assert.equal(row.verdict_source, 'agent_report');
  assert.equal(row.report_seen_at, '2026-09-01T00:00:00.000Z');
  assert.equal(row.verdict_write_seq, 3, 'no verdict changed, so the sequence must not bump');
  assert.equal(historyCount(db, 500), 0);
  db.close();
});

test('#7229c — verdict_write_seq is never bumped by this writer, with or without a starting verdict', () => {
  const db = makeDb();
  db.prepare(`
    INSERT INTO prompts (id, project, status, verdict, verdict_write_seq)
    VALUES (600, 'orbit', 'finalizing', NULL, 0)
  `).run();
  writeTerminalIntegrationConflict(db, 600, { state: 'INTEGRATION_CONFLICT' }, { now: '2026-09-01T00:00:00.000Z' });
  let row = db.prepare('SELECT verdict, verdict_write_seq FROM prompts WHERE id = 600').get();
  assert.equal(row.verdict, null);
  assert.equal(row.verdict_write_seq, 0);

  db.prepare(`
    INSERT INTO prompts (id, project, status, verdict, verdict_write_seq)
    VALUES (601, 'orbit', 'finalizing', 'failed', 7)
  `).run();
  writeTerminalIntegrationConflict(db, 601, { state: 'INTEGRATION_CONFLICT' }, { now: '2026-09-01T00:00:00.000Z' });
  row = db.prepare('SELECT verdict, verdict_write_seq FROM prompts WHERE id = 601').get();
  assert.equal(row.verdict, 'failed');
  assert.equal(row.verdict_write_seq, 7);
  db.close();
});
