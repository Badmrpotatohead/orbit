// An Orbit-made prompt-number relabel must not void the operator's approval.
//
// Measured 2026-10-01 (ChrisPC queue.db): q12590 was approved as #7910b at
// 19:12:14Z, the dispatch claim suffixed it to #7910c and rewrote its title
// header, the launch failed ("scan executor is saturated"), and the next claim
// returned it to pending_approval: "the approved execution subject changed:
// content". Ruling: "if I approved it, I approved it."
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

const testDir = join(tmpdir(), `orbit-relabel-approval-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
writeFileSync(join(testDir, 'config.json'), JSON.stringify({ projectsRoot: testDir }));
process.env.ORBIT_CONFIG_DIR = testDir;
// Approvals in this file come from the operator path, not the fixture stamp.
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';

const queue = await import('../src/queue.js');
const {
  approveQueueRow,
  ensureDispatchApprovalSchema,
  resolveDispatchApproval,
} = await import('../src/dispatch-approval-authority.js');
const { createRetrySuccessorWithDb, ensureRetrySuccessorSchema } = await import('../src/retry-successor.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function operatorApprovedRow(project, content) {
  const id = queue.enqueue(project, content, null, 'pending_approval');
  // Production rows carry the primary-issued label in prompt_number.
  const label = content.match(/Prompt #(\d+[a-z]?)/)[1];
  db.prepare('UPDATE prompts SET prompt_number = ?, authoritative_prompt_number = ? WHERE id = ?').run(label, label, id);
  const approval = approveQueueRow(db, { rowId: id, actor: 'operator', surface: 'dashboard', nodeIdentity: 'ChrisPC' });
  assert.equal(approval.ok, true, approval.error);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(id).status, 'pending');
  return id;
}

// The production dispatch hook (spawn-claude-code revalidateClaimedPromptNumber)
// calls suffixClaimedPromptInTransaction from afterClaim inside the claim
// transaction; this reproduces that call with a fixed suffix.
function claimWithDispatchSuffix(id, suffixLabel) {
  return queue.claimPromptForRunnerWithDb(db, id, {
    source: 'relabel-approval-test',
    afterClaim: (row, d) => queue.suffixClaimedPromptInTransaction(d, row, {
      suffixLabel,
      evidence: 'queue_history',
      reason: 'dispatch-queue_history',
    }),
  });
}

function releaseAfterLaunchFailure(id) {
  const row = db.prepare('SELECT launch_attempt_id FROM prompts WHERE id = ?').get(id);
  const released = queue.releaseLaunchClaim(id, 'scan executor is saturated', {
    launchAttemptId: row.launch_attempt_id,
    incrementFailure: true,
    failureStage: 'process_registration',
  });
  assert.ok(released, 'the failed launch must return the row to pending');
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(id).status, 'pending');
}

test('(a) approve -> dispatch suffix -> launch failure -> next claim stays approved', () => {
  const project = `relabel-approval-${randomUUID()}`;
  const id = operatorApprovedRow(project, '[Orbit] Prompt #7910b — Durable approval\ncomplexity: medium\n\n## Task\nDo it.');

  const first = claimWithDispatchSuffix(id, '7910c');
  assert.equal(first.ok, true, first.reason);
  const relabelled = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  assert.equal(relabelled.prompt_number, '7910c');
  assert.match(relabelled.content, /^\[Orbit\] Prompt #7910c — Durable approval/);
  assert.equal(JSON.parse(relabelled.metadata).approvalSubject.content, relabelled.content,
    'the approval subject is re-minted for the relabelled header');

  releaseAfterLaunchFailure(id);

  const second = queue.claimPromptForRunnerWithDb(db, id, { source: 'relabel-approval-test-retry' });
  assert.equal(second.ok, true, `the retry claim must not be refused: ${second.reason}`);
  const after = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  assert.equal(after.status, 'launching');
  assert.notEqual(after.status, 'pending_approval');
  const resolution = resolveDispatchApproval(after, { db });
  assert.equal(resolution.authority, 'human_approved');
  assert.equal(resolution.receipt.actor, 'operator', 'the carried receipt keeps the operator as actor');
  assert.equal(resolution.receipt.surface, 'dashboard');
  assert.equal(resolution.receipt.prompt_number, '7910c');
  assert.equal(JSON.parse(resolution.receipt.approval_context).kind, 'orbit_prompt_relabel');
});

test('(b) a real body edit after approval still bounces to pending_approval', () => {
  const project = `relabel-edit-${randomUUID()}`;
  const id = operatorApprovedRow(project, '[Orbit] Prompt #7926b — Edited after approval\ncomplexity: medium\n\n## Task\nOriginal body.');

  assert.equal(claimWithDispatchSuffix(id, '7926c').ok, true);
  releaseAfterLaunchFailure(id);
  const row = db.prepare('SELECT content FROM prompts WHERE id = ?').get(id);
  db.prepare('UPDATE prompts SET content = ? WHERE id = ?')
    .run(row.content.replace('Original body.', 'Different body nobody approved.'), id);

  const claim = queue.claimPromptForRunnerWithDb(db, id, { source: 'relabel-edit-test' });
  assert.equal(claim.ok, false);
  const after = db.prepare('SELECT status, error FROM prompts WHERE id = ?').get(id);
  assert.equal(after.status, 'pending_approval');
  assert.match(after.error, /approved execution subject changed: content/);
});

test('(b) a relabel never launders an approval that was already stale', () => {
  const project = `relabel-stale-${randomUUID()}`;
  const id = operatorApprovedRow(project, '[Orbit] Prompt #8001 — Stale before relabel\ncomplexity: medium\n\nBody.');
  db.prepare('UPDATE prompts SET content = ? WHERE id = ?')
    .run('[Orbit] Prompt #8001 — Stale before relabel\ncomplexity: medium\n\nEdited body.', id);
  const edited = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  assert.equal(resolveDispatchApproval(edited, { db }).authority, 'stale');

  const result = queue.suffixClaimedPromptInTransaction(db, edited, { suffixLabel: '8001a', evidence: 'completion_log' });
  assert.equal(result.changed, true);
  assert.equal(result.approvalCarried, false);
  const after = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  assert.match(after.content, /Prompt #8001a/);
  assert.equal(resolveDispatchApproval(after, { db }).authority, 'stale');
});

function retryDb() {
  const memory = new Database(':memory:');
  memory.exec(`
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
  ensureDispatchApprovalSchema(memory);
  ensureRetrySuccessorSchema(memory);
  memory.exec(`CREATE UNIQUE INDEX idx_prompts_project_number ON prompts(project, prompt_number)
    WHERE prompt_number IS NOT NULL AND status NOT IN ('cancelled', 'superseded', 'failed', 'cleared_error');`);
  return memory;
}

function seedLineage(memory) {
  const insert = memory.prepare(`INSERT INTO prompts (project, content, metadata, status, prompt_number, authoritative_prompt_number)
    VALUES ('orbit', ?, '{}', ?, ?, ?)`);
  insert.run('[Orbit] Prompt #7910 — first attempt', 'superseded', '7910', '7910');
  insert.run('[Orbit] Prompt #7910a — second attempt', 'superseded', '7910a', '7910a');
  const predecessorId = Number(insert.run(
    '[Orbit] Prompt #7910b — Third attempt\ncomplexity: medium\n\nBody.', 'pending_approval', '7910b', '7910b',
  ).lastInsertRowid);
  const approval = approveQueueRow(memory, { rowId: predecessorId, actor: 'operator', surface: 'dashboard', nodeIdentity: 'ChrisPC' });
  assert.equal(approval.ok, true, approval.error);
  memory.prepare(`UPDATE prompts SET status = 'launch_failed', launch_state = 'terminal',
    error = 'scan executor is saturated' WHERE id = ?`).run(predecessorId);
  return predecessorId;
}

test('(c) a retry successor of #7910b is created as #7910c with a matching header, still approved', () => {
  const memory = retryDb();
  const predecessorId = seedLineage(memory);

  const result = createRetrySuccessorWithDb(memory, predecessorId, {
    reason: 'operator-retry', project: 'orbit', projectPolicy: { enabled: false }, nodeIdentity: 'ChrisPC',
    takenPromptLabels: () => ['7910', '7910a', '7910b'],
  });
  assert.equal(result.ok, true, result.code);
  const successor = result.successor;
  assert.equal(successor.prompt_number, '7910c');
  assert.equal(successor.authoritative_prompt_number, '7910c');
  assert.match(successor.content, /^\[Orbit\] Prompt #7910c — Third attempt\ncomplexity: medium\n\nBody\.$/);
  assert.equal(successor.status, 'pending', 'the inherited approval survives the creation-time relabel');
  const resolution = resolveDispatchApproval(successor, { db: memory, projectPolicy: { enabled: false } });
  assert.equal(resolution.authority, 'human_approved');
  assert.equal(resolution.receipt.prompt_number, '7910c');

  const predecessor = memory.prepare('SELECT * FROM prompts WHERE id = ?').get(predecessorId);
  assert.equal(predecessor.prompt_number, '7910b', 'the predecessor keeps its own label');
  assert.equal(JSON.parse(predecessor.metadata).retrySuperseded.retryPromptNumber, '7910c');
  memory.close();
});

test('(c) the successor label skips suffixes held by completion-log or git evidence', () => {
  const memory = retryDb();
  const predecessorId = seedLineage(memory);
  // #7926c collided with q12589 on 2026-10-01: a label only the completion log
  // or git history holds must still be skipped.
  const result = createRetrySuccessorWithDb(memory, predecessorId, {
    reason: 'operator-retry', project: 'orbit', projectPolicy: { enabled: false },
    takenPromptLabels: () => ['7910', '7910a', '7910b', '7910c'],
  });
  assert.equal(result.ok, true, result.code);
  assert.equal(result.successor.prompt_number, '7910d');
  assert.match(result.successor.content, /^\[Orbit\] Prompt #7910d — /);
  memory.close();
});

test('(c) an unapproved predecessor yields a relabelled successor that still requires approval', () => {
  const memory = retryDb();
  const id = Number(memory.prepare(`INSERT INTO prompts (project, content, metadata, status, prompt_number, authoritative_prompt_number)
    VALUES ('orbit', '[Orbit] Prompt #7926b — never approved', '{}', 'launch_failed', '7926b', '7926b')`).run().lastInsertRowid);
  const result = createRetrySuccessorWithDb(memory, id, { project: 'orbit', projectPolicy: { enabled: false } });
  assert.equal(result.ok, true, result.code);
  assert.equal(result.successor.prompt_number, '7926a');
  assert.equal(result.successor.status, 'pending_approval');
  assert.equal(JSON.parse(result.successor.metadata).approvalSubject, undefined);
  memory.close();
});
