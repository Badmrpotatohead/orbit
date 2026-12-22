import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProjection, toViewEntry, completionEntryMatchesNumber } from '../src/completion-projection.js';

// Row shape produced by getCompletionRegistrationProjectionRows for a standalone
// orbit_register_completion record (queue_row_id null).
function registrationRow(id, label, requested, status, hash, collision = false) {
  const shipped = status === 'completed';
  return {
    completion_registration_id: id, id: null, prompt_number: label, status, verdict_source: 'manual', model: null,
    metadata: JSON.stringify({
      notes: 'n', completion_registration: true,
      completion_registration_status: shipped ? 'shipped' : status,
      completion_registration_source: 'orbit_register_completion',
      requested_prompt_label: requested, has_collision: collision,
    }),
    report_status: shipped ? 'shipped' : status, report_summary: 'sum', content: `[orbit] Prompt #${label} — sum`,
    completed_at: '2026-10-05T00:00:00Z', updated_at: '2026-10-05T00:00:00Z',
    expected_outcome: 'commit', outcome_paths: '[]', error: null,
    terminal_reason: JSON.stringify({ state: shipped ? 'SHIPPED' : 'PARTIAL', headline: 'x', source: 'completion-registration', evidence: null }),
    reported_commit_hash: hash, commit_verified_hash: hash, has_verified_owned_task_commit: 1,
  };
}

test('number lookup matches assigned label and requested label of registrations', () => {
  const rows = [
    registrationRow(1, '8001', '8001', 'partial', '9221f427e6598a3cf11c578a952105506411d319'),
    registrationRow(2, '8002a', '8002', 'completed', '772fffa1988627a3738f9aae36d61222bfa6d55f', true),
    registrationRow(3, '8004', '8004', 'completed', '1999f9bb2c6b97718508139b7fbed45609fbb673'),
  ];
  const entries = buildProjection({ commits: [], promptRows: rows, slug: 'orbit' }).map(toViewEntry);
  const find = (n) => entries.filter(e => completionEntryMatchesNumber(e, n)).map(e => e.number);
  assert.deepEqual(find(8001), ['8001']);
  assert.deepEqual(find('8004'), ['8004']);
  assert.deepEqual(find('#8002'), ['8002a'], 'requested label must find the suffixed collision registration');
  assert.deepEqual(find('8002a'), ['8002a']);
  assert.deepEqual(find('8003'), []);
  assert.equal(completionEntryMatchesNumber({ number: '8002a' }, ''), false);
});

test('registration table rows (no queue row, suffixed collision) are found by requested number end to end', async () => {
  const { default: Database } = await import('better-sqlite3');
  const { ensureCompletionRegistrationSchema, getCompletionRegistrationProjectionRows } = await import('../src/completion-registration.js');
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, completed_at TEXT, updated_at TEXT)');
    ensureCompletionRegistrationSchema(db);
    const ins = db.prepare(`INSERT INTO completion_registrations
      (project, prompt_label, requested_prompt_label, queue_row_id, commit_hash, status, summary, source, identity_key, has_collision)
      VALUES ('orbit', ?, ?, NULL, ?, ?, 'sum', 'orbit_register_completion', ?, ?)`);
    ins.run('8002a', '8002', '772fffa1988627a3738f9aae36d61222bfa6d55f', 'shipped', 'k1', 1);
    ins.run('8001', '8001', '9221f427e6598a3cf11c578a952105506411d319', 'partial', 'k2', 0);
    db.prepare("UPDATE completion_registrations SET resolved_state='SHIPPED' WHERE identity_key='k2'").run();
    const rows = getCompletionRegistrationProjectionRows(db, 'orbit');
    const entries = buildProjection({ commits: [], promptRows: rows, slug: 'orbit' }).map(toViewEntry);
    const partial = entries.find(e => e.number === '8001');
    assert.equal(partial.publicationState, 'SHIPPED');
    assert.equal(partial.finalState, 'PARTIAL');
    assert.equal(partial.reportStatus, 'partial');
    assert.deepEqual(entries.filter(e => completionEntryMatchesNumber(e, '8002')).map(e => e.number), ['8002a']);
    assert.deepEqual(entries.filter(e => completionEntryMatchesNumber(e, 8001)).map(e => e.number), ['8001']);
  } finally { db.close(); }
});
