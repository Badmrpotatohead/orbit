import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from './helpers/sqlite.mjs';
import test from 'node:test';
import {
  completionEvidenceDefersToLaterVerifiedCommit,
  importLegacyCompletionEvidence,
  recordCompletionEvidence,
  resolveCompletionEvidenceForRow,
  renderCompletionEvidenceMarkdown,
} from '../src/completion-evidence.js';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE prompts (id INTEGER PRIMARY KEY, completion_notes TEXT);
    INSERT INTO prompts (id) VALUES (1), (2);
  `);
  return db;
}

test('canonical completion evidence is immutable and idempotent', () => {
  const db = fixture();
  const input = {
    queueRowId: 1,
    project: 'orbit',
    promptNumber: '5900',
    launchAttemptId: 'attempt-1',
    status: 'completed',
    commitHash: 'a'.repeat(40),
    summary: 'Shipped from canonical evidence.',
    finalState: 'SHIPPED',
  };
  assert.equal(recordCompletionEvidence(db, input).recorded, true);
  assert.equal(recordCompletionEvidence(db, input).recorded, false);
  recordCompletionEvidence(db, {
    ...input,
    queueRowId: 2,
    promptNumber: '5901',
    commitHash: 'b'.repeat(40),
  });
  assert.equal(db.prepare('SELECT count(*) AS n FROM prompt_completion_evidence').get().n, 2);
  assert.deepEqual(
    db.prepare('SELECT queue_row_id, commit_hash FROM prompt_completion_evidence ORDER BY queue_row_id')
      .all()
      .map(row => ({ ...row })),
    [
      { queue_row_id: 1, commit_hash: 'a'.repeat(40) },
      { queue_row_id: 2, commit_hash: 'b'.repeat(40) },
    ],
  );
  assert.equal(db.prepare('SELECT summary FROM prompt_completion_evidence').get().summary, input.summary);
});

test('exact row and launch evidence resolves once while conflicting outcomes are rejected', () => {
  const db = fixture();
  const row = {
    id: 1,
    project: 'orbit',
    prompt_number: 'phase6',
    launch_attempt_id: 'launch-a',
  };
  recordCompletionEvidence(db, {
    queueRowId: 1,
    project: 'orbit',
    promptNumber: 'phase6',
    launchAttemptId: 'launch-a',
    status: 'partial',
    commitHash: 'none',
    finalState: 'WORK_NOT_COMMITTED',
    summary: 'No commit was produced.',
  });
  const resolved = resolveCompletionEvidenceForRow(db, row);
  assert.equal(resolved.authoritative, true);
  assert.equal(resolved.record.status, 'partial');
  assert.equal(resolveCompletionEvidenceForRow(db, { ...row, launch_attempt_id: 'launch-b' }).reason, 'attempt-attribution-mismatch');
  assert.equal(resolveCompletionEvidenceForRow(db, { ...row, id: 2, launch_attempt_id: 'launch-b' }).reason, 'no-exact-run-evidence');

  assert.throws(() => recordCompletionEvidence(db, {
    queueRowId: 1,
    project: 'orbit',
    promptNumber: 'phase6',
    launchAttemptId: 'launch-a',
    status: 'failed',
    commitHash: 'none',
    finalState: 'FAILED',
  }), error => error?.code === 'COMPLETION_TERMINAL_CONFLICT');
  const retained = resolveCompletionEvidenceForRow(db, row);
  assert.equal(retained.authoritative, true);
  assert.equal(retained.record.status, 'partial');
});

test('only legacy negative evidence defers to a later verified shipped commit', () => {
  const record = { status: 'failed' };
  const row = {
    commit_verified_hash: 'c'.repeat(40),
    reported_commit_hash: 'c'.repeat(40),
    report_status: 'Shipped',
  };
  assert.equal(completionEvidenceDefersToLaterVerifiedCommit(record, row), true);
  assert.equal(
    completionEvidenceDefersToLaterVerifiedCommit(record, { ...row, commit_verified_hash: null }),
    false,
  );
  assert.equal(
    completionEvidenceDefersToLaterVerifiedCommit(record, { ...row, report_status: 'Failed' }),
    false,
  );
  assert.equal(
    completionEvidenceDefersToLaterVerifiedCommit({ ...record, identity_key: 'orbit:q1:attempt:a', semantic: 'failed' }, row),
    false,
  );
});

test('legacy import is idempotent and explicit export is byte-stable', () => {
  const db = fixture();
  const records = [{
    queueRowId: 2,
    project: 'orbit',
    promptNumber: '5899',
    status: 'partial',
    commitHash: 'none',
    summary: 'Imported legacy entry.',
  }];
  assert.deepEqual(importLegacyCompletionEvidence(db, records), { imported: 1, checked: 1 });
  assert.deepEqual(importLegacyCompletionEvidence(db, records), { imported: 0, checked: 1 });
  const rows = db.prepare('SELECT * FROM prompt_completion_evidence').all();
  const first = renderCompletionEvidenceMarkdown(rows);
  assert.equal(first, renderCompletionEvidenceMarkdown(rows));
  assert.match(first, /Generated explicitly from canonical DB evidence/);
});

test('normal finalization keeps DB evidence and isolated projection targets the shared log', async () => {
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const integration = await readFile(new URL('../src/worktree-run-integration.js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /function autoCommitCompletionLogFiles/);
  assert.match(server, /deferMarkdownProjection: Boolean\(/);
  assert.match(server, /reason: 'direct-shared-log-writer'/);
  assert.match(server, /deferring failed queue status until canonical completion evidence is recorded/);
  // This current wording is still inside the dead NEEDS_INPUT-owner branch that
  // defers the terminal write, so process-exit evidence guards the same settlement behavior.
  assert.match(server, /dead input owner will settle from process-exit evidence/);
  assert.doesNotMatch(server, /queueUpdateStatus\(row\.id, 'failed', failReason, stderr\);/);
  // RULING (#6422, "Delete finalize waiting states"): the retired scheduler
  // trigger `canonical-completion-evidence-recorded` is no longer the contract.
  // Pin the replacement ordering instead: isolated projection is scheduled
  // before the finalization lock is released, while the projection module below
  // independently proves that the shared log and canonical DB are both written.
  const projectionStart = server.indexOf('const _isoProjectionEligible');
  const lockRelease = server.indexOf("_releasePromptFinalizationLock('completion-log-written')");
  assert.ok(projectionStart >= 0, 'isolated completion projection must remain scheduled');
  assert.ok(lockRelease > projectionStart, 'lock release must remain after isolated projection scheduling');
  assert.match(server.slice(projectionStart, lockRelease), /_isoProjectCompletionAfterIntegration\(/);
  const projectionExportStart = integration.indexOf('export async function projectCompletionEntry');
  assert.ok(projectionExportStart >= 0, 'completion projection export must remain available');
  const projection = integration.slice(projectionExportStart);
  assert.match(projection, /recordCompletionEvidence/);
  // RULING (#6444, "Bound completion projection contention"): synchronous
  // appendMainEntry was retired for off-thread prepare/replay. Both operations
  // remain required so a contested projection cannot lose its shared-log write.
  assert.match(projection, /prepareCompletionLogProjectionOffThread/);
  assert.match(projection, /replayCompletionLogProjectionOffThread/);
  assert.match(projection, /source: 'shared-log\+db'/);
  assert.match(projection, /publishCanonicalCommit/);
});
