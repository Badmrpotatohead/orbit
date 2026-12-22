// ============================================================
// Orbit — Dispatch release-note destination adapters
// ============================================================
// One typed adapter per destination. An adapter declares what the destination
// can actually accept, applies approved notes through an injected transport,
// and reports supported / attempted / confirmed / unavailable /
// manual-action-required. It never claims a delivery it cannot verify, and it
// never rewrites approved wording.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';

import {
  beginReleaseNotePublication,
  classifyReleaseNoteBody,
  recordManualReleaseAction,
  resolveApprovedReleaseNote,
  updateReleaseNotePublication,
} from './release-notes.js';

export const RELEASE_NOTE_ADAPTER_RESULTS = Object.freeze([
  'supported', 'attempted', 'confirmed', 'unavailable', 'manual_action_required',
]);

function text(value) {
  return String(value == null ? '' : value).trim();
}

/**
 * Built-in destination capabilities. `maxLength` is the destination's own hard
 * limit; Orbit blocks approval above it rather than truncating.
 */
const BUILT_IN_ADAPTERS = {
  google_play: {
    id: 'google_play',
    label: 'Google Play',
    field: "What's new",
    supportsNotes: true,
    localized: true,
    maxLength: 500,
    requiresBuildIdentifier: true,
    platforms: ['android'],
    describeExternal: 'Orbit uploads the approved text to Google Play for this exact version code.',
  },
  testflight: {
    id: 'testflight',
    label: 'TestFlight',
    field: 'What to Test',
    supportsNotes: true,
    localized: false,
    maxLength: 4000,
    requiresBuildIdentifier: true,
    platforms: ['ios'],
    describeExternal: 'Orbit submits the approved text as TestFlight What to Test for this build.',
  },
  app_store: {
    id: 'app_store',
    label: 'App Store',
    field: "What's New",
    supportsNotes: true,
    localized: true,
    maxLength: 4000,
    requiresBuildIdentifier: true,
    platforms: ['ios'],
    describeExternal: "Orbit submits localized What's New metadata bound to this version and build.",
  },
  github_release: {
    id: 'github_release',
    label: 'GitHub release',
    field: 'Release body',
    supportsNotes: true,
    localized: false,
    maxLength: 125_000,
    requiresBuildIdentifier: false,
    platforms: ['win', 'mac', 'linux'],
    describeExternal: 'Orbit uses the approved text as the release body on the configured repository.',
  },
  update_feed: {
    id: 'update_feed',
    label: 'Update feed',
    field: 'Release description',
    supportsNotes: true,
    localized: false,
    maxLength: 125_000,
    requiresBuildIdentifier: false,
    platforms: ['win', 'mac', 'linux'],
    describeExternal: 'Orbit writes the approved text as the update-feed release description.',
  },
  web_deploy: {
    id: 'web_deploy',
    label: 'Web deployment',
    field: null,
    supportsNotes: false,
    localized: false,
    maxLength: null,
    requiresBuildIdentifier: false,
    platforms: ['web'],
    describeExternal: 'This destination has no release-notes field. Orbit retains the notes in release history and the manifest.',
  },
  service_deploy: {
    id: 'service_deploy',
    label: 'Backend / service deployment',
    field: null,
    supportsNotes: false,
    localized: false,
    maxLength: null,
    requiresBuildIdentifier: false,
    platforms: ['service'],
    describeExternal: 'This destination has no release-notes field. Orbit retains the notes in release history and the manifest.',
  },
  custom: {
    id: 'custom',
    label: 'Custom destination',
    field: null,
    supportsNotes: false,
    localized: false,
    maxLength: null,
    requiresBuildIdentifier: false,
    platforms: [],
    extensionPoint: true,
    describeExternal: 'No adapter claims this destination. Orbit retains the notes and reports the delivery as unsupported.',
  },
};

const registeredAdapters = new Map(Object.entries(BUILT_IN_ADAPTERS));

/**
 * Extension point for web, backend/service, and custom destinations. A project
 * or plugin registers a capability descriptor plus an optional `apply`
 * transport; everything else (records, gating, idempotency) is unchanged.
 */
export function registerReleaseNoteAdapter(definition = {}) {
  const id = text(definition.id).toLowerCase();
  if (!id) throw new Error('A release-note adapter requires an id.');
  const descriptor = {
    id,
    label: text(definition.label) || id,
    field: definition.supportsNotes === true ? (text(definition.field) || 'Release notes') : null,
    supportsNotes: definition.supportsNotes === true,
    localized: definition.localized === true,
    maxLength: Number(definition.maxLength) > 0 ? Number(definition.maxLength) : null,
    requiresBuildIdentifier: definition.requiresBuildIdentifier === true,
    platforms: Array.isArray(definition.platforms) ? definition.platforms.map(String) : [],
    extensionPoint: true,
    describeExternal: text(definition.describeExternal)
      || (definition.supportsNotes === true
        ? 'Orbit sends the approved text to this destination.'
        : 'This destination has no release-notes field. Orbit retains the notes in release history and the manifest.'),
    apply: typeof definition.apply === 'function' ? definition.apply : null,
  };
  registeredAdapters.set(id, descriptor);
  return descriptor;
}

export function unregisterReleaseNoteAdapter(id) {
  const key = text(id).toLowerCase();
  if (Object.hasOwn(BUILT_IN_ADAPTERS, key)) {
    registeredAdapters.set(key, BUILT_IN_ADAPTERS[key]);
    return false;
  }
  return registeredAdapters.delete(key);
}

export function getReleaseNoteAdapter(id) {
  return registeredAdapters.get(text(id).toLowerCase()) || null;
}

export function listReleaseNoteAdapters() {
  return Array.from(registeredAdapters.values()).map(adapter => ({ ...adapter, apply: undefined }));
}

/**
 * Resolve the destination adapter for a Dispatch target. Anything Orbit does
 * not recognise resolves to the `custom` extension point rather than being
 * silently treated as a store upload.
 */
export function resolveReleaseNoteAdapterForTarget({
  destination = null, kind = null, platform = null, publishProvider = null,
} = {}) {
  const explicit = getReleaseNoteAdapter(destination);
  if (explicit) return explicit;
  const normalizedKind = text(kind).toLowerCase();
  const normalizedPlatform = text(platform).toLowerCase();
  if (normalizedKind === 'aab' || normalizedKind === 'apk') return getReleaseNoteAdapter('google_play');
  if (normalizedKind === 'ipa') return getReleaseNoteAdapter('testflight');
  // Platform wins over artifact kind: a web or service target ships a zip too,
  // and calling it a desktop package would claim an external notes field it
  // does not have.
  if (normalizedPlatform === 'web') return getReleaseNoteAdapter('web_deploy');
  if (['service', 'backend', 'api'].includes(normalizedPlatform)) return getReleaseNoteAdapter('service_deploy');
  if (['exe', 'installer', 'dmg', 'zip', 'package'].includes(normalizedKind)) {
    return text(publishProvider).toLowerCase() === 'github'
      ? getReleaseNoteAdapter('github_release')
      : getReleaseNoteAdapter('update_feed');
  }
  return getReleaseNoteAdapter('custom');
}

export function describeReleaseNoteDestination(adapter) {
  const descriptor = typeof adapter === 'string' ? getReleaseNoteAdapter(adapter) : adapter;
  if (!descriptor) return null;
  return {
    id: descriptor.id,
    label: descriptor.label,
    field: descriptor.field,
    supportsNotes: descriptor.supportsNotes,
    localized: descriptor.localized,
    maxLength: descriptor.maxLength,
    sentExternally: descriptor.supportsNotes === true,
    retainedInOrbit: true,
    summary: descriptor.describeExternal,
  };
}

// ── Google Play changelog file ──────────────────────────────────────────────

function safeJoin(root, ...segments) {
  const target = resolve(root, ...segments);
  const rel = relative(resolve(root), target);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('The Play Store metadata path resolves outside the project root.');
  }
  return target;
}

/**
 * Write the approved What's new text for one exact Play version code. Fastlane
 * reads `<metadata>/android/<locale>/changelogs/<versionCode>.txt`, so the file
 * name IS the version binding — a mismatched build identifier cannot pick up
 * another release's wording.
 */
export function writePlayStoreChangelog({
  projectRoot, metadataPath = 'fastlane/metadata', locale = 'en-US', versionCode, body,
} = {}) {
  const root = text(projectRoot);
  if (!root) throw new Error('Writing a Play Store changelog requires a project root.');
  const code = text(versionCode);
  if (!/^\d+$/.test(code)) {
    throw new Error('Google Play changelogs are keyed by the exact numeric version code.');
  }
  const value = String(body == null ? '' : body).replace(/\r\n/g, '\n').trimEnd();
  if (!value) throw new Error('Refusing to write empty Play Store release notes.');
  const metadataDir = safeJoin(root, metadataPath, 'android');
  const file = safeJoin(metadataDir, text(locale) || 'en-US', 'changelogs', `${code}.txt`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${value}\n`, 'utf8');
  return { path: file, metadataDir, versionCode: code, locale: text(locale) || 'en-US', length: value.length };
}

// ── Adapter application ─────────────────────────────────────────────────────

function unavailableResult(adapter, reason) {
  return {
    adapter: adapter.id,
    support: 'unavailable',
    attempted: false,
    confirmed: false,
    manualActionRequired: false,
    reason,
    destinationIdentifier: null,
    response: null,
  };
}

/**
 * Apply approved notes through one adapter.
 *
 * `transport` is injected by the caller (Fastlane, gh, an HTTP client, a plugin
 * hook). It must return `{ attempted, confirmed, destinationIdentifier,
 * response, manualAction }`. Absence of an explicit `confirmed: true` is
 * reported as attempted-but-unconfirmed, never as delivered.
 */
export async function applyReleaseNotesThroughAdapter({
  db, identity, adapter, transport = null, artifactReference = null, actor = null,
} = {}) {
  const descriptor = typeof adapter === 'string' ? getReleaseNoteAdapter(adapter) : adapter;
  if (!descriptor) throw new Error(`Unknown release-note destination adapter: ${adapter}.`);

  const approved = resolveApprovedReleaseNote(db, identity, { maxLength: descriptor.maxLength });
  if (!approved.ok) {
    return {
      ok: false,
      blocked: true,
      code: approved.code,
      reason: approved.reason,
      result: unavailableResult(descriptor, approved.reason),
      record: null,
    };
  }
  const note = approved.note;
  const quality = classifyReleaseNoteBody(note.body, { maxLength: descriptor.maxLength });
  if (!quality.ok) {
    return { ok: false, blocked: true, code: quality.code, reason: quality.reason, result: unavailableResult(descriptor, quality.reason), record: null };
  }

  const opened = beginReleaseNotePublication(db, {
    db, identity, note, adapter: descriptor.id,
    adapterSupport: descriptor.supportsNotes ? 'supported' : 'unavailable',
    artifactReference, actor,
  });
  if (opened.alreadyComplete) {
    // Requirement: a retry never creates a second destination release and never
    // changes approved wording.
    return {
      ok: true,
      reused: true,
      code: 'already_complete',
      reason: 'This exact release identity and note revision was already published to this destination.',
      result: {
        adapter: descriptor.id,
        support: descriptor.supportsNotes ? 'supported' : 'unavailable',
        attempted: false,
        confirmed: opened.record.destination_confirmation === 'confirmed',
        manualActionRequired: false,
        reason: 'Reused the recorded publication for an unchanged release identity.',
        destinationIdentifier: opened.record.destination_identifier || null,
        response: opened.record.destination_response || null,
      },
      record: opened.record,
      note,
    };
  }

  const record = opened.record;

  // Destinations with no native notes field: retain durably, report honestly.
  if (!descriptor.supportsNotes) {
    const updated = updateReleaseNotePublication(db, record.id, {
      artifactState: 'uploaded',
      notesState: 'retained_only',
      releaseAssociationState: 'unavailable',
      submissionState: 'released',
      destinationConfirmation: 'confirmed',
      adapterSupport: 'unavailable',
      destinationResponse: descriptor.describeExternal,
    }, { actor });
    return {
      ok: true,
      code: 'retained_only',
      reason: descriptor.describeExternal,
      result: {
        adapter: descriptor.id,
        support: 'unavailable',
        attempted: false,
        confirmed: false,
        manualActionRequired: false,
        retainedInOrbit: true,
        reason: descriptor.describeExternal,
        destinationIdentifier: null,
        response: null,
      },
      record: updated.record,
      note,
    };
  }

  const send = typeof transport === 'function' ? transport : descriptor.apply;
  if (typeof send !== 'function') {
    const reason = `No transport is wired for ${descriptor.label}; the approved notes are retained in Orbit and must be applied in the destination console.`;
    const updated = recordManualReleaseAction(db, record.id, { action: reason, actor });
    return {
      ok: true,
      code: 'manual_action_required',
      reason,
      result: {
        adapter: descriptor.id,
        support: 'supported',
        attempted: false,
        confirmed: false,
        manualActionRequired: true,
        reason,
        destinationIdentifier: null,
        response: null,
      },
      record: updated.record,
      note,
    };
  }

  let outcome;
  try {
    outcome = await send({
      adapter: descriptor,
      identity,
      note,
      body: note.body,
      locale: note.locale,
      version: note.version,
      buildIdentifier: note.build_identifier,
      artifactReference,
    });
  } catch (error) {
    const reason = error?.message || String(error);
    const updated = updateReleaseNotePublication(db, record.id, {
      artifactState: record.artifact_state === 'pending' ? 'built' : record.artifact_state,
      notesState: 'not_applied',
      submissionState: 'blocked',
      destinationConfirmation: 'unconfirmed',
      destinationResponse: reason,
    }, { actor });
    return {
      ok: false,
      code: 'adapter_failed',
      reason,
      result: {
        adapter: descriptor.id, support: 'supported', attempted: true, confirmed: false,
        manualActionRequired: false, reason, destinationIdentifier: null, response: reason,
      },
      record: updated.record,
      note,
    };
  }

  const attempted = outcome?.attempted !== false;
  const confirmed = outcome?.confirmed === true;
  const manualAction = text(outcome?.manualAction);
  if (manualAction) {
    const updated = recordManualReleaseAction(db, record.id, { action: manualAction, actor });
    return {
      ok: true,
      code: 'manual_action_required',
      reason: manualAction,
      result: {
        adapter: descriptor.id, support: 'supported', attempted, confirmed: false,
        manualActionRequired: true, reason: manualAction,
        destinationIdentifier: text(outcome?.destinationIdentifier) || null,
        response: outcome?.response ?? null,
      },
      record: updated.record,
      note,
    };
  }

  const updated = updateReleaseNotePublication(db, record.id, {
    artifactState: 'uploaded',
    notesState: attempted ? 'applied' : 'not_applied',
    releaseAssociationState: outcome?.releaseAssociated === false ? 'none' : 'associated',
    submissionState: outcome?.released === true ? 'released' : (attempted ? 'submitted' : 'none'),
    destinationConfirmation: confirmed ? 'confirmed' : 'unconfirmed',
    destinationIdentifier: text(outcome?.destinationIdentifier) || null,
    destinationResponse: outcome?.response == null ? null : outcome.response,
  }, { actor });

  return {
    ok: true,
    code: confirmed ? 'confirmed' : 'unconfirmed',
    reason: confirmed
      ? `${descriptor.label} confirmed the ${descriptor.field}.`
      : `${descriptor.label} accepted the request but did not confirm the ${descriptor.field}; Orbit will not claim delivery.`,
    result: {
      adapter: descriptor.id,
      support: 'supported',
      attempted,
      confirmed,
      manualActionRequired: false,
      reason: confirmed ? 'Destination confirmed the submitted notes.' : 'Destination did not confirm the submitted notes.',
      destinationIdentifier: text(outcome?.destinationIdentifier) || null,
      response: outcome?.response ?? null,
    },
    record: updated.record,
    note,
  };
}
