import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Database from 'better-sqlite3';

import { readStoredRunIntegrationRows } from '../src/run-truth.js';
import {
  assertRunIntegrationReadAuthority,
  inventoryRunIntegrationReadsFromSources,
} from './helpers/run-integration-query-inventory.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('Program C Phase 02: legacy outcomes read as log semantics through the facade', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (id INTEGER PRIMARY KEY, status TEXT);
    CREATE TABLE run_integration_transactions (
      id INTEGER PRIMARY KEY, queue_row_id INTEGER, project TEXT, canonical_ref TEXT,
      run_branch TEXT, run_commit_hash TEXT, observed_canonical_tip TEXT,
      integrated_commit_hash TEXT, state TEXT, updated_at TEXT
    );
    INSERT INTO prompts VALUES (1, 'complete'), (2, 'partial');
    INSERT INTO run_integration_transactions VALUES
      (11, 1, 'orbit', 'refs/heads/master', 'run/q1', '${'a'.repeat(40)}', '${'b'.repeat(40)}', '${'a'.repeat(40)}', 'complete', '2026-08-14T12:00:00.000Z'),
      (12, 2, 'orbit', 'refs/heads/master', 'run/q2', '${'c'.repeat(40)}', '${'b'.repeat(40)}', NULL, 'failed', '2026-08-14T12:00:00.000Z');
  `);
  const capture = transactionFor => JSON.stringify([1, 2].map(queueRowId => ({
    status: db.prepare('SELECT status FROM prompts WHERE id = ?').get(queueRowId).status,
    transaction: transactionFor(queueRowId),
  })));
  const before = capture(queueRowId => db.prepare(
    'SELECT * FROM run_integration_transactions WHERE queue_row_id = ?',
  ).get(queueRowId));
  const after = [1, 2].map(queueRowId => readStoredRunIntegrationRows(
    db, 'by-queue-row', { queueRowId },
  )[0]);
  assert.equal(JSON.parse(before)[0].transaction.state, 'complete', 'the raw compatibility row stays readable');
  assert.deepEqual(after.map(transaction => transaction.state), [null, null]);
  assert.deepEqual(after.map(transaction => transaction.logged_state), ['complete', 'failed']);
  assert.ok(after.every(transaction => transaction.state_authority === 'log'));
  db.close();
});

test('Prompt #6357: direct transaction reads have one structural authority', () => {
  const reads = assertRunIntegrationReadAuthority(projectRoot);
  assert.ok(reads.length > 1);
  assert.ok(reads.every(entry => entry.file === 'src/run-truth.js'));
});

test('Prompt #6357: guard resolves constructed SQL instead of matching source literals', () => {
  const reads = inventoryRunIntegrationReadsFromSources({
    'src/unrelated.js': `
      const table = 'run_' + 'integration_transactions';
      const words = ['SELECT', '*', 'FROM', table];
      db.prepare(words.join(' ')).all();
    `,
    'src/mention.js': `const harmless = 'SELECT * FROM run_integration_transactions';`,
  });
  assert.deepEqual(reads.map(entry => entry.file), ['src/unrelated.js']);
});
