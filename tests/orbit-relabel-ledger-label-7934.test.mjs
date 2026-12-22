// #7934 — an Orbit-made prompt-number relabel records its label in the ledger.
//
// Measured 2026-10-01 (ChrisPC): retry successor q12592 was relabelled #7926d
// by relabelPromptInTransaction, but nothing recorded #7926d in
// prompt_number_assignments. The base allocation (#7926) points at the
// original row q12577, so the push gate's suffix fallback (a base assignment
// whose own row carries the label) found nothing and refused the run's commit:
// "Prompt #7926d has no ledger allocation." Orbit's publisher cannot run
// git:claim, so the run settled Partial until an operator claimed #7926d by
// hand. The relabel writer now records the label, bound to the relabelled row,
// in the same transaction.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

const testDir = join(tmpdir(), `orbit-relabel-ledger-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
writeFileSync(join(testDir, 'config.json'), JSON.stringify({ projectsRoot: testDir }));
process.env.ORBIT_CONFIG_DIR = testDir;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';

const queue = await import('../src/queue.js');
const {
  approveQueueRow,
  ensureDispatchApprovalSchema,
  relabelPromptInTransaction,
} = await import('../src/dispatch-approval-authority.js');
const { createRetrySuccessorWithDb, ensureRetrySuccessorSchema } = await import('../src/retry-successor.js');
const {
  ORBIT_RELABEL_PROMPT_NUMBER_NODE_ID,
  ensurePromptNumberAssignmentSchema,
  exportPromptNumberAssignmentLedgerWithDb,
} = await import('../src/prompt-number-block-leases.js');
const { runPromptNumberPrePushGate } = await import('../scripts/prompt-number-pre-push-gate.mjs');
const { runPromptNumberClaim } = await import('../scripts/prompt-number-claim.mjs');
await queue.initQueue();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const PRIMARY = 'chrispc';

function retryLedger() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-relabel-ledger-retry-'));
  const path = join(dir, 'queue.db');
  const db = new Database(path);
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL, content TEXT NOT NULL, metadata TEXT, status TEXT NOT NULL,
      retries INTEGER NOT NULL DEFAULT 0, model TEXT, prompt_number TEXT, authoritative_prompt_number TEXT,
      depends_on TEXT, expected_outcome TEXT NOT NULL DEFAULT 'commit', outcome_paths TEXT NOT NULL DEFAULT '[]',
      coordinator_id INTEGER, coordinator_answer INTEGER, root_queue_row_id INTEGER, parent_queue_row_id INTEGER,
      retry_of_queue_id INTEGER, replaced_by_queue_id INTEGER, fresh_baseline_redispatch INTEGER NOT NULL DEFAULT 0,
      launch_failure_count INTEGER NOT NULL DEFAULT 0, hard_provisioning_failure_streak INTEGER NOT NULL DEFAULT 0,
      settled_timeout_at_cap_streak INTEGER NOT NULL DEFAULT 0, lifecycle_reap_count INTEGER NOT NULL DEFAULT 0,
      launch_attempt_id TEXT, launch_state TEXT, launch_stage TEXT, launch_stage_reason TEXT,
      next_recheck_at TEXT, error TEXT, stderr TEXT, terminal_reason TEXT, verdict TEXT,
      review_ack INTEGER DEFAULT 0, review_skipped INTEGER DEFAULT 0, review_status TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  ensureDispatchApprovalSchema(db);
  ensureRetrySuccessorSchema(db);
  ensurePromptNumberAssignmentSchema(db);
  db.exec(`CREATE UNIQUE INDEX idx_prompts_project_number ON prompts(project, prompt_number)
    WHERE prompt_number IS NOT NULL AND status NOT IN ('cancelled', 'superseded', 'failed', 'cleared_error');`);
  return { db, dir, path };
}

// The q12577 -> q12592 shape: the primary allocated #7926 to the ORIGINAL row,
// and the lineage already holds #7926 .. #7926c.
function seed7926Lineage(db) {
  const insert = db.prepare(`INSERT INTO prompts (project, content, metadata, status, prompt_number, authoritative_prompt_number)
    VALUES ('orbit', ?, '{}', ?, ?, ?)`);
  const originalId = Number(insert.run('[Orbit] Prompt #7926 — first', 'superseded', '7926', '7926').lastInsertRowid);
  db.prepare(`INSERT INTO prompt_number_assignments
    (assignment_id, project, assigned_number, canonical_number, authority_node_id, source_node_id,
     request_key, state, queue_row_id, created_at)
    VALUES (?, 'orbit', 7926, 7926, ?, ?, ?, 'assigned', ?, ?)`)
    .run(randomUUID(), PRIMARY, PRIMARY, `queue:${randomUUID()}`, originalId, new Date().toISOString());
  insert.run('[Orbit] Prompt #7926a — second', 'superseded', '7926a', '7926a');
  insert.run('[Orbit] Prompt #7926b — third', 'superseded', '7926b', '7926b');
  const predecessorId = Number(insert.run(
    '[Orbit] Prompt #7926c — Fourth attempt\ncomplexity: medium\n\nBody.', 'pending_approval', '7926c', '7926c',
  ).lastInsertRowid);
  const approval = approveQueueRow(db, { rowId: predecessorId, actor: 'operator', surface: 'dashboard', nodeIdentity: 'ChrisPC' });
  assert.equal(approval.ok, true, approval.error);
  db.prepare(`UPDATE prompts SET status = 'launch_failed', launch_state = 'terminal',
    error = 'push refused' WHERE id = ?`).run(predecessorId);
  return { originalId, predecessorId };
}

function labelRows(db, label) {
  return db.prepare('SELECT * FROM prompt_number_assignments WHERE number_label = ?').all(label);
}

function onRunBranch(db, rowId, runBranch) {
  const row = db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(rowId);
  const metadata = { ...JSON.parse(row.metadata || '{}'), canonicalRunIdentity: { runBranch } };
  db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), rowId);
}

// The executable pre-push gate against the ledger file, exactly as the hook runs it.
async function gate(dbPath, label, branch) {
  const output = [];
  const status = await runPromptNumberPrePushGate({
    refs: ['fixture ref'],
    collectPushedCommits: () => [{ hash: 'a'.repeat(40), subject: `[Orbit] Prompt #${label} — the run's own commit` }],
    dbPath,
    gitExec: () => branch,
    findPatchEquivalentPairs: async () => new Set(),
    writeError: line => output.push(line),
  });
  return { status, output: output.join('\n') };
}

test('a retry successor relabel records its label bound to the successor, and the push gate accepts it', async () => {
  const { db, dir, path } = retryLedger();
  try {
    const { predecessorId } = seed7926Lineage(db);
    const result = createRetrySuccessorWithDb(db, predecessorId, {
      reason: 'operator-retry', project: 'orbit', projectPolicy: { enabled: false }, nodeIdentity: 'ChrisPC',
      takenPromptLabels: () => ['7926', '7926a', '7926b', '7926c'],
    });
    assert.equal(result.ok, true, result.code);
    assert.equal(result.successor.prompt_number, '7926d');

    const [label, ...extra] = labelRows(db, '7926d');
    assert.equal(extra.length, 0);
    assert.equal(label.queue_row_id, result.newId, 'bound to the relabelled row, not the original');
    assert.equal(label.canonical_number, 7926);
    assert.equal(label.assigned_number, 7926);
    assert.equal(label.state, 'assigned');
    assert.equal(label.authority_node_id, ORBIT_RELABEL_PROMPT_NUMBER_NODE_ID);
    assert.equal(label.source_node_id, ORBIT_RELABEL_PROMPT_NUMBER_NODE_ID);
    assert.notEqual(label.source_node_id, 'out-of-band', 'distinguishable from an operator claim');
    assert.match(label.request_key, /^orbit-relabel:orbit:q\d+:7926d$/);

    onRunBranch(db, result.newId, `run/q${result.newId}`);
    db.close();
    const accepted = await gate(path, '7926d', `run/q${result.newId}`);
    assert.equal(accepted.status, 0, accepted.output);

    // The label is bound to a live row: another branch still cannot use it.
    const foreign = await gate(path, '7926d', 'run/q99999');
    assert.equal(foreign.status, 1);
    assert.match(foreign.output, /Prompt #7926d is allocated to q\d+ \(pending\), not this work/);

    // Without the label row this is exactly the 2026-10-01 refusal.
    const reopened = new Database(path);
    reopened.prepare("DELETE FROM prompt_number_assignments WHERE number_label = '7926d'").run();
    reopened.close();
    const refused = await gate(path, '7926d', `run/q${result.newId}`);
    assert.equal(refused.status, 1);
    assert.match(refused.output, /Prompt #7926d has no ledger allocation/);
  } finally {
    try { db.close(); } catch { /* closed above */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a dispatch suffix relabel records its label bound to the claimed row, and the push gate accepts it', async () => {
  const db = queue.getDb();
  const project = `relabel-ledger-${randomUUID()}`;
  const id = queue.enqueue(project, '[Orbit] Prompt #8120 — Dispatch suffix\ncomplexity: medium\n\n## Task\nDo it.', null, 'pending_approval');
  db.prepare("UPDATE prompts SET prompt_number = '8120', authoritative_prompt_number = '8120' WHERE id = ?").run(id);
  assert.equal(approveQueueRow(db, { rowId: id, actor: 'operator', surface: 'dashboard', nodeIdentity: 'ChrisPC' }).ok, true);

  let suffixResult = null;
  const claim = queue.claimPromptForRunnerWithDb(db, id, {
    source: 'relabel-ledger-test',
    afterClaim: (row, d) => {
      suffixResult = queue.suffixClaimedPromptInTransaction(d, row, {
        suffixLabel: '8120a', evidence: 'completion_log', reason: 'dispatch-completion_log',
      });
      return suffixResult;
    },
  });
  assert.equal(claim.ok, true, claim.reason);
  const label = db.prepare('SELECT * FROM prompt_number_assignments WHERE project = ? AND number_label = ?').get(project, '8120a');
  assert.ok(label, 'the dispatch suffix is recorded in the ledger');
  assert.equal(label.queue_row_id, id);
  assert.equal(label.authority_node_id, ORBIT_RELABEL_PROMPT_NUMBER_NODE_ID);
  assert.equal(suffixResult.ledgerAssignmentId, label.assignment_id, 'the dispatch log line can name the ledger row');

  onRunBranch(db, id, `run/q${id}`);
  db.pragma('wal_checkpoint(TRUNCATE)');
  const accepted = await gate(join(testDir, 'queue.db'), '8120a', `run/q${id}`);
  assert.equal(accepted.status, 0, accepted.output);
});

test('a relabel that fails mid-transaction leaves no ledger row and no relabel', () => {
  const { db, dir } = retryLedger();
  try {
    const { predecessorId } = seed7926Lineage(db);
    const before = db.prepare('SELECT * FROM prompts WHERE id = ?').get(predecessorId);
    assert.throws(() => db.transaction(() => {
      relabelPromptInTransaction(db, before, { newLabel: '7926e', reason: 'retry-successor' });
      assert.equal(labelRows(db, '7926e').length, 1, 'written inside the transaction');
      throw new Error('a later write in the same transaction failed');
    }).immediate(), /later write/);
    assert.equal(labelRows(db, '7926e').length, 0, 'the ledger row rolls back with the relabel');
    assert.equal(db.prepare('SELECT prompt_number FROM prompts WHERE id = ?').get(predecessorId).prompt_number, '7926c');

    // A compare-and-set failure throws before anything reaches the ledger.
    assert.throws(() => db.transaction(() => relabelPromptInTransaction(db, { ...before, prompt_number: '7926b' }, {
      newLabel: '7926f',
    })).immediate(), /compare-and-set failed/);
    assert.equal(labelRows(db, '7926f').length, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a label already held by other work is skipped by the allocator and refused by the writer', () => {
  const { db, dir, path } = retryLedger();
  try {
    const { predecessorId } = seed7926Lineage(db);
    // An operator claimed #7926d by hand (the 2026-10-01 remedy) before Orbit chose it.
    runPromptNumberClaim({ argv: ['--project', 'orbit', '--number', '7926d', '--db', path], DatabaseImpl: Database, writeOutput: () => {} });
    assert.equal(labelRows(db, '7926d')[0].source_node_id, 'out-of-band');

    const predecessor = db.prepare('SELECT * FROM prompts WHERE id = ?').get(predecessorId);
    assert.throws(() => db.transaction(() => relabelPromptInTransaction(db, predecessor, { newLabel: '7926d' })).immediate(),
      /Prompt #7926d is already allocated/);
    assert.equal(db.prepare('SELECT prompt_number FROM prompts WHERE id = ?').get(predecessorId).prompt_number, '7926c');

    const result = createRetrySuccessorWithDb(db, predecessorId, {
      reason: 'operator-retry', project: 'orbit', projectPolicy: { enabled: false },
      takenPromptLabels: () => ['7926', '7926a', '7926b', '7926c'],
    });
    assert.equal(result.ok, true, result.code);
    assert.equal(result.successor.prompt_number, '7926e', 'the ledger-held label is skipped');
    assert.equal(labelRows(db, '7926e')[0].queue_row_id, result.newId);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recording the same label for the same row twice is a no-op, and the primary never exports it', () => {
  const { db, dir } = retryLedger();
  try {
    const { predecessorId } = seed7926Lineage(db);
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(predecessorId);
    const first = db.transaction(() => relabelPromptInTransaction(db, row, { newLabel: '7926e' })).immediate();
    // A second Orbit relabel back onto a label this row already carries in the ledger.
    db.prepare("UPDATE prompts SET prompt_number = '7926c' WHERE id = ?").run(predecessorId);
    const again = db.transaction(() => relabelPromptInTransaction(db, db.prepare('SELECT * FROM prompts WHERE id = ?').get(predecessorId), {
      newLabel: '7926e',
    })).immediate();
    assert.equal(again.ledgerAssignmentId, first.ledgerAssignmentId);
    assert.equal(labelRows(db, '7926e').length, 1);

    // The label row is node-local (its queue row id is): the primary's export,
    // which feeds a label-blind import on other nodes, must not carry it.
    const exported = exportPromptNumberAssignmentLedgerWithDb(db, { authorityNodeId: PRIMARY });
    assert.equal(exported.assignments.length, 1);
    assert.equal(exported.assignments[0].canonical_number, 7926);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
