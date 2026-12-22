import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from './helpers/git.mjs';
import {
  CLEAN_WORKTREE_CONFIRMATION_COPY,
  CLEAN_WORKTREE_GATE_OUTCOMES as O,
  applyCleanWorktreeUserResolution,
  cleanWorktreeGatePublicState,
  createCleanWorktreeUserResolution,
  inheritCleanWorktreeResolution,
  resolveCleanWorktreeBeforeExecution,
  verifyGitRepositoryClean,
} from '../src/clean-worktree-execution-gate.js';
import {
  SOURCE_TYPES as S,
  createReviewRevisionState,
  createSourceDocument,
  hashRevisionContent,
} from '../src/clean-worktree-requirement-resolver.js';

const CREATED = '2026-07-12T12:00:00.000Z';
const JUSTIFIED = 'release packaging compares the entire repository against the known baseline, so unrelated changes invalidate the comparison';

function row(content = 'Update the parser.', metadata = {}) {
  return { id: 5068, content, metadata, created_at: CREATED };
}

async function gate(queueRow, overrides = {}) {
  let persisted = null;
  const result = await resolveCleanWorktreeBeforeExecution(queueRow, {
    projectRoot: overrides.projectRoot || process.cwd(),
    now: () => new Date(CREATED),
    persistMetadata: (_row, metadata) => { persisted = metadata; },
    verifyRepositoryClean: overrides.verifyRepositoryClean,
    buildResolverInput: overrides.buildResolverInput,
  });
  return { result, persisted };
}

function document(content, revisionId, sourceType, parentRevisionId = null) {
  return createSourceDocument({
    documentId: `doc-${revisionId}`,
    revisionId,
    parentRevisionId,
    sourceType,
    sourceIdentity: sourceType === S.ORIGINAL_USER_SUBMISSION ? 'user:test' : 'reviewer:test',
    createdAt: CREATED,
    contentHash: hashRevisionContent(content),
  });
}

test('resolver-to-gate maps ordinary prompts to shared-worktree execution', async () => {
  const { result, persisted } = await gate(row());
  assert.equal(result.outcome, O.READY_SHARED_WORKTREE);
  assert.equal(persisted.cleanWorktreeGate.outcome, O.READY_SHARED_WORKTREE);
  assert.match(result.explanation, /preserve unrelated tracked and untracked work/i);
});

test('review-disabled rows still pass through and persist the canonical gate', async () => {
  const { persisted } = await gate(row('Change one file.', { reviewDisabled: true, submissionSurface: 'desktop' }));
  assert.equal(persisted.cleanWorktreeGate.outcome, O.READY_SHARED_WORKTREE);
  assert.equal(persisted.reviewDisabled, true);
});

test('unjustified user gate blocks with exact confirmation copy and actions', async () => {
  const { result } = await gate(row('Require a clean repository because for safety.'));
  assert.equal(result.outcome, O.BLOCKED_NEEDS_USER_RESOLUTION);
  assert.equal(result.explanation, CLEAN_WORKTREE_CONFIRMATION_COPY);
  assert.deepEqual(result.availableActions.map(action => action.label), [
    'Run with shared-worktree protection',
    'Go back and edit',
  ]);
});

test('missing technical reason maps to the dedicated reason block', async () => {
  const { result } = await gate(row('Require a clean repository.'));
  assert.equal(result.outcome, O.BLOCKED_NEEDS_CLEAN_TREE_REASON);
});

test('conflicting structured and free-form requirements block', async () => {
  const original = 'Require a clean repository because for safety.';
  const originalDoc = document(original, 'rev-1', S.ORIGINAL_USER_SUBMISSION);
  const metadataContent = JSON.stringify({ requiresCleanWorktree: false, cleanWorktreeReason: null });
  const metadataDoc = document(metadataContent, 'rev-meta', S.EXPLICIT_USER_METADATA, 'rev-1');
  const { result } = await gate(row(original), {
    buildResolverInput: () => ({
      documents: [originalDoc, metadataDoc],
      revisionContents: { 'rev-1': original, 'rev-meta': metadataContent },
      originalRevisionId: 'rev-1',
      selectedRevisionId: 'rev-1',
      structuredMetadata: {
        documentId: metadataDoc.documentId,
        revisionId: 'rev-meta',
        originalRevisionId: 'rev-1',
        requiresCleanWorktree: false,
        cleanWorktreeReason: null,
      },
    }),
  });
  assert.equal(result.outcome, O.BLOCKED_CONFLICTING_REQUIREMENTS);
});

test('justified clean-tree task runs only after an exact clean-state check', async () => {
  let checks = 0;
  const { result } = await gate(row(`Require a clean repository because ${JUSTIFIED}.`), {
    verifyRepositoryClean: () => { checks++; return { clean: true, porcelain: '' }; },
  });
  assert.equal(result.outcome, O.READY_REQUIRES_CLEAN_WORKTREE);
  assert.equal(checks, 1);
  assert.equal(result.cleanVerifiedAt, CREATED);
});

test('justified clean-tree task blocks dirty state without mutation', async () => {
  const dirty = ' M existing-user-file.txt\n?? scratch.txt\n';
  const { result } = await gate(row(`Require a clean worktree because ${JUSTIFIED}.`), {
    verifyRepositoryClean: () => ({ clean: false, porcelain: dirty }),
  });
  assert.equal(result.outcome, O.BLOCKED_REPOSITORY_NOT_CLEAN);
  assert.equal(result.repositoryState.porcelain, dirty);
});

test('explicit shared-worktree action persists the exact auditable decision', async () => {
  const blocked = await gate(row('Require a clean repository because for safety.'));
  const decision = applyCleanWorktreeUserResolution(row('Require a clean repository because for safety.', blocked.persisted), 'run-shared-worktree', {
    resolvedBy: 'user:5068', resolvedAt: CREATED, resolutionRecordId: 'resolution-5068',
  });
  assert.equal(decision.ok, true);
  assert.equal(decision.record.cleanWorktreeResolution, 'user-approved-ignore-unjustified-gate');
  assert.equal(decision.record.resolvedBy, 'user:5068');
  assert.equal(decision.record.resolvedAt, CREATED);
  assert.equal(decision.record.sourceRevisionId, decision.record.originalRevisionId);
  assert.equal(decision.record.resolutionRecordId, 'resolution-5068');
});

test('queue-time shared-worktree decision enters the existing previously-resolved path', async () => {
  const content = 'Require a clean repository because for safety.';
  const created = createCleanWorktreeUserResolution(row(content), {}, {
    resolvedBy: 'user:5723', resolvedAt: CREATED, resolutionRecordId: 'queue-time-resolution',
  });
  assert.equal(created.ok, true);
  const resolved = await gate(row(content, { cleanWorktreeResolutionRecord: created.record }));
  assert.equal(resolved.result.outcome, O.READY_SHARED_WORKTREE);
  assert.equal(resolved.result.resolution.inherited, true);
});

test('fallback and retry inherit an explicit root resolution without reinterpretation', async () => {
  const blocked = await gate(row('Require a clean repository because for safety.'));
  const decision = applyCleanWorktreeUserResolution(row('Require a clean repository because for safety.', blocked.persisted), 'run-shared-worktree', {
    resolvedAt: CREATED, resolutionRecordId: 'root-resolution',
  });
  const childMetadata = inheritCleanWorktreeResolution(decision.metadata, { fallbackProvider: 'cross-provider' });
  const inherited = await gate(row(`Require a clean repository because ${JUSTIFIED}.`, childMetadata));
  assert.equal(inherited.result.outcome, O.READY_SHARED_WORKTREE);
  assert.equal(inherited.result.resolution.inherited, true);
  assert.equal(inherited.result.resolution.resolutionRecordId, 'root-resolution');
});

test('new user revision invalidates the prior decision and resolves again', async () => {
  const blocked = await gate(row('Require a clean repository because for safety.'));
  const decision = applyCleanWorktreeUserResolution(row('Require a clean repository because for safety.', blocked.persisted), 'run-shared-worktree', { resolvedAt: CREATED });
  const revised = await gate(row('Require a clean repository because this is a migration.', decision.metadata));
  assert.equal(revised.result.outcome, O.BLOCKED_NEEDS_USER_RESOLUTION);
  assert.notEqual(revised.result.sourceRevisionId, decision.record.sourceRevisionId);
});

test('go back and edit preserves revision and resolution history', async () => {
  const blocked = await gate(row('Require a clean repository because for safety.'));
  const edit = applyCleanWorktreeUserResolution(row('Require a clean repository because for safety.', blocked.persisted), 'go-back-and-edit', { resolvedAt: CREATED });
  assert.equal(edit.status, 'pending_review');
  assert.equal(edit.metadata.cleanWorktreeOriginalRevisionId, blocked.result.sourceRevisionId);
  assert.ok(edit.metadata.cleanWorktreeResolutionHistory.length >= 1);
});

test('reviewer-added blanket gate selects the last valid ancestor', async () => {
  const original = 'Update the parser.';
  const reviewed = `Require a clean repository because ${JUSTIFIED}.`;
  const originalDoc = document(original, 'rev-1', S.ORIGINAL_USER_SUBMISSION);
  const reviewDoc = document(reviewed, 'rev-2', S.AUTOMATED_REVIEWER_REVISION, 'rev-1');
  const { result } = await gate(row(reviewed), {
    buildResolverInput: () => ({
      documents: [originalDoc, reviewDoc], revisionContents: { 'rev-1': original, 'rev-2': reviewed },
      originalRevisionId: 'rev-1', selectedRevisionId: 'rev-2',
      reviewRevisions: [createReviewRevisionState({ revisionId: 'rev-2', parentRevisionId: 'rev-1', reviewerIdentity: 'gemini:test', validationStatus: 'approved', selectedRevisionId: 'rev-2' })],
    }),
  });
  assert.equal(result.outcome, O.READY_SHARED_WORKTREE);
  assert.equal(result.invalidReviewRevision, 'rev-2');
  assert.equal(result.selectedReviewRevision, 'rev-1');
});

test('generated marked gate is suppressed from effective payload only', async () => {
  const original = 'Update the parser.';
  const generated = `Require a clean repository because ${JUSTIFIED}.`;
  const originalDoc = document(original, 'rev-1', S.ORIGINAL_USER_SUBMISSION);
  const generatedDoc = document(generated, 'rev-2', S.ORBIT_GENERATED_BLOCK, 'rev-1');
  const queueRow = row(generated);
  const { result } = await gate(queueRow, {
    buildResolverInput: () => ({
      documents: [originalDoc, generatedDoc], revisionContents: { 'rev-1': original, 'rev-2': generated },
      originalRevisionId: 'rev-1', selectedRevisionId: 'rev-2',
      reviewRevisions: [createReviewRevisionState({ revisionId: 'rev-2', parentRevisionId: 'rev-1', reviewerIdentity: 'orbit:composer', validationStatus: 'approved', selectedRevisionId: 'rev-2' })],
    }),
  });
  assert.equal(result.outcome, O.READY_SHARED_WORKTREE);
  assert.equal(result.generatedGateSuppressed, true);
  assert.equal(result.effectiveContent.trim(), '');
  assert.equal(queueRow.content, generated);
});

test('public state excludes classifier confidence, hashes, offsets, and policy precedence', async () => {
  const { persisted } = await gate(row('Require a clean repository because for safety.'));
  const publicView = cleanWorktreeGatePublicState(persisted);
  const serialized = JSON.stringify(publicView);
  assert.doesNotMatch(serialized, /confidence|hash|utf8Byte|precedence/i);
  assert.equal(publicView.executionStarted, false);
  assert.ok(Array.isArray(publicView.resolutionHistory));
});

test('git cleanliness verifier includes tracked and untracked state and never cleans it', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-clean-gate-'));
  try {
    git(root, ['init']);
    git(root, ['config', 'core.hooksPath', '.git/hooks']);
    git(root, ['config', 'user.email', 'qa@orbit.local']);
    git(root, ['config', 'user.name', 'Orbit QA']);
    writeFileSync(join(root, 'tracked.txt'), 'base\n');
    git(root, ['add', '--', 'tracked.txt']);
    git(root, ['commit', '--no-verify', '-m', 'base']);
    assert.equal(verifyGitRepositoryClean(root).clean, true);
    writeFileSync(join(root, 'tracked.txt'), 'user change\n');
    writeFileSync(join(root, 'scratch.txt'), 'scratch\n');
    const dirty = verifyGitRepositoryClean(root);
    assert.equal(dirty.clean, false);
    assert.match(dirty.porcelain, /tracked\.txt/);
    assert.match(dirty.porcelain, /scratch\.txt/);
    assert.equal(verifyGitRepositoryClean(root).porcelain, dirty.porcelain);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
