import assert from 'node:assert/strict';
import test from 'node:test';

import { getDatabase } from '../src/db-driver.js';
import { buildQueueAllPayload } from '../src/queue-all-builder.js';
import { queueAllActiveRowsSql } from '../src/queue-all-row-schema.js';

function makeRows(statuses) {
  const db = getDatabase(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, status TEXT, verdict TEXT,
      content TEXT, created_at TEXT, updated_at TEXT, started_at TEXT,
      error TEXT,
      completed_at TEXT, terminal_reason TEXT
    )
  `);
  const insert = db.prepare(`
    INSERT INTO prompts (id, project, prompt_number, status, verdict, content, created_at, updated_at, started_at, error, completed_at, terminal_reason)
    VALUES (?, 'orbit', ?, ?, ?, ?, '2026-07-22T12:00:00.000Z', '2026-07-22T12:00:00.000Z', '2026-07-22T12:00:00.000Z', ?, NULL, ?)
  `);
  statuses.forEach((status, index) => insert.run(
    index + 1,
    String(index + 1),
    status,
    status === 'totally_made_up_state' || status === 'launch_failed' ? 'failed' : (status === 'evidence_incomplete' ? 'evidence_incomplete' : null),
    `[Orbit] Prompt #${index + 1} — ${status}`,
    status === 'launch_failed' ? 'Agent launch evidence: first turn was not accepted.' : null,
    JSON.stringify({
      headline: `${status} headline`,
      ...(status === 'evidence_incomplete' ? { state: 'EVIDENCE_INCOMPLETE' } : {}),
    }),
  ));
  const rows = db.prepare(queueAllActiveRowsSql('id, project, prompt_number, status, verdict, content, created_at, updated_at, started_at, error, completed_at, terminal_reason')).all();
  db.close();
  return rows;
}

test('#5737 every persisted status, including unknown and launch_failed, reaches the desktop pipeline payload', () => {
  const unknownStatus = 'totally_made_up_state';
  const statuses = ['finalizing', 'evidence_incomplete', 'evidence_conflict', 'launch_failed', unknownStatus];
  const rows = makeRows(statuses);
  assert.deepEqual(new Set(rows.map(row => row.status)), new Set(statuses));

  const payload = JSON.parse(buildQueueAllPayload({
    dbReader: { readSnapshot: () => ({ rows, total: rows.length }) },
    nowMs: Date.parse('2026-07-22T12:00:00.000Z'),
    params: { activeOnly: true, showAll: false, days: 1, tab: null, limit: 200 },
    config: { projects: { orbit: { display_name: 'Orbit' } } },
  }).body);
  assert.deepEqual(
    new Set(payload.items.map(item => item.queueRowId)),
    new Set(rows.map(row => row.id)),
    'every persisted status must retain a desktop pipeline row even when its display state is normalized',
  );

  const evidenceIncomplete = payload.items.find(item => item.status === 'evidence_incomplete');
  assert.equal(evidenceIncomplete?.terminalReason?.headline, 'evidence_incomplete headline');
  assert.ok(payload.items.some(item => item.queueRowId === rows.find(row => row.status === unknownStatus).id));
  const launchFailed = payload.items.find(item => item.queueRowId === rows.find(row => row.status === 'launch_failed').id);
  assert.equal(launchFailed?.error, 'Agent launch evidence: first turn was not accepted.');
  assert.ok(payload.items.some(item => item.status === 'finalizing'));
});
