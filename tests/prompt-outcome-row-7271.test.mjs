import assert from 'node:assert/strict';
import test from 'node:test';

import { resolvePromptOutcomeRow } from '../src/prompt-outcome-row.js';

test('#7271 resolves a prompt outcome through every recorded replacement', () => {
  const original = { id: 299, status: 'failed', replaced_by_queue_id: 2991 };
  const retry = { id: 2991, status: 'superseded', replaced_by_queue_id: 2992 };
  const shipped = { id: 2992, status: 'completed', commit_verified_hash: 'f534443b6' };
  const result = resolvePromptOutcomeRow({ rows: [original, retry, shipped] });

  assert.equal(result.row, shipped);
  assert.equal(result.successorQueueRowId, null);
  assert.deepEqual(result.lineage, [original, retry, shipped]);
});

test('#7271 never substitutes a superseded predecessor when its successor is absent', () => {
  const original = { id: 299, status: 'failed', replaced_by_queue_id: 2991 };
  const result = resolvePromptOutcomeRow({ row: original });

  assert.equal(result.row, original);
  assert.equal(result.successorQueueRowId, 2991);
});

test('long retry lineages resolve without rescanning every row at every hop', () => {
  const rows = [];
  const padding = 'retry-evidence'.repeat(320);
  for (let index = 0; index < 120; index += 1) {
    const id = 10_000 + index;
    rows.push({
      id,
      project: 'people',
      status: index === 119 ? 'failed' : 'superseded',
      replaced_by_queue_id: index === 119 ? null : id + 1,
      metadata: JSON.stringify({
        ...(index === 0 ? {} : { fallback_from: id - 1 }),
        evidence: padding,
      }),
    });
  }
  const rowsById = new Map(rows.map(row => [row.id, row]));
  const started = performance.now();
  for (const row of rows) {
    const result = resolvePromptOutcomeRow({ row, rows: rowsById });
    assert.equal(result.row, rows.at(-1));
  }
  assert.ok(performance.now() - started < 1_500, 'retry-lineage projection must remain bounded');
});
