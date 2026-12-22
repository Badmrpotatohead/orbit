import { execFileSync } from './instrumented-child-process.js';
import { randomUUID } from 'node:crypto';
import {
  CLEAN_WORKTREE_CLASSIFICATIONS,
  SOURCE_TYPES,
  createSourceDocument,
  hashRevisionContent,
  resolveCleanWorktreeRequirement,
  validateCleanWorktreeResolutionRecord,
} from './clean-worktree-requirement-resolver.js';

export const CLEAN_WORKTREE_GATE_OUTCOMES = Object.freeze({
  READY_SHARED_WORKTREE: 'READY_SHARED_WORKTREE',
  READY_REQUIRES_CLEAN_WORKTREE: 'READY_REQUIRES_CLEAN_WORKTREE',
  BLOCKED_NEEDS_CLEAN_TREE_REASON: 'BLOCKED_NEEDS_CLEAN_TREE_REASON',
  BLOCKED_NEEDS_USER_RESOLUTION: 'BLOCKED_NEEDS_USER_RESOLUTION',
  BLOCKED_CONFLICTING_REQUIREMENTS: 'BLOCKED_CONFLICTING_REQUIREMENTS',
  BLOCKED_REPOSITORY_NOT_CLEAN: 'BLOCKED_REPOSITORY_NOT_CLEAN',
  BLOCKED_INVALID_PROVENANCE: 'BLOCKED_INVALID_PROVENANCE',
  BLOCKED_INVALID_REVIEW_REVISION: 'BLOCKED_INVALID_REVIEW_REVISION',
});

export const CLEAN_WORKTREE_CONFIRMATION_COPY = 'This prompt says to stop when any file is changed, but it does not give a repository-wide technical reason. Orbit can protect unrelated work. Run without requiring a clean repository?';

export const CLEAN_WORKTREE_RESOLUTION_ACTIONS = Object.freeze([
  Object.freeze({ id: 'run-shared-worktree', label: 'Run with shared-worktree protection' }),
  Object.freeze({ id: 'go-back-and-edit', label: 'Go back and edit' }),
]);

export function createCleanWorktreeUserResolution(queueRow, metadataValue, actor = {}) {
  const metadata = parseMetadata(metadataValue);
  const revision = revisionForRow(queueRow, metadata);
  const at = actor.resolvedAt || new Date().toISOString();
  const record = {
    cleanWorktreeResolution: 'user-approved-ignore-unjustified-gate',
    requiresCleanWorktree: false,
    cleanWorktreeReason: null,
    resolvedBy: actor.resolvedBy || actor.userId || 'local-user',
    decidedBy: 'user',
    resolvedAt: at,
    createdAt: at,
    sourceRevisionId: revision.document.revisionId,
    originalRevisionId: revision.document.revisionId,
    resolutionRecordId: actor.resolutionRecordId || `cwru_${randomUUID()}`,
  };
  const validation = validateCleanWorktreeResolutionRecord(record);
  if (!validation.valid) return { ok: false, error: `Invalid resolution record: ${validation.reason}` };
  return { ok: true, metadata, record };
}

const READY = new Set([
  CLEAN_WORKTREE_GATE_OUTCOMES.READY_SHARED_WORKTREE,
  CLEAN_WORKTREE_GATE_OUTCOMES.READY_REQUIRES_CLEAN_WORKTREE,
]);

function parseMetadata(value) {
  if (!value) return {};
  if (typeof value === 'object') return { ...value };
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

function nowIso(context) {
  return typeof context.now === 'function' ? context.now().toISOString() : new Date().toISOString();
}

function revisionForRow(queueRow, metadata) {
  const content = String(queueRow?.content || '');
  const contentHash = hashRevisionContent(content);
  const stored = metadata.cleanWorktreeRevision;
  const revisionId = stored?.contentHash === contentHash && stored?.revisionId
    ? stored.revisionId
    : `user_${contentHash.slice(0, 24)}`;
  return {
    content,
    document: createSourceDocument({
      documentId: `queue-row:${queueRow?.id ?? 'unknown'}:user`,
      revisionId,
      parentRevisionId: stored?.contentHash && stored.contentHash !== contentHash ? stored.revisionId || null : null,
      sourceType: SOURCE_TYPES.ORIGINAL_USER_SUBMISSION,
      sourceIdentity: metadata.submittedBy || metadata.sourceNode || 'orbit-user',
      createdAt: stored?.contentHash === contentHash && stored?.createdAt ? stored.createdAt : (queueRow?.created_at || new Date(0).toISOString()),
      contentHash,
    }),
  };
}

function defaultResolverInput(queueRow, metadata, revision) {
  const provenance = metadata.cleanWorktreeProvenance;
  if (provenance?.originalRevisionId && Array.isArray(provenance.documents) && provenance.revisionContents) {
    return {
      ...provenance,
      previouslyResolvedUserDecision: metadata.cleanWorktreeResolutionRecord?.sourceRevisionId === provenance.originalRevisionId
        ? metadata.cleanWorktreeResolutionRecord
        : undefined,
      inheritedRootResolution: metadata.inheritedCleanWorktreeResolution || undefined,
    };
  }
  return {
    documents: [revision.document],
    revisionContents: { [revision.document.revisionId]: revision.content },
    originalRevisionId: revision.document.revisionId,
    selectedRevisionId: revision.document.revisionId,
    previouslyResolvedUserDecision: metadata.cleanWorktreeResolutionRecord?.sourceRevisionId === revision.document.revisionId
      ? metadata.cleanWorktreeResolutionRecord
      : undefined,
    inheritedRootResolution: metadata.inheritedCleanWorktreeResolution || undefined,
  };
}

function blockOutcome(resolution) {
  if (resolution.classification === CLEAN_WORKTREE_CLASSIFICATIONS.CONFLICTING_CLEAN_TREE_REQUIREMENTS) {
    return CLEAN_WORKTREE_GATE_OUTCOMES.BLOCKED_CONFLICTING_REQUIREMENTS;
  }
  const reason = String(resolution.cleanWorktreeReason || '');
  if (resolution.classification === CLEAN_WORKTREE_CLASSIFICATIONS.USER_CLEAN_TREE_AMBIGUOUS && !reason) {
    return CLEAN_WORKTREE_GATE_OUTCOMES.BLOCKED_NEEDS_CLEAN_TREE_REASON;
  }
  if (/immutable|provenance|hash|encoding|revision content|original user revision/i.test(reason)) {
    return CLEAN_WORKTREE_GATE_OUTCOMES.BLOCKED_INVALID_PROVENANCE;
  }
  if (/review revision|review state|reviewer/i.test(reason)) {
    return CLEAN_WORKTREE_GATE_OUTCOMES.BLOCKED_INVALID_REVIEW_REVISION;
  }
  if (/no technical reason|reason was supplied|missing.*reason/i.test(reason)) {
    return CLEAN_WORKTREE_GATE_OUTCOMES.BLOCKED_NEEDS_CLEAN_TREE_REASON;
  }
  return CLEAN_WORKTREE_GATE_OUTCOMES.BLOCKED_NEEDS_USER_RESOLUTION;
}

function explanationFor(outcome, resolution) {
  switch (outcome) {
    case CLEAN_WORKTREE_GATE_OUTCOMES.READY_SHARED_WORKTREE:
      return 'Orbit will preserve unrelated tracked and untracked work and enforce snapshots, ownership, safe staging, and commit validation.';
    case CLEAN_WORKTREE_GATE_OUTCOMES.READY_REQUIRES_CLEAN_WORKTREE:
      return `This task has a repository-wide technical reason for requiring a clean worktree: ${resolution.cleanWorktreeReason}`;
    case CLEAN_WORKTREE_GATE_OUTCOMES.BLOCKED_REPOSITORY_NOT_CLEAN:
      return 'This task requires a clean repository, and the repository currently contains changes. Orbit did not alter them.';
    case CLEAN_WORKTREE_GATE_OUTCOMES.BLOCKED_CONFLICTING_REQUIREMENTS:
      return 'The immutable prompt metadata and text contain conflicting clean-worktree requirements.';
    case CLEAN_WORKTREE_GATE_OUTCOMES.BLOCKED_INVALID_PROVENANCE:
      return 'Orbit could not verify the immutable source of the clean-worktree requirement.';
    case CLEAN_WORKTREE_GATE_OUTCOMES.BLOCKED_INVALID_REVIEW_REVISION:
      return 'The selected review revision is invalid; Orbit preserved the last valid ancestor.';
    case CLEAN_WORKTREE_GATE_OUTCOMES.BLOCKED_NEEDS_CLEAN_TREE_REASON:
      return 'A clean-worktree requirement is present, but it has no repository-wide technical reason.';
    default:
      return CLEAN_WORKTREE_CONFIRMATION_COPY;
  }
}

function publicState(outcome, resolution, extra = {}) {
  const blocked = !READY.has(outcome);
  return {
    outcome,
    explanation: explanationFor(outcome, resolution),
    originalRequirementSource: resolution.matchedSpans?.[0]?.sourceType || SOURCE_TYPES.ORIGINAL_USER_SUBMISSION,
    technicalReason: resolution.cleanWorktreeReason || null,
    availableActions: blocked ? CLEAN_WORKTREE_RESOLUTION_ACTIONS : [],
    executionStarted: false,
    selectedReviewRevision: resolution.revisionSelection?.selectedRevisionId || extra.selectedRevisionId || null,
    resolutionRecordId: resolution.resolutionRecordId || null,
    ...extra,
  };
}

function suppressGeneratedBlocks(content, spans) {
  let bytes = Buffer.from(String(content), 'utf8');
  const ordered = [...(spans || [])].sort((a, b) => b.utf8ByteStart - a.utf8ByteStart);
  for (const span of ordered) {
    bytes = Buffer.concat([bytes.subarray(0, span.utf8ByteStart), bytes.subarray(span.utf8ByteEnd)]);
  }
  return bytes.toString('utf8');
}

export function verifyGitRepositoryClean(projectRoot) {
  try {
    const output = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], {
      cwd: projectRoot,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { clean: output.length === 0, porcelain: output };
  } catch (error) {
    return { clean: false, invalid: true, error: error?.message || String(error) };
  }
}

async function persistGate(queueRow, metadata, revision, state, resolution, context) {
  const history = Array.isArray(metadata.cleanWorktreeResolutionHistory)
    ? [...metadata.cleanWorktreeResolutionHistory]
    : [];
  if (!history.some(entry => entry.resolutionRecordId === state.resolutionRecordId && entry.outcome === state.outcome)) {
    history.push({
      outcome: state.outcome,
      resolutionRecordId: state.resolutionRecordId,
      sourceRevisionId: revision.document.revisionId,
      selectedReviewRevision: state.selectedReviewRevision,
      recordedAt: nowIso(context),
    });
  }
  const next = {
    ...metadata,
    cleanWorktreeRevision: {
      revisionId: revision.document.revisionId,
      parentRevisionId: revision.document.parentRevisionId,
      contentHash: revision.document.contentHash,
      createdAt: revision.document.createdAt,
    },
    cleanWorktreeGate: state,
    cleanWorktreeResolutionHistory: history,
    cleanWorktreeTechnicalDetails: {
      classifierVersion: resolution.classifierVersion,
      classification: resolution.classification,
      diagnosticConfidence: resolution.diagnosticConfidence,
      provenanceHashes: resolution.matchedSpans?.map(span => span.normalizedMatchHash) || [],
    },
  };
  if (typeof context.persistMetadata === 'function') await context.persistMetadata(queueRow, next);
  return next;
}

export async function resolveCleanWorktreeBeforeExecution(queueRow, executionContext = {}) {
  const metadata = parseMetadata(queueRow?.metadata);
  const revision = revisionForRow(queueRow, metadata);
  const storedGate = metadata.cleanWorktreeGate;
  if (storedGate?.sourceRevisionId === revision.document.revisionId
      && storedGate?.outcome === CLEAN_WORKTREE_GATE_OUTCOMES.READY_SHARED_WORKTREE) {
    return { ...storedGate, metadata, effectiveContent: queueRow.content, cached: true };
  }

  const resolverInput = typeof executionContext.buildResolverInput === 'function'
    ? executionContext.buildResolverInput(queueRow, metadata, revision)
    : defaultResolverInput(queueRow, metadata, revision);
  const resolution = resolveCleanWorktreeRequirement(resolverInput);

  if (resolution.classification === CLEAN_WORKTREE_CLASSIFICATIONS.REVIEWER_ADDED_BLANKET_GATE) {
    const invalidRevisionId = resolution.revisionSelection?.invalidRevisionId || null;
    const invalidDocument = resolverInput.documents?.find(document => document.revisionId === invalidRevisionId);
    const selectedAncestor = invalidDocument?.parentRevisionId || resolution.revisionSelection?.selectedRevisionId || null;
    const outcome = selectedAncestor
      ? CLEAN_WORKTREE_GATE_OUTCOMES.READY_SHARED_WORKTREE
      : CLEAN_WORKTREE_GATE_OUTCOMES.BLOCKED_INVALID_REVIEW_REVISION;
    const state = publicState(outcome, resolution, {
      sourceRevisionId: revision.document.revisionId,
      invalidReviewRevision: invalidRevisionId,
      selectedReviewRevision: selectedAncestor,
    });
    const next = await persistGate(queueRow, metadata, revision, state, resolution, executionContext);
    return { ...state, metadata: next, effectiveContent: queueRow.content, resolution };
  }

  if (resolution.classification === CLEAN_WORKTREE_CLASSIFICATIONS.ORBIT_GENERATED_BLANKET_GATE) {
    const state = publicState(CLEAN_WORKTREE_GATE_OUTCOMES.READY_SHARED_WORKTREE, resolution, {
      sourceRevisionId: revision.document.revisionId,
      generatedGateSuppressed: true,
      remediationFindings: resolution.findings || [],
    });
    const next = await persistGate(queueRow, metadata, revision, state, resolution, executionContext);
    return { ...state, metadata: next, effectiveContent: suppressGeneratedBlocks(queueRow.content, resolution.matchedSpans), resolution };
  }

  if (resolution.blocking) {
    const outcome = blockOutcome(resolution);
    const state = publicState(outcome, resolution, { sourceRevisionId: revision.document.revisionId });
    const next = await persistGate(queueRow, metadata, revision, state, resolution, executionContext);
    return { ...state, metadata: next, effectiveContent: queueRow.content, resolution };
  }

  const requiresClean = resolution.requiresCleanWorktree === true;
  let outcome = requiresClean
    ? CLEAN_WORKTREE_GATE_OUTCOMES.READY_REQUIRES_CLEAN_WORKTREE
    : CLEAN_WORKTREE_GATE_OUTCOMES.READY_SHARED_WORKTREE;
  let repositoryState = null;
  if (requiresClean) {
    const verify = executionContext.verifyRepositoryClean || verifyGitRepositoryClean;
    repositoryState = await verify(executionContext.projectRoot);
    if (!repositoryState?.clean) outcome = repositoryState?.invalid
      ? CLEAN_WORKTREE_GATE_OUTCOMES.BLOCKED_INVALID_PROVENANCE
      : CLEAN_WORKTREE_GATE_OUTCOMES.BLOCKED_REPOSITORY_NOT_CLEAN;
  }
  const state = publicState(outcome, resolution, {
    sourceRevisionId: revision.document.revisionId,
    cleanVerifiedAt: requiresClean && repositoryState?.clean ? nowIso(executionContext) : null,
  });
  const next = await persistGate(queueRow, metadata, revision, state, resolution, executionContext);
  return { ...state, metadata: next, effectiveContent: queueRow.content, resolution, repositoryState };
}

export function applyCleanWorktreeUserResolution(queueRow, action, actor = {}) {
  const metadata = parseMetadata(queueRow?.metadata);
  const revision = revisionForRow(queueRow, metadata);
  const gate = metadata.cleanWorktreeGate;
  if (!gate || gate.sourceRevisionId !== revision.document.revisionId) {
    return { ok: false, error: 'The prompt revision changed. Run the resolver again before applying a decision.' };
  }
  const at = actor.resolvedAt || new Date().toISOString();
  if (action === 'go-back-and-edit') {
    return {
      ok: true,
      status: 'pending_review',
      metadata: {
        ...metadata,
        cleanWorktreeGate: null,
        cleanWorktreeEditRequestedAt: at,
        cleanWorktreeOriginalRevisionId: revision.document.revisionId,
      },
    };
  }
  if (action !== 'run-shared-worktree') return { ok: false, error: `Unsupported clean-worktree action '${action}'.` };
  const created = createCleanWorktreeUserResolution(queueRow, metadata, { ...actor, resolvedAt: at });
  if (!created.ok) return created;
  const { record } = created;
  return {
    ok: true,
    status: 'pending',
    metadata: {
      ...metadata,
      cleanWorktreeResolutionRecord: record,
      cleanWorktreeGate: null,
      cleanWorktreeResolutionHistory: [
        ...(Array.isArray(metadata.cleanWorktreeResolutionHistory) ? metadata.cleanWorktreeResolutionHistory : []),
        { ...record, action: 'run-shared-worktree' },
      ],
    },
    record,
  };
}

export function inheritCleanWorktreeResolution(rootMetadata, childMetadata = {}) {
  const root = parseMetadata(rootMetadata);
  const child = parseMetadata(childMetadata);
  const record = root.cleanWorktreeResolutionRecord || root.inheritedCleanWorktreeResolution;
  return record ? { ...child, inheritedCleanWorktreeResolution: record } : child;
}

export function cleanWorktreeGatePublicState(metadata) {
  const parsed = parseMetadata(metadata);
  const gate = parsed.cleanWorktreeGate;
  if (!gate) return null;
  const { outcome, explanation, originalRequirementSource, technicalReason, availableActions,
    executionStarted, selectedReviewRevision, resolutionRecordId, sourceRevisionId } = gate;
  return { outcome, explanation, originalRequirementSource, technicalReason, availableActions,
    executionStarted, selectedReviewRevision, resolutionRecordId, sourceRevisionId,
    resolutionHistory: parsed.cleanWorktreeResolutionHistory || [] };
}
