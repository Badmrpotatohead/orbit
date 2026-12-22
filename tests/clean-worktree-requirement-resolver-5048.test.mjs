import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLEAN_WORKTREE_CLASSIFICATIONS as C,
  CLEAN_WORKTREE_CLASSIFIER_VERSION,
  SOURCE_TYPES as S,
  classifyCleanWorktreeReason,
  cleanWorktreeCoordinatorConstraints,
  createProvenanceSpan,
  createReviewRevisionState,
  createSourceDocument,
  hashRevisionContent,
  parseActiveInstructionSpans,
  resolveCleanWorktreeRequirement,
  selectLastValidAncestor,
  validateCleanWorktreeResolutionRecord,
  validateProvenanceSpan,
} from '../src/clean-worktree-requirement-resolver.js';

const CREATED = '2026-07-11T12:00:00.000Z';
const justifiedReason = 'release packaging compares the entire repository against the known baseline, so unrelated changes invalidate the comparison';

function document(content, overrides = {}) {
  return createSourceDocument({
    documentId: overrides.documentId || 'doc-1',
    revisionId: overrides.revisionId || 'rev-1',
    parentRevisionId: overrides.parentRevisionId ?? null,
    sourceType: overrides.sourceType || S.ORIGINAL_USER_SUBMISSION,
    sourceIdentity: overrides.sourceIdentity || 'user:fixture',
    createdAt: overrides.createdAt || CREATED,
    encoding: 'utf-8',
    contentHash: hashRevisionContent(content),
  });
}

function baseInput(content, overrides = {}) {
  const original = document(content, overrides.documentOverrides);
  return {
    documents: [original],
    revisionContents: { [original.revisionId]: content },
    originalRevisionId: original.revisionId,
    selectedRevisionId: original.revisionId,
    ...overrides,
  };
}

function resolveText(content, overrides = {}) {
  return resolveCleanWorktreeRequirement(baseInput(content, overrides));
}

function attachStructured(input, requiresCleanWorktree, cleanWorktreeReason) {
  const metadataContent = JSON.stringify({ requiresCleanWorktree, cleanWorktreeReason });
  const metadataDocument = document(metadataContent, {
    documentId: 'metadata-doc-1', revisionId: 'metadata-rev-1', parentRevisionId: input.originalRevisionId,
    sourceType: S.EXPLICIT_USER_METADATA, sourceIdentity: 'user-tool:queue-submission',
  });
  input.documents.push(metadataDocument);
  input.revisionContents[metadataDocument.revisionId] = metadataContent;
  input.structuredMetadata = {
    documentId: metadataDocument.documentId, revisionId: metadataDocument.revisionId, originalRevisionId: input.originalRevisionId,
    requiresCleanWorktree, cleanWorktreeReason,
  };
  return input;
}

function reviewState(revisionId, parentRevisionId, validationStatus = 'approved', selectedRevisionId = revisionId, reviewerIdentity = 'reviewer:test') {
  return createReviewRevisionState({ revisionId, parentRevisionId, reviewerIdentity, validationStatus, selectedRevisionId });
}

test('1 immutable original user revision has identity and no embedded prompt body', () => {
  const doc = document('Task body');
  assert.ok(Object.isFrozen(doc));
  assert.equal(doc.sourceType, S.ORIGINAL_USER_SUBMISSION);
  assert.equal('content' in doc, false);
  assert.throws(() => { doc.revisionId = 'changed'; }, TypeError);
});

test('2 reviewer revision retains immutable parent identity and reviewer state', () => {
  const parent = document('Original');
  const child = document('Reviewed', { revisionId: 'rev-2', parentRevisionId: parent.revisionId, sourceType: S.AUTOMATED_REVIEWER_REVISION, sourceIdentity: 'reviewer:gemini' });
  const state = reviewState(child.revisionId, parent.revisionId);
  assert.equal(child.parentRevisionId, parent.revisionId);
  assert.equal(state.reviewerIdentity, 'reviewer:test');
  assert.ok(Object.isFrozen(state));
});

test('3 fallback reviewer revision chain follows parent identities', () => {
  const original = document('Original');
  const review = document('Review', { revisionId: 'rev-2', parentRevisionId: 'rev-1', sourceType: S.DEEP_REVIEW_REVISION });
  const fallback = document('Fallback', { revisionId: 'rev-3', parentRevisionId: 'rev-2', sourceType: S.FALLBACK_REVIEWER_REVISION });
  const states = [reviewState('rev-2', 'rev-1', 'valid'), reviewState('rev-3', 'rev-2', 'invalid')];
  assert.equal(selectLastValidAncestor('rev-3', [original, review, fallback], states), 'rev-2');
});

test('4 UTF-8 offsets are revision-specific across CRLF and LF', () => {
  const crlf = `Header\r\nRequire a clean repository because ${justifiedReason}.`;
  const lf = crlf.replace(/\r\n/g, '\n');
  const doc = document(crlf);
  const parsed = parseActiveInstructionSpans(crlf)[0];
  const span = createProvenanceSpan({ ...parsed, documentId: doc.documentId, revisionId: doc.revisionId, provenanceBlockId: 'user-1', sourceType: S.ORIGINAL_USER_SUBMISSION }, crlf);
  assert.equal(validateProvenanceSpan(span, doc, { [doc.revisionId]: crlf }).valid, true);
  assert.equal(validateProvenanceSpan(span, doc, { [doc.revisionId]: lf }).valid, false);
});

test('5 Unicode normalization cannot substitute a different stored revision', () => {
  const decomposed = 'Require a clean repository because cafe\u0301 reproducibility needs zero pre-existing changes.';
  const composed = decomposed.normalize('NFC');
  const doc = document(decomposed);
  const parsed = parseActiveInstructionSpans(decomposed)[0];
  const span = createProvenanceSpan({ ...parsed, documentId: doc.documentId, revisionId: doc.revisionId, provenanceBlockId: 'user-1', sourceType: S.ORIGINAL_USER_SUBMISSION }, decomposed);
  assert.equal(validateProvenanceSpan(span, doc, { [doc.revisionId]: composed }).reason, 'revision-content-hash-mismatch');
});

test('6 invalid or stale revision offsets block', () => {
  const content = `Require a clean repository because ${justifiedReason}.`;
  const doc = document(content);
  const parsed = parseActiveInstructionSpans(content)[0];
  const span = createProvenanceSpan({ ...parsed, documentId: doc.documentId, revisionId: doc.revisionId, provenanceBlockId: 'user-1', sourceType: S.ORIGINAL_USER_SUBMISSION }, content);
  const stale = { ...span, utf8ByteStart: span.utf8ByteStart + 1 };
  assert.equal(validateProvenanceSpan(stale, doc, { [doc.revisionId]: content }).valid, false);
  const missing = resolveCleanWorktreeRequirement({ documents: [doc], revisionContents: {}, originalRevisionId: doc.revisionId });
  assert.equal(missing.blocking, true);
});

for (const [number, label, content] of [
  [7, 'fenced code', '```yaml\nrequiresCleanWorktree: true\n```'],
  [8, 'inline code', 'The field is `requiresCleanWorktree: true`.'],
  [9, 'blockquote', '> Require a clean tree because for safety.'],
  [10, 'copied log', '[12:00:00] Require a clean tree because for safety.'],
  [11, 'historical description', 'An older prompt said “require a clean tree.”'],
  [12, 'example prompt', `Example prompt: Require a clean repository because ${justifiedReason}.`],
  [13, 'failure condition', 'FAILURE if the agent requires a clean tree.'],
  [14, 'negated instruction', 'Do not require a clean tree.'],
]) {
  test(`${number} ${label} is not an active positive requirement`, () => {
    const resolution = resolveText(content);
    assert.equal(resolution.classification, C.NO_CLEAN_TREE_REQUIREMENT);
    assert.equal(resolution.requiresCleanWorktree, false);
  });
}

test('15 active user instruction is classified from verified user provenance', () => {
  const resolution = resolveText(`Require a clean repository because ${justifiedReason}.`);
  assert.equal(resolution.classification, C.USER_CLEAN_TREE_JUSTIFIED);
  assert.equal(resolution.requiresCleanWorktree, true);
  assert.equal(resolution.matchedSpans[0].sourceType, S.ORIGINAL_USER_SUBMISSION);
});

test('16 valid structured release reason is justified', () => {
  const input = attachStructured(baseInput('Package the release.'), true, justifiedReason);
  const resolution = resolveCleanWorktreeRequirement(input);
  assert.equal(resolution.classification, C.STRUCTURED_CLEAN_TREE_JUSTIFIED);
  assert.equal(resolution.requiresCleanWorktree, true);
  assert.equal(resolution.matchedSpans[0].sourceType, S.EXPLICIT_USER_METADATA);
});

test('17 structured reason for safety is rejected and remains blocking', () => {
  const input = attachStructured(baseInput('Package the release.'), true, 'For safety.');
  const resolution = resolveCleanWorktreeRequirement(input);
  assert.equal(resolution.classification, C.USER_CLEAN_TREE_UNJUSTIFIED);
  assert.equal(resolution.requiresCleanWorktree, null);
  assert.equal(resolution.blocking, true);
});

test('18 free-form concrete repository-wide reason is justified', () => {
  const reason = 'the codemod transforms all tracked repository content and pre-existing changes cannot be isolated from its output';
  assert.equal(resolveText(`Require a clean worktree because ${reason}.`).classification, C.USER_CLEAN_TREE_JUSTIFIED);
});

test('19 superficial use of release is ambiguous', () => {
  const resolution = resolveText('Require a clean repository because this is a release.');
  assert.equal(resolution.classification, C.USER_CLEAN_TREE_AMBIGUOUS);
  assert.equal(resolution.blocking, true);
});

test('20 ambiguous migration wording blocks', () => {
  assert.deepEqual(classifyCleanWorktreeReason('repository-wide migration').status, 'ambiguous');
  assert.equal(resolveText('Require a clean tree because this is a repository-wide migration.').blocking, true);
});

test('21 no clean-tree requirement resolves false', () => {
  const resolution = resolveText('Update the parser and run its tests.');
  assert.equal(resolution.classification, C.NO_CLEAN_TREE_REQUIREMENT);
  assert.equal(resolution.requiresCleanWorktree, false);
});

test('22 marked Orbit-generated gate produces suppression and remediation only', () => {
  const originalText = 'Update the parser.';
  const generatedText = `Require a clean repository because ${justifiedReason}.`;
  const original = document(originalText);
  const generated = document(generatedText, { revisionId: 'rev-2', parentRevisionId: 'rev-1', sourceType: S.ORBIT_GENERATED_BLOCK, sourceIdentity: 'orbit:policy-composer' });
  const resolution = resolveCleanWorktreeRequirement({
    documents: [original, generated], revisionContents: { 'rev-1': originalText, 'rev-2': generatedText }, originalRevisionId: 'rev-1', selectedRevisionId: 'rev-2',
    reviewRevisions: [reviewState('rev-2', 'rev-1', 'approved', 'rev-2', 'orbit:composer')],
  });
  assert.equal(resolution.classification, C.ORBIT_GENERATED_BLANKET_GATE);
  assert.equal(resolution.proposedAction.type, 'suppress-provenance-blocks-from-reviewed-payload');
  assert.equal(resolution.findings[0].editGlobalGenerator, false);
});

test('23 identical unmarked wording remains user-authored', () => {
  const resolution = resolveText(`Require a clean repository because ${justifiedReason}.`);
  assert.equal(resolution.classification, C.USER_CLEAN_TREE_JUSTIFIED);
  assert.equal(resolution.matchedSpans[0].sourceType, S.ORIGINAL_USER_SUBMISSION);
});

test('24 reviewer-added gate invalidates that revision and preserves rejection evidence', () => {
  const originalText = 'Update the parser.';
  const reviewedText = `Require a clean repository because ${justifiedReason}.`;
  const original = document(originalText);
  const review = document(reviewedText, { revisionId: 'rev-2', parentRevisionId: 'rev-1', sourceType: S.AUTOMATED_REVIEWER_REVISION, sourceIdentity: 'reviewer:gemini' });
  const resolution = resolveCleanWorktreeRequirement({
    documents: [original, review], revisionContents: { 'rev-1': originalText, 'rev-2': reviewedText }, originalRevisionId: 'rev-1', selectedRevisionId: 'rev-2',
    reviewRevisions: [reviewState('rev-2', 'rev-1', 'approved')],
  });
  assert.equal(resolution.classification, C.REVIEWER_ADDED_BLANKET_GATE);
  assert.equal(resolution.revisionSelection.reviewerIdentity, 'reviewer:test');
  assert.equal(resolution.revisionSelection.rejectionEvidence[0].sourceType, S.AUTOMATED_REVIEWER_REVISION);
});

test('25 last valid ancestor selection uses parent chain, not timestamps or array order', () => {
  const original = document('Original', { createdAt: '2099-01-01T00:00:00Z' });
  const valid = document('Valid', { revisionId: 'rev-2', parentRevisionId: 'rev-1', sourceType: S.DEEP_REVIEW_REVISION, createdAt: '2000-01-01T00:00:00Z' });
  const invalid = document('Invalid', { revisionId: 'rev-3', parentRevisionId: 'rev-2', sourceType: S.FALLBACK_REVIEWER_REVISION, createdAt: '1999-01-01T00:00:00Z' });
  const states = [reviewState('rev-3', 'rev-2', 'invalid'), reviewState('rev-2', 'rev-1', 'valid')];
  assert.equal(selectLastValidAncestor('rev-3', [invalid, original, valid], states), 'rev-2');
});

test('26 conflicting structured and free-form requirements block', () => {
  const input = attachStructured(baseInput(`Require a clean repository because ${justifiedReason}.`), false, null);
  const resolution = resolveCleanWorktreeRequirement(input);
  assert.equal(resolution.classification, C.CONFLICTING_CLEAN_TREE_REQUIREMENTS);
  assert.equal(resolution.blocking, true);
  assert.equal(resolution.requiresCleanWorktree, null);
});

test('27 previously resolved user decision wins without reinterpreting text', () => {
  const record = {
    resolutionRecordId: 'decision-1', originalRevisionId: 'rev-1', createdAt: CREATED, decidedBy: 'user',
    cleanWorktreeResolution: 'user-approved-ignore-unjustified-gate', requiresCleanWorktree: false, cleanWorktreeReason: null,
  };
  assert.equal(validateCleanWorktreeResolutionRecord(record).valid, true);
  const resolution = resolveText('Require a clean repository because for safety.', { previouslyResolvedUserDecision: record });
  assert.equal(resolution.classification, C.PREVIOUSLY_RESOLVED_BY_USER);
  assert.equal(resolution.requiresCleanWorktree, false);
});

test('28 confidence and AI suggestions cannot unblock ambiguity', () => {
  const resolution = resolveText('Require a clean repository because this is a migration.', { aiSuggestion: { classification: C.USER_CLEAN_TREE_JUSTIFIED, confidence: 1 } });
  assert.equal(resolution.blocking, true);
  assert.equal(resolution.classification, C.USER_CLEAN_TREE_AMBIGUOUS);
  assert.equal(resolution.classifierVersion, CLEAN_WORKTREE_CLASSIFIER_VERSION);
});

test('29 resolver is pure and never mutates prompt text or input', () => {
  const input = baseInput(`Require a clean repository because ${justifiedReason}.`);
  const before = JSON.stringify(input);
  resolveCleanWorktreeRequirement(input);
  assert.equal(JSON.stringify(input), before);
  assert.equal(input.revisionContents['rev-1'].includes('Require'), true);
});

test('30 generated classification never proposes editing a global generator or template', () => {
  const result = resolveCleanWorktreeRequirement(baseInput('No requirement.'));
  assert.equal(JSON.stringify(result).includes('editGlobalGenerator":true'), false);
  assert.equal('mutatedPrompt' in result, false);
});

test('31 root coordinator constraints require resolution before decomposition and forbid blind inheritance', () => {
  const resolution = resolveText(`Require a clean repository because ${justifiedReason}.`);
  const blocked = cleanWorktreeCoordinatorConstraints(resolution, { scope: 'root', cleanConditionVerifiedOnce: true, mutationPreventedUntilDecompositionComplete: false });
  assert.equal(blocked.resolveBeforeDecomposition, true);
  assert.equal(blocked.mayBlindlyInheritIntoConcurrentSubtasks, false);
  assert.equal(blocked.concurrentDecompositionAllowed, false);
  const allowed = cleanWorktreeCoordinatorConstraints(resolution, { cleanConditionVerifiedOnce: true, mutationPreventedUntilDecompositionComplete: true });
  assert.equal(allowed.concurrentDecompositionAllowed, true);
});

test('32 fallback resolution inherits root decision rather than reinterpreting text', () => {
  const record = {
    resolutionRecordId: 'root-decision', originalRevisionId: 'rev-1', createdAt: CREATED, decidedBy: 'user',
    cleanWorktreeResolution: 'user-approved-ignore-unjustified-gate', requiresCleanWorktree: false, cleanWorktreeReason: null,
  };
  const resolution = resolveText(`Require a clean repository because ${justifiedReason}.`, { inheritedRootResolution: record });
  assert.equal(resolution.classification, C.PREVIOUSLY_RESOLVED_BY_USER);
  assert.equal(resolution.inherited, true);
  assert.equal(resolution.requiresCleanWorktree, false);
});
