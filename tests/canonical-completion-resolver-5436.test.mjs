import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import { resolveCanonicalCompletionEvidence } from '../src/canonical-completion-resolver.js';
import { resolveQueueFinalizationEvidence } from '../src/queue-finalization.js';

const testDir = join(tmpdir(), `orbit-canonical-completion-5436-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true, maxRetries: 1, retryDelay: 10 }); } catch { /* best effort */ }
});

function identity(queueRowId, promptNumber, project = 'orbit') {
  return {
    project,
    queueRowId,
    promptNumber,
    canonicalRef: 'refs/heads/master',
    baselineCommit: '1'.repeat(40),
    sourceNode: 'windows-primary',
    startedAt: '2026-07-17T20:00:00.000Z',
    completedAt: '2026-07-17T20:30:00.000Z',
  };
}

function candidate(hash, queueRowId, promptNumber, overrides = {}) {
  return {
    hash,
    exists: true,
    committedAt: '2026-07-17T20:15:00.000Z',
    reachableFromCanonicalRef: true,
    ownedPatchPresentOnCanonicalRef: true,
    attribution: {
      promptNumber,
      durableQueueRowAttribution: true,
      timeWindowMatches: true,
      sourceNode: 'windows-primary',
      sourceNodeReconciled: true,
      ownedPatchMatches: true,
    },
    ...overrides,
  };
}

test('q9521 / Prompt #5424 side-branch commit and contaminated projection do not prove integration', () => {
  const result = resolveCanonicalCompletionEvidence({
    identity: identity(9521, '5424'),
    candidate: candidate('bd3e0e7f', 9521, '5424', { reachableFromCanonicalRef: false }),
    upstream: { required: true, fetchOk: true, containsCommit: false },
    rawEvidence: { rejectedProjectionCommit: '73c93e26', sourceBranchOnly: true },
  });
  assert.notEqual(result.verdict, 'shipped');
  assert.equal(result.reason, 'COMMIT_NOT_IN_CANONICAL_REF');
  assert.equal(result.rawEvidence.rejectedProjectionCommit, '73c93e26');
  const contaminatedProjection = resolveCanonicalCompletionEvidence({
    identity: identity(9521, '5424'),
    candidate: candidate('73c93e261ee8f14c460fe82da675b0251c910d21', 9521, '5424', { contaminated: true }),
    upstream: { required: false },
  });
  assert.equal(contaminatedProjection.reason, 'CONTAMINATION_OR_REVERSAL');
  assert.notEqual(contaminatedProjection.verdict, 'shipped');
});

test('q9486 / Prompt #5398 reachability cannot conceal an unrelated reversal', () => {
  const result = resolveCanonicalCompletionEvidence({
    identity: identity(9486, '5398'),
    candidate: candidate('534ec093', 9486, '5398', { unrelatedReversal: true }),
    upstream: { required: false },
  });
  assert.equal(result.reason, 'CONTAMINATION_OR_REVERSAL');
  assert.notEqual(result.verdict, 'shipped');
});

test('q9523 / Prompt #5426 reverted owned patch is not currently integrated', () => {
  const result = resolveCanonicalCompletionEvidence({
    identity: identity(9523, '5426'),
    candidate: candidate('c86301cf', 9523, '5426', { reverted: true }),
    upstream: { required: false },
  });
  assert.equal(result.reason, 'OWNED_PATCH_REVERTED');
  assert.equal(result.lifecycle.integrated, false);
});

test('q9535 / Image Studio #574 preserves polluted success summary without manufacturing a runtime failure', () => {
  const summary = 'Implemented Image Studio recovery successfully.';
  const result = resolveCanonicalCompletionEvidence({
    identity: identity(9535, '574', 'imagestudio'),
    candidate: candidate('b81cea81', 9535, '574'),
    upstream: { required: true, fetchOk: true, containsCommit: false },
    runtime: { exitCode: 0, error: summary, stderr: summary },
    agent: { status: 'Shipped', summary },
  });
  assert.equal(result.verdict, 'integrated_not_published');
  assert.equal(result.finalState, 'INTEGRATED_NOT_PUBLISHED');
  assert.equal(result.publishState, 'COMMITTED_NOT_PUSHED');
  assert.equal(result.summary, summary);
  assert.equal(result.error, null);
  assert.equal(result.stderr, null);
  assert.equal(result.rawEvidence.runtime.error, summary);
});

test('q9527 / Prompt #5430 reconciles false Partial to shipped under commit-only policy', () => {
  const result = resolveCanonicalCompletionEvidence({
    identity: identity(9527, '5430'),
    candidate: candidate('a891bfb0', 9527, '5430'),
    upstream: { required: false },
    runtime: { exitCode: 1, stderr: 'garbled final report' },
    agent: { status: 'Partial', summary: 'Periodic finalizer implemented.' },
  });
  assert.equal(result.verdict, 'shipped');
  assert.equal(result.finalState, 'SHIPPED');
  assert.equal(result.reason, 'POLICY_LOCAL_DELIVERY');
  assert.equal(result.error, null);
  assert.equal(result.stderr, null);
});

test('q9519 / Prompt #5415 phantom duplicate cannot inherit another row completion', () => {
  const result = resolveCanonicalCompletionEvidence({
    identity: identity(9519, '5415'),
    candidate: candidate('2'.repeat(40), 9518, '5415', {
      attribution: {
        promptNumber: '5415',
        durableQueueRowAttribution: false,
        timeWindowMatches: true,
        sourceNodeReconciled: true,
        ownedPatchMatches: true,
      },
    }),
    upstream: { required: false },
    agent: { completionLogStatus: 'Shipped' },
  });
  assert.equal(result.reason, 'QUEUE_ROW_OWNERSHIP_UNPROVEN');
  assert.notEqual(result.verdict, 'shipped');
});

test('queue and completion projection resolver consumes persisted canonical evidence over stale raw failure fields', () => {
  const normalizedCompletion = resolveCanonicalCompletionEvidence({
    identity: identity(9527, '5430'),
    candidate: candidate('a891bfb0', 9527, '5430'),
    upstream: { required: false },
  });
  const projected = resolveQueueFinalizationEvidence({
    row: {
      id: 9527,
      project: 'orbit',
      status: 'failed',
      verdict: 'failed',
      terminal_reason: JSON.stringify({ state: 'FAILED' }),
      metadata: JSON.stringify({ canonicalCompletionEvidence: normalizedCompletion }),
    },
  });
  assert.equal(projected.finalState, 'SHIPPED');
  assert.equal(projected.status, 'completed');
  assert.equal(projected.normalizedCompletion.commit, 'a891bfb0');
});

test('source-level completion projections route through the shared canonical resolver', () => {
  const root = join(import.meta.dirname, '..');
  const displayed = readFileSync(join(root, 'src', 'displayed-outcome.js'), 'utf8');
  const projection = readFileSync(join(root, 'src', 'completion-projection.js'), 'utf8');
  const queueRoute = readFileSync(join(root, 'src', 'routes', 'queue.js'), 'utf8');
  assert.match(displayed, /canonicalCompletionEvidenceFromRow/);
  assert.match(projection, /resolveQueueFinalizationEvidence/);
  assert.match(queueRoute, /resolveQueueFinalizationEvidence/);
});
