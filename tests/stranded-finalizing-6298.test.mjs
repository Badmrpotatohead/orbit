import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  ensureIntegrationTransactionSchema,
  recordIntegrationPush,
  retryIntegrationPush,
} from '../src/worktree-run-integration.js';
import { shouldLogVerdictRefusal } from '../src/queue.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function fixture(rowId = 6298) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY,
    project TEXT NOT NULL,
    status TEXT NOT NULL,
    metadata TEXT
  )`);
  ensureIntegrationTransactionSchema(db);
  const commit = 'a'.repeat(40);
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'orbit', 'finalizing', '{}')").run(rowId);
  db.prepare(`INSERT INTO run_integration_transactions
    (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
     integrated_commit_hash, integration_method, state, created_at, updated_at)
    VALUES (?, 'orbit', 'refs/heads/master', ?, ?, ?, ?, 'fast_forward', 'row_recorded', 'fixture', 'fixture')`)
    .run(rowId, `run/q${rowId}`, commit, 'b'.repeat(40), commit);
  db.prepare(`UPDATE prompts
    SET integrated_commit_hash = ?, integration_push_state = 'integrated-awaiting-push'
    WHERE id = ?`).run(commit, rowId);
  return {
    db,
    commit,
    proof: {
      projectRoot: 'fixture-root',
      runGit: (_projectRoot, args) => {
        if (args[0] === 'rev-parse') return { ok: true, stdout: commit, stderr: '' };
        if (args[0] === 'merge-base') return { ok: true, stdout: '', stderr: '' };
        throw new Error(`unexpected git command: ${args.join(' ')}`);
      },
    },
  };
}

test('every integration publication decision leaves a non-null named push_result', () => {
  for (const [offset, input, category] of [
    [0, { pushed: true, pushRequired: true }, 'integration-publication-confirmed'],
    [1, { pushed: false, pushRequired: true, error: 'offline' }, 'integration-publication-pending'],
    [2, { pushed: false, pushRequired: false }, 'publication-not-required'],
  ]) {
    const { db, proof } = fixture(6298 + offset);
    try {
      recordIntegrationPush({ db, queueRowId: 6298 + offset, ...input, ...proof });
      const row = db.prepare('SELECT push_result, push_error FROM prompts WHERE id = ?').get(6298 + offset);
      assert.ok(row.push_result, `${category} must be readable`);
      assert.equal(JSON.parse(row.push_result).category, category);
      if (category === 'integration-publication-pending') assert.equal(row.push_error, 'offline');
    } finally {
      db.close();
    }
  }
});

test('deadline retry treats an explicit skip as unconfirmed and records why', async () => {
  const { db, proof } = fixture(6301);
  try {
    const result = await retryIntegrationPush({
      db,
      ...proof,
      queueRowId: 6301,
      publish: async () => ({ ok: true, skipped: true, category: 'refused', reason: 'policy refused this push' }),
      pushRequired: true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'integrated-awaiting-push');
    const row = db.prepare('SELECT push_result, push_confirmed_at FROM prompts WHERE id = 6301').get();
    assert.equal(JSON.parse(row.push_result).category, 'refused');
    assert.equal(row.push_confirmed_at, null);

    const recovered = await retryIntegrationPush({
      db,
      ...proof,
      queueRowId: 6301,
      publish: async () => ({ ok: true, skipped: false, confirmed: true, category: 'confirmed-on-retry', reason: 'already on origin' }),
      pushRequired: true,
    });
    assert.equal(recovered.ok, true);
    const settled = db.prepare('SELECT push_result, push_confirmed_at FROM prompts WHERE id = 6301').get();
    assert.equal(JSON.parse(settled.push_result).category, 'confirmed-on-retry', 'the latest outcome replaces the stale refusal');
    assert.ok(settled.push_confirmed_at);
  } finally {
    db.close();
  }
});

test('deadline settlement reaches publication repair before collecting a verdict candidate', () => {
  const settlementStart = serverSource.indexOf('async function _settleCompletionFinalizationDeadline');
  const settlementEnd = serverSource.indexOf('\n  async function _recoverFinalizingRows', settlementStart);
  const body = serverSource.slice(settlementStart, settlementEnd);
  const repairCall = body.indexOf('_repairMissingIntegratedPublicationOutcome(current');
  const candidateCall = body.indexOf('_collectCanonicalSettlementCandidate(current');
  assert.ok(repairCall >= 0, 'deadline settlement must call publication repair');
  assert.ok(candidateCall > repairCall, 'publication repair must run before verdict selection');
  assert.match(serverSource, /runPreCompletionLogCodePush\([\s\S]{0,400}integratedCommit|publish:\s*async commit =>/);
});

test('identical verdict refusals log only on the transition edge', () => {
  const refusal = {
    requestedVerdict: 'shipped',
    reason: 'push-result-not-readable',
    actualVerdict: null,
    actualStatus: 'finalizing',
  };
  assert.equal(shouldLogVerdictRefusal(6298, refusal), true);
  assert.equal(shouldLogVerdictRefusal(6298, refusal), false);
  assert.equal(shouldLogVerdictRefusal(6298, { ...refusal, reason: 'different-reason' }), true);
});
