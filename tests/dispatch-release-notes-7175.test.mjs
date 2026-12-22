// Prompt #7175 — reviewed release notes for every Dispatch publication.
// Contract tests: source-range selection, filtering, manual fallback, approval
// invalidation, the shared review model, the publication gate, and the typed
// destination adapters.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { getDatabase } from '../src/db-driver.js';
import {
  approveReleaseNoteRevision,
  assertReleaseNotesReady,
  beginReleaseNotePublication,
  classifyReleaseNoteBody,
  computeReleaseNotePublicationState,
  draftReleaseNotes,
  ensureReleaseNotesSchema,
  latestReleaseNote,
  listReleaseNoteEvents,
  recordManualReleaseAction,
  releaseIdentityFingerprint,
  resolveApprovedReleaseNote,
  resolveReleaseNoteSourceRange,
  saveReleaseNoteRevision,
  updateReleaseNotePublication,
} from '../src/release-notes.js';
import {
  applyReleaseNotesThroughAdapter,
  describeReleaseNoteDestination,
  getReleaseNoteAdapter,
  listReleaseNoteAdapters,
  registerReleaseNoteAdapter,
  resolveReleaseNoteAdapterForTarget,
  unregisterReleaseNoteAdapter,
  writePlayStoreChangelog,
} from '../src/release-notes-adapters.js';
import { buildReleaseNoteReview } from '../src/release-notes-review.js';
import {
  openDispatchPublication,
  prepareGooglePlayReleaseNotes,
  prepareAppleReleaseNotes,
  recordAppleSubmissionOutcome,
  recordGooglePlayUploadOutcome,
  releaseNoteManifestEntry,
  resolveDispatchReleaseIdentity,
  retainReleaseNotesWithoutDestination,
} from '../src/release-notes-dispatch.js';
import { ensureAndroidFastfile, generateFastfile, generateIosFastfile } from '../src/fastfile-gen.js';
import { parseReleaseNoteCommitLog } from '../src/release-notes-commits.js';

// The review panel ships as a classic browser script, so it is evaluated the
// way the dashboard loads it rather than imported as a module.
const panel = (() => {
  const source = readFileSync(new URL('../src/modules/release-notes-panel.js', import.meta.url), 'utf8');
  const sandbox = { module: { exports: {} }, console };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'release-notes-panel.js' });
  return sandbox.module.exports;
})();

const SCRATCH_ROOT = resolve('.orbit', 'tmp');
mkdirSync(SCRATCH_ROOT, { recursive: true });

const HEAD = 'a'.repeat(40);
const PREVIOUS = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);

function memoryDb() {
  const db = getDatabase(':memory:');
  ensureReleaseNotesSchema(db);
  return db;
}

function identity(overrides = {}) {
  return {
    project: 'demo',
    target: 'android-release-aab',
    channel: 'internal',
    locale: 'en-US',
    destination: 'google_play',
    version: '1.4.0',
    buildIdentifier: '4021',
    fromCommit: PREVIOUS,
    toCommit: HEAD,
    ...overrides,
  };
}

function approvedNote(db, overrides = {}, body = '- Faster sync\n- Fixed export') {
  const id = identity(overrides);
  const note = saveReleaseNoteRevision(db, { identity: id, body, origin: 'manual' });
  const approval = approveReleaseNoteRevision(db, { noteId: note.id, approvedBy: 'chris' });
  assert.equal(approval.ok, true, approval.reason);
  return { identity: id, note: approval.note };
}

function completePublication(db, id, note, adapter = 'google_play') {
  const opened = beginReleaseNotePublication(db, { identity: id, note, adapter });
  return updateReleaseNotePublication(db, opened.record.id, {
    artifactState: 'uploaded',
    notesState: 'applied',
    releaseAssociationState: 'associated',
    submissionState: 'submitted',
    destinationConfirmation: 'confirmed',
  });
}

// ── Drafting and filtering ──────────────────────────────────────────────────

test('drafting filters merge noise, bookkeeping, lockfiles, internal work, and secrets', () => {
  const draft = draftReleaseNotes({
    commits: [
      { sha: '1'.repeat(40), subject: '[Orbit] Prompt #7141 — Shared Boards window', parents: ['x'], files: ['src/boards.js'] },
      { sha: '2'.repeat(40), subject: 'Merge pull request #12 from feature/x', parents: ['x', 'y'], files: ['src/a.js'] },
      { sha: '3'.repeat(40), subject: 'chore: record completion log entries', parents: ['x'], files: ['COMPLETION_LOG.md'] },
      { sha: '4'.repeat(40), subject: 'Update dependencies', parents: ['x'], files: ['package-lock.json'] },
      { sha: '5'.repeat(40), subject: 'refactor: split the queue module', parents: ['x'], files: ['src/queue.js'] },
      { sha: '6'.repeat(40), subject: 'Rotate api_key=sk-abcdefghijklmnopqrstuvwx in the sync client', parents: ['x'], files: ['src/sync.js'] },
      { sha: '7'.repeat(40), subject: 'Add offline mode [internal]', parents: ['x'], files: ['src/offline.js'] },
      { sha: '8'.repeat(40), subject: 'Fix crash when opening a shared board', parents: ['x'], files: ['src/board.js'] },
    ],
  });
  assert.equal(draft.requiresManual, false);
  const lines = draft.body.split('\n');
  assert.deepEqual(lines, [
    '- Shared Boards window',
    '- Rotate api_key=[redacted] in the sync client',
    '- Fix crash when opening a shared board',
  ]);
  const reasons = Object.fromEntries(draft.excludedCommits.map(entry => [entry.sha.slice(0, 1), entry.reason]));
  assert.equal(reasons['2'], 'merge_noise');
  assert.equal(reasons['3'], 'bookkeeping');
  assert.equal(reasons['4'], 'lockfile_churn');
  assert.equal(reasons['5'], 'internal_only');
  assert.equal(reasons['7'], 'internal_only');
});

test('drafting never invents a change when nothing user-facing survives', () => {
  const draft = draftReleaseNotes({
    commits: [{ sha: '1'.repeat(40), subject: 'chore: bump lockfile', parents: ['x'], files: ['package-lock.json'] }],
  });
  assert.equal(draft.requiresManual, true);
  assert.equal(draft.body, '');
  assert.match(draft.reason, /will not invent/i);
});

test('the commit-log parser keeps paths separate from an empty commit body', () => {
  const recordSeparator = String.fromCharCode(30);
  const fieldSeparator = String.fromCharCode(31);
  const raw = [
    recordSeparator,
    'abc1234', fieldSeparator,
    'p1', fieldSeparator,
    'Ship it', fieldSeparator,
    '', fieldSeparator,
    ['', 'src/a.js', 'src/b.js', ''].join('\n'),
  ].join('');
  const parsed = parseReleaseNoteCommitLog(raw);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].body, '');
  assert.deepEqual(parsed[0].files, ['src/a.js', 'src/b.js']);
});

// ── Source-range selection ──────────────────────────────────────────────────

test('target and channel pairs never share a source range or approval', () => {
  const db = memoryDb();
  const androidInternal = approvedNote(db, {});
  completePublication(db, androidInternal.identity, androidInternal.note);

  const forSameTargetAndChannel = resolveReleaseNoteSourceRange(db, {
    project: 'demo', target: 'android-release-aab', channel: 'internal', headCommit: OTHER,
  });
  assert.equal(forSameTargetAndChannel.trustworthy, true);
  assert.equal(forSameTargetAndChannel.fromCommit, HEAD);

  for (const scope of [
    { target: 'android-release-aab', channel: 'production' },
    { target: 'ios-release', channel: 'internal' },
  ]) {
    const range = resolveReleaseNoteSourceRange(db, { project: 'demo', headCommit: OTHER, ...scope });
    assert.equal(range.trustworthy, false, `${scope.target}/${scope.channel} must not inherit a range`);
    assert.equal(range.reason, 'no_trustworthy_prior_revision');
  }
});

test('with no trustworthy prior revision the review demands manual notes and an explicit range', async () => {
  const db = memoryDb();
  const review = await buildReleaseNoteReview(db, {
    project: 'demo',
    target: 'web-app',
    targetConfig: { kind: 'zip', platform: 'web' },
    version: '2.0.0',
    buildIdentifier: '77',
    headCommit: HEAD,
    readCommits: () => { throw new Error('drafting must not run without a trustworthy range'); },
  });
  assert.equal(review.ready, false);
  assert.equal(review.requiresManualNotes, true);
  assert.equal(review.requiresManualSourceRange, true);
  assert.match(review.blockedReason, /Supply the source commit range/i);

  const manual = await buildReleaseNoteReview(db, {
    project: 'demo',
    target: 'web-app',
    targetConfig: { kind: 'zip', platform: 'web' },
    version: '2.0.0',
    buildIdentifier: '77',
    headCommit: HEAD,
    manualFromCommit: PREVIOUS,
    readCommits: () => [{ sha: '9'.repeat(40), subject: 'Add saved views', parents: ['x'], files: ['src/views.js'] }],
  });
  assert.equal(manual.requiresManualSourceRange, false);
  assert.equal(manual.sourceRange.origin, 'manual');
  assert.equal(manual.note.body, '- Add saved views');
});

// ── Approval binding and invalidation ───────────────────────────────────────

test('approval is bound to the complete release identity', () => {
  const db = memoryDb();
  const { identity: id } = approvedNote(db);
  assert.equal(resolveApprovedReleaseNote(db, id).ok, true);

  const changes = [
    { field: 'version', value: '1.4.1' },
    { field: 'buildIdentifier', value: '4022' },
    { field: 'target', value: 'android-release-apk' },
    { field: 'channel', value: 'production' },
    { field: 'locale', value: 'de-DE' },
    { field: 'destination', value: 'app_store' },
    { field: 'fromCommit', value: OTHER },
    { field: 'toCommit', value: OTHER },
  ];
  for (const change of changes) {
    const mutated = { ...id, [change.field]: change.value };
    assert.notEqual(releaseIdentityFingerprint(mutated), releaseIdentityFingerprint(id));
    const resolved = resolveApprovedReleaseNote(db, mutated);
    assert.equal(resolved.ok, false, `changing ${change.field} must invalidate the approval`);
    assert.equal(resolved.code, 'missing');
  }
});

test('editing the notes invalidates the earlier approval', () => {
  const db = memoryDb();
  const { identity: id } = approvedNote(db);
  const edited = saveReleaseNoteRevision(db, { identity: id, body: '- Different wording', origin: 'edited' });
  assert.equal(edited.revision, 2);
  const resolved = resolveApprovedReleaseNote(db, id);
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, 'unapproved');
  const previous = latestReleaseNote(db, id);
  assert.equal(previous.approval_state, 'draft');
});

test('blank, placeholder, and over-limit notes cannot be approved', () => {
  const db = memoryDb();
  const id = identity();
  for (const body of ['', '   ', 'TBD', '- TODO\n- N/A']) {
    const note = saveReleaseNoteRevision(db, { identity: id, body: body || 'seed', origin: 'manual' });
    if (!body.trim()) continue;
    const outcome = approveReleaseNoteRevision(db, { noteId: note.id, approvedBy: 'chris' });
    assert.equal(outcome.ok, false, `"${body}" must not be approvable`);
    assert.ok(['blank', 'placeholder'].includes(outcome.code), outcome.code);
  }
  const long = saveReleaseNoteRevision(db, { identity: id, body: `- ${'Longer wording than Play allows. '.repeat(30)}`, origin: 'manual' });
  const outcome = approveReleaseNoteRevision(db, { noteId: long.id, approvedBy: 'chris', maxLength: 500 });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 'too_long');
  assert.match(outcome.reason, /never truncates/i);
});

// ── Publication gate ────────────────────────────────────────────────────────

test('production publication is blocked by invalid notes while build-only stays available', () => {
  const db = memoryDb();
  const id = identity();
  const blocked = assertReleaseNotesReady(db, { identity: id, action: 'publish', maxLength: 500 });
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason, /Build-only actions remain available/);
  assert.equal(assertReleaseNotesReady(db, { identity: id, action: 'build' }).allowed, true);

  const note = saveReleaseNoteRevision(db, { identity: id, body: '- Real change', origin: 'manual' });
  assert.equal(assertReleaseNotesReady(db, { identity: id, action: 'publish' }).allowed, false);
  approveReleaseNoteRevision(db, { noteId: note.id, approvedBy: 'chris' });
  assert.equal(assertReleaseNotesReady(db, { identity: id, action: 'publish' }).allowed, true);
});

test('upload success alone is not publication completion', () => {
  assert.equal(computeReleaseNotePublicationState({ artifactState: 'uploaded' }), 'artifact_uploaded');
  assert.equal(computeReleaseNotePublicationState({
    artifactState: 'uploaded', notesState: 'applied', submissionState: 'submitted', destinationConfirmation: 'unconfirmed',
  }), 'artifact_uploaded');
  assert.equal(computeReleaseNotePublicationState({
    artifactState: 'uploaded', notesState: 'applied', submissionState: 'submitted', destinationConfirmation: 'confirmed',
  }), 'complete');
  assert.equal(computeReleaseNotePublicationState({ notesState: 'manual_action_required' }), 'awaiting_manual_action');
  assert.equal(computeReleaseNotePublicationState({ submissionState: 'blocked' }), 'failed');
});

// ── Shared review panel model ───────────────────────────────────────────────

test('one review model serves desktop, web, service, Android, iOS, and custom targets', async () => {
  const db = memoryDb();
  const cases = [
    { target: 'win', targetConfig: { kind: 'exe', platform: 'win' }, publishProvider: 'github', destination: 'github_release', external: true },
    { target: 'mac', targetConfig: { kind: 'dmg', platform: 'mac' }, publishProvider: null, destination: 'update_feed', external: true },
    { target: 'web', targetConfig: { kind: 'zip', platform: 'web' }, destination: 'web_deploy', external: false },
    { target: 'api', targetConfig: { kind: 'zip', platform: 'service' }, destination: 'service_deploy', external: false },
    { target: 'android', targetConfig: { kind: 'aab', platform: 'android' }, destination: 'google_play', external: true },
    { target: 'ios', targetConfig: { kind: 'ipa', platform: 'ios' }, destination: 'testflight', external: true },
    { target: 'edge', targetConfig: { kind: 'weird', platform: 'unknown' }, destination: 'custom', external: false },
  ];
  for (const scenario of cases) {
    const review = await buildReleaseNoteReview(db, {
      project: 'demo',
      target: scenario.target,
      targetConfig: scenario.targetConfig,
      version: '3.1.0',
      buildIdentifier: '900',
      headCommit: HEAD,
      manualFromCommit: PREVIOUS,
      publishProvider: scenario.publishProvider,
      readCommits: () => [{ sha: 'd'.repeat(40), subject: 'Add a shared filter bar', parents: ['x'], files: ['src/ui.js'] }],
    });
    assert.equal(review.destination, scenario.destination, scenario.target);
    assert.equal(review.destinationInfo.sentExternally, scenario.external, scenario.target);
    assert.equal(review.destinationInfo.retainedInOrbit, true);
    assert.deepEqual(review.actions, ['approve', 'edit', 'regenerate']);
    assert.equal(review.note.body, '- Add a shared filter bar');
    assert.equal(review.ready, false, 'a fresh draft is never pre-approved');
  }
});

test('the review model reports the destination limit and blocks approval above it', async () => {
  const db = memoryDb();
  const review = await buildReleaseNoteReview(db, {
    project: 'demo',
    target: 'android',
    targetConfig: { kind: 'aab', platform: 'android' },
    version: '3.1.0',
    buildIdentifier: '900',
    headCommit: HEAD,
    manualFromCommit: PREVIOUS,
    readCommits: () => [{ sha: 'd'.repeat(40), subject: 'Longer wording than Play allows. '.repeat(30), parents: ['p'], files: ['src/ui.js'] }],
  });
  assert.equal(review.destinationInfo.maxLength, 500);
  assert.ok(review.note.body.length <= 500);
  const over = saveReleaseNoteRevision(db, {
    identity: { ...identity({ target: 'android', channel: review.channel, buildIdentifier: '900', version: '3.1.0' }), destination: 'google_play' },
    body: `- ${'Longer wording than Play allows. '.repeat(30)}`,
    origin: 'edited',
  });
  const approval = approveReleaseNoteRevision(db, { noteId: over.id, approvedBy: 'chris', maxLength: 500 });
  assert.equal(approval.ok, false);
  assert.equal(approval.code, 'too_long');
});

// ── Destination adapters ────────────────────────────────────────────────────

test('adapter resolution covers every configured Dispatch target kind', () => {
  assert.equal(resolveReleaseNoteAdapterForTarget({ kind: 'aab', platform: 'android' }).id, 'google_play');
  assert.equal(resolveReleaseNoteAdapterForTarget({ kind: 'ipa', platform: 'ios' }).id, 'testflight');
  assert.equal(resolveReleaseNoteAdapterForTarget({ kind: 'exe', platform: 'win', publishProvider: 'github' }).id, 'github_release');
  assert.equal(resolveReleaseNoteAdapterForTarget({ kind: 'dmg', platform: 'mac' }).id, 'update_feed');
  assert.equal(resolveReleaseNoteAdapterForTarget({ platform: 'web' }).id, 'web_deploy');
  assert.equal(resolveReleaseNoteAdapterForTarget({ platform: 'service' }).id, 'service_deploy');
  assert.equal(resolveReleaseNoteAdapterForTarget({ platform: 'quantum' }).id, 'custom');
  assert.equal(describeReleaseNoteDestination('app_store').field, "What's New");
  assert.ok(listReleaseNoteAdapters().length >= 8);
});

test('Google Play notes are written for the exact version code and the lane stops skipping changelogs', () => {
  const root = mkdtempSync(join(SCRATCH_ROOT, 'play-'));
  try {
    const written = writePlayStoreChangelog({
      projectRoot: root, locale: 'en-US', versionCode: '4021', body: '- Faster sync',
    });
    assert.ok(written.path.replace(/\\/g, '/').endsWith('fastlane/metadata/android/en-US/changelogs/4021.txt'));
    assert.equal(readFileSync(written.path, 'utf8').trim(), '- Faster sync');
    assert.throws(() => writePlayStoreChangelog({ projectRoot: root, versionCode: 'latest', body: '- x' }), /exact numeric version code/);
    assert.throws(() => writePlayStoreChangelog({ projectRoot: root, versionCode: '4021', body: '  ' }), /empty/);

    const fastfile = readFileSync(generateFastfile(root), 'utf8');
    assert.match(fastfile, /skip_upload_changelogs: !ORBIT_PLAY_HAS_NOTES/);
    assert.doesNotMatch(fastfile, /skip_upload_changelogs: true/);
    assert.match(fastfile, /options\[:metadata_path\] = ORBIT_PLAY_METADATA if ORBIT_PLAY_HAS_NOTES/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the generated iOS Fastfile carries both What to Test and What\'s New lanes', () => {
  const root = mkdtempSync(join(SCRATCH_ROOT, 'ios-'));
  try {
    const fastfile = readFileSync(generateIosFastfile(root, 'ios/App/fastlane'), 'utf8');
    assert.match(fastfile, /changelog: ENV\['ORBIT_TESTFLIGHT_CHANGELOG'\]/);
    assert.match(fastfile, /lane :orbit_appstore_metadata/);
    assert.match(fastfile, /release_notes: \{ locale => notes \}/);
    assert.match(fastfile, /app_version: ENV\['ORBIT_IOS_VERSION'\]/);
    assert.match(fastfile, /build_number: ENV\['ORBIT_IOS_BUILD_NUMBER'\]/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('approved Play notes upgrade the older Orbit-generated Android lane and preserve custom Fastfiles', () => {
  const root = mkdtempSync(join(SCRATCH_ROOT, 'play-legacy-'));
  try {
    const fastfilePath = generateFastfile(root);
    const legacy = [
      '# Generated by Orbit — changes will be overwritten.',
      'lane :internal do',
      '  gradle(task: "bundle")',
      '  upload_to_play_store(skip_upload_changelogs: true)',
      'end',
    ].join('\r\n');
    writeFileSync(fastfilePath, legacy);
    ensureAndroidFastfile(root, { managed: false, requireChangelogs: true });
    assert.equal(readFileSync(fastfilePath, 'utf8'), legacy);
    ensureAndroidFastfile(root);
    assert.equal(readFileSync(fastfilePath, 'utf8'), legacy);

    ensureAndroidFastfile(root, { requireChangelogs: true });
    const migrated = readFileSync(fastfilePath, 'utf8');
    assert.match(migrated, /skip_upload_changelogs: !ORBIT_PLAY_HAS_NOTES/);
    assert.match(migrated, /aab: ENV\['ORBIT_AAB_PATH'\]/);
    assert.doesNotMatch(migrated, /gradle\(/);

    const custom = legacy.replace('# Generated by Orbit — changes will be overwritten.', '# Custom Fastfile');
    writeFileSync(fastfilePath, custom);
    ensureAndroidFastfile(root, { requireChangelogs: true });
    assert.equal(readFileSync(fastfilePath, 'utf8'), custom);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the Android dry run stages the changelog for the exact version code only', () => {
  const db = memoryDb();
  const root = mkdtempSync(join(SCRATCH_ROOT, 'play-run-'));
  try {
    const { identity: id, note } = approvedNote(db);
    const prepared = prepareGooglePlayReleaseNotes(db, { projectRoot: root, identity: id });
    assert.equal(prepared.ok, true);
    assert.equal(prepared.env.ORBIT_PLAY_METADATA_PATH, join(root, 'fastlane', 'metadata', 'android'));
    assert.equal(prepared.env.ORBIT_ANDROID_VERSION_CODE, '4021');
    assert.ok(existsSync(join(root, 'fastlane', 'metadata', 'android', 'en-US', 'changelogs', '4021.txt')));
    assert.ok(!existsSync(join(root, 'fastlane', 'metadata', 'android', 'en-US', 'changelogs', '4022.txt')));
    assert.equal(readFileSync(join(prepared.env.ORBIT_PLAY_METADATA_PATH, 'en-US', 'changelogs', '4021.txt'), 'utf8').trim(), note.body);

    const settled = recordGooglePlayUploadOutcome(db, prepared.record.id, {
      uploaded: true, confirmed: true, destinationIdentifier: 'play:com.demo:internal',
    });
    assert.equal(settled.record.publication_state, 'complete');
    assert.equal(settled.record.notes_state, 'applied');
    assert.equal(settled.record.submitted_body, note.body);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('TestFlight and App Store metadata are separate paths with separate approvals', () => {
  const db = memoryDb();
  const testflight = approvedNote(db, { target: 'ios-release', channel: 'testflight', destination: 'testflight', buildIdentifier: '311' }, '- Try the new board view');
  const prepared = prepareAppleReleaseNotes(db, { identity: testflight.identity, destination: 'testflight' });
  assert.equal(prepared.ok, true);
  assert.equal(prepared.env.ORBIT_TESTFLIGHT_CHANGELOG, '- Try the new board view');
  assert.equal(prepared.env.ORBIT_APPSTORE_WHATS_NEW, undefined);

  const storeIdentity = { ...testflight.identity, destination: 'app_store', channel: 'production' };
  const blocked = prepareAppleReleaseNotes(db, { identity: storeIdentity, destination: 'app_store' });
  assert.equal(blocked.ok, false, 'a TestFlight approval must not carry into the App Store');

  const store = approvedNote(db, {
    target: 'ios-release', channel: 'production', destination: 'app_store', buildIdentifier: '311',
  }, '- Board view, redesigned');
  const storePrepared = prepareAppleReleaseNotes(db, { identity: store.identity, destination: 'app_store' });
  assert.equal(storePrepared.ok, true);
  assert.equal(storePrepared.env.ORBIT_APPSTORE_WHATS_NEW, '- Board view, redesigned');
  assert.equal(storePrepared.env.ORBIT_APPSTORE_LOCALE, 'en-US');
  assert.equal(storePrepared.record.version, '1.4.0');
  assert.equal(storePrepared.record.build_identifier, '311');

  const settled = recordAppleSubmissionOutcome(db, storePrepared.record.id, {
    uploaded: true, confirmed: true, released: true, destinationIdentifier: 'asc:1.4.0:311',
  });
  assert.equal(settled.record.publication_state, 'complete');
  assert.equal(settled.record.submission_state, 'released');
});

test('a desktop release uses the approved notes as its release body', async () => {
  const db = memoryDb();
  const { identity: id, note } = approvedNote(db, {
    target: 'win', channel: 'production', destination: 'github_release', buildIdentifier: '512',
  }, '- Windows installer is smaller');
  let seen = null;
  const applied = await applyReleaseNotesThroughAdapter({
    db,
    identity: id,
    adapter: 'github_release',
    transport: async ({ body }) => {
      seen = body;
      return { attempted: true, confirmed: true, released: true, destinationIdentifier: 'https://github.com/demo/app/releases/tag/v1.4.0' };
    },
  });
  assert.equal(applied.ok, true);
  assert.equal(seen, note.body);
  assert.equal(applied.result.confirmed, true);
  assert.equal(applied.record.publication_state, 'complete');
  assert.equal(applied.record.destination_identifier, 'https://github.com/demo/app/releases/tag/v1.4.0');
});

test('destinations without a notes field retain notes and report an honest unsupported result', () => {
  const db = memoryDb();
  for (const destination of ['web_deploy', 'service_deploy', 'custom']) {
    const { identity: id, note } = approvedNote(db, {
      target: `t-${destination}`, channel: 'production', destination, buildIdentifier: '1',
    }, '- Deployed the new pricing page');
    const retained = retainReleaseNotesWithoutDestination(db, { identity: id, destination });
    assert.equal(retained.ok, true, destination);
    assert.equal(retained.externalDelivery, false, destination);
    assert.equal(retained.record.notes_state, 'retained_only');
    assert.equal(retained.record.adapter_support, 'unavailable');
    assert.equal(retained.record.publication_state, 'complete');
    assert.equal(retained.manifestEntry.body, note.body);
    assert.equal(retained.manifestEntry.externalDelivery, false);
    assert.deepEqual(releaseNoteManifestEntry(retained.record, note).sourceRange, { fromCommit: PREVIOUS, toCommit: HEAD });
  }
});

test('an adapter never claims a delivery it cannot verify', async () => {
  const db = memoryDb();
  const { identity: id } = approvedNote(db, { target: 'win', destination: 'github_release', buildIdentifier: '9' }, '- Something real');
  const applied = await applyReleaseNotesThroughAdapter({
    db, identity: id, adapter: 'github_release',
    transport: async () => ({ attempted: true }),
  });
  assert.equal(applied.result.confirmed, false);
  assert.equal(applied.record.destination_confirmation, 'unconfirmed');
  assert.notEqual(applied.record.publication_state, 'complete');
  assert.match(applied.reason, /did not confirm/i);
});

test('a supported destination with no wired transport asks for the exact manual step', async () => {
  const db = memoryDb();
  const { identity: id } = approvedNote(db, { target: 'mac', destination: 'update_feed', buildIdentifier: '3' }, '- Real change');
  const applied = await applyReleaseNotesThroughAdapter({ db, identity: id, adapter: 'update_feed' });
  assert.equal(applied.code, 'manual_action_required');
  assert.equal(applied.record.publication_state, 'awaiting_manual_action');
  assert.match(applied.record.manual_action, /destination console/i);
  assert.equal(applied.record.submitted_body, '- Real change');
});

test('a custom adapter can be registered and unregistered through the extension point', async () => {
  const db = memoryDb();
  registerReleaseNoteAdapter({
    id: 'demo_portal', label: 'Demo portal', supportsNotes: true, field: 'Changelog', maxLength: 200,
  });
  try {
    assert.equal(getReleaseNoteAdapter('demo_portal').label, 'Demo portal');
    const { identity: id } = approvedNote(db, { target: 'portal', destination: 'demo_portal', buildIdentifier: '2' }, '- Portal notes');
    const applied = await applyReleaseNotesThroughAdapter({
      db, identity: id, adapter: 'demo_portal',
      transport: async () => ({ attempted: true, confirmed: true, destinationIdentifier: 'portal-42' }),
    });
    assert.equal(applied.record.publication_state, 'complete');
    assert.equal(applied.record.destination_identifier, 'portal-42');
  } finally {
    unregisterReleaseNoteAdapter('demo_portal');
  }
  assert.equal(getReleaseNoteAdapter('demo_portal'), null);
});

// ── Manual blockers, retries, auditability ──────────────────────────────────

test('a compliance blocker preserves the artifact and the approved notes', () => {
  const db = memoryDb();
  const { identity: id, note } = approvedNote(db, {}, '- Held for review');
  const opened = openDispatchPublication(db, {
    identity: id, adapter: 'google_play', artifactReference: { path: '/artifacts/app.aab' },
  });
  updateReleaseNotePublication(db, opened.record.id, { artifactState: 'uploaded' });
  const blocked = recordManualReleaseAction(db, opened.record.id, {
    action: 'Complete the Play Console data-safety declaration, then resume the release.',
  });
  assert.equal(blocked.record.publication_state, 'awaiting_manual_action');
  assert.equal(blocked.record.artifact_state, 'uploaded');
  assert.equal(blocked.record.submitted_body, note.body);
  assert.equal(JSON.parse(blocked.record.artifact_reference).path, '/artifacts/app.aab');
  assert.match(blocked.record.manual_action, /data-safety declaration/);
});

test('a retry reuses the approved revision and never duplicates the destination release', () => {
  const db = memoryDb();
  const { identity: id, note } = approvedNote(db);
  const first = beginReleaseNotePublication(db, { identity: id, note, adapter: 'google_play' });
  const retry = beginReleaseNotePublication(db, { identity: id, note, adapter: 'google_play' });
  assert.equal(retry.reused, true);
  assert.equal(retry.record.id, first.record.id);
  assert.equal(retry.record.attempt, 2);
  assert.equal(retry.record.submitted_body, note.body);

  updateReleaseNotePublication(db, first.record.id, {
    artifactState: 'uploaded', notesState: 'applied', releaseAssociationState: 'associated',
    submissionState: 'submitted', destinationConfirmation: 'confirmed',
  });
  const afterComplete = beginReleaseNotePublication(db, { identity: id, note, adapter: 'google_play' });
  assert.equal(afterComplete.alreadyComplete, true);
  assert.equal(afterComplete.record.attempt, 2, 'a completed publication is not re-attempted');
  const rows = db.prepare('SELECT COUNT(*) AS n FROM release_note_publications').get();
  assert.equal(rows.n, 1);
});

test('a publication attempt must use the note for its own identity', () => {
  const db = memoryDb();
  const { note } = approvedNote(db);
  assert.throws(
    () => beginReleaseNotePublication(db, { identity: identity({ version: '9.9.9' }), note, adapter: 'google_play' }),
    /approved note for this exact release identity/,
  );
});

test('notes, approval identity, source range, adapter result, and destination response are recorded', () => {
  const db = memoryDb();
  const { identity: id, note } = approvedNote(db);
  const opened = beginReleaseNotePublication(db, { identity: id, note, adapter: 'google_play' });
  const settled = updateReleaseNotePublication(db, opened.record.id, {
    artifactState: 'uploaded', notesState: 'applied', releaseAssociationState: 'associated',
    submissionState: 'submitted', destinationConfirmation: 'confirmed',
    destinationIdentifier: 'play:demo:internal', destinationResponse: 'accepted',
  });
  const row = settled.record;
  assert.equal(row.submitted_body, note.body);
  assert.equal(row.approval_identity, 'chris');
  assert.equal(row.note_revision, note.revision);
  assert.equal(row.source_from_commit, PREVIOUS);
  assert.equal(row.source_to_commit, HEAD);
  assert.equal(row.locale, 'en-US');
  assert.equal(row.adapter, 'google_play');
  assert.equal(row.destination_response, 'accepted');
  assert.equal(row.publication_state, 'complete');
  const events = listReleaseNoteEvents(db, { identityFingerprint: releaseIdentityFingerprint(id) });
  const kinds = events.map(event => event.kind);
  assert.ok(kinds.includes('revision_saved'));
  assert.ok(kinds.includes('approved'));
  assert.ok(kinds.includes('publication_opened'));
  assert.ok(kinds.includes('publication_complete'));
});

test('a stored destination response never keeps a credential', () => {
  const db = memoryDb();
  const { identity: id, note } = approvedNote(db);
  const opened = beginReleaseNotePublication(db, { identity: id, note, adapter: 'google_play' });
  const settled = updateReleaseNotePublication(db, opened.record.id, {
    destinationResponse: 'rejected: authorization=ghp_abcdefghijklmnopqrstuvwxyz012345',
  });
  assert.doesNotMatch(settled.record.destination_response, /ghp_[A-Za-z0-9]{20,}/);
  assert.match(settled.record.destination_response, /\[redacted\]/);
});

test('Orbit refuses a release identity without a real source commit', () => {
  assert.throws(() => releaseIdentityFingerprint(identity({ toCommit: 'HEAD' })), /never guesses/);
  assert.throws(() => releaseIdentityFingerprint(identity({ version: '' })), /incomplete/);
  const db = memoryDb();
  const unresolved = resolveDispatchReleaseIdentity(db, {
    project: 'demo', target: 'android', targetConfig: { kind: 'aab', platform: 'android' },
    version: '1.0.0', buildIdentifier: '5', headCommit: HEAD,
  });
  assert.equal(unresolved.ok, false);
  assert.equal(unresolved.code, 'no_trustworthy_prior_revision');
});

test('release-note body classification reports the destination limit it checked', () => {
  const verdict = classifyReleaseNoteBody('- ok', { maxLength: 500 });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.maxLength, 500);
  assert.equal(verdict.length, 4);
});

test('the generated Fastfiles are valid Ruby when Ruby is available', (t) => {
  let ruby = true;
  try {
    execFileSync('ruby', ['--version'], { stdio: 'ignore', windowsHide: true });
  } catch {
    ruby = false;
  }
  if (!ruby) return t.skip('Ruby is not installed on this machine.');
  const root = mkdtempSync(join(SCRATCH_ROOT, 'ruby-'));
  try {
    execFileSync('ruby', ['-c', generateFastfile(root)], { stdio: 'ignore', windowsHide: true });
    execFileSync('ruby', ['-c', generateIosFastfile(root, 'ios/App/fastlane')], { stdio: 'ignore', windowsHide: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return undefined;
});

// ── Shared review panel (static render) ─────────────────────────────────────

test('the shared review panel renders the full contract for every target kind', async () => {
  const db = memoryDb();
  const cases = [
    { target: 'win', targetConfig: { kind: 'exe', platform: 'win' }, publishProvider: 'github', label: 'GitHub release', external: true },
    { target: 'web', targetConfig: { kind: 'zip', platform: 'web' }, label: 'Web deployment', external: false },
    { target: 'api', targetConfig: { kind: 'zip', platform: 'service' }, label: 'Backend / service deployment', external: false },
    { target: 'android', targetConfig: { kind: 'aab', platform: 'android' }, label: 'Google Play', external: true },
    { target: 'ios', targetConfig: { kind: 'ipa', platform: 'ios' }, label: 'TestFlight', external: true },
    { target: 'edge', targetConfig: { kind: 'weird', platform: 'unknown' }, label: 'Custom destination', external: false },
  ];
  for (const scenario of cases) {
    const review = await buildReleaseNoteReview(db, {
      project: 'demo',
      target: scenario.target,
      targetConfig: scenario.targetConfig,
      version: '3.1.0',
      buildIdentifier: '900',
      headCommit: HEAD,
      manualFromCommit: PREVIOUS,
      publishProvider: scenario.publishProvider,
      readCommits: () => [{ sha: 'd'.repeat(40), subject: 'Add a shared filter bar', parents: ['x'], files: ['src/ui.js'] }],
    });
    const state = panel.rnState(`ck-${scenario.target}`);
    Object.assign(state, {
      target: scenario.target, channel: review.channel, locale: review.locale,
      version: review.version, buildIdentifier: review.buildIdentifier, review,
    });
    const html = panel.rnRenderReleaseNotesPanel(`ck-${scenario.target}`, 'demo', [[scenario.target, scenario.targetConfig]]);
    for (const fragment of [
      'Release notes', 'Target', 'Channel', 'Destination', 'Locale',
      'Version / build', 'Source range', 'Destination limit',
      'Approve', 'Edit', 'Regenerate',
    ]) {
      assert.ok(html.includes(fragment), `${scenario.target} panel is missing "${fragment}"`);
    }
    assert.ok(
      html.includes(scenario.external ? `Sent to ${scenario.label}` : 'Retained in Orbit only'),
      `${scenario.target} panel must state where the notes go`,
    );
    assert.ok(html.includes('Awaiting approval'), `${scenario.target} panel must not imply approval`);
    assert.ok(html.includes(PREVIOUS), `${scenario.target} panel must show the source range`);
  }
});

test('the review panel blocks Approve and explains an over-limit body', () => {
  const state = panel.rnState('ck-limit');
  Object.assign(state, {
    target: 'android', channel: 'internal', locale: 'en-US', version: '1.0.0', buildIdentifier: '1',
    review: {
      project: 'demo', target: 'android', channel: 'internal', locale: 'en-US',
      destination: 'google_play', version: '1.0.0', buildIdentifier: '1',
      sourceRange: { fromCommit: PREVIOUS, toCommit: HEAD, origin: 'manual', trustworthy: true },
      destinationInfo: { label: 'Google Play', field: "What's new", maxLength: 500, sentExternally: true, retainedInOrbit: true },
      actions: ['approve', 'edit', 'regenerate'],
      note: { id: 'n1', revision: 1, body: 'y'.repeat(600), approvalState: 'draft' },
      blockedReason: null,
    },
  });
  const html = panel.rnRenderReleaseNotesPanel('ck-limit', 'demo', [['android', { kind: 'aab', platform: 'android' }]]);
  assert.match(html, /Orbit will not truncate approved wording/);
  assert.match(html, /disabled onclick="rnReleaseNotesApprove/);
});

// ── Fail-closed identity recovery on the publish path ───────────────────────

test('a publish path recovers a manually chosen source range from the approved note', () => {
  const db = memoryDb();
  const manualStart = 'e'.repeat(40);
  const id = identity({ target: 'android-release-aab', channel: 'internal', fromCommit: manualStart });
  const note = saveReleaseNoteRevision(db, { identity: id, body: '- Operator supplied wording', origin: 'manual' });
  approveReleaseNoteRevision(db, { noteId: note.id, approvedBy: 'chris' });

  // The build knows every component except the range start the reviewer chose.
  const resolved = resolveDispatchReleaseIdentity(db, {
    project: 'demo',
    target: 'android-release-aab',
    targetConfig: { kind: 'aab', platform: 'android', uploadLane: 'internal' },
    version: '1.4.0',
    buildIdentifier: '4021',
    headCommit: HEAD,
  });
  assert.equal(resolved.ok, true, resolved.reason);
  assert.equal(resolved.identity.fromCommit, manualStart);
  assert.equal(resolveApprovedReleaseNote(db, resolved.identity).ok, true);
});

test('a publish path with no approved notes for the build resolves no identity at all', () => {
  const db = memoryDb();
  const resolved = resolveDispatchReleaseIdentity(db, {
    project: 'demo',
    target: 'android-release-aab',
    targetConfig: { kind: 'aab', platform: 'android', uploadLane: 'internal' },
    version: '1.4.0',
    buildIdentifier: '4021',
    headCommit: HEAD,
  });
  assert.equal(resolved.ok, false);
  assert.match(resolved.reason, /no approved notes for this build/i);
});

test('an approved note for a different build identifier is not recovered', () => {
  const db = memoryDb();
  const id = identity({ buildIdentifier: '4021', fromCommit: 'e'.repeat(40) });
  const note = saveReleaseNoteRevision(db, { identity: id, body: '- For build 4021', origin: 'manual' });
  approveReleaseNoteRevision(db, { noteId: note.id, approvedBy: 'chris' });
  const resolved = resolveDispatchReleaseIdentity(db, {
    project: 'demo',
    target: 'android-release-aab',
    targetConfig: { kind: 'aab', platform: 'android', uploadLane: 'internal' },
    version: '1.4.0',
    buildIdentifier: '4022',
    headCommit: HEAD,
  });
  assert.equal(resolved.ok, false);
});
