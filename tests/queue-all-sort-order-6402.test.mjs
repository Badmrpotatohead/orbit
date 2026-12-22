import assert from 'node:assert/strict';
import test from 'node:test';
import { STATUS_ORDER, buildQueueAllPayload, normalizeSortKeys } from '../src/queue-all-builder.js';

const NOW = Date.parse('2026-08-15T12:00:00.000Z');

function item(project, promptNumber, status, time, queueRowId) {
  return { project, promptNumber, status, time, queueRowId };
}

function sort(items) {
  const result = structuredClone(items);
  normalizeSortKeys(result, NOW);
  return result;
}

function buildItems(rows) {
  const dbReader = { readSnapshot: () => ({ rows: structuredClone(rows), total: rows.length }) };
  return JSON.parse(buildQueueAllPayload({
    dbReader,
    nowMs: NOW,
    params: { activeOnly: false, showAll: true, days: 0, tab: null, limit: 100 },
    config: { projects: { orbit: { display_name: 'Orbit' } } },
  }).body).items;
}

function compare(left, right) {
  return sort([left, right])[0].queueRowId === left.queueRowId ? -1 : 1;
}

const fixture = [
  item('orbit', 6, 'completed', '2026-08-15T11:55:00.000Z', 6),
  item('orbit', 5, 'completed', '2026-08-15T11:56:00.000Z', 5),
  item('orbit', 4, 'completed', '2026-08-15T11:40:00.000Z', 4),
  item('blc', 2, 'completed', '2026-08-15T11:45:00.000Z', 12),
  item('blc', 1, 'completed', '2026-08-15T11:46:00.000Z', 11),
  item('hereforit', 2, 'completed', '2026-08-15T11:42:00.000Z', 22),
  item('hereforit', 1, 'completed', '2026-08-15T11:43:00.000Z', 21),
  item('orbit', 3, 'completed', '2026-08-15T11:30:00.000Z', 3),
  item('orbit', 2, 'completed', '2026-08-15T11:31:00.000Z', 2),
  item('orbit', 1, 'completed', '2026-08-15T11:32:00.000Z', 1),
  item('worldgen', '49a', 'evidence_incomplete', '2026-08-15T11:59:00.000Z', 49),
  item('worldgen', 48, 'launching', '2026-08-15T11:58:00.000Z', 48),
];

test('#6402 queue/all ordering is a transitive, idempotent total order', () => {
  const all = sort(fixture);
  for (const a of fixture) for (const b of fixture) for (const c of fixture) {
    assert.notEqual(compare(a, b) < 0 && compare(b, c) < 0 && compare(a, c) > 0, true);
  }
  assert.deepEqual(sort(all), all);
});

test('#6402 preserves per-project prompt sequence while interleaving projects by time', () => {
  // CONTRACT CHANGE (2026-08-21, stranded-batch session): the operator's History
  // is reverse-chronological FIRST. The old running-min-per-project-chain
  // sequencing let a project's stale healed projection drag fresh completions
  // out of order and pop 15h-old rows into the middle of Today. Within a
  // timestamp tie, per-project prompt sequence still breaks the tie.
  const completed = sort(fixture).filter(entry => entry.status === 'completed');
  assert.deepEqual(completed.map(entry => `${entry.project}#${entry.promptNumber}`), [
    'orbit#5', 'orbit#6', 'blc#1', 'blc#2', 'hereforit#1',
    'hereforit#2', 'orbit#4', 'orbit#1', 'orbit#2', 'orbit#3',
  ]);
});

test('a stale healed projection never drags fresh completions out of order (2026-08-21)', () => {
  // The measured defect: within one project's number-desc chain, an old entry
  // (HereForIt #1456, finished ~15h ago, projection later re-stamped by an
  // integrity heal) dragged every LATER-chain item's running-min sequence down
  // to its own ancient timestamp — so a completion from minutes ago rendered
  // underneath a 15h-old row. Timestamp-first means the freshest completion
  // leads regardless of chain position.
  const rows = sort([
    item('p', 3, 'completed', '2026-08-15T11:58:00.000Z', 103),
    item('p', 2, 'completed', '2026-08-15T02:00:00.000Z', 102),
    item('p', 1, 'completed', '2026-08-15T11:57:00.000Z', 101),
  ]);
  assert.deepEqual(rows.map(entry => entry.promptNumber), [3, 1, 2]);
});

test('#6402 uses the existing timestamp fallback and keeps unknown statuses visible', () => {
  const rows = sort([
    item('orbit', 10, 'completed', '2026-08-15T10:00:00.000Z', 10),
    item('orbit', 11, 'cancelled', '2026-08-15T11:59:00.000Z', 11),
    item('orbit', 12, 'invented_status', '2026-08-15T11:58:00.000Z', 12),
    item('orbit', 13, 'finalizing_blocked', '2026-08-15T11:57:00.000Z', 13),
  ]);
  // Timestamp-first inside the equal-rank group: 11:58 before 11:57.
  assert.deepEqual(rows.map(entry => entry.promptNumber), [12, 13, 10, 11]);
  assert.equal((STATUS_ORDER.invented_status ?? 2) < STATUS_ORDER.completed, true);
  assert.equal((STATUS_ORDER.invented_status ?? 2) < STATUS_ORDER.cancelled, true);

  const projected = buildItems([
    {
      id: 13, project: 'orbit', prompt_number: 13, status: 'finalizing_blocked',
      updated_at: '2026-08-15T11:57:00.000Z', completed_at: null,
      terminal_reason: JSON.stringify({ headline: 'Finalization blocked' }),
    },
    {
      id: 11, project: 'orbit', prompt_number: 11, status: 'cancelled',
      completed_at: '2026-08-15T10:00:00.000Z',
    },
  ]);
  assert.equal(projected[0].queueRowId, 13);
  assert.equal(projected[0].time, '2026-08-15T11:57:00.000Z');
});
