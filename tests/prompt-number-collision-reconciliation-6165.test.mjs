import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import DatabaseSync from 'better-sqlite3';
import test from 'node:test';

import {
  assertPromptNumberCollisionLedger,
  collisionRowsForNumber,
  ensurePromptNumberCollisionLedgerSchema,
  PROMPT_NUMBER_COLLISION_LEDGER,
  reconcilePromptCollisionEntry,
  reconcilePromptNumberCollisionRows,
} from '../src/prompt-number-collision-ledger.js';
import { parseCompletionEntriesInWorker } from '../src/parser.js';

const EXPECTED_COLLIDED_NUMBERS = ['595', '6131', '6132', '6133', '6134', '6137'];
const EXPECTED_RESOLVED_NUMBERS = [
  '595', '597', '6131', '6156', '6132', '6155', '6133', '6151', '6134', '6153', '6137', '6157',
];

test('the durable ledger records exactly two source-node meanings per collision', () => {
  assert.equal(assertPromptNumberCollisionLedger(), true);
  assert.deepEqual(
    [...new Set(PROMPT_NUMBER_COLLISION_LEDGER.map(row => row.originalPromptNumber))],
    EXPECTED_COLLIDED_NUMBERS,
  );
  assert.deepEqual(
    PROMPT_NUMBER_COLLISION_LEDGER.map(row => row.resolvedPromptNumber),
    EXPECTED_RESOLVED_NUMBERS,
  );

  for (const number of EXPECTED_COLLIDED_NUMBERS) {
    const rows = collisionRowsForNumber(number);
    assert.deepEqual(new Set(rows.map(row => row.sourceNode)), number === '595'
      ? new Set(['reach-historical', 'reach-q1188'])
      : new Set(['ChrisMac', 'ChrisPC']));
    assert.equal(rows.every(row => row.description && row.sourceCommit), true);
  }
});

test('reconciliation requires source evidence and preserves both sides', () => {
  for (const row of PROMPT_NUMBER_COLLISION_LEDGER.filter(item => !item.commitOnly)) {
    const original = reconcilePromptCollisionEntry({
      promptNumber: row.originalPromptNumber,
      sourceNode: row.sourceNode,
      description: row.description,
      commit: row.sourceCommit,
    });
    assert.equal(original?.number, row.resolvedPromptNumber);
    assert.equal(original?.originalPromptNumber, row.originalPromptNumber);

    const resolved = reconcilePromptCollisionEntry({
      promptNumber: row.resolvedPromptNumber,
      sourceNode: row.sourceNode,
      description: row.description,
      commit: row.sourceCommit,
    });
    assert.equal(resolved?.number, row.resolvedPromptNumber);
  }

  assert.equal(reconcilePromptCollisionEntry({ promptNumber: '6133' }), null);
  assert.equal(reconcilePromptCollisionEntry({
    promptNumber: '6133',
    sourceNode: 'unknown-node',
    description: 'unknown work',
  }), null);
  assert.equal(reconcilePromptCollisionEntry({
    project: 'orbit',
    promptNumber: '595',
    queueRowId: 1188,
  }), null);
});

test('shared completion-log projection resolves historical collided entries by source node', () => {
  const tempDir = mkdtempSync(join(process.cwd(), '.orbit/tmp/prompt-collision-'));
  mkdirSync(tempDir, { recursive: true });
  const legacyPath = join(tempDir, 'COMPLETION_LOG.md');
  const macCommit = '73819640bff8e9f0824607c7491d4eee53c61d25';
  const pcCommit = '369d5162131194c0c1f9ab69ad8386c85685decc';
  const block = (number, description, commit, sourceNode) => [
    `## PROMPT #${number} — ${description}`,
    '**Status:** ✅ Shipped',
    `**Commit:** ${commit}`,
    '**Date:** 2026-08-08',
    `**Source Node:** ${sourceNode}`,
    '',
  ].join('\n');

  try {
    writeFileSync(legacyPath, [
      block('6133', 'Sanitize Gemini review response schema', macCommit, 'ChrisMac'),
      block('6133', 'sync canonical checkout after CAS', pcCommit, 'ChrisPC'),
    ].join('\n'), 'utf8');
    const entries = parseCompletionEntriesInWorker(legacyPath);
    const selected = entries.filter(entry => entry.originalPromptNumber === '6133');

    assert.equal(selected.length, 2);
    assert.deepEqual(
      selected.map(entry => [entry.sourceNode, entry.number]).sort(),
      [['ChrisMac', '6133'], ['ChrisPC', '6151']],
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('queue reconciliation keeps the canonical side and renumbers the other side', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      prompt_number TEXT,
      authoritative_prompt_number TEXT,
      content TEXT,
      metadata TEXT,
      commit_verified_hash TEXT,
      reported_commit_hash TEXT,
      integrated_commit_hash TEXT,
      run_commit_hash TEXT,
      updated_at TEXT
    );
  `);
  const insert = db.prepare(`
    INSERT INTO prompts
      (id, project, prompt_number, authoritative_prompt_number, content, metadata, commit_verified_hash)
    VALUES (?, 'orbit', '6133', '6133', ?, ?, ?)
  `);
  insert.run(1, '## PROMPT #6133 — Sanitize Gemini review response schema',
    JSON.stringify({ sourceNode: 'ChrisMac' }), '73819640bff8e9f0824607c7491d4eee53c61d25');
  insert.run(2, '## PROMPT #6133 — sync canonical checkout after CAS',
    JSON.stringify({ sourceNode: 'ChrisPC' }), '369d5162131194c0c1f9ab69ad8386c85685decc');

  ensurePromptNumberCollisionLedgerSchema(db, { now: '2026-08-09T00:00:00.000Z' });
  const result = reconcilePromptNumberCollisionRows(db, { now: '2026-08-09T00:00:00.000Z' });
  assert.deepEqual(result, { examined: 2, reconciled: 2, ambiguous: 0 });
  assert.deepEqual(
    db.prepare('SELECT id, prompt_number, authoritative_prompt_number FROM prompts ORDER BY id').all().map(row => ({ ...row })),
    [
      { id: 1, prompt_number: '6133', authoritative_prompt_number: '6133' },
      { id: 2, prompt_number: '6151', authoritative_prompt_number: '6151' },
    ],
  );
  assert.deepEqual(
    db.prepare('SELECT source_node, resolved_prompt_number, state FROM prompt_number_collision_ledger WHERE original_prompt_number = ? ORDER BY source_node').all('6133').map(row => ({ ...row })),
    [
      { source_node: 'ChrisMac', resolved_prompt_number: '6133', state: 'reconciled' },
      { source_node: 'ChrisPC', resolved_prompt_number: '6151', state: 'reconciled' },
    ],
  );
  db.close();
});
