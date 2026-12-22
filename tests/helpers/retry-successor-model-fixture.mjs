// Shared fixture for the #7571 model-routing suites.
//
// A retry successor is created by the real `createRetrySuccessorWithDb`, which
// needs a real `prompts` table plus the dispatch-approval and retry-successor
// schemas. The table shape mirrors tests/retry-successor-stress-6815.test.mjs so
// the model-routing and queue-model-stamp suites exercise the same insert path
// instead of re-deriving it in each file.
//
// The predecessor is seeded the way the operator flow leaves it: inserted as
// `pending_approval`, approved, then flipped to its terminal failure status. That
// ordering is what lets approval inheritance produce a launchable successor.
import { approveQueueRow, ensureDispatchApprovalSchema } from '../../src/dispatch-approval-authority.js';
import { ensureRetrySuccessorSchema } from '../../src/retry-successor.js';
import { DatabaseSync } from './sqlite.mjs';

const PROMPTS_SCHEMA = `
  CREATE TABLE prompts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT NOT NULL,
    content TEXT NOT NULL,
    metadata TEXT,
    status TEXT NOT NULL,
    retries INTEGER NOT NULL DEFAULT 0,
    model TEXT,
    prompt_number TEXT,
    authoritative_prompt_number TEXT,
    depends_on TEXT,
    expected_outcome TEXT NOT NULL DEFAULT 'commit',
    outcome_paths TEXT NOT NULL DEFAULT '[]',
    coordinator_id INTEGER,
    coordinator_answer INTEGER,
    root_queue_row_id INTEGER,
    parent_queue_row_id INTEGER,
    retry_of_queue_id INTEGER,
    replaced_by_queue_id INTEGER,
    fresh_baseline_redispatch INTEGER NOT NULL DEFAULT 0,
    launch_failure_count INTEGER NOT NULL DEFAULT 0,
    hard_provisioning_failure_streak INTEGER NOT NULL DEFAULT 0,
    settled_timeout_at_cap_streak INTEGER NOT NULL DEFAULT 0,
    lifecycle_reap_count INTEGER NOT NULL DEFAULT 0,
    launch_attempt_id TEXT,
    launch_state TEXT,
    launch_stage TEXT,
    launch_stage_started_at TEXT,
    launch_stage_deadline_at TEXT,
    launch_stage_reason TEXT,
    claimed_by TEXT,
    lease_started_at TEXT,
    expected_worktree TEXT,
    owner_pid INTEGER,
    owner_session_id TEXT,
    state_entered_at TEXT,
    state_deadline_at TEXT,
    next_recheck_at TEXT,
    error TEXT,
    stderr TEXT,
    terminal_reason TEXT,
    verdict TEXT,
    review_ack INTEGER DEFAULT 0,
    review_skipped INTEGER DEFAULT 0,
    review_status TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
`;

export function createRetryModelFixtureDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(PROMPTS_SCHEMA);
  ensureDispatchApprovalSchema(db);
  ensureRetrySuccessorSchema(db);
  return db;
}

/**
 * Insert one approved-then-terminal predecessor and return its row id.
 *
 * `model` is written straight into the column, exactly as the launch stamp or
 * `PATCH /api/queue/:id/model` leaves it. `metadata` is stored verbatim so each
 * test controls the recorded provenance.
 */
export function seedRetryPredecessor(db, {
  project = 'orbit',
  content,
  metadata = {},
  model = null,
  promptNumber = null,
  dependsOn = null,
  terminalStatus = 'failed',
} = {}) {
  const insert = db.prepare(`INSERT INTO prompts (
    project, content, metadata, status, model, prompt_number, authoritative_prompt_number, depends_on
  ) VALUES (?, ?, ?, 'pending_approval', ?, ?, ?, ?)`)
    .run(project, content, JSON.stringify(metadata), model, promptNumber, promptNumber, dependsOn);
  const id = Number(insert.lastInsertRowid);
  db.prepare('UPDATE prompts SET root_queue_row_id = ? WHERE id = ?').run(id, id);
  const approval = approveQueueRow(db, {
    rowId: id,
    actor: 'operator',
    // The in-process fixture stamp: production refuses an anonymous dashboard
    // approval, and these suites only need a pre-approved predecessor row.
    surface: 'test_fixture',
    nodeIdentity: 'retry-model-fixture',
  });
  if (!approval.ok) throw new Error(`retry-model fixture approval failed: ${approval.error}`);
  if (terminalStatus !== 'pending_approval') {
    db.prepare('UPDATE prompts SET status = ? WHERE id = ?').run(terminalStatus, id);
  }
  return id;
}
