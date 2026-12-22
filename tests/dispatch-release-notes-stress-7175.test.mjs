// Prompt #7175 — QA stress suite for Dispatch release notes.
// Interrupted upload, detached execution, machine handoff, stale approval,
// simultaneous multi-target builds, timeouts, delayed destination responses,
// partial metadata success, unsupported adapters, and retries.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { getDatabase } from '../src/db-driver.js';
import {
  approveReleaseNoteRevision,
  assertReleaseNotesReady,
  beginReleaseNotePublication,
  ensureReleaseNotesSchema,
  getReleaseNotePublication,
  listReleaseNotePublications,
  recordManualReleaseAction,
  resolveApprovedReleaseNote,
  resolveReleaseNoteSourceRange,
  saveReleaseNoteRevision,
  updateReleaseNotePublication,
} from '../src/release-notes.js';
import {
  applyReleaseNotesThroughAdapter,
  registerReleaseNoteAdapter,
  unregisterReleaseNoteAdapter,
} from '../src/release-notes-adapters.js';
import {
  openDispatchPublication,
  prepareGooglePlayReleaseNotes,
  recordGooglePlayUploadOutcome,
  retainReleaseNotesWithoutDestination,
} from '../src/release-notes-dispatch.js';

const SCRATCH_ROOT = resolve('.orbit', 'tmp');
mkdirSync(SCRATCH_ROOT, { recursive: true });

const HEAD = 'a'.repeat(40);
const PREVIOUS = 'b'.repeat(40);
const LATER = 'c'.repeat(40);

function memoryDb() {
  const db = getDatabase(':memory:');
  ensureReleaseNotesSchema(db);
  return db;
}

function identity(overrides = {}) {
  return {
    project: 'stress',
    target: 'android-release-aab',
    channel: 'internal',
    locale: 'en-US',
    destination: 'google_play',
    version: '2.0.0',
    buildIdentifier: '900',
    fromCommit: PREVIOUS,
    toCommit: HEAD,
    ...overrides,
  };
}

function approved(db, overrides = {}, body = '- Sync is faster') {
  const id = identity(overrides);
  const note = saveReleaseNoteRevision(db, { identity: id, body, origin: 'manual' });
  const outcome = approveReleaseNoteRevision(db, { noteId: note.id, approvedBy: 'chris' });
  assert.equal(outcome.ok, true, outcome.reason);
  return { identity: id, note: outcome.note };
}

test('an interrupted upload leaves an incomplete record that a retry resumes without duplicating', () => {
  const db = memoryDb();
  const { identity: id, note } = approved(db);
  const first = beginReleaseNotePublication(db, { identity: id, note, adapter: 'google_play' });
  updateReleaseNotePublication(db, first.record.id, { artifactState: 'uploaded' });
  // The process dies here: nothing confirmed the notes.
  const interrupted = getReleaseNotePublication(db, first.record.id);
  assert.equal(interrupted.publication_state, 'artifact_uploaded');
  assert.notEqual(interrupted.publication_state, 'complete');

  const resumed = beginReleaseNotePublication(db, { identity: id, note, adapter: 'google_play' });
  assert.equal(resumed.record.id, first.record.id);
  assert.equal(resumed.record.attempt, 2);
  const settled = recordGooglePlayUploadOutcome(db, resumed.record.id, { uploaded: true, confirmed: true });
  assert.equal(settled.record.publication_state, 'complete');
  assert.equal(listReleaseNotePublications(db, { project: 'stress' }).length, 1);
});

test('a detached run that finishes after the session ends still settles exactly one record', () => {
  const db = memoryDb();
  const { identity: id, note } = approved(db);
  const opened = beginReleaseNotePublication(db, { identity: id, note, adapter: 'google_play' });
  // A second, detached settle arrives after the first completed the record.
  recordGooglePlayUploadOutcome(db, opened.record.id, { uploaded: true, confirmed: true });
  const late = recordGooglePlayUploadOutcome(db, opened.record.id, { uploaded: false, response: 'late failure report' });
  assert.equal(late.code, 'already_complete');
  assert.equal(late.record.publication_state, 'complete');
  assert.equal(late.record.submission_state, 'submitted');
});

test('a machine handoff reuses the same approval because identity, not machine, binds it', () => {
  const macDb = memoryDb();
  const { identity: id, note } = approved(macDb);
  // The PC opens the publication from the same durable identity.
  const opened = openDispatchPublication(macDb, { identity: { ...id }, adapter: 'google_play' });
  assert.equal(opened.ok, true);
  assert.equal(opened.note.id, note.id);
  assert.equal(opened.record.approval_identity, 'chris');
});

test('a stale approval never publishes after the source range moves on', () => {
  const db = memoryDb();
  const { identity: id } = approved(db);
  assert.equal(assertReleaseNotesReady(db, { identity: id, action: 'publish' }).allowed, true);
  const moved = { ...id, toCommit: LATER };
  const gate = assertReleaseNotesReady(db, { identity: moved, action: 'publish' });
  assert.equal(gate.allowed, false);
  assert.equal(gate.code, 'missing');
  assert.equal(assertReleaseNotesReady(db, { identity: moved, action: 'build' }).allowed, true);
});

test('an approval invalidated by a later edit blocks publication until re-approved', () => {
  const db = memoryDb();
  const { identity: id } = approved(db);
  saveReleaseNoteRevision(db, { identity: id, body: '- Reworded for clarity', origin: 'edited' });
  const blocked = assertReleaseNotesReady(db, { identity: id, action: 'publish' });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.code, 'unapproved');
  const latest = resolveApprovedReleaseNote(db, id).note;
  const reapproved = approveReleaseNoteRevision(db, { noteId: latest.id, approvedBy: 'chris' });
  assert.equal(reapproved.ok, true);
  assert.equal(assertReleaseNotesReady(db, { identity: id, action: 'publish' }).allowed, true);
});

test('simultaneous multi-target builds keep separate notes, ranges, and approvals', () => {
  const db = memoryDb();
  const targets = [
    { target: 'win', channel: 'production', destination: 'github_release', buildIdentifier: '1' },
    { target: 'mac', channel: 'production', destination: 'update_feed', buildIdentifier: '2' },
    { target: 'android-release-aab', channel: 'internal', destination: 'google_play', buildIdentifier: '900' },
    { target: 'ios-release', channel: 'testflight', destination: 'testflight', buildIdentifier: '311' },
    { target: 'web', channel: 'production', destination: 'web_deploy', buildIdentifier: 'w1' },
  ];
  const records = targets.map((scope, index) => {
    const { identity: id, note } = approved(db, scope, `- Change ${index}`);
    const opened = beginReleaseNotePublication(db, { identity: id, note, adapter: scope.destination });
    updateReleaseNotePublication(db, opened.record.id, {
      artifactState: 'uploaded', notesState: 'applied', releaseAssociationState: 'associated',
      submissionState: 'submitted', destinationConfirmation: 'confirmed',
    });
    return { scope, record: getReleaseNotePublication(db, opened.record.id), body: `- Change ${index}` };
  });
  assert.equal(new Set(records.map(entry => entry.record.id)).size, targets.length);
  for (const entry of records) {
    assert.equal(entry.record.submitted_body, entry.body);
    assert.equal(entry.record.target, entry.scope.target);
    assert.equal(entry.record.channel, entry.scope.channel);
  }
  // Each pair now has its own published range and no pair inherits another's.
  for (const scope of targets) {
    const range = resolveReleaseNoteSourceRange(db, {
      project: 'stress', target: scope.target, channel: scope.channel, headCommit: LATER,
    });
    assert.equal(range.trustworthy, true, `${scope.target}/${scope.channel}`);
    assert.equal(range.fromCommit, HEAD);
  }
  const crossed = resolveReleaseNoteSourceRange(db, {
    project: 'stress', target: 'win', channel: 'beta', headCommit: LATER,
  });
  assert.equal(crossed.trustworthy, false);
});

test('a transport timeout is recorded as blocked, never as a delivery', async () => {
  const db = memoryDb();
  const { identity: id } = approved(db, { target: 'win', destination: 'github_release', buildIdentifier: '1' });
  const applied = await applyReleaseNotesThroughAdapter({
    db, identity: id, adapter: 'github_release',
    transport: async () => { throw new Error('Timed out after 300000 ms waiting for the release API.'); },
  });
  assert.equal(applied.ok, false);
  assert.equal(applied.result.confirmed, false);
  assert.equal(applied.record.submission_state, 'blocked');
  assert.equal(applied.record.publication_state, 'failed');
  assert.match(applied.record.destination_response, /Timed out/);
});

test('a delayed destination response is unconfirmed until confirmation actually arrives', async () => {
  const db = memoryDb();
  const { identity: id } = approved(db, { target: 'mac', destination: 'update_feed', buildIdentifier: '2' });
  const applied = await applyReleaseNotesThroughAdapter({
    db, identity: id, adapter: 'update_feed',
    transport: async () => ({ attempted: true, response: 'queued for processing' }),
  });
  assert.equal(applied.record.destination_confirmation, 'unconfirmed');
  assert.equal(applied.record.publication_state, 'artifact_uploaded');

  const confirmed = updateReleaseNotePublication(db, applied.record.id, {
    destinationConfirmation: 'confirmed', destinationIdentifier: 'feed-2',
  });
  assert.equal(confirmed.record.publication_state, 'complete');
  assert.ok(confirmed.record.completed_at);
});

test('partial metadata success is reported as awaiting a manual step, artifact preserved', () => {
  const db = memoryDb();
  const { identity: id, note } = approved(db);
  const opened = openDispatchPublication(db, {
    identity: id, adapter: 'google_play', artifactReference: { path: '/artifacts/stress.aab' },
  });
  updateReleaseNotePublication(db, opened.record.id, {
    artifactState: 'uploaded', notesState: 'applied', releaseAssociationState: 'associated', submissionState: 'submitted',
  });
  const blocked = recordManualReleaseAction(db, opened.record.id, {
    action: 'Google Play accepted the bundle but held the release for a policy review. Approve it in the Play Console.',
  });
  assert.equal(blocked.record.publication_state, 'awaiting_manual_action');
  assert.equal(blocked.record.artifact_state, 'uploaded');
  assert.equal(blocked.record.submitted_body, note.body);
  assert.equal(JSON.parse(blocked.record.artifact_reference).path, '/artifacts/stress.aab');
  // A partially settled attempt is not a trustworthy prior published revision.
  const range = resolveReleaseNoteSourceRange(db, {
    project: 'stress', target: 'android-release-aab', channel: 'internal', headCommit: LATER,
  });
  assert.equal(range.trustworthy, false);
});

test('an unsupported destination retains the notes and never claims external delivery', () => {
  const db = memoryDb();
  const { identity: id, note } = approved(db, {
    target: 'edge-worker', channel: 'production', destination: 'custom', buildIdentifier: 'e1',
  }, '- Edge worker cold starts are faster');
  const retained = retainReleaseNotesWithoutDestination(db, { identity: id, destination: 'custom' });
  assert.equal(retained.externalDelivery, false);
  assert.equal(retained.record.adapter_support, 'unavailable');
  assert.equal(retained.manifestEntry.body, note.body);
  assert.match(retained.record.destination_response, /unsupported/i);
  // Retention IS a complete publication for range purposes: the notes are
  // durably recorded even though nothing external accepted them.
  const range = resolveReleaseNoteSourceRange(db, {
    project: 'stress', target: 'edge-worker', channel: 'production', headCommit: LATER,
  });
  assert.equal(range.trustworthy, true);
  assert.equal(range.fromCommit, HEAD);
});

test('a registered adapter that reports manual action does not mark the release complete', async () => {
  const db = memoryDb();
  registerReleaseNoteAdapter({
    id: 'stress_portal', label: 'Stress portal', supportsNotes: true, field: 'Notes', maxLength: 1000,
  });
  try {
    const { identity: id } = approved(db, {
      target: 'portal', channel: 'production', destination: 'stress_portal', buildIdentifier: 'p1',
    }, '- Portal update');
    const applied = await applyReleaseNotesThroughAdapter({
      db, identity: id, adapter: 'stress_portal',
      transport: async () => ({ attempted: true, manualAction: 'Paste the notes into the portal release form.' }),
    });
    assert.equal(applied.code, 'manual_action_required');
    assert.equal(applied.result.confirmed, false);
    assert.equal(applied.record.publication_state, 'awaiting_manual_action');
  } finally {
    unregisterReleaseNoteAdapter('stress_portal');
  }
});

test('repeated retries never change the approved wording that reaches the destination', async () => {
  const db = memoryDb();
  const { identity: id, note } = approved(db, { target: 'win', destination: 'github_release', buildIdentifier: '1' }, '- Exact approved wording');
  const bodies = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const applied = await applyReleaseNotesThroughAdapter({
      db, identity: id, adapter: 'github_release',
      transport: async ({ body }) => {
        bodies.push(body);
        return attempt < 3 ? { attempted: true } : { attempted: true, confirmed: true, destinationIdentifier: 'release-1' };
      },
    });
    assert.equal(applied.record.submitted_body, note.body);
  }
  assert.deepEqual(new Set(bodies), new Set([note.body]));
  assert.equal(listReleaseNotePublications(db, { project: 'stress' }).length, 1);
  const final = listReleaseNotePublications(db, { project: 'stress' })[0];
  assert.equal(final.publication_state, 'complete');
  assert.equal(final.attempt, 4);

  const afterComplete = await applyReleaseNotesThroughAdapter({
    db, identity: id, adapter: 'github_release',
    transport: async () => { throw new Error('a completed release must never be re-sent'); },
  });
  assert.equal(afterComplete.reused, true);
  assert.equal(afterComplete.code, 'already_complete');
});

test('a blocked publication preserves the staged Play changelog for the exact version code', () => {
  const db = memoryDb();
  const root = mkdtempSync(join(SCRATCH_ROOT, 'stress-play-'));
  try {
    const { identity: id, note } = approved(db);
    const prepared = prepareGooglePlayReleaseNotes(db, { projectRoot: root, identity: id });
    assert.equal(prepared.ok, true);
    const failed = recordGooglePlayUploadOutcome(db, prepared.record.id, {
      uploaded: false, response: 'Fastlane exited with code 1.',
    });
    assert.equal(failed.record.publication_state, 'failed');
    assert.equal(failed.record.submitted_body, note.body);
    assert.equal(
      readFileSync(join(root, 'fastlane', 'metadata', 'android', 'en-US', 'changelogs', '900.txt'), 'utf8').trim(),
      note.body,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an unapproved note can never open a customer-facing publication', () => {
  const db = memoryDb();
  const id = identity({ target: 'win', destination: 'github_release', buildIdentifier: '1' });
  saveReleaseNoteRevision(db, { identity: id, body: '- Not yet reviewed', origin: 'drafted' });
  const opened = openDispatchPublication(db, { identity: id, adapter: 'github_release' });
  assert.equal(opened.ok, false);
  assert.equal(opened.blocked, true);
  assert.equal(opened.record, null);
  assert.equal(listReleaseNotePublications(db, { project: 'stress' }).length, 0);
});
