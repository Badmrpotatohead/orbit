import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { writeTerminalIntegrationConflict } from '../src/blocked-finalization-write.js';

// #7229 — this writer no longer invents a verdict/report_status. A row with
// none when the conflict lands stays NULL; the terminal_reason is the honest
// record. Updated from the pre-#7229 version of this test, which asserted the
// removed COALESCE(verdict, 'partial') manufacture.
test('writeTerminalIntegrationConflict stamps a terminal state without a waiting status, and does not invent a verdict', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT,
      status TEXT,
      verdict TEXT,
      completed_at TEXT,
      terminal_reason TEXT,
      launch_state TEXT,
      report_status TEXT,
      verdict_source TEXT,
      verdict_written_at TEXT,
      state_deadline_at TEXT,
      next_recheck_at TEXT,
      finalizing_deadline_at TEXT,
      cancelled_by_user INTEGER
    );
    INSERT INTO prompts (id, project, status, state_deadline_at, finalizing_deadline_at)
    VALUES (10628, 'orbit', 'finalizing', '2026-08-15T19:17:18.000Z', '2026-08-15T19:17:18.000Z');
  `);
  const written = writeTerminalIntegrationConflict(db, 10628, {
    state: 'INTEGRATION_CONFLICT',
    headline: 'Isolated work conflicts with newer canonical work.',
  }, { now: '2026-08-15T19:18:00.000Z' });
  const row = db.prepare('SELECT * FROM prompts WHERE id = 10628').get();
  assert.equal(written.changed, true);
  assert.equal(row.status, 'finalizing_blocked');
  assert.equal(row.verdict, null, '#7229: no verdict may be manufactured for a row that had none');
  assert.equal(row.completed_at, '2026-08-15T19:18:00.000Z');
  assert.equal(row.launch_state, 'terminal');
  assert.equal(row.state_deadline_at, null);
  assert.equal(row.finalizing_deadline_at, null);
  assert.equal(JSON.parse(row.terminal_reason).state, 'INTEGRATION_CONFLICT');
  db.close();
});
test('a later write does not clear an existing completed_at', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      status TEXT,
      verdict TEXT,
      completed_at TEXT,
      terminal_reason TEXT
    );
    INSERT INTO prompts (id, status, verdict, completed_at)
    VALUES (1, 'finalizing_blocked', 'partial', '2026-08-15T19:18:00.000Z');
  `);
  writeTerminalIntegrationConflict(db, 1, { state: 'INTEGRATION_CONFLICT', headline: 'still blocked' }, {
    now: '2026-08-15T20:00:00.000Z',
  });
  const row = db.prepare('SELECT completed_at, verdict FROM prompts WHERE id = 1').get();
  assert.equal(row.completed_at, '2026-08-15T19:18:00.000Z');
  assert.equal(row.verdict, 'partial');
  db.close();
});
