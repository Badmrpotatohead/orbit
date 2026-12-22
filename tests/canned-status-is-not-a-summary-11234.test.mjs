// Status text is not a summary (2026-08-30).
//
// "Session ended unexpectedly - needs re-run" is a canned STATUS string. It was
// being stored as the summary on terminal completion records, and it then
// outlived the outcome it described: sivants-api q11234 (#230) exited before its
// commit was attributed, the record was written with that text, the commit was
// verified ninety seconds later, the prompts row was corrected to
// verdict=shipped with a real report_summary -- and the card still read
// "Session ended unexpectedly - needs re-run" over committed, shipped work.
//
// server.js already refuses to treat these strings as summaries when it builds
// completion-log notes (the BLC #931 / Orbit #4773 fix). The same rule belongs
// at the point of WRITE, so the lie is never stored for anything downstream to
// read. Dropping it costs nothing: the string carries no information the status
// field does not already hold.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {
  ensureCompletionEvidenceSchema,
  isCannedStatusSummary,
  recordCompletionEvidence,
} from '../src/completion-evidence.js';

test('canned status strings are recognised, real summaries are not', () => {
  for (const canned of [
    'Session ended unexpectedly - needs re-run',
    'session ended unexpectedly — needs rerun',
    'Recovered stalled running row',
    '  needs re-run  ',
  ]) assert.equal(isCannedStatusSummary(canned), true, canned);
  for (const real of [
    'Added optional call_type persistence and rejected subscription-estimate types. Added tests; all 187 tests pass.',
    'Hardened meal estimation against malformed AI responses.',
    '',
    null,
  ]) assert.equal(isCannedStatusSummary(real), false, String(real));
});

test('a terminal record never stores canned status text as its summary', () => {
  const db = new Database(':memory:');
  try {
    ensureCompletionEvidenceSchema(db);
    db.exec('CREATE TABLE IF NOT EXISTS prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, prompt_number TEXT)');
    db.prepare("INSERT INTO prompts (id, project, status, prompt_number) VALUES (11234, 'sivants-api', 'completed', '230')").run();
    recordCompletionEvidence(db, {
      queueRowId: 11234,
      project: 'sivants-api',
      promptNumber: '230',
      launchAttemptId: 'attempt-1',
      status: 'partial',
      commitHash: 'none',
      summary: 'Session ended unexpectedly - needs re-run',
      finalState: 'WORK_NOT_COMMITTED',
      source: 'canonical-finalization',
    });
    const record = db.prepare('SELECT * FROM prompt_terminal_records WHERE queue_row_id = 11234').get();
    assert.equal(record.summary, null, 'status text must not be stored as a summary');
    assert.equal(record.status, 'partial', 'the STATUS itself is untouched — only the text is dropped');
    const evidence = db.prepare('SELECT * FROM prompt_completion_evidence WHERE queue_row_id = 11234').get();
    assert.equal(evidence.summary, null);
  } finally { db.close(); }
});

test('a real summary is stored verbatim', () => {
  const db = new Database(':memory:');
  try {
    ensureCompletionEvidenceSchema(db);
    db.exec('CREATE TABLE IF NOT EXISTS prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, prompt_number TEXT)');
    db.prepare("INSERT INTO prompts (id, project, status, prompt_number) VALUES (11235, 'sivants-api', 'completed', '231')").run();
    const summary = 'Added optional call_type persistence and rejected subscription-estimate types.';
    recordCompletionEvidence(db, {
      queueRowId: 11235,
      project: 'sivants-api',
      promptNumber: '231',
      launchAttemptId: 'attempt-1',
      status: 'completed',
      commitHash: 'be6b5f0abcdef1234567890abcdef1234567890a',
      summary,
      finalState: 'SHIPPED',
      source: 'canonical-finalization',
    });
    assert.equal(db.prepare('SELECT summary FROM prompt_terminal_records WHERE queue_row_id = 11235').get().summary, summary);
  } finally { db.close(); }
});
