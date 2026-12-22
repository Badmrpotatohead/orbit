import { createHash } from 'node:crypto';

export const CLEAN_WORKTREE_CLASSIFIER_VERSION = '1.0.0';

export const SOURCE_TYPES = Object.freeze({
  ORIGINAL_USER_SUBMISSION: 'original-user-submission',
  EXPLICIT_USER_METADATA: 'explicit-user-metadata',
  ORBIT_GENERATED_BLOCK: 'orbit-generated-block',
  AUTOMATED_REVIEWER_REVISION: 'automated-reviewer-revision',
  DEEP_REVIEW_REVISION: 'deep-review-revision',
  FALLBACK_REVIEWER_REVISION: 'fallback-reviewer-revision',
  MANUAL_USER_REVISION: 'manual-user-revision',
  RECOVERED_IMPORTED_REVISION: 'recovered-imported-revision',
});

export const CLEAN_WORKTREE_CLASSIFICATIONS = Object.freeze({
  NO_CLEAN_TREE_REQUIREMENT: 'NO_CLEAN_TREE_REQUIREMENT',
  STRUCTURED_CLEAN_TREE_JUSTIFIED: 'STRUCTURED_CLEAN_TREE_JUSTIFIED',
  USER_CLEAN_TREE_JUSTIFIED: 'USER_CLEAN_TREE_JUSTIFIED',
  USER_CLEAN_TREE_UNJUSTIFIED: 'USER_CLEAN_TREE_UNJUSTIFIED',
  USER_CLEAN_TREE_AMBIGUOUS: 'USER_CLEAN_TREE_AMBIGUOUS',
  ORBIT_GENERATED_BLANKET_GATE: 'ORBIT_GENERATED_BLANKET_GATE',
  REVIEWER_ADDED_BLANKET_GATE: 'REVIEWER_ADDED_BLANKET_GATE',
  CONFLICTING_CLEAN_TREE_REQUIREMENTS: 'CONFLICTING_CLEAN_TREE_REQUIREMENTS',
  PREVIOUSLY_RESOLVED_BY_USER: 'PREVIOUSLY_RESOLVED_BY_USER',
});

const USER_SOURCES = new Set([
  SOURCE_TYPES.ORIGINAL_USER_SUBMISSION,
  SOURCE_TYPES.EXPLICIT_USER_METADATA,
  SOURCE_TYPES.MANUAL_USER_REVISION,
]);
const REVIEWER_SOURCES = new Set([
  SOURCE_TYPES.AUTOMATED_REVIEWER_REVISION,
  SOURCE_TYPES.DEEP_REVIEW_REVISION,
  SOURCE_TYPES.FALLBACK_REVIEWER_REVISION,
]);
const VALID_SOURCE_TYPES = new Set(Object.values(SOURCE_TYPES));
const VALIDATION_STATES = new Set(['pending', 'valid', 'approved', 'invalid', 'rejected']);
const VALID_USER_DECISIONS = new Set(['require-clean-worktree', 'user-approved-ignore-unjustified-gate']);

const sha256 = value => createHash('sha256').update(value).digest('hex');
const normalizeMatch = value => String(value).normalize('NFC').toLocaleLowerCase('en-US').replace(/\s+/g, ' ').trim();
const byteLength = value => Buffer.byteLength(value, 'utf8');

function immutable(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) immutable(child);
  return Object.freeze(value);
}

function requireString(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be a non-empty string.`);
  return value;
}

export function hashRevisionContent(content) {
  return sha256(Buffer.from(String(content), 'utf8'));
}

export function createSourceDocument(input) {
  const sourceType = requireString(input?.sourceType, 'sourceType');
  if (!VALID_SOURCE_TYPES.has(sourceType)) throw new Error(`Unsupported sourceType: ${sourceType}`);
  const document = {
    documentId: requireString(input.documentId, 'documentId'),
    revisionId: requireString(input.revisionId, 'revisionId'),
    parentRevisionId: input.parentRevisionId == null ? null : requireString(input.parentRevisionId, 'parentRevisionId'),
    sourceType,
    sourceIdentity: requireString(input.sourceIdentity, 'sourceIdentity'),
    createdAt: requireString(input.createdAt, 'createdAt'),
    encoding: input.encoding || 'utf-8',
    contentHash: requireString(input.contentHash, 'contentHash'),
  };
  if (document.encoding.toLowerCase() !== 'utf-8') throw new Error('Only exact UTF-8 revisions are supported.');
  if (!/^[a-f0-9]{64}$/i.test(document.contentHash)) throw new Error('contentHash must be a SHA-256 hex digest.');
  return immutable(document);
}

export function createReviewRevisionState(input) {
  const state = {
    revisionId: requireString(input?.revisionId, 'revisionId'),
    parentRevisionId: input.parentRevisionId == null ? null : requireString(input.parentRevisionId, 'parentRevisionId'),
    reviewerIdentity: requireString(input.reviewerIdentity, 'reviewerIdentity'),
    validationStatus: requireString(input.validationStatus, 'validationStatus'),
    selectedRevisionId: input.selectedRevisionId == null ? null : requireString(input.selectedRevisionId, 'selectedRevisionId'),
  };
  if (!VALIDATION_STATES.has(state.validationStatus)) throw new Error(`Unsupported validationStatus: ${state.validationStatus}`);
  return immutable(state);
}

function contentFor(revisionContents, revisionId) {
  const content = revisionContents instanceof Map ? revisionContents.get(revisionId) : revisionContents?.[revisionId];
  return typeof content === 'string' ? content : null;
}

function validateRevision(document, revisionContents) {
  const content = contentFor(revisionContents, document.revisionId);
  if (content == null) return { valid: false, reason: 'missing-revision-content' };
  if (hashRevisionContent(content) !== document.contentHash) return { valid: false, reason: 'revision-content-hash-mismatch' };
  return { valid: true, content };
}

function byteSlice(content, start, end) {
  const bytes = Buffer.from(content, 'utf8');
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > bytes.length) return null;
  const slice = bytes.subarray(start, end);
  const decoded = slice.toString('utf8');
  if (!slice.equals(Buffer.from(decoded, 'utf8'))) return null;
  return decoded;
}

function contextHash(content, start, end) {
  const bytes = Buffer.from(content, 'utf8');
  return sha256(bytes.subarray(Math.max(0, start - 32), Math.min(bytes.length, end + 32)));
}

export function createProvenanceSpan(input, content) {
  const matched = byteSlice(String(content), input?.utf8ByteStart, input?.utf8ByteEnd);
  if (matched == null) throw new Error('Span offsets do not resolve to exact UTF-8 boundaries.');
  const sourceType = requireString(input.sourceType, 'sourceType');
  if (!VALID_SOURCE_TYPES.has(sourceType)) throw new Error(`Unsupported sourceType: ${sourceType}`);
  return immutable({
    documentId: requireString(input.documentId, 'documentId'),
    revisionId: requireString(input.revisionId, 'revisionId'),
    encoding: input.encoding || 'utf-8',
    utf8ByteStart: input.utf8ByteStart,
    utf8ByteEnd: input.utf8ByteEnd,
    normalizedMatchHash: input.normalizedMatchHash || sha256(normalizeMatch(matched)),
    provenanceBlockId: requireString(input.provenanceBlockId, 'provenanceBlockId'),
    surroundingContextHash: input.surroundingContextHash || contextHash(String(content), input.utf8ByteStart, input.utf8ByteEnd),
    sourceType,
  });
}

export function validateProvenanceSpan(span, document, revisionContents) {
  if (!span || !document || span.documentId !== document.documentId || span.revisionId !== document.revisionId) {
    return { valid: false, reason: 'document-or-revision-mismatch' };
  }
  if (String(span.encoding).toLowerCase() !== 'utf-8' || String(document.encoding).toLowerCase() !== 'utf-8') {
    return { valid: false, reason: 'encoding-mismatch' };
  }
  const revision = validateRevision(document, revisionContents);
  if (!revision.valid) return revision;
  const matchedText = byteSlice(revision.content, span.utf8ByteStart, span.utf8ByteEnd);
  if (matchedText == null) return { valid: false, reason: 'invalid-utf8-byte-offsets' };
  if (sha256(normalizeMatch(matchedText)) !== span.normalizedMatchHash) return { valid: false, reason: 'normalized-match-hash-mismatch' };
  if (contextHash(revision.content, span.utf8ByteStart, span.utf8ByteEnd) !== span.surroundingContextHash) {
    return { valid: false, reason: 'surrounding-context-hash-mismatch' };
  }
  return { valid: true, matchedText };
}

function lineByteRanges(content) {
  const lines = [];
  let charStart = 0;
  for (const match of content.matchAll(/.*(?:\r\n|\n|\r|$)/g)) {
    if (!match[0]) continue;
    const raw = match[0];
    const text = raw.replace(/(?:\r\n|\n|\r)$/, '');
    lines.push({ text, start: byteLength(content.slice(0, charStart)), end: byteLength(content.slice(0, charStart + text.length)) });
    charStart += raw.length;
  }
  return lines;
}

function maskInlineCode(text) {
  return text.replace(/`[^`]*`/g, match => ' '.repeat(match.length));
}

const CLEAN_LANGUAGE = /\b(?:clean\s+(?:git\s+)?(?:worktree|working\s+tree|repository|repo|tree)|zero\s+pre[- ]existing\s+changes|no\s+pre[- ]existing\s+changes|requiresCleanWorktree\s*:\s*true)\b/i;
const NEGATED_CLEAN = /\b(?:do\s+not|don't|must\s+not|should\s+not|never|without)\s+(?:require|requiring|enforce|enforcing|need|needing|start(?:ing)?\s+with)\b[^.\n]{0,60}\bclean\b/i;
const HISTORICAL = /\b(?:older|previous|past|historical|formerly|used\s+to|once)\b[^.\n]{0,80}\b(?:prompt|instruction|require|said|requested)\b/i;
const EXAMPLE_OR_LOG = /^\s*(?:example(?:\s+prompt)?|sample|copied\s+log|log|output|review\s+commentary)\s*:/i;
const FAILURE_LINE = /^\s*(?:[-*]\s*)?FAIL(?:URE)?\b/i;
const COPIED_LOG_LINE = /^\s*(?:\[[^\]]+\]\s+|(?:stdout|stderr|INFO|WARN|ERROR)\b)/i;

export function parseActiveInstructionSpans(content) {
  const spans = [];
  let fenced = false;
  let inactiveSection = false;
  for (const line of lineByteRanges(String(content))) {
    const trimmed = line.text.trim();
    if (/^\s*(```|~~~)/.test(line.text)) {
      fenced = !fenced;
      continue;
    }
    if (/^#{1,6}\s+/.test(line.text)) {
      const heading = line.text.replace(/^#{1,6}\s+/, '').trim();
      inactiveSection = /\b(?:failure\s+conditions?|examples?|histor(?:y|ical)|copied\s+logs?|review\s+commentary|quoted\s+prompts?)\b/i.test(heading);
      continue;
    }
    if (fenced || inactiveSection || !trimmed || /^\s*>/.test(line.text) || FAILURE_LINE.test(line.text) || EXAMPLE_OR_LOG.test(line.text) || COPIED_LOG_LINE.test(line.text)) continue;
    const masked = maskInlineCode(line.text);
    if (!CLEAN_LANGUAGE.test(masked) || NEGATED_CLEAN.test(masked) || HISTORICAL.test(masked)) continue;
    const match = masked.match(CLEAN_LANGUAGE);
    if (!match) continue;
    const sentenceStart = Math.max(0, masked.lastIndexOf('.', match.index) + 1);
    const nextPeriod = masked.indexOf('.', match.index);
    const sentenceEnd = nextPeriod < 0 ? line.text.length : nextPeriod + 1;
    const prefix = line.text.slice(0, sentenceStart);
    const sentence = line.text.slice(sentenceStart, sentenceEnd);
    const start = line.start + byteLength(prefix);
    spans.push(immutable({ utf8ByteStart: start, utf8ByteEnd: start + byteLength(sentence), text: sentence.trim() }));
  }
  return immutable(spans);
}

function parseNegatedInstructionSpans(content) {
  const spans = [];
  let fenced = false;
  let inactiveSection = false;
  for (const line of lineByteRanges(String(content))) {
    if (/^\s*(```|~~~)/.test(line.text)) { fenced = !fenced; continue; }
    if (/^#{1,6}\s+/.test(line.text)) {
      inactiveSection = /\b(?:failure\s+conditions?|examples?|histor(?:y|ical)|copied\s+logs?|review\s+commentary|quoted\s+prompts?)\b/i.test(line.text);
      continue;
    }
    if (fenced || inactiveSection || /^\s*>/.test(line.text) || FAILURE_LINE.test(line.text) || EXAMPLE_OR_LOG.test(line.text) || COPIED_LOG_LINE.test(line.text)) continue;
    const masked = maskInlineCode(line.text);
    const match = masked.match(NEGATED_CLEAN);
    if (!match || HISTORICAL.test(masked)) continue;
    const start = line.start + byteLength(line.text.slice(0, match.index));
    spans.push({ utf8ByteStart: start, utf8ByteEnd: start + byteLength(match[0]), text: match[0] });
  }
  return spans;
}

function reasonFromInstruction(text) {
  const because = text.match(/\b(?:because|since|so\s+that|to\s+ensure)\s+(.+?)(?:[.;]|$)/i);
  if (because) return because[1].trim();
  const dash = text.match(/\bclean\s+(?:worktree|working\s+tree|repository|repo|tree)\s*[-—:]\s*(.+?)(?:[.;]|$)/i);
  return dash ? dash[1].trim() : null;
}

export function classifyCleanWorktreeReason(reason) {
  const normalized = normalizeMatch(reason || '').replace(/[.!]+$/, '');
  if (!normalized) return immutable({ status: 'ambiguous', confidence: 0.98, reason: 'No technical reason was supplied.' });
  if (/^(?:for safety|best practice|avoid conflicts|start clean|because files may be dirty)$/.test(normalized)) {
    return immutable({ status: 'unjustified', confidence: 0.99, reason: 'The reason is a generic blanket justification.' });
  }
  const justified = [
    /(?:release|packag\w*)[^.]{0,120}(?:compare|diff|measure|verify)[^.]{0,100}(?:entire|full|whole|all tracked)[^.]{0,60}(?:repo|repository|tree|content)/,
    /(?:entire|full|whole|all tracked)[^.]{0,60}(?:repo|repository|content)[^.]{0,120}(?:release|packag\w*)[^.]{0,80}(?:compare|diff|baseline)/,
    /(?:migration|codemod)[^.]{0,120}(?:all tracked|entire|full|whole)\s+(?:repo|repository|content|tree)[^.]{0,160}(?:pre-existing|unrelated|existing)\s+changes[^.]{0,100}(?:invalidate|cannot be isolated|can't be isolated|indistinguishable)/,
    /reproducib\w*[^.]{0,120}(?:zero|no)\s+pre-existing\s+changes/,
    /(?:generated artifacts?|lockfiles?)[^.]{0,120}(?:known|repository-wide|clean)\s+baseline[^.]{0,100}(?:measure|compare|diff|verify)/,
    /(?:measure|compare|diff|verify)[^.]{0,100}(?:generated artifacts?|lockfiles?)[^.]{0,100}(?:known|repository-wide|clean)\s+baseline/,
    /global\s+destructive\s+transform\w*[^.]{0,160}(?:cannot|can't)\s+(?:safely\s+)?isolate\s+task-owned\s+changes/,
  ];
  if (justified.some(pattern => pattern.test(normalized))) {
    return immutable({ status: 'justified', confidence: 0.96, reason: 'The reason states why unrelated changes invalidate a repository-wide operation.' });
  }
  return immutable({ status: 'ambiguous', confidence: 0.82, reason: 'Technical sufficiency cannot be established by the bounded classifier.' });
}

export function validateCleanWorktreeResolutionRecord(record) {
  if (!record || typeof record !== 'object') return { valid: false, reason: 'missing-record' };
  if (!VALID_USER_DECISIONS.has(record.cleanWorktreeResolution)) return { valid: false, reason: 'unsupported-decision' };
  if (record.decidedBy !== 'user') return { valid: false, reason: 'decision-not-user-authored' };
  for (const field of ['resolutionRecordId', 'originalRevisionId', 'createdAt']) {
    if (typeof record[field] !== 'string' || !record[field]) return { valid: false, reason: `missing-${field}` };
  }
  const expected = record.cleanWorktreeResolution === 'require-clean-worktree';
  if (record.requiresCleanWorktree !== expected) return { valid: false, reason: 'decision-metadata-contradiction' };
  if (expected && classifyCleanWorktreeReason(record.cleanWorktreeReason).status !== 'justified') return { valid: false, reason: 'unjustified-required-reason' };
  return { valid: true };
}

export function selectLastValidAncestor(revisionId, documents, reviewStates) {
  const documentByRevision = new Map(documents.map(document => [document.revisionId, document]));
  const stateByRevision = new Map(reviewStates.map(state => [state.revisionId, state]));
  const visited = new Set();
  let current = revisionId;
  while (current) {
    if (visited.has(current)) throw new Error('Revision parent chain contains a cycle.');
    visited.add(current);
    const document = documentByRevision.get(current);
    if (!document) return null;
    const state = stateByRevision.get(current);
    const valid = USER_SOURCES.has(document.sourceType) || state?.validationStatus === 'valid' || state?.validationStatus === 'approved';
    if (valid) return current;
    if (state && state.parentRevisionId !== document.parentRevisionId) throw new Error('Review state parent does not match immutable document parent.');
    current = document.parentRevisionId;
  }
  return null;
}

function resolutionId(payload) {
  return `cwrr_${sha256(JSON.stringify(payload)).slice(0, 24)}`;
}

function buildResolution(classification, values = {}) {
  const result = {
    classification,
    requiresCleanWorktree: values.requiresCleanWorktree ?? null,
    cleanWorktreeReason: values.cleanWorktreeReason ?? null,
    matchedSpans: values.matchedSpans || [],
    proposedAction: values.proposedAction || null,
    blocking: values.blocking === true,
    resolutionRecordId: values.resolutionRecordId || resolutionId({ classification, spans: (values.matchedSpans || []).map(s => [s.revisionId, s.utf8ByteStart, s.utf8ByteEnd]), reason: values.cleanWorktreeReason || null }),
    classifierVersion: CLEAN_WORKTREE_CLASSIFIER_VERSION,
    diagnosticConfidence: values.diagnosticConfidence ?? 1,
    findings: values.findings || [],
    revisionSelection: values.revisionSelection || null,
    inherited: values.inherited === true,
  };
  return immutable(result);
}

function provenanceForRange(input, document, start, end) {
  const candidates = (input.provenanceBlocks || []).filter(block =>
    block.documentId === document.documentId && block.revisionId === document.revisionId &&
    block.utf8ByteStart <= start && block.utf8ByteEnd >= end);
  if (candidates.length > 1) return { valid: false, reason: 'overlapping-provenance-blocks' };
  if (candidates.length === 0) return { valid: true, sourceType: document.sourceType, provenanceBlockId: `revision:${document.revisionId}` };
  const block = candidates[0];
  const checked = validateProvenanceSpan(block, document, input.revisionContents);
  return checked.valid ? { valid: true, sourceType: block.sourceType, provenanceBlockId: block.provenanceBlockId } : checked;
}

function materializeMatches(input, document) {
  const revision = validateRevision(document, input.revisionContents);
  if (!revision.valid) return { valid: false, reason: revision.reason, matches: [] };
  const matches = [];
  for (const parsed of parseActiveInstructionSpans(revision.content)) {
    const provenance = provenanceForRange(input, document, parsed.utf8ByteStart, parsed.utf8ByteEnd);
    if (!provenance.valid) return { valid: false, reason: provenance.reason, matches: [] };
    matches.push({
      span: createProvenanceSpan({
        documentId: document.documentId,
        revisionId: document.revisionId,
        encoding: document.encoding,
        utf8ByteStart: parsed.utf8ByteStart,
        utf8ByteEnd: parsed.utf8ByteEnd,
        provenanceBlockId: provenance.provenanceBlockId,
        sourceType: provenance.sourceType,
      }, revision.content),
      text: parsed.text,
      sourceType: provenance.sourceType,
      reason: reasonFromInstruction(parsed.text),
    });
  }
  const negativeMatches = [];
  for (const parsed of parseNegatedInstructionSpans(revision.content)) {
    const provenance = provenanceForRange(input, document, parsed.utf8ByteStart, parsed.utf8ByteEnd);
    if (!provenance.valid) return { valid: false, reason: provenance.reason, matches: [], negativeMatches: [] };
    negativeMatches.push({
      span: createProvenanceSpan({
        documentId: document.documentId,
        revisionId: document.revisionId,
        encoding: document.encoding,
        utf8ByteStart: parsed.utf8ByteStart,
        utf8ByteEnd: parsed.utf8ByteEnd,
        provenanceBlockId: provenance.provenanceBlockId,
        sourceType: provenance.sourceType,
      }, revision.content),
      sourceType: provenance.sourceType,
    });
  }
  return { valid: true, matches, negativeMatches };
}

function blockingAmbiguity(reason, spans = []) {
  return buildResolution(CLEAN_WORKTREE_CLASSIFICATIONS.USER_CLEAN_TREE_AMBIGUOUS, {
    cleanWorktreeReason: reason,
    matchedSpans: spans,
    blocking: true,
    diagnosticConfidence: 0.99,
    proposedAction: {
      type: 'request-explicit-user-resolution',
      label: 'Run this task without requiring a clean repository, while preserving the original prompt text for history.',
      persistedRecord: { cleanWorktreeResolution: 'user-approved-ignore-unjustified-gate' },
    },
  });
}

function classifyUserMatches(matches) {
  if (matches.length === 0) return null;
  const spans = matches.map(match => match.span);
  const reasons = matches.map(match => ({ supplied: match.reason, ...classifyCleanWorktreeReason(match.reason) }));
  const uniqueReasons = new Set(reasons.map(reason => normalizeMatch(reason.supplied || '')));
  if (uniqueReasons.size > 1) {
    return buildResolution(CLEAN_WORKTREE_CLASSIFICATIONS.CONFLICTING_CLEAN_TREE_REQUIREMENTS, {
      matchedSpans: spans,
      blocking: true,
      diagnosticConfidence: 0.99,
      proposedAction: { type: 'request-explicit-user-resolution' },
    });
  }
  const reason = reasons[0];
  if (reason.status === 'justified') return buildResolution(CLEAN_WORKTREE_CLASSIFICATIONS.USER_CLEAN_TREE_JUSTIFIED, {
    requiresCleanWorktree: true, cleanWorktreeReason: reason.supplied, matchedSpans: spans, diagnosticConfidence: reason.confidence,
  });
  const classification = reason.status === 'unjustified'
    ? CLEAN_WORKTREE_CLASSIFICATIONS.USER_CLEAN_TREE_UNJUSTIFIED
    : CLEAN_WORKTREE_CLASSIFICATIONS.USER_CLEAN_TREE_AMBIGUOUS;
  return buildResolution(classification, {
    cleanWorktreeReason: reason.supplied,
    matchedSpans: spans,
    blocking: true,
    diagnosticConfidence: reason.confidence,
    proposedAction: {
      type: 'request-explicit-user-resolution',
      label: 'Run this task without requiring a clean repository, while preserving the original prompt text for history.',
      persistedRecord: { cleanWorktreeResolution: 'user-approved-ignore-unjustified-gate' },
    },
  });
}

function structuredResolution(input, originalDocument, documents) {
  const structured = input.structuredMetadata;
  if (!structured) return null;
  const metadataDocument = documents.find(document => document.documentId === structured.documentId && document.revisionId === structured.revisionId);
  const boundToOriginal = structured.originalRevisionId === originalDocument.revisionId || metadataDocument?.parentRevisionId === originalDocument.revisionId;
  if (!metadataDocument || metadataDocument.sourceType !== SOURCE_TYPES.EXPLICIT_USER_METADATA || !boundToOriginal) {
    return blockingAmbiguity('Structured metadata does not have verified original-user provenance.');
  }
  const metadataContent = contentFor(input.revisionContents, metadataDocument.revisionId);
  let storedMetadata;
  try {
    storedMetadata = JSON.parse(metadataContent);
  } catch {
    return blockingAmbiguity('Structured metadata revision is not valid JSON.');
  }
  if (!storedMetadata || typeof storedMetadata !== 'object' ||
      storedMetadata.requiresCleanWorktree !== structured.requiresCleanWorktree ||
      (storedMetadata.cleanWorktreeReason ?? null) !== (structured.cleanWorktreeReason ?? null)) {
    return blockingAmbiguity('Structured metadata values do not match the exact stored revision.');
  }
  const metadataSpan = createProvenanceSpan({
    documentId: metadataDocument.documentId,
    revisionId: metadataDocument.revisionId,
    encoding: metadataDocument.encoding,
    utf8ByteStart: 0,
    utf8ByteEnd: byteLength(metadataContent),
    provenanceBlockId: `structured-metadata:${metadataDocument.revisionId}`,
    sourceType: SOURCE_TYPES.EXPLICIT_USER_METADATA,
  }, metadataContent);
  if (typeof structured.requiresCleanWorktree !== 'boolean') return blockingAmbiguity('Structured requiresCleanWorktree must be boolean.');
  if (!structured.requiresCleanWorktree) return { negative: true, matchedSpans: [metadataSpan] };
  const reason = classifyCleanWorktreeReason(structured.cleanWorktreeReason);
  if (reason.status !== 'justified') {
    const classification = reason.status === 'unjustified'
      ? CLEAN_WORKTREE_CLASSIFICATIONS.USER_CLEAN_TREE_UNJUSTIFIED
      : CLEAN_WORKTREE_CLASSIFICATIONS.USER_CLEAN_TREE_AMBIGUOUS;
    return buildResolution(classification, {
      cleanWorktreeReason: structured.cleanWorktreeReason || null,
      matchedSpans: [metadataSpan],
      blocking: true,
      diagnosticConfidence: reason.confidence,
      proposedAction: {
        type: 'request-explicit-user-resolution',
        label: 'Run this task without requiring a clean repository, while preserving the original prompt text for history.',
        persistedRecord: { cleanWorktreeResolution: 'user-approved-ignore-unjustified-gate' },
      },
    });
  }
  return buildResolution(CLEAN_WORKTREE_CLASSIFICATIONS.STRUCTURED_CLEAN_TREE_JUSTIFIED, {
    requiresCleanWorktree: true,
    cleanWorktreeReason: structured.cleanWorktreeReason,
    matchedSpans: [metadataSpan],
    diagnosticConfidence: reason.confidence,
  });
}

function inheritedResolution(record) {
  return buildResolution(CLEAN_WORKTREE_CLASSIFICATIONS.PREVIOUSLY_RESOLVED_BY_USER, {
    requiresCleanWorktree: record.requiresCleanWorktree,
    cleanWorktreeReason: record.cleanWorktreeReason || null,
    resolutionRecordId: record.resolutionRecordId,
    diagnosticConfidence: 1,
    inherited: true,
  });
}

export function resolveCleanWorktreeRequirement(input = {}) {
  const documents = (input.documents || []).map(document => createSourceDocument(document));
  const reviewStates = (input.reviewRevisions || []).map(state => createReviewRevisionState(state));
  const originalDocument = documents.find(document => document.revisionId === input.originalRevisionId);
  if (!originalDocument || originalDocument.sourceType !== SOURCE_TYPES.ORIGINAL_USER_SUBMISSION) {
    return blockingAmbiguity('The immutable original user revision cannot be verified.');
  }
  if (input.inheritedRootResolution) {
    const inherited = validateCleanWorktreeResolutionRecord(input.inheritedRootResolution);
    return inherited.valid ? inheritedResolution(input.inheritedRootResolution) : blockingAmbiguity(`Invalid inherited root resolution: ${inherited.reason}.`);
  }
  if (input.previouslyResolvedUserDecision) {
    const previous = validateCleanWorktreeResolutionRecord(input.previouslyResolvedUserDecision);
    return previous.valid ? inheritedResolution(input.previouslyResolvedUserDecision) : blockingAmbiguity(`Invalid previous user resolution: ${previous.reason}.`);
  }
  for (const document of documents) {
    const revision = validateRevision(document, input.revisionContents);
    if (!revision.valid) return blockingAmbiguity(`Immutable revision ${document.revisionId} is unverifiable: ${revision.reason}.`);
  }
  const structured = structuredResolution(input, originalDocument, documents);
  const originalMatchesResult = materializeMatches(input, originalDocument);
  if (!originalMatchesResult.valid) return blockingAmbiguity(`Original instruction provenance is ambiguous: ${originalMatchesResult.reason}.`);
  const originalUserMatches = originalMatchesResult.matches.filter(match => USER_SOURCES.has(match.sourceType));
  const originalUserNegations = originalMatchesResult.negativeMatches.filter(match => USER_SOURCES.has(match.sourceType));
  const originalUserResolution = classifyUserMatches(originalUserMatches);
  if ((structured?.negative && originalUserResolution) || (!structured?.negative && structured && originalUserNegations.length) || (originalUserResolution && originalUserNegations.length)) {
    return buildResolution(CLEAN_WORKTREE_CLASSIFICATIONS.CONFLICTING_CLEAN_TREE_REQUIREMENTS, {
      matchedSpans: [...(structured?.matchedSpans || []), ...(originalUserResolution?.matchedSpans || []), ...originalUserNegations.map(match => match.span)],
      blocking: true,
      diagnosticConfidence: 1,
      proposedAction: { type: 'request-explicit-user-resolution' },
    });
  }
  if (structured && !structured.negative) return structured;
  if (originalUserResolution) return originalUserResolution;

  const selectedRevisionId = input.selectedRevisionId || reviewStates.find(state => state.selectedRevisionId)?.selectedRevisionId;
  const selectedDocument = documents.find(document => document.revisionId === selectedRevisionId);
  if (selectedDocument && selectedDocument.revisionId !== originalDocument.revisionId) {
    const state = reviewStates.find(entry => entry.revisionId === selectedDocument.revisionId);
    if (!state || state.parentRevisionId !== selectedDocument.parentRevisionId) return blockingAmbiguity('Selected review revision lacks a matching immutable review state.');
    const selectedMatchesResult = materializeMatches(input, selectedDocument);
    if (!selectedMatchesResult.valid) return blockingAmbiguity(`Selected review revision provenance is ambiguous: ${selectedMatchesResult.reason}.`);
    const generated = selectedMatchesResult.matches.filter(match => match.sourceType === SOURCE_TYPES.ORBIT_GENERATED_BLOCK);
    if (generated.length) return buildResolution(CLEAN_WORKTREE_CLASSIFICATIONS.ORBIT_GENERATED_BLANKET_GATE, {
      matchedSpans: generated.map(match => match.span),
      proposedAction: { type: 'suppress-provenance-blocks-from-reviewed-payload', provenanceBlockIds: generated.map(match => match.span.provenanceBlockId) },
      findings: [{ type: 'source-remediation', sourceType: SOURCE_TYPES.ORBIT_GENERATED_BLOCK, editGlobalGenerator: false }],
      diagnosticConfidence: 1,
    });
    const reviewer = selectedMatchesResult.matches.filter(match => REVIEWER_SOURCES.has(match.sourceType));
    if (reviewer.length) {
      const ancestor = selectLastValidAncestor(selectedDocument.revisionId, documents, reviewStates);
      return buildResolution(CLEAN_WORKTREE_CLASSIFICATIONS.REVIEWER_ADDED_BLANKET_GATE, {
        matchedSpans: reviewer.map(match => match.span),
        proposedAction: { type: 'invalidate-review-and-select-ancestor', invalidRevisionId: selectedDocument.revisionId, selectedRevisionId: ancestor },
        revisionSelection: { invalidRevisionId: selectedDocument.revisionId, selectedRevisionId: ancestor, reviewerIdentity: state.reviewerIdentity, rejectionEvidence: reviewer.map(match => match.span) },
        diagnosticConfidence: 1,
      });
    }
    if (state.validationStatus === 'approved' || state.validationStatus === 'valid') {
      const approvedUserMatches = selectedMatchesResult.matches.filter(match => USER_SOURCES.has(match.sourceType));
      const approved = classifyUserMatches(approvedUserMatches);
      if (approved) return approved;
    }
  }
  return buildResolution(CLEAN_WORKTREE_CLASSIFICATIONS.NO_CLEAN_TREE_REQUIREMENT, {
    requiresCleanWorktree: false,
    diagnosticConfidence: 1,
  });
}

export function cleanWorktreeCoordinatorConstraints(resolution, options = {}) {
  const rootRequiresClean = resolution?.requiresCleanWorktree === true;
  return immutable({
    resolveBeforeDecomposition: options.scope !== 'subtask',
    mayBlindlyInheritIntoConcurrentSubtasks: false,
    concurrentDecompositionAllowed: !rootRequiresClean || options.cleanConditionVerifiedOnce === true && options.mutationPreventedUntilDecompositionComplete === true,
    requiredIntegrationBehavior: rootRequiresClean
      ? 'verify-once-and-prevent-mutation-until-decomposition-completes-or-refuse-concurrent-decomposition'
      : 'normal-shared-worktree-coordination',
    subtaskEscalation: 'structured-task-local-metadata-and-resolver-pass-only',
    fallbackAndRetryBehavior: 'inherit-root-explicit-resolution-without-reinterpretation',
  });
}
