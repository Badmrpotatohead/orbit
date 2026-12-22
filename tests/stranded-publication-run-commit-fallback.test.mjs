import test from 'node:test';
import assert from 'node:assert/strict';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  resolveStrandedRowCommit,
  recoverStrandedPublicationRows,
} from '../src/stranded-publication-recovery.js';

const DECLARED = 'a'.repeat(40);
const LEDGER = 'b'.repeat(40);
const LATEST = 'c'.repeat(40);

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      prompt_number TEXT,
      authoritative_prompt_number TEXT,
      project TEXT,
      status TEXT,
      verdict TEXT,
      integrated_commit_hash TEXT,
      integration_push_state TEXT,
      push_confirmed_at TEXT,
      push_result TEXT,
      push_error TEXT,
      run_commit_hash TEXT,
      updated_at TEXT
    );
    CREATE TABLE prompt_run_commits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER,
      commit_hash TEXT,
      commit_sequence INTEGER
    );
  `);
  return db;
}

function addStrandedRow(db, { id, promptNumber, integratedCommitHash = null }) {
  db.prepare(`
    INSERT INTO prompts (id, prompt_number, project, status, integrated_commit_hash, integration_push_state, push_confirmed_at)
    VALUES (?, ?, 'orbit', 'completed', ?, 'integrated-awaiting-push', NULL)
  `).run(id, promptNumber, integratedCommitHash);
}

function addRunCommit(db, queueRowId, hash, sequence) {
  db.prepare('INSERT INTO prompt_run_commits (queue_row_id, commit_hash, commit_sequence) VALUES (?, ?, ?)')
    .run(queueRowId, hash, sequence);
}

test('the declared column wins when it holds a usable hash', () => {
  const db = fixture();
  addStrandedRow(db, { id: 1, promptNumber: '6249', integratedCommitHash: DECLARED });
  addRunCommit(db, 1, LEDGER, 1);
  assert.deepEqual(resolveStrandedRowCommit(db, { id: 1, integrated_commit_hash: DECLARED }), {
    commit: DECLARED,
    source: 'integrated_commit_hash',
  });
});

test('an unpopulated column falls back to the run-commit ledger', () => {
  const db = fixture();
  addStrandedRow(db, { id: 2, promptNumber: '6251' });
  addRunCommit(db, 2, LEDGER, 1);
  assert.deepEqual(resolveStrandedRowCommit(db, { id: 2, integrated_commit_hash: null }), {
    commit: LEDGER,
    source: 'prompt_run_commits',
  });
});

test('the ledger fallback takes the latest commit in the run', () => {
  const db = fixture();
  addStrandedRow(db, { id: 3, promptNumber: '6567' });
  addRunCommit(db, 3, LEDGER, 1);
  addRunCommit(db, 3, LATEST, 2);
  assert.equal(resolveStrandedRowCommit(db, { id: 3, integrated_commit_hash: '' }).commit, LATEST);
});

test('a row with no hash in either place still resolves to none', () => {
  const db = fixture();
  addStrandedRow(db, { id: 4, promptNumber: '9999' });
  assert.deepEqual(resolveStrandedRowCommit(db, { id: 4, integrated_commit_hash: null }), {
    commit: '',
    source: 'none',
  });
});

// The regression this guards: 28 live rows sat permanently in Needs You being
// named "nothing to publish" while their commit was recorded in
// prompt_run_commits the entire time. Before the fallback this row was named;
// it must now heal on the ledger hash.
test('a row with only a ledger commit heals instead of being named unpublishable', async () => {
  const db = fixture();
  addStrandedRow(db, { id: 5, promptNumber: '6294' });
  addRunCommit(db, 5, LEDGER, 1);

  const seen = [];
  const runGit = async (_root, args) => {
    seen.push(args.join(' '));
    return { ok: true, status: 0, stdout: '', stderr: '' };
  };

  const summary = await recoverStrandedPublicationRows({
    db,
    projects: { orbit: { path: 'C:/Sivants Projects/Orbit', gitPublish: { branch: 'master', remote: 'origin' } } },
    runGit,
    dryRun: true,
    fetchUpstream: false,
  });

  assert.equal(summary.scanned, 1);
  assert.equal(summary.healed, 1, 'the ledger commit should let the row settle');
  assert.equal(summary.named, 0);
  assert.ok(seen.some(cmd => cmd.includes(LEDGER)), 'git should have been asked about the ledger commit');
});

test('a row with no commit anywhere is still named, and says so honestly', async () => {
  const db = fixture();
  addStrandedRow(db, { id: 6, promptNumber: '9998' });

  const summary = await recoverStrandedPublicationRows({
    db,
    projects: { orbit: { path: 'C:/Sivants Projects/Orbit', gitPublish: { branch: 'master', remote: 'origin' } } },
    runGit: async () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
    dryRun: true,
    fetchUpstream: false,
  });

  assert.equal(summary.healed, 0);
  assert.equal(summary.named, 1);
  assert.match(summary.rows[0].reason, /run-commit ledger has none either/);
});
