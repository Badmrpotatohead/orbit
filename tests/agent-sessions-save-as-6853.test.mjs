import test from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFsModule from 'node:fs';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openAgentSessionsDatabase, ensureAgentSessionsSchema } from '../src/agent-sessions/schema.js';
import {
  SAVE_AS_FORMATS,
  SAVE_AS_TRANSITIONS,
  probeDestinationPrimitives,
  assertParentOutsideOrbitRoots,
  renderTextExport,
  renderJsonlExport,
  createSaveAsOperation,
  advanceSaveAsOperation,
  publishNoReplace,
  writePartial,
  reconcileSaveAsOperations,
  removeOrbitOwnedPartial,
  encodeFileIdentity,
} from '../src/agent-sessions/save-as.js';

// All fixtures share one real temp directory. Windows hardlinks (the no-replace
// publish primitive under test) require the source and destination to live on
// the same volume, so every test that exercises linkSync must stay inside it.
const ROOT = mkdtempSync(join(tmpdir(), 'orbit-saveas-6853-'));

function freshDir(name) {
  const dir = join(ROOT, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function parentIdentityFor(dir) {
  const stat = statSync(dir, { bigint: true });
  return { path: dir, dev: stat.dev.toString(), ino: stat.ino.toString() };
}

function makeDb(sessionId = 'session-1') {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO agent_sessions (session_id, project_id, agent_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(sessionId, 'orbit', 'claude-code', now, now);
  return db;
}

function rowFor(db, operationId) {
  return db.prepare('SELECT * FROM agent_session_saveas_operations WHERE operation_id = ?').get(operationId);
}

test('SAVE_AS_FORMATS exposes the exact byte-format contracts for txt and jsonl', () => {
  assert.equal(SAVE_AS_FORMATS.rendered_text_utf8.extension, '.txt');
  assert.equal(SAVE_AS_FORMATS.rendered_text_utf8.encoding, 'utf8');
  assert.equal(SAVE_AS_FORMATS.rendered_text_utf8.bom, false);
  assert.equal(SAVE_AS_FORMATS.rendered_text_utf8.lineEnding, 'lf');
  assert.equal(SAVE_AS_FORMATS.canonical_events_jsonl.extension, '.jsonl');
  assert.equal(SAVE_AS_FORMATS.canonical_events_jsonl.encoding, 'utf8');
  assert.ok(Object.isFrozen(SAVE_AS_FORMATS));
  assert.ok(Object.isFrozen(SAVE_AS_FORMATS.rendered_text_utf8));
});

// ── Headline acceptance fixture ─────────────────────────────────────────────

test('publishNoReplace refuses to overwrite a concurrently created target and leaves the partial in place', () => {
  const dir = freshDir('publish-refuse');
  const bytes = Buffer.from('exact rendered export bytes\n', 'utf8');

  const partial = writePartial(dir, { bytes });
  assert.equal(partial.ok, true);
  assert.ok(existsSync(partial.path));

  const finalPath = join(dir, 'transcript.txt');
  // Simulate a concurrent writer (another process, another Save As, a user's
  // own editor) creating the destination between preflight and publish.
  writeFileSync(finalPath, 'someone else already wrote this', 'utf8');

  const result = publishNoReplace(partial.path, finalPath);

  assert.deepEqual(result, { ok: false, published: false, reason: 'destination-exists' });
  // The concurrently created target is untouched.
  assert.equal(readFileSync(finalPath, 'utf8'), 'someone else already wrote this');
  // The partial is left exactly where it was, still Orbit-owned, with its
  // original content intact.
  assert.ok(existsSync(partial.path));
  assert.ok(readFileSync(partial.path).equals(bytes));
});

test('publishNoReplace succeeds via linkSync + unlinkSync when the destination is free', () => {
  const dir = freshDir('publish-succeed');
  const bytes = Buffer.from('published content\n', 'utf8');
  const partial = writePartial(dir, { bytes });
  const finalPath = join(dir, 'out.txt');

  const result = publishNoReplace(partial.path, finalPath);

  assert.equal(result.ok, true);
  assert.equal(result.published, true);
  assert.equal(result.partialRemoved, true);
  assert.ok(existsSync(finalPath));
  assert.equal(existsSync(partial.path), false, 'the partial name is removed after a successful publish');
  assert.ok(readFileSync(finalPath).equals(bytes));
});

test('publishNoReplace reports no-replace-primitive-unsupported for EPERM/EXDEV/ENOSYS/EMLINK and leaves the partial', () => {
  const dir = freshDir('publish-unsupported');
  const bytes = Buffer.from('n/a', 'utf8');
  for (const code of ['EPERM', 'EXDEV', 'ENOSYS', 'EMLINK']) {
    const partial = writePartial(dir, { bytes });
    const finalPath = join(dir, `out-${code}.txt`);
    const fsImpl = {
      ...nodeFsModule,
      linkSync: () => { const error = new Error(code); error.code = code; throw error; },
    };
    const result = publishNoReplace(partial.path, finalPath, { fsImpl });
    assert.deepEqual(result, { ok: false, published: false, reason: 'no-replace-primitive-unsupported' });
    assert.ok(existsSync(partial.path), `partial survives a ${code} publish failure`);
    unlinkSync(partial.path);
  }
});

// ── Content-free destination preflight ──────────────────────────────────────

test('probeDestinationPrimitives detects an unsupported no-replace primitive via an injected EXDEV', () => {
  const dir = freshDir('probe-exdev');
  const fsImpl = {
    ...nodeFsModule,
    linkSync: () => { const error = new Error('cross-device link'); error.code = 'EXDEV'; throw error; },
  };

  const result = probeDestinationPrimitives(dir, { fsImpl });

  assert.equal(result.ok, false);
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'link-failed:EXDEV');
  assert.equal(result.profile.parentNoFollow, true);
  assert.equal(result.profile.exclusiveCreate, true);
  assert.equal(result.profile.fsync, true);
  assert.equal(result.profile.hardlinkNoReplace, false);
  // Even on the failure path, nothing is left behind.
  assert.deepEqual(readdirSync(dir), []);
});

test('probeDestinationPrimitives is content-free: it writes and reads no user data, and cleans up on success', () => {
  const dir = freshDir('probe-clean');
  const before = readdirSync(dir);
  assert.deepEqual(before, []);

  const result = probeDestinationPrimitives(dir);

  assert.equal(result.ok, true);
  assert.equal(result.supported, true);
  assert.deepEqual(result.profile, {
    parentNoFollow: true,
    parentIsDirectory: true,
    exclusiveCreate: true,
    fsync: true,
    hardlinkNoReplace: true,
  });
  assert.ok(result.parentIdentity.dev);
  assert.ok(result.parentIdentity.ino);
  assert.equal(result.parentIdentityEnvelope, encodeFileIdentity(result.parentIdentity));
  // The directory is exactly as empty after the probe as before it — no
  // partial, no probe file, no trace of the operation left on disk.
  assert.deepEqual(readdirSync(dir), []);
});

test('probeDestinationPrimitives refuses a symlinked parent without creating anything', () => {
  if (process.platform === 'win32') {
    // Creating a directory symlink on Windows needs elevated privileges in the
    // default configuration; the EXDEV/EPERM-style unsupported-primitive path
    // above already covers "probe reports failure without leaving files".
    return;
  }
  const target = freshDir('probe-symlink-target');
  const linkPath = join(ROOT, 'probe-symlink-parent');
  nodeFsModule.symlinkSync(target, linkPath, 'dir');

  const result = probeDestinationPrimitives(linkPath);

  assert.equal(result.supported, false);
  assert.equal(result.reason, 'parent-is-symlink-or-reparse-point');
  assert.deepEqual(readdirSync(target), []);
});

// ── Orbit-root containment ───────────────────────────────────────────────────

test('assertParentOutsideOrbitRoots rejects containment in either direction', () => {
  const orbitRoot = freshDir('orbit-internal-root');
  const insideOrbitRoot = freshDir('orbit-internal-root/sessions');
  const outerContainingOrbitRoot = ROOT; // orbitRoot lives underneath ROOT
  const unrelated = freshDir('user-documents/exports');

  // The selected parent is inside an Orbit root.
  assert.equal(assertParentOutsideOrbitRoots(insideOrbitRoot, { orbitRoots: [orbitRoot] }).ok, false);
  // The selected parent IS an Orbit root.
  assert.equal(assertParentOutsideOrbitRoots(orbitRoot, { orbitRoots: [orbitRoot] }).ok, false);
  // The selected parent CONTAINS an Orbit root as a subdirectory (other direction).
  assert.equal(assertParentOutsideOrbitRoots(outerContainingOrbitRoot, { orbitRoots: [orbitRoot] }).ok, false);
  // A genuinely unrelated directory is accepted.
  assert.equal(assertParentOutsideOrbitRoots(unrelated, { orbitRoots: [orbitRoot] }).ok, true);
});

// ── SaveAsOperation state machine ───────────────────────────────────────────

test('advanceSaveAsOperation enforces the legal transition table and rejects illegal transitions with a reason', () => {
  const db = makeDb();
  const dir = freshDir('state-machine');
  const contentKey = randomBytes(32);
  const { operationId } = createSaveAsOperation(db, {
    sessionId: 'session-1',
    sourceRevision: 1,
    selectedRanges: { kind: 'full' },
    format: 'rendered_text_utf8',
    parentIdentity: parentIdentityFor(dir),
    finalName: 'transcript.txt',
  }, contentKey);

  assert.equal(rowFor(db, operationId).state, 'destination_selected');

  // Illegal: destination_selected cannot jump straight to partial_created.
  const illegal = advanceSaveAsOperation(db, operationId, 'partial_created', {});
  assert.equal(illegal.ok, false);
  assert.equal(illegal.reason, 'illegal-transition:destination_selected->partial_created');
  assert.equal(rowFor(db, operationId).state, 'destination_selected', 'row is untouched by a rejected transition');

  // The full legal path.
  assert.equal(advanceSaveAsOperation(db, operationId, 'planned', { expected_digest: 'abc123' }).ok, true);
  assert.equal(advanceSaveAsOperation(db, operationId, 'partial_created', { partial_identity: encodeFileIdentity({ path: join(dir, 'x'), dev: '1', ino: '2' }) }).ok, true);
  assert.equal(advanceSaveAsOperation(db, operationId, 'flushed', {}).ok, true);

  const published = advanceSaveAsOperation(db, operationId, 'published', {});
  assert.equal(published.ok, true);
  const finalRow = rowFor(db, operationId);
  assert.equal(finalRow.state, 'published');
  assert.equal(finalRow.user_owned, 1, 'ownership transfers automatically on publication');

  // published is terminal.
  const afterTerminal = advanceSaveAsOperation(db, operationId, 'removed', {});
  assert.equal(afterTerminal.ok, false);
  assert.equal(afterTerminal.reason, 'illegal-transition:published->removed');

  // Every table entry named in the spec is legal; nothing else is.
  assert.deepEqual(SAVE_AS_TRANSITIONS.destination_selected, ['unsupported_destination', 'planned']);
  assert.deepEqual(SAVE_AS_TRANSITIONS.planned, ['partial_created']);
  assert.deepEqual(SAVE_AS_TRANSITIONS.partial_created, ['flushed', 'error', 'ambiguous', 'removed']);
  assert.deepEqual(SAVE_AS_TRANSITIONS.flushed, ['published', 'ambiguous', 'error', 'removed']);
  assert.deepEqual(SAVE_AS_TRANSITIONS.ambiguous, ['removed']);
});

test('advanceSaveAsOperation reports failure for an unknown operation and an unknown state', () => {
  const db = makeDb();
  assert.equal(advanceSaveAsOperation(db, 'does-not-exist', 'planned', {}).ok, false);
  const dir = freshDir('unknown-state');
  const { operationId } = createSaveAsOperation(db, {
    sessionId: 'session-1', sourceRevision: 1, selectedRanges: null, format: 'rendered_text_utf8',
    parentIdentity: parentIdentityFor(dir), finalName: 'a.txt',
  }, randomBytes(32));
  const result = advanceSaveAsOperation(db, operationId, 'not_a_real_state', {});
  assert.equal(result.ok, false);
  assert.match(result.reason, /^unknown-state:/);
});

// ── Startup reconciliation ───────────────────────────────────────────────────

test('reconcileSaveAsOperations classifies published, partial, absent, and ambiguous rows correctly', () => {
  const db = makeDb();
  const contentKey = randomBytes(32);

  function begin(dirName, finalName) {
    const dir = freshDir(dirName);
    const { operationId } = createSaveAsOperation(db, {
      sessionId: 'session-1',
      sourceRevision: 1,
      selectedRanges: { kind: 'full' },
      format: 'rendered_text_utf8',
      parentIdentity: parentIdentityFor(dir),
      finalName,
    }, contentKey);
    return { dir, operationId };
  }

  // (a) published: the real publish already happened for real (partial link +
  // unlink), so the partial is genuinely gone and the final file matches the
  // recorded digest exactly.
  const published = begin('reconcile-published', 'published.txt');
  {
    const bytes = renderTextExport([{ sequence: 1, role: 'user', text: 'hello' }], { sanitize: (s) => s }).bytes;
    const digest = renderTextExport([{ sequence: 1, role: 'user', text: 'hello' }], { sanitize: (s) => s }).digest;
    advanceSaveAsOperation(db, published.operationId, 'planned', { expected_digest: digest });
    const partial = writePartial(published.dir, { bytes });
    advanceSaveAsOperation(db, published.operationId, 'partial_created', { partial_identity: partial.identityEnvelope });
    advanceSaveAsOperation(db, published.operationId, 'flushed', {});
    const finalPath = join(published.dir, 'published.txt');
    const publishResult = publishNoReplace(partial.path, finalPath);
    assert.equal(publishResult.ok, true);
  }

  // (b) partial: the partial is exactly where it was recorded; nothing else
  // has happened yet.
  const partialCase = begin('reconcile-partial', 'never-published.txt');
  let partialFixture;
  {
    const bytes = Buffer.from('still sitting in the partial\n', 'utf8');
    advanceSaveAsOperation(db, partialCase.operationId, 'planned', { expected_digest: 'irrelevant' });
    partialFixture = writePartial(partialCase.dir, { bytes });
    advanceSaveAsOperation(db, partialCase.operationId, 'partial_created', { partial_identity: partialFixture.identityEnvelope });
  }

  // (c) absent: the partial was removed by something outside this module and
  // the final file was never created either -- nothing Orbit-owned remains.
  const absentCase = begin('reconcile-absent', 'was-deleted.txt');
  {
    const bytes = Buffer.from('this will vanish\n', 'utf8');
    advanceSaveAsOperation(db, absentCase.operationId, 'planned', { expected_digest: 'irrelevant' });
    const partial = writePartial(absentCase.dir, { bytes });
    advanceSaveAsOperation(db, absentCase.operationId, 'partial_created', { partial_identity: partial.identityEnvelope });
    unlinkSync(partial.path); // proved absence: nothing left anywhere
  }

  // (d) ambiguous: the recorded path now names a DIFFERENT file (classic
  // substitution) -- identity mismatch, never assume it is still "ours".
  const ambiguousCase = begin('reconcile-ambiguous', 'swapped.txt');
  // Bytes+digest a LATER final file will match, to prove stickiness against
  // real (not merely placeholder) published-looking evidence below.
  const laterPublishedBytes = Buffer.from('appeared after the row went ambiguous\n', 'utf8');
  const laterPublishedDigest = createHashHex(laterPublishedBytes);
  {
    const bytes = Buffer.from('original bytes\n', 'utf8');
    advanceSaveAsOperation(db, ambiguousCase.operationId, 'planned', { expected_digest: laterPublishedDigest });
    const partial = writePartial(ambiguousCase.dir, { bytes });
    advanceSaveAsOperation(db, ambiguousCase.operationId, 'partial_created', { partial_identity: partial.identityEnvelope });
    unlinkSync(partial.path);
    writeFileSync(partial.path, 'a different file entirely', 'utf8'); // new inode, same name
  }

  const report = reconcileSaveAsOperations(db, { contentKey });
  const byId = Object.fromEntries(report.map((entry) => [entry.operationId, entry]));

  assert.equal(byId[published.operationId].classification, 'published');
  assert.equal(byId[published.operationId].mutated, true);
  assert.equal(rowFor(db, published.operationId).state, 'published');
  assert.equal(rowFor(db, published.operationId).user_owned, 1);

  assert.equal(byId[partialCase.operationId].classification, 'partial');
  assert.equal(byId[partialCase.operationId].mutated, false);
  assert.equal(rowFor(db, partialCase.operationId).state, 'partial_created', 'a confirmed live partial is left alone');

  assert.equal(byId[absentCase.operationId].classification, 'absent');
  assert.equal(byId[absentCase.operationId].mutated, true);
  assert.equal(rowFor(db, absentCase.operationId).state, 'removed');

  assert.equal(byId[ambiguousCase.operationId].classification, 'ambiguous');
  assert.equal(byId[ambiguousCase.operationId].mutated, true);
  assert.equal(rowFor(db, ambiguousCase.operationId).state, 'ambiguous');

  // Without a contentKey, "published" can never be concluded -- the safe
  // default for an otherwise-absent partial is ambiguous, never a guess.
  const secondAbsentCase = begin('reconcile-absent-no-key', 'also-was-deleted.txt');
  {
    const bytes = Buffer.from('vanishes too\n', 'utf8');
    advanceSaveAsOperation(db, secondAbsentCase.operationId, 'planned', { expected_digest: 'irrelevant' });
    const partial = writePartial(secondAbsentCase.dir, { bytes });
    advanceSaveAsOperation(db, secondAbsentCase.operationId, 'partial_created', { partial_identity: partial.identityEnvelope });
    unlinkSync(partial.path);
  }
  const reportNoKey = reconcileSaveAsOperations(db, {});
  const secondEntry = reportNoKey.find((entry) => entry.operationId === secondAbsentCase.operationId);
  assert.equal(secondEntry.classification, 'ambiguous');
  assert.equal(rowFor(db, secondAbsentCase.operationId).state, 'ambiguous');

  // ambiguous rows are sticky: even when a final file NOW appears whose digest
  // matches exactly what reconciliation would otherwise call "published",
  // evidence alone never resurrects an ambiguous row -- only an explicit
  // identity-checked user action can, and this module offers none for that.
  writeFileSync(join(ambiguousCase.dir, 'swapped.txt'), laterPublishedBytes);
  const reportAgain = reconcileSaveAsOperations(db, { contentKey });
  const ambiguousAgain = reportAgain.find((entry) => entry.operationId === ambiguousCase.operationId);
  assert.equal(ambiguousAgain.classification, 'published', 'the evidence alone now looks published');
  assert.equal(ambiguousAgain.mutated, false, 'but the row is never auto-mutated out of ambiguous');
  assert.equal(ambiguousAgain.reason, 'ambiguous-state-is-sticky');
  assert.equal(rowFor(db, ambiguousCase.operationId).state, 'ambiguous');
});

// ── Identity-checked removal (I12) ──────────────────────────────────────────

test('removeOrbitOwnedPartial refuses after the file is swapped for a different inode', () => {
  const db = makeDb();
  const dir = freshDir('remove-swapped');
  const contentKey = randomBytes(32);
  const { operationId } = createSaveAsOperation(db, {
    sessionId: 'session-1', sourceRevision: 1, selectedRanges: null, format: 'rendered_text_utf8',
    parentIdentity: parentIdentityFor(dir), finalName: 'x.txt',
  }, contentKey);
  advanceSaveAsOperation(db, operationId, 'planned', { expected_digest: 'irrelevant' });
  const partial = writePartial(dir, { bytes: Buffer.from('original', 'utf8') });
  advanceSaveAsOperation(db, operationId, 'partial_created', { partial_identity: partial.identityEnvelope });

  // Swap the file at the same path for a different one (new inode).
  unlinkSync(partial.path);
  writeFileSync(partial.path, 'a completely different file', 'utf8');

  const result = removeOrbitOwnedPartial(db, operationId);

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'identity-mismatch');
  assert.ok(existsSync(partial.path), 'the swapped-in file is never touched');
  assert.equal(readFileSync(partial.path, 'utf8'), 'a completely different file');
  assert.equal(rowFor(db, operationId).state, 'partial_created', 'the row is not advanced on a refused removal');
});

test('removeOrbitOwnedPartial succeeds and advances to removed when the identity matches', () => {
  const db = makeDb();
  const dir = freshDir('remove-matching');
  const contentKey = randomBytes(32);
  const { operationId } = createSaveAsOperation(db, {
    sessionId: 'session-1', sourceRevision: 1, selectedRanges: null, format: 'rendered_text_utf8',
    parentIdentity: parentIdentityFor(dir), finalName: 'y.txt',
  }, contentKey);
  advanceSaveAsOperation(db, operationId, 'planned', { expected_digest: 'irrelevant' });
  const partial = writePartial(dir, { bytes: Buffer.from('remove me', 'utf8') });
  advanceSaveAsOperation(db, operationId, 'partial_created', { partial_identity: partial.identityEnvelope });

  const result = removeOrbitOwnedPartial(db, operationId);

  assert.equal(result.ok, true);
  assert.equal(result.removed, true);
  assert.equal(existsSync(partial.path), false);
  assert.equal(rowFor(db, operationId).state, 'removed');
});

// ── Exact-byte export rendering ─────────────────────────────────────────────

test('renderTextExport is byte-stable, LF-only, and its digest matches the preview bytes', () => {
  const events = [
    { sequence: 2, role: 'agent', text: 'second\r\nline two' },
    { sequence: 1, role: 'user', text: 'first message' },
  ];
  const sanitize = (value) => value;

  const a = renderTextExport(events, { sanitize });
  const b = renderTextExport(events, { sanitize });

  assert.ok(a.bytes.equals(b.bytes), 'rendering the same input twice produces byte-identical output');
  assert.equal(a.digest, b.digest);
  assert.equal(a.digest, createHashHex(a.bytes));
  assert.equal(a.eventCount, 2);
  // Ordered by sequence regardless of input order.
  assert.ok(a.bytes.toString('utf8').startsWith('user: first message'));
  // No BOM.
  assert.notEqual(a.bytes[0], 0xef);
  // No bare CR survives.
  assert.equal(a.bytes.includes(0x0d), false);

  const sanitizeCalls = [];
  const tracking = (value) => { sanitizeCalls.push(value); return value; };
  renderTextExport([{ sequence: 1, role: 'user', kind: 'message', text: 'hi' }], { sanitize: tracking });
  assert.ok(sanitizeCalls.includes('hi'), 'text is routed through sanitize');
  assert.ok(sanitizeCalls.includes('user'), 'role is routed through sanitize');

  assert.throws(() => renderTextExport(events, {}), /sanitize-function-required/);
});

test('renderJsonlExport is byte-stable, versioned, and its digest matches the preview bytes', () => {
  const events = [
    { sequence: 1, epochId: 'e1', occurredAt: '2026-08-31T00:00:00.000Z', kind: 'user_message', provenance: 'orbit_trusted', text: 'hello "world"' },
    { sequence: 2, epochId: 'e1', occurredAt: '2026-08-31T00:00:01.000Z', kind: 'terminal_output', provenance: 'untrusted_terminal', bytes: Buffer.from([0, 1, 2, 255]) },
  ];

  const a = renderJsonlExport(events, { schemaVersion: 1 });
  const b = renderJsonlExport(events, { schemaVersion: 1 });

  assert.ok(a.bytes.equals(b.bytes));
  assert.equal(a.digest, b.digest);
  assert.equal(a.digest, createHashHex(a.bytes));
  assert.equal(a.eventCount, 2);
  assert.equal(a.lineCount, 3); // header + 2 records

  const lines = a.bytes.toString('utf8').trim().split('\n');
  const header = JSON.parse(lines[0]);
  assert.equal(header.schemaVersion, 1);
  assert.equal(header.format, 'canonical_events_jsonl');
  assert.equal(header.eventCount, 2);

  const record1 = JSON.parse(lines[1]);
  assert.equal(record1.text, 'hello "world"');
  assert.equal(record1.dataBase64, undefined);

  const record2 = JSON.parse(lines[2]);
  assert.equal(record2.encoding, 'base64');
  assert.equal(Buffer.from(record2.dataBase64, 'base64').equals(Buffer.from([0, 1, 2, 255])), true);
  assert.equal(record2.text, undefined);
});

// Small local sha256 helper kept independent of the module under test, so the
// digest assertions are a genuine cross-check rather than a tautology.
function createHashHex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
