import test from 'node:test';
import assert from 'node:assert/strict';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { STALL_DETECTOR_CONDITIONS, createAutonomyStallDetector } from '../src/autonomy-stall-detector.js';

const NOW = Date.parse('2026-08-14T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

function condition(id) {
  const found = STALL_DETECTOR_CONDITIONS.find(entry => entry.id === id);
  assert.ok(found, `${id} condition is registered`);
  return found;
}

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, prompt_number TEXT,
    commit_verified_hash TEXT, state_entered_at TEXT, finalizing_started_at TEXT,
    updated_at TEXT, started_at TEXT, created_at TEXT, error TEXT, stderr TEXT,
    terminal_reason TEXT, verdict_evidence TEXT
  );
  CREATE TABLE run_integration_transactions (
    id INTEGER PRIMARY KEY, queue_row_id INTEGER, project TEXT, state TEXT,
    worker_pid INTEGER, worker_process_started_at TEXT, created_at TEXT,
    updated_at TEXT, completed_at TEXT
  )`);
  return db;
}

function insertRow(db, { id, status, ageDays, hash = null }) {
  const at = new Date(NOW - ageDays * DAY).toISOString();
  db.prepare(`INSERT INTO prompts (id, project, status, prompt_number, commit_verified_hash,
    state_entered_at, updated_at, created_at) VALUES (?, 'orbit', ?, ?, ?, ?, ?, ?)`)
    .run(id, status, String(id), hash, at, at, at);
}

function reachableDetector(db, events, proofCalls) {
  return createAutonomyStallDetector({
    db,
    projects: { orbit: { path: '/fixture/orbit', canonicalBranch: 'main' } },
    conditions: [condition('reachable-partial-on-default-branch')],
    thresholds: { reachablePartialMs: 0 },
    inspectReachableCommit: async ({ row }) => {
      proofCalls.push(Number(row.id));
      return { ok: true, commit: row.commit_verified_hash, canonicalTip: 'f'.repeat(40), attribution: ['fixture'] };
    },
    emit: event => events.push(event),
    now: () => NOW,
  });
}

test('#6336 terminal prompt inspection window keeps live rows and suppresses aged incidents without clear events', async () => {
  const db = fixture();
  const events = [];
  const proofCalls = [];
  try {
    insertRow(db, { id: 1, status: 'partial', ageDays: 8, hash: '1'.repeat(40) });
    const oldDetector = reachableDetector(db, events, proofCalls);
    const oldResult = await oldDetector.cycle();
    assert.deepEqual(oldResult.alarms, [], 'an eight-day terminal partial is outside the inspection window');
    assert.deepEqual(proofCalls, [], 'the age cutoff runs before reachable-commit Git work');

    insertRow(db, { id: 2, status: 'partial', ageDays: 6, hash: '2'.repeat(40) });
    const freshDetector = reachableDetector(db, events, proofCalls);
    const freshResult = await freshDetector.cycle();
    assert.equal(freshResult.alarms.length, 1, 'a six-day terminal partial remains eligible');
    assert.deepEqual(proofCalls, [2]);

    insertRow(db, { id: 3, status: 'running', ageDays: 30 });
    db.prepare(`INSERT INTO run_integration_transactions
      (id, queue_row_id, project, state, created_at, updated_at)
      VALUES (3, 3, 'orbit', 'planned', ?, ?)`)
      .run(new Date(NOW - 30 * DAY).toISOString(), new Date(NOW - 30 * DAY).toISOString());
    const runningEvents = [];
    const runningDetector = createAutonomyStallDetector({
      db,
      projects: { orbit: { path: '/fixture/orbit' } },
      conditions: [condition('blocked-integration-transaction')],
      thresholds: { blockedIntegrationMs: 0 },
      emit: event => runningEvents.push(event),
      now: () => NOW,
    });
    const runningResult = await runningDetector.cycle();
    assert.equal(runningResult.alarms.length, 1, 'a thirty-day running row remains eligible');
    assert.equal(runningResult.alarms[0].metadata.queueRowId, 3);

    db.prepare(`INSERT INTO autonomy_stall_incidents (
      condition_id, instance_key, project, entity, diagnosis, clear_diagnosis,
      metadata_json, first_seen_at, last_seen_at, alarmed_at
    ) VALUES ('reachable-partial-on-default-branch', 'q1:old', 'orbit', 'q1', 'old alarm', 'Cleared: old alarm', ?, ?, ?, ?)`)
      .run(JSON.stringify({ queueRowId: 1 }), new Date(NOW).toISOString(), new Date(NOW).toISOString(), new Date(NOW).toISOString());
    const suppressionEvents = [];
    const suppressionDetector = reachableDetector(db, suppressionEvents, []);
    const suppressionResult = await suppressionDetector.cycle();
    const incident = db.prepare("SELECT * FROM autonomy_stall_incidents WHERE instance_key = 'q1:old'").get();
    assert.equal(suppressionResult.suppressedAgedOut, 1);
    assert.ok(incident.suppressed_at);
    assert.equal(incident.suppression_reason, 'row-outside-inspection-window');
    assert.equal(incident.cleared_at, null);
    assert.equal(suppressionEvents.some(event => event.phase === 'clear'), false, 'aging out is not reported as resolution');
  } finally {
    db.close();
  }
});
