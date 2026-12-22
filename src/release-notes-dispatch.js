// ============================================================
// Orbit — Dispatch release-note wiring
// ============================================================
// Glue between the durable release-note contract and the real Dispatch
// publication paths (Fastlane for Google Play and TestFlight, the App Store
// metadata submission, the GitHub/package release, and every destination with
// no native notes field). Deliberately two-phase: Orbit opens a publication
// record before the transport runs and settles it only with what the
// destination actually reported.

import {
  assertReleaseNotesReady,
  beginReleaseNotePublication,
  findApprovedReleaseNoteForBuild,
  normalizeReleaseIdentity,
  resolveApprovedReleaseNote,
  resolveReleaseNoteSourceRange,
  updateReleaseNotePublication,
} from './release-notes.js';
import {
  describeReleaseNoteDestination,
  getReleaseNoteAdapter,
  resolveReleaseNoteAdapterForTarget,
  writePlayStoreChangelog,
} from './release-notes-adapters.js';
import { defaultReleaseChannel } from './release-notes-review.js';

function text(value) {
  return String(value == null ? '' : value).trim();
}

/**
 * Resolve the complete release identity for a Dispatch publication. Returns an
 * error rather than a guess whenever the source range is not trustworthy.
 */
export function resolveDispatchReleaseIdentity(db, {
  project, target, targetConfig = null, channel = null, locale = null, destination = null,
  version, buildIdentifier, headCommit, manualFromCommit = null, publishProvider = null,
} = {}) {
  const adapter = resolveReleaseNoteAdapterForTarget({
    destination, kind: targetConfig?.kind, platform: targetConfig?.platform, publishProvider,
  });
  const resolvedChannel = defaultReleaseChannel({ target, targetConfig, requested: channel });
  const range = resolveReleaseNoteSourceRange(db, {
    project, target, channel: resolvedChannel, headCommit, manualFromCommit,
  });
  let fromCommit = range.trustworthy ? range.fromCommit : null;
  if (!range.trustworthy) {
    // A publish path knows every identity component except the range start the
    // reviewer chose. Recover it from the approved note itself rather than
    // guessing a range or silently skipping the gate.
    const approved = findApprovedReleaseNoteForBuild(db, {
      project, target, channel: resolvedChannel, locale, destination: adapter.id,
      version, buildIdentifier, toCommit: headCommit,
    });
    if (!approved) {
      return {
        ok: false,
        adapter,
        channel: resolvedChannel,
        code: range.reason || 'untrustworthy_source_range',
        reason: `Orbit has no trustworthy source range for ${text(target)} on the ${resolvedChannel} channel and no approved notes for this build. Supply the range and the notes in Dispatch.`,
      };
    }
    fromCommit = approved.source_from_commit;
  }
  try {
    const identity = normalizeReleaseIdentity({
      project, target, channel: resolvedChannel, locale, destination: adapter.id,
      version, buildIdentifier, fromCommit, toCommit: range.toCommit || headCommit,
    });
    return { ok: true, adapter, identity, channel: resolvedChannel, sourceRange: { ...range, fromCommit } };
  } catch (error) {
    return { ok: false, adapter, channel: resolvedChannel, code: 'identity_incomplete', reason: error?.message || String(error) };
  }
}

/**
 * Gate a customer-facing publication and open its publication record. Build-only
 * actions never reach here; they are allowed unconditionally.
 */
export function openDispatchPublication(db, {
  identity, adapter, artifactReference = null, actor = null, action = 'publish',
} = {}) {
  const descriptor = typeof adapter === 'string' ? getReleaseNoteAdapter(adapter) : adapter;
  if (!descriptor) throw new Error(`Unknown release-note destination adapter: ${adapter}.`);
  const gate = assertReleaseNotesReady(db, { identity, action, maxLength: descriptor.maxLength });
  if (!gate.allowed) {
    return { ok: false, blocked: true, code: gate.code, reason: gate.reason, adapter: descriptor, record: null, note: null };
  }
  const approved = resolveApprovedReleaseNote(db, identity, { maxLength: descriptor.maxLength });
  if (!approved.ok) {
    return { ok: false, blocked: true, code: approved.code, reason: approved.reason, adapter: descriptor, record: null, note: null };
  }
  const opened = beginReleaseNotePublication(db, {
    identity,
    note: approved.note,
    adapter: descriptor.id,
    adapterSupport: descriptor.supportsNotes ? 'supported' : 'unavailable',
    artifactReference,
    actor,
  });
  return {
    ok: true,
    blocked: false,
    reused: opened.reused === true,
    alreadyComplete: opened.alreadyComplete === true,
    adapter: descriptor,
    record: opened.record,
    note: approved.note,
    destination: describeReleaseNoteDestination(descriptor),
  };
}

export function settleDispatchPublication(db, publicationId, {
  artifactState = null, notesState = null, releaseAssociationState = null,
  submissionState = null, destinationConfirmation = null, destinationIdentifier = null,
  destinationResponse = null, manualAction = null, actor = null,
} = {}) {
  const patch = {};
  if (artifactState) patch.artifactState = artifactState;
  if (notesState) patch.notesState = notesState;
  if (releaseAssociationState) patch.releaseAssociationState = releaseAssociationState;
  if (submissionState) patch.submissionState = submissionState;
  if (destinationConfirmation) patch.destinationConfirmation = destinationConfirmation;
  if (destinationIdentifier !== null) patch.destinationIdentifier = destinationIdentifier;
  if (destinationResponse !== null) patch.destinationResponse = destinationResponse;
  if (manualAction !== null) patch.manualAction = manualAction;
  return updateReleaseNotePublication(db, publicationId, patch, { actor });
}

// ── Google Play ─────────────────────────────────────────────────────────────

/**
 * Stage the approved What's new text for one exact Play version code and return
 * the env Fastlane needs. When notes are staged Orbit MUST NOT skip changelog
 * upload, so the returned env carries the metadata path the generated Fastfile
 * keys `skip_upload_changelogs` off.
 */
export function prepareGooglePlayReleaseNotes(db, {
  projectRoot, identity, metadataPath = 'fastlane/metadata', artifactReference = null, actor = null,
} = {}) {
  const adapter = getReleaseNoteAdapter('google_play');
  const opened = openDispatchPublication(db, { identity, adapter, artifactReference, actor });
  if (!opened.ok) return { ...opened, env: {} };
  if (opened.alreadyComplete) {
    return { ...opened, env: {}, skipUpload: true, reason: 'This exact version code already has confirmed Play Store notes.' };
  }
  let written;
  try {
    written = writePlayStoreChangelog({
      projectRoot,
      metadataPath,
      locale: opened.note.locale,
      versionCode: opened.note.build_identifier,
      body: opened.note.body,
    });
  } catch (error) {
    const reason = error?.message || String(error);
    settleDispatchPublication(db, opened.record.id, {
      notesState: 'not_applied', submissionState: 'blocked',
      destinationConfirmation: 'unconfirmed', destinationResponse: reason, actor,
    });
    return { ok: false, blocked: true, code: 'changelog_write_failed', reason, env: {}, record: opened.record, note: opened.note };
  }
  settleDispatchPublication(db, opened.record.id, { artifactState: 'built', actor });
  return {
    ok: true,
    blocked: false,
    adapter,
    record: opened.record,
    note: opened.note,
    changelog: written,
    env: {
      // Fastlane Supply expects the locale folders directly under metadata_path.
      ORBIT_PLAY_METADATA_PATH: written.metadataDir,
      ORBIT_ANDROID_VERSION_CODE: String(opened.note.build_identifier),
    },
  };
}

export function recordGooglePlayUploadOutcome(db, publicationId, {
  uploaded, confirmed = false, destinationIdentifier = null, response = null, manualAction = null, actor = null,
} = {}) {
  if (manualAction) {
    return settleDispatchPublication(db, publicationId, {
      artifactState: uploaded ? 'uploaded' : 'built',
      notesState: 'manual_action_required',
      destinationConfirmation: 'manual_action_required',
      manualAction, destinationResponse: response, actor,
    });
  }
  if (!uploaded) {
    return settleDispatchPublication(db, publicationId, {
      artifactState: 'built', notesState: 'not_applied', submissionState: 'blocked',
      destinationConfirmation: 'unconfirmed', destinationResponse: response, actor,
    });
  }
  return settleDispatchPublication(db, publicationId, {
    artifactState: 'uploaded',
    notesState: 'applied',
    releaseAssociationState: 'associated',
    submissionState: 'submitted',
    destinationConfirmation: confirmed ? 'confirmed' : 'unconfirmed',
    destinationIdentifier,
    destinationResponse: response,
    actor,
  });
}

// ── TestFlight / App Store ──────────────────────────────────────────────────

/**
 * Resolve the approved What to Test text for TestFlight, or the localized
 * What's New text for an App Store submission. Returns the exact approved
 * wording; callers pass it to Fastlane unchanged.
 */
export function prepareAppleReleaseNotes(db, {
  identity, destination = 'testflight', artifactReference = null, actor = null,
} = {}) {
  const adapter = getReleaseNoteAdapter(destination) || getReleaseNoteAdapter('testflight');
  const opened = openDispatchPublication(db, { identity, adapter, artifactReference, actor });
  if (!opened.ok) return { ...opened, body: '', env: {} };
  if (opened.alreadyComplete) {
    return { ...opened, body: opened.note.body, env: {}, skipUpload: true };
  }
  settleDispatchPublication(db, opened.record.id, { artifactState: 'built', actor });
  return {
    ok: true,
    blocked: false,
    adapter,
    record: opened.record,
    note: opened.note,
    body: opened.note.body,
    env: destination === 'app_store'
      ? { ORBIT_APPSTORE_WHATS_NEW: opened.note.body, ORBIT_APPSTORE_LOCALE: opened.note.locale }
      : { ORBIT_TESTFLIGHT_CHANGELOG: opened.note.body },
  };
}

export function recordAppleSubmissionOutcome(db, publicationId, {
  uploaded, confirmed = false, released = false, destinationIdentifier = null,
  response = null, manualAction = null, actor = null,
} = {}) {
  if (manualAction) {
    return settleDispatchPublication(db, publicationId, {
      artifactState: uploaded ? 'uploaded' : 'built',
      notesState: 'manual_action_required',
      destinationConfirmation: 'manual_action_required',
      manualAction, destinationResponse: response, actor,
    });
  }
  if (!uploaded) {
    return settleDispatchPublication(db, publicationId, {
      artifactState: 'built', notesState: 'not_applied', submissionState: 'blocked',
      destinationConfirmation: 'unconfirmed', destinationResponse: response, actor,
    });
  }
  return settleDispatchPublication(db, publicationId, {
    artifactState: 'uploaded',
    notesState: 'applied',
    releaseAssociationState: 'associated',
    submissionState: released ? 'released' : 'submitted',
    destinationConfirmation: confirmed ? 'confirmed' : 'unconfirmed',
    destinationIdentifier,
    destinationResponse: response,
    actor,
  });
}

// ── Desktop / package releases ──────────────────────────────────────────────

export function prepareGithubReleaseNotes(db, { identity, artifactReference = null, actor = null } = {}) {
  const adapter = getReleaseNoteAdapter('github_release');
  const opened = openDispatchPublication(db, { identity, adapter, artifactReference, actor });
  if (!opened.ok) return { ...opened, body: '' };
  settleDispatchPublication(db, opened.record.id, { artifactState: 'built', actor });
  return { ...opened, body: opened.note.body };
}

export function recordGithubReleaseOutcome(db, publicationId, {
  uploaded, confirmed = false, released = false, url = null, response = null, manualAction = null, actor = null,
} = {}) {
  return recordAppleSubmissionOutcome(db, publicationId, {
    uploaded, confirmed, released, destinationIdentifier: url, response, manualAction, actor,
  });
}

// ── Destinations with no native notes field ─────────────────────────────────

/**
 * Web, backend/service, and custom destinations: the notes are retained in
 * Orbit's release history and written into the release manifest. Orbit reports
 * this honestly as an unsupported external delivery, never as a store update.
 */
export function retainReleaseNotesWithoutDestination(db, {
  identity, destination = 'custom', artifactReference = null, actor = null,
} = {}) {
  const adapter = getReleaseNoteAdapter(destination) || getReleaseNoteAdapter('custom');
  const opened = openDispatchPublication(db, { identity, adapter, artifactReference, actor });
  if (!opened.ok) return { ...opened, manifestEntry: null };
  if (opened.alreadyComplete) {
    return { ...opened, manifestEntry: releaseNoteManifestEntry(opened.record, opened.note) };
  }
  const settled = settleDispatchPublication(db, opened.record.id, {
    artifactState: 'uploaded',
    notesState: 'retained_only',
    releaseAssociationState: 'unavailable',
    submissionState: 'released',
    destinationConfirmation: 'confirmed',
    destinationResponse: adapter.describeExternal,
    actor,
  });
  return {
    ok: true,
    blocked: false,
    adapter,
    record: settled.record,
    note: opened.note,
    externalDelivery: false,
    manifestEntry: releaseNoteManifestEntry(settled.record, opened.note),
  };
}

export function releaseNoteManifestEntry(record, note) {
  if (!record || !note) return null;
  return {
    project: record.project,
    target: record.target,
    channel: record.channel,
    locale: record.locale,
    destination: record.destination,
    version: record.version,
    buildIdentifier: record.build_identifier,
    sourceRange: { fromCommit: record.source_from_commit, toCommit: record.source_to_commit },
    noteRevision: record.note_revision,
    approvedBy: note.approved_by,
    approvedAt: note.approved_at,
    body: note.body,
    externalDelivery: record.adapter_support === 'supported',
    publicationState: record.publication_state,
  };
}
