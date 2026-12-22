// The single controlled writer for a project's reference delta (#7156).
//
// Two properties matter more than anything else here:
//
//   * Append-only against freshly-read content. The planner is handed the file
//     as it is at write time and returns the next content, so a late append by
//     an agent, a reconciliation run, or #7147 is never erased.
//   * Idempotent by marker. Every written block carries a machine-readable
//     marker naming the candidate, the exact inputs it was written from, the
//     review that produced it and the model that decided it. A block whose
//     candidate marker is already present is skipped, so a recovered append or
//     a repeated run cannot double-publish.

import { REFERENCE_CURATION_MARKER, curationHash } from './reference-curation.js';

const MARKER_VERSION = 1;

function collapse(value, limit = 600) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, limit);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function curationMarker({ candidateId, inputHash, reviewId, reviewModel, decision }) {
  return `<!-- ${REFERENCE_CURATION_MARKER}:v${MARKER_VERSION} candidate=${collapse(candidateId, 64)} `
    + `input=${collapse(inputHash, 64)} review=${collapse(reviewId, 64) || 'none'} `
    + `model=${collapse(reviewModel, 64) || 'unknown'} decision=${collapse(decision, 48)} -->`;
}

export function deltaContainsCandidate(markdown, candidateId) {
  const id = collapse(candidateId, 64);
  if (!id) return false;
  return new RegExp(`${escapeRegExp(REFERENCE_CURATION_MARKER)}:v\\d+\\s+candidate=${escapeRegExp(id)}(?:\\s|$)`)
    .test(String(markdown || ''));
}

export function deltaRevisionHash(markdown) {
  return curationHash(String(markdown || ''));
}

/**
 * A brand-new capability entry. The schema matches the delta file's documented
 * entry shape so reconciliation (#7147 and later) can consume it unchanged.
 */
export function renderCuratedNewEntry(candidate, disposition) {
  const entry = disposition?.entry || {};
  const promptRef = collapse(candidate?.promptNumber, 24);
  const status = promptRef ? `Shipped (#${promptRef})` : 'Shipped';
  const availability = entry.availability === 'deployed' ? 'deployed' : 'present in source';
  return [
    `### ${collapse(entry.capabilityTitle || candidate?.title, 200)}`,
    `- **UI location:** ${collapse(entry.uiLocation, 200) || 'unspecified'}`,
    `- **MCP tool:** ${collapse(entry.mcpTool, 120) || 'none'}`,
    `- **Status:** ${status}`,
    `- **Summary:** ${collapse(entry.summary, 600)}`,
    `- **Availability:** ${availability}`,
    `- **Deep dive:** ${collapse(entry.deepDive, 300) || 'spec needed'}`,
    curationMarker({
      candidateId: candidate?.candidateId,
      inputHash: candidate?.inputHash,
      reviewId: disposition?.reviewId,
      reviewModel: disposition?.reviewModel,
      decision: 'add_new_capability',
    }),
  ].join('\n');
}

/**
 * An update to a capability that already exists. Registries are immutable, so
 * an update lands in the delta as its own attributed block naming its target.
 * This is what replaces the old behaviour of discarding increments outright.
 */
export function renderCuratedMergeEntry(candidate, disposition) {
  const entry = disposition?.entry || {};
  const promptRef = collapse(candidate?.promptNumber, 24);
  const status = promptRef ? `Updated (#${promptRef})` : 'Updated';
  return [
    `### ${collapse(disposition?.mergeTarget, 200)} — update`,
    `- **Merges into:** ${collapse(disposition?.mergeTarget, 200)}`,
    `- **UI location:** ${collapse(entry.uiLocation, 200) || 'unchanged'}`,
    `- **MCP tool:** ${collapse(entry.mcpTool, 120) || 'none'}`,
    `- **Status:** ${status}`,
    `- **Summary:** ${collapse(entry.mergeUpdate || entry.summary, 600)}`,
    `- **Deep dive:** ${collapse(entry.deepDive, 300) || 'spec needed'}`,
    curationMarker({
      candidateId: candidate?.candidateId,
      inputHash: candidate?.inputHash,
      reviewId: disposition?.reviewId,
      reviewModel: disposition?.reviewModel,
      decision: 'merge_existing_capability',
    }),
  ].join('\n');
}

/**
 * Plan a write against the delta content exactly as it stands right now.
 *
 * @returns {{
 *   nextMarkdown: string, appended: object[], merged: object[],
 *   skippedAlreadyPublished: object[], changed: boolean,
 *   baseRevision: string, nextRevision: string
 * }}
 */
export function planReferenceDeltaWrite({
  markdown = '',
  accepted = [],
} = {}) {
  const base = String(markdown || '');
  const baseRevision = deltaRevisionHash(base);
  const appended = [];
  const merged = [];
  const skippedAlreadyPublished = [];
  const blocks = [];
  const seen = new Set();

  for (const item of Array.isArray(accepted) ? accepted : []) {
    const candidate = item?.candidate;
    const disposition = item?.disposition;
    if (!candidate?.candidateId || !disposition) continue;
    if (seen.has(candidate.candidateId)) continue;
    seen.add(candidate.candidateId);

    // Already in the file (previous run, recovered append, or the candidate was
    // itself imported from a historical block). Publishing again would be a
    // duplicate, so it is accounted as published and skipped.
    if (candidate.publishedBlock === true || deltaContainsCandidate(base, candidate.candidateId)) {
      skippedAlreadyPublished.push({ candidateId: candidate.candidateId, reason: 'already_present' });
      continue;
    }

    if (disposition.state === 'accepted_merge') {
      blocks.push(renderCuratedMergeEntry(candidate, disposition));
      merged.push({ candidateId: candidate.candidateId, mergeTarget: disposition.mergeTarget || null });
      continue;
    }
    if (disposition.state === 'accepted_new') {
      blocks.push(renderCuratedNewEntry(candidate, disposition));
      appended.push({ candidateId: candidate.candidateId, title: disposition.entry?.capabilityTitle || candidate.title });
    }
  }

  if (!blocks.length) {
    return {
      nextMarkdown: base, appended, merged, skippedAlreadyPublished,
      changed: false, baseRevision, nextRevision: baseRevision,
    };
  }

  const trimmed = base.replace(/\s+$/, '');
  const nextMarkdown = `${trimmed}\n\n${blocks.join('\n\n')}\n`;
  return {
    nextMarkdown,
    appended,
    merged,
    skippedAlreadyPublished,
    changed: true,
    baseRevision,
    nextRevision: deltaRevisionHash(nextMarkdown),
  };
}

/**
 * Import the delta as it stands into attributed candidates so its history is
 * reviewable without being wiped. Blocks already carrying a curated marker keep
 * their candidate identity; anything else becomes a historical candidate.
 */
export function historicalDeltaCandidates(markdown, { projectSlug = '', splitBlocks, parseBlock } = {}) {
  const blocks = typeof splitBlocks === 'function' ? splitBlocks(markdown) : [];
  const candidates = [];
  for (const block of blocks) {
    const parsed = typeof parseBlock === 'function' ? parseBlock(block) : { title: '', summary: '' };
    const title = collapse(parsed.title, 200);
    if (!title || /^\[Feature Name\]$/i.test(title)) continue;
    const markerId = block.match(new RegExp(`${escapeRegExp(REFERENCE_CURATION_MARKER)}:v\\d+\\s+candidate=(\\S+)`))?.[1] || '';
    const promptNumber = block.match(/\*\*Status:\*\*\s*(?:Shipped|Updated)\s*\(#(\d+[a-z]*)\)/i)?.[1] || '';
    candidates.push({
      candidateId: markerId || undefined,
      origin: 'historical_delta',
      projectSlug,
      promptNumber,
      title,
      summary: collapse(parsed.summary, 4000),
      evidence: {
        shipmentState: 'historical_delta_entry',
        shipmentRule: 'delta:already_written',
        sourcePath: 'reference delta',
      },
      publishedBlock: true,
    });
  }
  return candidates;
}
