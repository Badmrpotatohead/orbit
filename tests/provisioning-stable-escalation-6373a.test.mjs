// Prompt #6373a — repeated provisioning failures must stop automatic retries,
// preserve their evidence, and surface the single parked row to an operator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  recordRowProvisioningFailureAttempt,
} from '../src/worktree-run-isolation.js';
import { buildNeedsYouEntries } from '../src/needs-you.js';
import { claimPromptForRunnerWithDb } from '../src/queue.js';

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
      content TEXT, prompt_number TEXT, authoritative_prompt_number TEXT,
      sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER,
      claimed_by TEXT, launch_attempt_id TEXT, expected_worktree TEXT,
      launch_state TEXT, launch_stage TEXT, launch_stage_started_at TEXT,
      launch_stage_deadline_at TEXT, launch_stage_reason TEXT,
      lease_started_at TEXT, source_queue_id INTEGER, started_at TEXT,
      owner_pid INTEGER, owner_session_id TEXT, state_entered_at TEXT,
      state_deadline_at TEXT, next_recheck_at TEXT, error TEXT, stderr TEXT,
      terminal_reason TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE subtasks (queue_entry_id INTEGER, worktree TEXT);
  `);
  return db;
}

function insertPrompt(db, id, status = 'launching') {
  db.prepare(`INSERT INTO prompts
    (id, project, status, metadata, content, prompt_number, authoritative_prompt_number)
    VALUES (?, 'orbit', ?, '{}', '[Orbit] Prompt #6373a — provisioning escalation', '6373a', '6373a')`)
    .run(id, status);
  return db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
}

test('same stage and reason twice is stable, records both attempts, and reaches Needs You', () => {
  const db = freshDb();
  const row = insertPrompt(db, 1);
  const failure = { stage: 'run-provision', reason: 'dependency provision failed (npm ci)' };

  const first = recordRowProvisioningFailureAttempt(db, row, { ...failure, timestamp: 'attempt-one' });
  assert.equal(first.stable, false);
  assert.equal(first.count, 1);

  const second = recordRowProvisioningFailureAttempt(db, row, { ...failure, timestamp: 'attempt-two' });
  assert.equal(second.stable, true);
  assert.equal(second.justEscalated, true);
  assert.equal(second.count, 2);
  assert.deepEqual(second.attempts, [
    { ...failure, timestamp: 'attempt-one' },
    { ...failure, timestamp: 'attempt-two' },
  ]);

  // This is the production parked state: inert to automatic dispatch, but
  // explicitly actionable in the operator inventory.
  db.prepare("UPDATE prompts SET status = 'pending_approval' WHERE id = 1").run();
  const parked = db.prepare('SELECT * FROM prompts WHERE id = 1').get();
  const [entry] = buildNeedsYouEntries({ rows: [parked] });
  assert.equal(entry.kind, 'pending_approval');
  assert.equal(entry.conditionId, 'stable-provisioning-failure');
  assert.equal(entry.metadata.actionRequired, true);
  assert.equal(entry.metadata.consecutiveFailures, 2);
  assert.deepEqual(entry.metadata.attemptHistory, second.attempts);
  assert.deepEqual(entry.actions.map(action => action.type), ['approve', 'cancel', 'ask-apollo', 'dismiss-item']);
});

test('a changed stage or reason remains transient and resets the stability streak', () => {
  const db = freshDb();
  const row = insertPrompt(db, 2);
  recordRowProvisioningFailureAttempt(db, row, {
    stage: 'claim-context', reason: 'temporary repository read failed', timestamp: 'attempt-one',
  });
  const changedReason = recordRowProvisioningFailureAttempt(db, row, {
    stage: 'claim-context', reason: 'worktree slot changed ownership', timestamp: 'attempt-two',
  });
  assert.equal(changedReason.stable, false);
  assert.equal(changedReason.count, 1);
  assert.equal(changedReason.attempts.length, 2, 'history is preserved even though the consecutive streak resets');

  const changedStage = recordRowProvisioningFailureAttempt(db, row, {
    stage: 'run-provision', reason: 'worktree slot changed ownership', timestamp: 'attempt-three',
  });
  assert.equal(changedStage.stable, false);
  assert.equal(changedStage.count, 1);
  assert.equal(changedStage.attempts.length, 3);
});

test('an existing actionRequired launch-preparation flag is admitted to Needs You', () => {
  const row = {
    id: 22,
    project: 'orbit',
    status: 'pending',
    content: '[Orbit] Prompt #6373a — provisioning escalation',
    prompt_number: '6373a',
    metadata: JSON.stringify({
      launchPreparation: {
        stage: 'worktree-capacity',
        reason: 'Run-worktree capacity exhausted.',
        operatorMessage: {
          whatHappened: 'The launch stopped before an agent process was registered.',
          evidenceSummary: 'Inspect cleanup-pending run worktrees before retrying this row.',
          actionRequired: true,
          action: { label: 'Inspect cleanup-pending run worktrees.' },
        },
      },
      launchRetry: { attempt: 3, maxAttempts: 3 },
    }),
  };
  const [entry] = buildNeedsYouEntries({ rows: [row] });
  assert.equal(entry.kind, 'launch_preparation_action');
  assert.equal(entry.conditionId, 'launch-preparation-action-required');
  assert.equal(entry.metadata.actionRequired, true);
  assert.equal(entry.metadata.stage, 'worktree-capacity');
  assert.match(entry.reason, /Inspect cleanup-pending run worktrees/);
  assert.deepEqual(entry.actions.map(action => action.type), ['ask-apollo', 'cancel', 'dismiss-item']);

  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(server, /json_extract\(metadata, '\$\.launchPreparation\.operatorMessage\.actionRequired'\) = 1/);
});

test('an escalated row is inert while an unrelated row in the same project still dispatches', () => {
  const db = freshDb();
  const escalated = insertPrompt(db, 3, 'pending_approval');
  recordRowProvisioningFailureAttempt(db, escalated, {
    stage: 'run-provision', reason: 'stable failure', timestamp: 'attempt-one',
  });
  recordRowProvisioningFailureAttempt(db, escalated, {
    stage: 'run-provision', reason: 'stable failure', timestamp: 'attempt-two',
  });
  insertPrompt(db, 4, 'pending');

  const parkedClaim = claimPromptForRunnerWithDb(db, 3, { source: 'test' });
  assert.equal(parkedClaim.ok, false);
  assert.equal(parkedClaim.reason, 'status-not-claimable');

  const unrelatedClaim = claimPromptForRunnerWithDb(db, 4, { source: 'test' });
  assert.equal(unrelatedClaim.ok, true);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 3').get().status, 'pending_approval');
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = 4').get().status, 'launching');
});

test('the desktop Needs You card renders the recorded stage, reason, and timestamp per attempt', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const start = dashboard.indexOf('function _needsYouEvidenceMarkup(item)');
  const end = dashboard.indexOf('\nfunction _needsYouItemMarkup', start);
  assert.ok(start > 0 && end > start, 'production Needs You evidence renderer must be extractable');
  const renderEvidence = Function('esc', `${dashboard.slice(start, end)}; return _needsYouEvidenceMarkup;`)(String);
  const markup = renderEvidence({
    kind: 'pending_approval',
    conditionId: 'stable-provisioning-failure',
    metadata: {
      attemptHistory: [
        { stage: 'run-provision', reason: 'dependency provision failed', timestamp: 'attempt-one' },
        { stage: 'run-provision', reason: 'dependency provision failed', timestamp: 'attempt-two' },
      ],
    },
  });
  assert.match(markup, /data-needs-you-provisioning-attempts/);
  assert.match(markup, /Provisioning attempt history \(2\)/);
  assert.match(markup, /Attempt 1.*run-provision.*attempt-one.*dependency provision failed/s);
  assert.match(markup, /Attempt 2.*run-provision.*attempt-two.*dependency provision failed/s);
});

test('the launch handler parks a stable row for approval instead of terminally failing it', () => {
  const spawn = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const start = spawn.indexOf('if (_isoStreakRow.stable)');
  const end = spawn.indexOf("restorePrePullPromptStatus(row, 'pending', _isoMsg)", start);
  assert.ok(start > 0 && end > start, 'stable provisioning branch must be present');
  const stableBranch = spawn.slice(start, end);
  assert.match(stableBranch, /queueRecordOperatorConcern\(row\.id, 'stable-provisioning-failure'/);
  assert.match(stableBranch, /restorePrePullPromptStatus\(row, 'pending_approval'/);
  assert.match(stableBranch, /actionRequired: true/);
  assert.doesNotMatch(stableBranch, /failLaunchSetup|queueUpdateStatus\([^\n]*failed|cancel/);
});
