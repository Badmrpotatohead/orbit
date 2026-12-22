// ============================================================
// Orbit — Dispatch release-note review model
// ============================================================
// One reusable review model backs the single Dispatch review panel for every
// target kind. It assembles the editable draft, the source range, the target,
// channel, destination, locale, the destination limit, and whether the notes
// will be sent externally or retained only in Orbit.

import {
  assertReleaseNotesReady,
  classifyReleaseNoteBody,
  draftReleaseNotes,
  latestReleaseNote,
  listReleaseNoteRevisions,
  normalizeReleaseIdentity,
  releaseIdentityFingerprint,
  resolveReleaseNoteSourceRange,
  saveReleaseNoteRevision,
} from './release-notes.js';
import {
  describeReleaseNoteDestination,
  resolveReleaseNoteAdapterForTarget,
} from './release-notes-adapters.js';

function text(value) {
  return String(value == null ? '' : value).trim();
}

export const RELEASE_NOTE_REVIEW_ACTIONS = Object.freeze(['approve', 'edit', 'regenerate']);

/**
 * Default channel for a Dispatch target. Store targets carry their own track;
 * everything else publishes to `production` unless the caller says otherwise.
 */
export function defaultReleaseChannel({ target = null, targetConfig = null, requested = null } = {}) {
  const explicit = text(requested).toLowerCase();
  if (explicit) return explicit;
  const lane = text(targetConfig?.uploadLane).toLowerCase();
  if (lane) return lane;
  const kind = text(targetConfig?.kind).toLowerCase();
  if (kind === 'ipa') return 'testflight';
  if (text(target).toLowerCase().includes('internal')) return 'internal';
  return 'production';
}

/**
 * Build the review-panel model for one target/channel/destination/locale.
 *
 * `readCommits({ fromCommit, toCommit })` returns the commit records used for
 * drafting. It is injected so the model is testable and so a machine without
 * the checkout can still render the panel for an existing draft.
 */
export async function buildReleaseNoteReview(db, {
  project,
  target,
  targetConfig = null,
  channel = null,
  locale = null,
  destination = null,
  version,
  buildIdentifier,
  headCommit,
  manualFromCommit = null,
  publishProvider = null,
  readCommits = null,
  regenerate = false,
  actor = null,
} = {}) {
  const adapter = resolveReleaseNoteAdapterForTarget({
    destination,
    kind: targetConfig?.kind,
    platform: targetConfig?.platform,
    publishProvider,
  });
  const resolvedChannel = defaultReleaseChannel({ target, targetConfig, requested: channel });
  const destinationInfo = describeReleaseNoteDestination(adapter);

  const range = resolveReleaseNoteSourceRange(db, {
    project, target, channel: resolvedChannel, headCommit, manualFromCommit,
  });

  const base = {
    project: text(project),
    target: text(target),
    channel: resolvedChannel,
    locale: text(locale) || 'en-US',
    destination: adapter.id,
    version: text(version),
    buildIdentifier: text(buildIdentifier),
    sourceRange: {
      fromCommit: range.fromCommit,
      toCommit: range.toCommit,
      origin: range.origin || 'none',
      trustworthy: range.trustworthy === true,
      reason: range.reason,
    },
    destinationInfo,
    actions: [...RELEASE_NOTE_REVIEW_ACTIONS],
  };

  // Requirement: with no trustworthy prior published revision, Orbit demands
  // manually supplied notes AND an explicitly supplied source range. It never
  // guesses either value.
  if (!range.trustworthy) {
    return {
      ...base,
      ready: false,
      requiresManualNotes: true,
      requiresManualSourceRange: true,
      identityFingerprint: null,
      note: null,
      revisions: [],
      draft: null,
      approval: { state: 'blocked', reason: 'A manual source range and manually supplied notes are required.' },
      blockedReason: range.reason === 'no_trustworthy_prior_revision'
        ? `No trustworthy published revision exists for ${text(target)} on the ${resolvedChannel} channel. Supply the source commit range and the release notes yourself.`
        : 'Orbit could not establish a trustworthy source range for this release.',
    };
  }

  let identity;
  try {
    identity = normalizeReleaseIdentity({
      ...base,
      fromCommit: range.fromCommit,
      toCommit: range.toCommit,
    });
  } catch (error) {
    return {
      ...base,
      ready: false,
      requiresManualNotes: true,
      requiresManualSourceRange: false,
      identityFingerprint: null,
      note: null,
      revisions: [],
      draft: null,
      approval: { state: 'blocked', reason: error?.message || 'Release identity is incomplete.' },
      blockedReason: error?.message || 'Release identity is incomplete.',
    };
  }

  const fingerprint = releaseIdentityFingerprint(identity);
  let note = latestReleaseNote(db, identity);
  let draft = null;

  if ((!note || regenerate) && typeof readCommits === 'function') {
    let commits;
    try { commits = (await readCommits({ fromCommit: range.fromCommit, toCommit: range.toCommit })) || []; }
    catch (error) {
      return { ...base, ready: false, identityFingerprint: fingerprint, note: null, revisions: [],
        requiresManualNotes: true, requiresManualSourceRange: false,
        blockedReason: error.message || 'The source commits are unavailable. Supply notes manually for this exact range.' };
    }
    draft = draftReleaseNotes({ commits, maxLength: adapter.maxLength });
    if (!draft.requiresManual) {
      note = saveReleaseNoteRevision(db, {
        identity,
        body: draft.body,
        origin: regenerate ? 'regenerated' : 'drafted',
        sourceRangeOrigin: range.origin,
        draftEvidence: {
          includedCommits: draft.includedCommits,
          excludedCommits: draft.excludedCommits,
          adapter: adapter.id,
        },
        actor,
      });
    }
  }

  const quality = note ? classifyReleaseNoteBody(note.body, { maxLength: adapter.maxLength }) : null;
  const gate = assertReleaseNotesReady(db, { identity, action: 'publish', maxLength: adapter.maxLength });

  return {
    ...base,
    identityFingerprint: fingerprint,
    ready: gate.allowed === true,
    requiresManualNotes: !note,
    requiresManualSourceRange: false,
    note: note
      ? {
        id: note.id,
        revision: note.revision,
        body: note.body,
        origin: note.origin,
        approvalState: note.approval_state,
        approvedBy: note.approved_by,
        approvedAt: note.approved_at,
        invalidatedReason: note.invalidated_reason,
        draftEvidence: note.draft_evidence,
      }
      : null,
    revisions: listReleaseNoteRevisions(db, identity, { limit: 20 }).map(row => ({
      id: row.id, revision: row.revision, origin: row.origin,
      approvalState: row.approval_state, updatedAt: row.updated_at,
    })),
    draft,
    quality,
    approval: {
      state: note?.approval_state || 'none',
      allowed: gate.allowed === true,
      code: gate.code || null,
      reason: gate.reason || null,
    },
    blockedReason: gate.allowed ? null : gate.reason,
  };
}
