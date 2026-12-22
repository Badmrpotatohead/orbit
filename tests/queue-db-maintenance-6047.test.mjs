import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import {
  MAX_PERSISTED_ISOLATION_ERROR_CHARS,
  RELAY_SESSION_RETENTION_MS,
  runQueueDatabaseStartupMaintenance,
  sweepOversizedQueueDiagnostics,
  sweepRelaySessionRetention,
} from '../src/queue-db-maintenance.js';

test('startup maintenance truncates a synthetic 50MB telemetry row in place', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-queue-db-6047-'));
  const dbPath = join(root, 'queue-copy.db');
  const db = new Database(dbPath);
  try {
    db.exec(`CREATE TABLE worktree_isolation_telemetry (detail TEXT, metadata_json TEXT);
      CREATE TABLE worktree_run_lifecycle (cleanup_error TEXT);
      CREATE TABLE prompts (terminal_reason TEXT, stderr TEXT);`);
    db.prepare('INSERT INTO worktree_isolation_telemetry (detail, metadata_json) VALUES (?, ?)')
      .run('x'.repeat(50 * 1024 * 1024), 'm'.repeat(50 * 1024 * 1024));
    db.prepare('INSERT INTO worktree_run_lifecycle (cleanup_error) VALUES (?)').run('c'.repeat(20_000));
    db.prepare('INSERT INTO prompts (terminal_reason, stderr) VALUES (?, ?)').run('t'.repeat(20_000), 's'.repeat(20_000));

    const events = [];
    const result = runQueueDatabaseStartupMaintenance(db, { log: message => events.push(message) });
    assert.equal(result.sweep.total, 5);
    const row = db.prepare('SELECT length(detail) AS detail, length(metadata_json) AS metadata FROM worktree_isolation_telemetry').get();
    assert.deepEqual(row, { detail: MAX_PERSISTED_ISOLATION_ERROR_CHARS, metadata: MAX_PERSISTED_ISOLATION_ERROR_CHARS });
    assert.match(events.join('\n'), /truncated 5 oversized diagnostic value/);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('sweep is a no-op after all diagnostic rows are bounded', () => {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE prompts (terminal_reason TEXT, stderr TEXT)');
    db.prepare('INSERT INTO prompts VALUES (?, ?)').run('ok', 'ok');
    assert.equal(sweepOversizedQueueDiagnostics(db).total, 0);
  } finally {
    db.close();
  }
});

test('relay-session retention deletes only old completed rows', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE relay_sessions (
      prompt_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      source_node_id TEXT NOT NULL,
      highest_received_seq INTEGER NOT NULL DEFAULT -1,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    const now = Date.parse('2026-08-07T12:00:00.000Z');
    const insert = db.prepare(`INSERT INTO relay_sessions
      (prompt_id, account_id, source_node_id, status, created_at, updated_at)
      VALUES (?, 'acct', 'node', ?, ?, ?)`);
    const old = new Date(now - RELAY_SESSION_RETENTION_MS - 1).toISOString();
    const young = new Date(now - RELAY_SESSION_RETENTION_MS + 1).toISOString();
    insert.run('old-complete', 'complete', old, old);
    insert.run('old-unknown', 'complete_unknown', old, old);
    insert.run('young-complete', 'complete', young, young);
    insert.run('old-in-flight', 'in_flight', old, old);
    insert.run('old-other', 'failed', old, old);

    const result = sweepRelaySessionRetention(db, { now });
    assert.equal(result.deleted, 2);
    assert.deepEqual(
      db.prepare('SELECT prompt_id, status FROM relay_sessions ORDER BY prompt_id').all(),
      [
        { prompt_id: 'old-in-flight', status: 'in_flight' },
        { prompt_id: 'old-other', status: 'failed' },
        { prompt_id: 'young-complete', status: 'complete' },
      ],
    );

    const scheduled = runQueueDatabaseStartupMaintenance(db, { log: () => {}, now });
    assert.equal(scheduled.relaySessions.deleted, 0);
  } finally {
    db.close();
  }
});
