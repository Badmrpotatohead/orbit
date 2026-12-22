import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { ensurePromptArchiveSchema, getRecentCompletionRecordsFromDb } from '../queue.js';
import { buildRecentCompletionSnapshot } from './recent-completions.js';

test('recent completion snapshot uses fixture queue rows, finish order, and row labels', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT,
      authoritative_prompt_number TEXT,
      prompt_number TEXT,
      status TEXT,
      model TEXT,
      report_status TEXT,
      report_summary TEXT,
      content TEXT,
      completed_at TEXT,
      updated_at TEXT,
      created_at TEXT,
      commit_verified_hash TEXT,
      reported_commit_hash TEXT,
      entry_type TEXT DEFAULT 'prompt'
    );
  `);
  const insert = db.prepare(`
    INSERT INTO prompts (
      id, project, prompt_number, status, model, content, completed_at,
      commit_verified_hash, reported_commit_hash
    ) VALUES (?, 'orbit', ?, ?, ?, ?, ?, ?, ?)
  `);
  const fixtureRows = [
    [11, '7100', 'completed', 'codex', '[Orbit] Prompt #7100 — newest title', '2026-09-04T14:00:00Z', 'newest-commit', null],
    [10, '7099b', 'partial', 'claude', 'Prompt #7099b — suffixed title', '2026-09-04T13:00:00Z', null, 'partial-commit'],
    [9, '7098', 'failed', 'gemini', 'description title', '2026-09-04T12:00:00Z', null, null],
    [8, '7097', 'completed', 'codex', 'fourth title', '2026-09-04T11:00:00Z', null, null],
    [7, '7096', 'completed', 'codex', 'fifth title', '2026-09-04T10:00:00Z', null, null],
    [6, '7095', 'completed', 'codex', 'older title', '2026-09-04T09:00:00Z', null, null],
  ];
  for (const row of fixtureRows) insert.run(...row);
  // A completion-log-only entry exists outside the queue fixture and is not
  // discoverable by the queue query. This guards against reintroducing the
  // former markdown parser as the snapshot source.
  db.exec("CREATE TABLE completion_log_only_fixture (prompt_number TEXT, content TEXT)");
  db.prepare('INSERT INTO completion_log_only_fixture VALUES (?, ?)').run('7094', 'log only');
  // Archive/live duplication of one queue row must not duplicate the card.
  ensurePromptArchiveSchema(db);
  db.exec(`INSERT INTO prompts_archive SELECT * FROM prompts WHERE id = 11`);

  const rows = getRecentCompletionRecordsFromDb(db, 'orbit', 5);
  const entries = buildRecentCompletionSnapshot(rows, 5);
  assert.deepEqual(entries.map(entry => entry.number), ['7100', '7099b', '7098', '7097', '7096']);
  assert.deepEqual(entries.map(entry => entry.title), [
    'newest title', 'suffixed title', 'description title', 'fourth title', 'fifth title',
  ]);
  assert.deepEqual(entries.map(entry => entry.finishedAt), [
    '2026-09-04T14:00:00Z', '2026-09-04T13:00:00Z', '2026-09-04T12:00:00Z',
    '2026-09-04T11:00:00Z', '2026-09-04T10:00:00Z',
  ]);
  assert.equal(entries[0].commit, 'newest-commit');
  assert.equal(entries.some(entry => entry.number === '7094'), false);
  db.close();
});
