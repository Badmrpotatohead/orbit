import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

const configDir = join(process.cwd(), '.orbit', 'tmp', 'verdict-history-7489-' + process.pid);
await mkdir(configDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = configDir;
const { pruneDuplicateCompletionLogIntegrityConflicts } = await import('../src/queue-db-maintenance.js');
const queue = await import('../src/queue.js');
await queue.initQueue();
const queueDb = queue.getDb();

function refusalMessage({
  queueRowId = 7,
  reason = 'manual-verdict-is-final',
  attemptedVerdict = 'failed',
  attemptedSource = 'classifier',
  recordedVerdict = 'shipped',
  recordedSource = 'manual',
  writer = 'fixture-writer',
  commit = null,
} = {}) {
  return JSON.stringify({
    reason,
    attemptedVerdict,
    attemptedSource,
    recordedVerdict,
    recordedSource,
    evidence: { writer, ...(commit ? { commit } : {}) },
    queueRowId,
  });
}

function makeHistoryDb() {
  const db = new Database(':memory:');
  db.exec([
    'CREATE TABLE audit_data_migrations (',
    '  migration_key TEXT PRIMARY KEY,',
    '  changed_rows INTEGER NOT NULL DEFAULT 0,',
    '  applied_at TEXT DEFAULT CURRENT_TIMESTAMP',
    ');',
    'CREATE TABLE prompt_verdict_history (',
    '  id INTEGER PRIMARY KEY AUTOINCREMENT,',
    '  queue_row_id INTEGER NOT NULL,',
    '  event_type TEXT NOT NULL,',
    '  old_verdict TEXT,',
    '  new_verdict TEXT,',
    '  message TEXT NOT NULL,',
    '  correction_reason TEXT,',
    '  transition_key TEXT NOT NULL,',
    '  write_seq INTEGER,',
    '  created_at TEXT NOT NULL',
    ');',
  ].join('\n'));
  return db;
}

test('the same refused write records once and every repeat reports a successful history write', () => {
  const id = Number(queueDb.prepare(
    "INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status, verdict_source, verdict_rank, started_at, expected_outcome) "
      + "VALUES ('orbit', 'repeat refusal', 'completed', '7489-a', 'shipped', 'Shipped', 'manual', 50, CURRENT_TIMESTAMP, 'commit')",
  ).run().lastInsertRowid);
  const attempt = () => queue.applyCanonicalVerdict(id, {
    verdict: 'failed',
    source: 'classifier',
    evidence: { writer: 'repeat-fixture' },
    terminalReason: { state: 'FAILED', evidence: { source: 'classifier' } },
  });
  const results = [attempt(), attempt(), attempt()];
  const history = queueDb.prepare(
    'SELECT event_type, message, transition_key FROM prompt_verdict_history WHERE queue_row_id = ?',
  ).all(id);

  assert.equal(history.length, 1);
  assert.deepEqual(results.map(item => item.historyAppended), [true, true, true]);
  assert.equal(results.every(item => item.dropped === true), true);
  assert.match(history[0].transition_key, /^drop:/);
  assert.doesNotMatch(history[0].transition_key, /Date|random|uuid|\d{10,}/i);
});

test('each refusal identity change records a new row, including a different attempted commit', () => {
  const id = Number(queueDb.prepare(
    "INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status, verdict_source, verdict_rank, started_at, expected_outcome) "
      + "VALUES ('orbit', 'distinct refusals', 'completed', '7489-b', 'shipped', 'Shipped', 'manual', 50, CURRENT_TIMESTAMP, 'commit')",
  ).run().lastInsertRowid);
  const call = (verdict, source) => queue.applyCanonicalVerdict(id, {
    verdict,
    source,
    evidence: { writer: 'distinct-fixture' },
    terminalReason: { state: 'FAILED', evidence: { source } },
  });
  const results = [
    call('failed', 'classifier'),
    call('partial', 'classifier'),
    call('partial', 'agent_report'),
  ];
  queueDb.prepare("UPDATE prompts SET verdict_evidence = ?, verdict_source = 'completion_log' WHERE id = ?")
    .run(JSON.stringify({ source: 'agent_report' }), id);
  results.push(call('failed', 'completion_log'));
  queueDb.prepare("UPDATE prompts SET verdict_evidence = ?, verdict_source = 'manual' WHERE id = ?")
    .run(JSON.stringify({ source: 'manual' }), id);
  results.push(call('failed', 'completion_log'));

  const firstCommit = 'a'.repeat(40);
  const secondCommit = 'b'.repeat(40);
  const thirdCommit = 'c'.repeat(40);
  const publicationId = Number(queueDb.prepare(
    "INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status, verdict_source, verdict_rank, "
      + "verdict_evidence, terminal_reason, commit_verified_hash, started_at, expected_outcome) "
      + "VALUES ('orbit', 'commit refusals', 'completed', '7489-b-pub', 'shipped', 'Shipped', 'completion_log', 40, ?, ?, ?, CURRENT_TIMESTAMP, 'commit')",
  ).run(
    JSON.stringify({ source: 'agent_report' }),
    JSON.stringify({ state: 'SHIPPED', evidence: { commit: firstCommit } }),
    firstCommit,
  ).lastInsertRowid);
  const publication = commit => queue.applyCanonicalVerdict(publicationId, {
    verdict: 'shipped',
    source: 'classifier',
    evidence: { remoteReverification: true, commit, writer: 'publication-fixture' },
    terminalReason: { state: 'SHIPPED', evidence: { commit } },
  });
  const publicationResults = [publication(secondCommit), publication(secondCommit), publication(thirdCommit)];
  const history = queueDb.prepare(
    'SELECT message, transition_key FROM prompt_verdict_history WHERE queue_row_id = ? ORDER BY id',
  ).all(id);
  const publicationHistory = queueDb.prepare(
    'SELECT message, transition_key FROM prompt_verdict_history WHERE queue_row_id = ? ORDER BY id',
  ).all(publicationId);

  assert.equal(history.length, 5);
  assert.deepEqual(results.map(item => item.historyAppended), [true, true, true, true, true]);
  assert.deepEqual(publicationResults.map(item => item.historyAppended), [true, true, true]);
  assert.equal(publicationHistory.length, 2);
  assert.notEqual(publicationHistory[0].transition_key, publicationHistory[1].transition_key);
  assert.equal(JSON.parse(publicationHistory[0].message).reason, 'publication-names-a-different-commit');
});

test('one-time cleanup keeps the oldest distinct refusal, removes only later JSON repeats, and is idempotent', () => {
  const db = makeHistoryDb();
  try {
    const insert = db.prepare([
      'INSERT INTO prompt_verdict_history',
      '  (queue_row_id, event_type, old_verdict, new_verdict, message, correction_reason, transition_key, write_seq, created_at)',
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ].join('\n'));
    const duplicateMessage = refusalMessage();
    insert.run(7, 'completion_log_integrity_conflict', 'shipped', 'failed', duplicateMessage, null, 'first-key', 1, '2026-09-02T00:00:00.000Z');
    insert.run(7, 'completion_log_integrity_conflict', 'shipped', 'failed', duplicateMessage, null, 'oldest-key', 2, '2026-09-01T00:00:00.000Z');
    const oldest = db.prepare('SELECT * FROM prompt_verdict_history WHERE id = 2').get();
    insert.run(7, 'completion_log_integrity_conflict', 'shipped', 'failed', refusalMessage({ writer: 'other-writer' }), null, 'writer-key', 3, '2026-09-03T00:00:00.000Z');
    insert.run(7, 'completion_log_integrity_conflict', 'shipped', 'failed', refusalMessage({ commit: 'b'.repeat(40), reason: 'publication-names-a-different-commit' }), null, 'commit-b', 4, '2026-09-04T00:00:00.000Z');
    insert.run(7, 'completion_log_integrity_conflict', 'shipped', 'failed', refusalMessage({ commit: 'c'.repeat(40), reason: 'publication-names-a-different-commit' }), null, 'commit-c', 5, '2026-09-05T00:00:00.000Z');
    insert.run(7, 'completion_log_integrity_conflict', null, null, 'legacy non-JSON message', null, 'legacy-key', null, '2026-09-06T00:00:00.000Z');
    insert.run(7, 'terminal_verdict', null, 'shipped', duplicateMessage, null, 'terminal-key', 1, '2026-09-07T00:00:00.000Z');
    insert.run(7, 'completion_log_correction', 'failed', 'partial', duplicateMessage, 'late_completion_log_entry', 'correction-key', 2, '2026-09-08T00:00:00.000Z');
    insert.run(7, 'manual_override_correction', 'partial', 'shipped', duplicateMessage, 'manual_override', 'manual-key', 3, '2026-09-09T00:00:00.000Z');
    insert.run(7, 'verdict_authority_promotion', 'shipped', 'shipped', duplicateMessage, null, 'promotion-key', 4, '2026-09-10T00:00:00.000Z');
    insert.run(7, 'evidence_timeout', null, 'evidence_incomplete', duplicateMessage, null, 'timeout-key', 5, '2026-09-11T00:00:00.000Z');

    const protectedBefore = db.prepare(
      'SELECT id, event_type, old_verdict, new_verdict, message, correction_reason, transition_key, write_seq, created_at '
        + 'FROM prompt_verdict_history WHERE id IN (2, 3, 4, 5, 6, 7, 8, 9, 10, 11) ORDER BY id',
    ).all();
    const first = ({ verdictHistory: pruneDuplicateCompletionLogIntegrityConflicts(db) });
    const afterFirst = db.prepare('SELECT * FROM prompt_verdict_history ORDER BY id').all();
    const protectedAfter = db.prepare(
      'SELECT id, event_type, old_verdict, new_verdict, message, correction_reason, transition_key, write_seq, created_at '
        + 'FROM prompt_verdict_history WHERE id IN (2, 3, 4, 5, 6, 7, 8, 9, 10, 11) ORDER BY id',
    ).all();
    const second = ({ verdictHistory: pruneDuplicateCompletionLogIntegrityConflicts(db) });

    assert.equal(first.verdictHistory.deleted, 1);
    assert.equal(first.verdictHistory.applied, true);
    assert.deepEqual(afterFirst.map(row => row.id), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    assert.deepEqual(afterFirst[0], oldest);
    assert.deepEqual(protectedAfter, protectedBefore);
    assert.equal(second.verdictHistory.deleted, 0);
    assert.equal(second.verdictHistory.applied, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_data_migrations').get().n, 1);
  } finally {
    db.close();
  }
});
