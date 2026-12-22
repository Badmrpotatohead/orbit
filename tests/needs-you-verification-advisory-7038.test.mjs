import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildNeedsYouInventory,
  evaluateNeedsYouAdmission,
} from '../src/needs-you.js';
import { createQueueAllDbReader, openQueueAllReadOnlyDb } from '../src/queue-all-worker-db.js';

// #7038 — Needs You was 83% one condition. 91 of its 110 queue rows were
// `verification-unreported`, and 76 of those were Shipped with a commit. Every
// one carried evidence.verificationAdvisory === true, whose recorded reason is
// "unanswered verification does not block a git-supported verdict": Orbit had
// already graded them non-blocking and then asked the operator to disposition
// them anyway. These assertions pin the grade as the discriminator on BOTH
// producers, and pin the snapshot scope that carries the grade to the alarm
// path — without it the policy is blind, because an alarmed row is settled and
// therefore never inside the Needs You candidate window.

const ACTIONS = [{ type: 'reverify', queueRowId: 1 }];

test('#7038 an advisory verification omission is System activity, not a decision', () => {
  for (const policyKey of ['incident:verification-unreported', 'queue:verification_unreported']) {
    const advisory = evaluateNeedsYouAdmission({
      policyKey, actions: ACTIONS, verificationAdvisory: true,
      reportIntegrity: { verificationContract: { reviewRequired: true } },
    });
    assert.equal(advisory.admitted, false, `${policyKey} must not be admitted when graded advisory`);
    assert.equal(advisory.classification, 'informational');
  }
});

test('#7127 every verification omission is routed to its Pipeline card', () => {
  const incident = evaluateNeedsYouAdmission({
    policyKey: 'incident:verification-unreported', actions: ACTIONS, verificationAdvisory: false,
  });
  assert.equal(incident.admitted, false);
  assert.equal(incident.surface, 'pipeline');

  const queueRow = evaluateNeedsYouAdmission({
    policyKey: 'queue:verification_unreported', actions: ACTIONS, verificationAdvisory: false,
    reportIntegrity: { verificationContract: { reviewRequired: true } },
  });
  assert.equal(queueRow.admitted, false);
  assert.equal(queueRow.surface, 'pipeline');
});

// reviewRequired was the pre-existing gate and it never discriminated: it is
// true on every git-supported omission, which is why 91 rows got through it.
test('#7038 reviewRequired alone does not keep an advisory row admitted', () => {
  const admission = evaluateNeedsYouAdmission({
    policyKey: 'queue:verification_unreported', actions: ACTIONS, verificationAdvisory: true,
    reportIntegrity: { verificationContract: { reviewRequired: true } },
  });
  assert.equal(admission.admitted, false);
});

test('#7038 the alarm path reads the grade from the snapshot, not from the row window', () => {
  const incidents = [{
    id: 1,
    condition_id: 'verification-unreported',
    instance_key: 'q4242:verification_unreported',
    project: 'orbit',
    entity: 'Prompt #8 in orbit',
    diagnosis: 'Prompt #8 in orbit has remained verification_unreported beyond its threshold.',
    alarmed_at: new Date().toISOString(),
    cleared_at: null,
    suppressed_at: null,
    metadata_json: JSON.stringify({ queueRowId: 4242, status: 'verification_unreported' }),
  }];

  // An alarmed row is settled, so `rows` (the candidate window) does not contain
  // it. This is the production shape that made the first fix inert.
  const blind = buildNeedsYouInventory({ rows: [], incidents });
  assert.equal(blind.needsYou.filter(item => item.queueRowId === 4242).length, 0,
    'without the supplied grade the alarm still belongs to its Pipeline row');
  assert.equal(blind.reference.filter(item => item.queueRowId === 4242)[0]?.admission?.surface, 'pipeline');

  const graded = buildNeedsYouInventory({
    rows: [], incidents, verificationAdvisoryByQueueRowId: { 4242: true },
  });
  assert.equal(graded.needsYou.filter(item => item.queueRowId === 4242).length, 0,
    'the supplied grade must demote the alarm out of Needs You');
  assert.equal(graded.reference.filter(item => item.queueRowId === 4242).length, 1,
    'the demoted alarm must remain visible in System activity');
});

test('#7038 a Map is accepted for the supplied grade as well as a plain object', () => {
  const incidents = [{
    id: 1,
    condition_id: 'verification-unreported',
    instance_key: 'q4242:verification_unreported',
    project: 'orbit',
    entity: 'Prompt #8 in orbit',
    diagnosis: 'unreported',
    alarmed_at: new Date().toISOString(),
    metadata_json: JSON.stringify({ queueRowId: 4242 }),
  }];
  const inventory = buildNeedsYouInventory({
    rows: [], incidents, verificationAdvisoryByQueueRowId: new Map([[4242, true]]),
  });
  assert.equal(inventory.needsYou.filter(item => item.queueRowId === 4242).length, 0);
});

test('#7038 the snapshot supplies the grade for rows outside the candidate window', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'ny-7038-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'queue.db');

  // Seed through the same driver the reader uses. node:sqlite does not exist in
  // the Electron runtime and better-sqlite3's binary does not load in plain
  // node, so binding the fixture to either one directly fails half the time.
  const { getDatabase } = await import('../src/db-driver.js');
  const seed = getDatabase(dbPath);
  seed.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT,
    authoritative_prompt_number TEXT, status TEXT, metadata TEXT, error TEXT, terminal_reason TEXT,
    needs_input_question TEXT, next_recheck_at TEXT, integrated_commit_hash TEXT,
    integration_push_state TEXT, push_confirmed_at TEXT, push_error TEXT, push_result TEXT,
    commit_verified_hash TEXT, reported_commit_hash TEXT, verdict_source TEXT, report_summary TEXT,
    report_seen_at TEXT, report_status TEXT, completed_at TEXT, started_at TEXT, created_at TEXT,
    updated_at TEXT, depends_on TEXT, run_commit_hash TEXT, content TEXT)`);
  seed.exec(`CREATE TABLE autonomy_stall_incidents (id INTEGER PRIMARY KEY, condition_id TEXT,
    instance_key TEXT, project TEXT, entity TEXT, diagnosis TEXT, metadata_json TEXT,
    alarmed_at TEXT, cleared_at TEXT, suppressed_at TEXT, suppressed_by TEXT, suppression_reason TEXT)`);
  // 'completed' is deliberately not a Needs You candidate status: the row is
  // settled and stays out of the window the builder receives.
  seed.exec(`INSERT INTO prompts (id, project, status, terminal_reason, report_status)
    VALUES (4242, 'orbit', 'completed',
      '{"evidence":{"verificationState":"verification_unreported","verificationAdvisory":true}}', 'Shipped')`);
  seed.exec(`INSERT INTO autonomy_stall_incidents (id, condition_id, instance_key, project, entity,
    diagnosis, metadata_json, alarmed_at)
    VALUES (1, 'verification-unreported', 'q4242:verification_unreported', 'orbit', 'Prompt #8 in orbit',
      'unreported', '{"queueRowId":4242}', '2026-09-01T00:00:00.000Z')`);
  seed.close();

  const db = openQueueAllReadOnlyDb(dbPath);
  let snapshot;
  try {
    snapshot = createQueueAllDbReader(db).readNeedsYouSnapshot({
      candidateStatuses: ['pending_approval', 'partial', 'waiting'],
    });
  } finally {
    // Close before the directory cleanup registered above runs, or Windows
    // fails the unlink with EBUSY while the handle is still open.
    db.close();
  }

  assert.equal(snapshot.rows.length, 0, 'the settled row must stay out of the candidate window');
  assert.deepEqual(snapshot.verificationAdvisoryByQueueRowId, { 4242: true },
    'the snapshot must carry the grade for the row the incident names');

  const inventory = buildNeedsYouInventory({
    rows: snapshot.rows,
    incidents: snapshot.incidents,
    verificationAdvisoryByQueueRowId: snapshot.verificationAdvisoryByQueueRowId,
  });
  assert.equal(inventory.needsYou.length, 0);
  assert.equal(inventory.reference.length, 1);
});
