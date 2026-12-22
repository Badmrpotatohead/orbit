// Agent Sessions — project auto-dispatch must never satisfy a Session-origin approval.
//
// Spec v0.4 section 11.2 and acceptance 17.7: "Every Pipeline dispatch from a Session
// candidate requires a fresh human receipt despite project auto-dispatch settings."
//
// audit-010 found this was NOT enforced. The transfer's single-use nonce is safe, but
// once a transfer creates a queue row that row became an ordinary prompt to Orbit's
// pre-existing dispatch-approval system, which has no knowledge of Session provenance
// — so a project with `dispatchWithoutHumanApproval` enabled would auto-approve it
// exactly like any other row. These fixtures pin the fix.

import test from 'node:test';
import assert from 'node:assert/strict';

import { openAgentSessionsDatabase } from '../src/agent-sessions/schema.js';
import { ensurePipelineTransferClaimSchema } from '../src/agent-sessions/pipeline-candidate.js';
import {
  computeApprovalSubjectHash,
  ensureDispatchApprovalSchema,
  isAgentSessionOriginRow,
  resolveDispatchApproval,
} from '../src/dispatch-approval-authority.js';

const POLICY_ON = { enabled: true, settingKey: 'dispatchWithoutHumanApproval', observedValue: true };

function queueLike() {
  const db = openAgentSessionsDatabase(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending_approval',
      prompt_number TEXT,
      metadata TEXT,
      expected_outcome TEXT NOT NULL DEFAULT 'commit',
      outcome_paths TEXT NOT NULL DEFAULT '[]',
      pre_approved INTEGER NOT NULL DEFAULT 0,
      approval_requirement TEXT,
      approval_policy_version TEXT,
      approval_receipt_id TEXT,
      approval_subject_hash TEXT
    );
  `);
  ensureDispatchApprovalSchema(db);
  return db;
}

function insertRow(db, project = 'orbit') {
  // `approval_policy_version` must be non-zero: isGrandfatheredRow treats NULL as 0
  // and would short-circuit every row in this fixture to `grandfathered` before the
  // receipt logic ever runs. A real row created after the receipt migration carries
  // a version, so this matches production rather than working around the check.
  const info = db.prepare(
    `INSERT INTO prompts (project, content, status, approval_policy_version)
     VALUES (?, 'do the thing', 'pending_approval', 1)`,
  ).run(project);
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(info.lastInsertRowid));
}

function insertGrandfatherableRow(db, project = 'orbit') {
  const info = db.prepare(
    `INSERT INTO prompts (project, content, status) VALUES (?, 'legacy row', 'pending_approval')`,
  ).run(project);
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(info.lastInsertRowid));
}

function givePolicyReceipt(db, row) {
  const subjectHash = computeApprovalSubjectHash(row);
  db.prepare(`
    INSERT INTO queue_approval_receipts (
      id, queue_row_id, prompt_number, project_id, approval_subject_hash,
      event_type, actor, surface, approved_at
    ) VALUES (?, ?, NULL, ?, ?, 'auto_approved_by_policy', 'system:project-policy', 'policy_claim', ?)
  `).run(`receipt-${row.id}`, row.id, row.project, subjectHash, new Date().toISOString());
  db.prepare('UPDATE prompts SET approval_subject_hash = ?, approval_receipt_id = ? WHERE id = ?')
    .run(subjectHash, `receipt-${row.id}`, row.id);
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.id);
}

function markSessionOrigin(db, rowId) {
  ensurePipelineTransferClaimSchema(db);
  db.prepare(`
    INSERT INTO agent_session_pipeline_transfers (
      origin_key, queue_row_id, session_id, candidate_id, candidate_revision,
      approval_nonce, binding_digest, subject_digest, created_at
    ) VALUES (?, ?, 'sess-1', 'cand-1', 1, 'asn:fixture', 'bd', 'sd', ?)
  `).run(`asc:v1:fixture-${rowId}`, rowId, new Date().toISOString());
}

// ── The control case ─────────────────────────────────────────

test('an ordinary row with a policy receipt is still auto-approved', () => {
  const db = queueLike();
  const row = givePolicyReceipt(db, insertRow(db));
  const resolved = resolveDispatchApproval(row, { db, projectPolicy: POLICY_ON });
  assert.equal(resolved.authority, 'policy_auto_approved');
  db.close?.();
});

// ── The fix ──────────────────────────────────────────────────

test('a Session-origin row is refused policy auto-approval and routed to a human', () => {
  const db = queueLike();
  const row = givePolicyReceipt(db, insertRow(db));
  markSessionOrigin(db, row.id);

  const resolved = resolveDispatchApproval(row, { db, projectPolicy: POLICY_ON });
  assert.equal(resolved.authority, 'invalid');
  assert.equal(resolved.reason, 'agent_session_origin_requires_fresh_human_receipt');
  db.close?.();
});

test('the refusal does not depend on the project policy being off — it holds with policy ON', () => {
  const db = queueLike();
  const row = givePolicyReceipt(db, insertRow(db));
  markSessionOrigin(db, row.id);

  // Both with the policy enabled and disabled, a Session-origin row never reaches
  // policy_auto_approved. The enabled case is the one that matters: that is the
  // configuration the spec says must not be able to bypass the human receipt.
  for (const policy of [POLICY_ON, { enabled: false }]) {
    const resolved = resolveDispatchApproval(row, { db, projectPolicy: policy });
    assert.notEqual(resolved.authority, 'policy_auto_approved');
  }
  db.close?.();
});

test('only the transferred row is affected, not its neighbours', () => {
  const db = queueLike();
  const sessionRow = givePolicyReceipt(db, insertRow(db));
  const ordinaryRow = givePolicyReceipt(db, insertRow(db));
  markSessionOrigin(db, sessionRow.id);

  assert.equal(
    resolveDispatchApproval(sessionRow, { db, projectPolicy: POLICY_ON }).authority,
    'invalid',
  );
  assert.equal(
    resolveDispatchApproval(ordinaryRow, { db, projectPolicy: POLICY_ON }).authority,
    'policy_auto_approved',
  );
  db.close?.();
});

// ── The predicate itself ─────────────────────────────────────

test('isAgentSessionOriginRow is false when no transfer table has ever existed', () => {
  const db = queueLike();
  const row = insertRow(db);
  assert.equal(isAgentSessionOriginRow(db, row.id), false);
  db.close?.();
});

test('isAgentSessionOriginRow is false for a row with no transfer claim', () => {
  const db = queueLike();
  const row = insertRow(db);
  ensurePipelineTransferClaimSchema(db);
  assert.equal(isAgentSessionOriginRow(db, row.id), false);
  db.close?.();
});

test('isAgentSessionOriginRow fails CLOSED when the origin table cannot be read', () => {
  // A false negative here would be an unapproved dispatch; a false positive costs
  // one extra human approval. The predicate must choose the second.
  const broken = {
    prepare() { throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }); },
  };
  assert.equal(isAgentSessionOriginRow(broken, 1), true);
  db_close();
});

function db_close() { /* no handle to close in the failure-path fixture */ }

test('isAgentSessionOriginRow rejects a missing or nonsense row id', () => {
  const db = queueLike();
  ensurePipelineTransferClaimSchema(db);
  assert.equal(isAgentSessionOriginRow(db, 0), false);
  assert.equal(isAgentSessionOriginRow(db, -1), false);
  assert.equal(isAgentSessionOriginRow(db, null), false);
  assert.equal(isAgentSessionOriginRow(null, 1), false);
  db.close?.();
});

// ── The widest bypass: grandfathering ────────────────────────

test('a legacy-shaped row is grandfathered, but not when it came from a Session', () => {
  const db = queueLike();

  // A row with no approval_policy_version is grandfathered — this is existing
  // behaviour and the control for the next assertion.
  const legacy = insertGrandfatherableRow(db);
  assert.equal(resolveDispatchApproval(legacy, { db }).authority, 'grandfathered');

  // The identically-shaped row that arrived from a Session transfer is not.
  const transferred = insertGrandfatherableRow(db);
  markSessionOrigin(db, transferred.id);
  // It falls through to the ordinary receipt logic and, having no receipt, lands on
  // `approval_receipt_missing` — which is exactly the intended destination: not
  // approved, needs a human. The property under test is that grandfathering no
  // longer short-circuits it, not the particular downstream reason string.
  const resolved = resolveDispatchApproval(transferred, { db });
  assert.notEqual(resolved.authority, 'grandfathered');
  assert.equal(resolved.authority, 'missing');
  assert.equal(resolved.reason, 'approval_receipt_missing');
  db.close?.();
});

test('all three auto-approval routes are closed for a Session-origin row', () => {
  const db = queueLike();
  const row = givePolicyReceipt(db, insertRow(db));
  markSessionOrigin(db, row.id);

  // grandfathered, policy_auto_approved, and the claim-time mint are the three
  // ways a row can reach dispatch without a human. None may apply here.
  for (const policy of [POLICY_ON, { enabled: false }, null]) {
    const resolved = resolveDispatchApproval(row, { db, projectPolicy: policy });
    assert.ok(
      !['grandfathered', 'policy_auto_approved'].includes(resolved.authority),
      `Session-origin row reached ${resolved.authority}`,
    );
  }
  db.close?.();
});
