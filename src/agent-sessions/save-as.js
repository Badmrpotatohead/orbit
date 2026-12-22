// ─── Agent Sessions — Save As (spec v0.4 §10.4, §12.9, invariant I12) ────────
// Save As turns a live, encrypted Session transcript into a plain file the user
// owns. The interesting failure mode is not "the write failed" — it is "the
// write silently clobbered something that already existed", which is exactly
// what would happen if this used fs.renameSync as a publish primitive: rename
// REPLACES the destination on both POSIX and Windows, and Node exposes no
// cross-platform "rename, fail if destination exists" call.
//
// The primitive this module uses instead is fs.linkSync(partial, final):
//   * it fails with EEXIST when `final` already exists — so a concurrently
//     created target is refused, never overwritten;
//   * the create step is atomic at the filesystem level;
//   * it works on the local filesystems v1 targets (NTFS, ext4, APFS, and most
//     others), and fails predictably (EPERM/EXDEV/ENOSYS/EMLINK) on the
//     filesystems the spec explicitly wants detected and refused rather than
//     given a weaker guarantee (network shares, some removable media, FAT).
//
// renameSync is never used to publish a Save As result. Anywhere.
//
// CONTENT-FREE PREFLIGHT
//
// probeDestinationPrimitives() runs BEFORE any transcript content is read or
// decrypted and creates only a zero-byte probe file — never a partial holding
// user data. This is what makes "an unsupported destination is refused before
// source export materialization" true rather than aspirational.
//
// I12 — EXACT-OWNERSHIP DELETION
//
// Every filesystem object this module creates and might later need to clean up
// (the `.partial` file) is recorded by its exact (dev, ino) identity, captured
// from the same open file descriptor that created it — never re-derived from a
// path lookup after the fact. removeOrbitOwnedPartial() re-stats the recorded
// path and refuses to touch anything whose identity has changed. Reconciliation
// never globs a directory, never recurses, and never guesses: identity
// uncertainty always becomes `ambiguous`, never a cleanup.
//
// WHY destination_parent_id / partial_identity CARRY A PATH
//
// schema.js's ENCRYPTED_COLUMNS marks only selected_ranges_enc and
// final_name_enc as ciphertext for this table — the chosen final NAME is
// content the user typed and is protected accordingly. destination_parent_id
// and partial_identity are the operational bookkeeping that makes I12 possible
// across a crash and restart: without a path to re-stat, "re-stat the recorded
// partial and refuse unless dev+ino match" cannot be implemented at all. They
// carry `{ path, dev, ino }` as a JSON identity envelope — the path is treated
// as Orbit-internal filesystem bookkeeping, not transcript content, and the
// literal filename the user chose stays behind the encrypted final_name_enc
// column. See encodeFileIdentity/decodeFileIdentity below.

import {
  closeSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync,
  readFileSync, statSync, unlinkSync, writeSync,
} from 'node:fs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import { SAVE_AS_STATES } from './schema.js';
import { decryptContent, encryptContent } from './content-crypto.js';

const nodeFs = Object.freeze({
  lstatSync, statSync, fstatSync, openSync, closeSync, writeSync, fsyncSync, linkSync, unlinkSync, readFileSync,
});

const INITIAL_STATE = 'destination_selected';

// ── Formats (spec §10.4) ───────────────────────────────────────────────────

export const SAVE_AS_FORMATS = Object.freeze({
  rendered_text_utf8: Object.freeze({
    format: 'rendered_text_utf8',
    extension: '.txt',
    mimeType: 'text/plain',
    encoding: 'utf8',
    bom: false,
    lineEnding: 'lf',
    description: 'Rendered text — UTF-8 without BOM, LF line endings, terminal control '
      + 'sequences removed, non-printing/bidi controls visibly escaped.',
  }),
  canonical_events_jsonl: Object.freeze({
    format: 'canonical_events_jsonl',
    extension: '.jsonl',
    mimeType: 'application/x-ndjson',
    encoding: 'utf8',
    bom: false,
    lineEnding: 'lf',
    schemaVersion: 1,
    description: 'Canonical events JSON Lines — versioned UTF-8 envelope; text is '
      + 'JSON-escaped; non-text terminal bytes are base64 with an explicit encoding field.',
  }),
});

// ── Path + identity helpers ─────────────────────────────────────────────────

function normalizeParentPath(value) {
  const text = String(value || '');
  if (!text) throw new Error('parent-dir-required');
  if (!isAbsolute(text)) throw new Error('parent-dir-must-be-absolute');
  const resolved = resolvePath(text);
  return resolved.length > 1 && resolved.endsWith(sep) ? resolved.slice(0, -1) : resolved;
}

function comparablePath(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** True when `inner` is `outer` itself, or lives anywhere beneath it. */
function pathIsOuterOrSame(outer, inner) {
  const a = comparablePath(outer);
  const b = comparablePath(inner);
  return a === b || b.startsWith(`${a}${sep}`);
}

function sha256hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Encode a `{ path, dev, ino }` triple as the JSON envelope stored in
 * destination_parent_id / partial_identity. dev/ino are always stringified —
 * bigint stats are required (Windows file indices exceed 2^53) and JSON cannot
 * carry a BigInt directly.
 */
export function encodeFileIdentity({ path, dev, ino }) {
  if (!path || dev == null || ino == null) throw new Error('file-identity-incomplete');
  return JSON.stringify({ path: String(path), dev: String(dev), ino: String(ino) });
}

/** Inverse of encodeFileIdentity. Returns null for anything malformed rather than throwing. */
export function decodeFileIdentity(value) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed.path !== 'string' || typeof parsed.dev !== 'string' || typeof parsed.ino !== 'string') {
      return null;
    }
    return parsed;
  } catch {
    // A stored identity envelope that will not parse is corruption, not absence.
    // The caller treats null as "identity unknown", which drives a SaveAs
    // operation to `ambiguous` rather than to any filesystem mutation -- the
    // conservative branch, and the one the spec requires when identity is
    // uncertain. Nothing is deleted or overwritten on this path.
    return null;
  }
}

function statIdentity(fsImpl, path) {
  try {
    const stat = fsImpl.statSync(path, { bigint: true });
    return { exists: true, dev: stat.dev.toString(), ino: stat.ino.toString() };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false };
    return { exists: false, error: error?.code || 'unknown' };
  }
}

function fileDigestMatches(fsImpl, path, expectedDigest) {
  if (!expectedDigest) return false;
  try {
    return sha256hex(fsImpl.readFileSync(path)) === expectedDigest;
  } catch {
    return false;
  }
}

// ── Content-free destination preflight (spec §10.4) ─────────────────────────

function cleanupProbe(fsImpl, fd, probePath, probeLinkPath) {
  if (fd != null) { try { fsImpl.closeSync(fd); } catch { /* best-effort */ } }
  if (probeLinkPath) { try { fsImpl.unlinkSync(probeLinkPath); } catch { /* best-effort */ } }
  if (probePath) { try { fsImpl.unlinkSync(probePath); } catch { /* best-effort */ } }
}

/**
 * Prove (or refuse) the destination primitives Save As needs, without ever
 * reading, decrypting or writing a single byte of Session content.
 *
 * Steps, each one individually attributable in `reason` on failure:
 *   1. lstat the parent (no-follow) — refuse a symlink/reparse point at the root.
 *   2. stat the parent (bigint) — capture its (dev, ino) identity.
 *   3. openSync(probe, 'wx', 0o600) — exclusive create, zero bytes written.
 *   4. fsyncSync — flush is provable, not assumed.
 *   5. linkSync(probe, probe2) — the exact no-replace publish primitive.
 * Probe files are always removed, on every exit path.
 */
export function probeDestinationPrimitives(parentDir, { fsImpl = nodeFs } = {}) {
  const parent = normalizeParentPath(parentDir);
  const profile = {
    parentNoFollow: false,
    parentIsDirectory: false,
    exclusiveCreate: false,
    fsync: false,
    hardlinkNoReplace: false,
  };

  let parentLink;
  try {
    parentLink = fsImpl.lstatSync(parent, { bigint: true });
  } catch (error) {
    return { ok: false, supported: false, profile, reason: `parent-lstat-failed:${error?.code || 'unknown'}` };
  }
  if (parentLink.isSymbolicLink()) {
    return { ok: false, supported: false, profile, reason: 'parent-is-symlink-or-reparse-point' };
  }
  profile.parentNoFollow = true;

  let parentStat;
  try {
    parentStat = fsImpl.statSync(parent, { bigint: true });
  } catch (error) {
    return { ok: false, supported: false, profile, reason: `parent-stat-failed:${error?.code || 'unknown'}` };
  }
  if (!parentStat.isDirectory()) {
    return { ok: false, supported: false, profile, reason: 'parent-not-a-directory' };
  }
  profile.parentIsDirectory = true;

  const parentIdentity = { path: parent, dev: parentStat.dev.toString(), ino: parentStat.ino.toString() };

  const probeName = `.orbit-saveas-probe-${randomBytes(9).toString('hex')}`;
  const probePath = join(parent, probeName);
  const probeLinkPath = `${probePath}.lnk`;

  let fd = null;
  try {
    fd = fsImpl.openSync(probePath, 'wx', 0o600);
  } catch (error) {
    return { ok: false, supported: false, profile, reason: `exclusive-create-failed:${error?.code || 'unknown'}` };
  }
  profile.exclusiveCreate = true;

  try {
    fsImpl.fsyncSync(fd);
    profile.fsync = true;
  } catch (error) {
    cleanupProbe(fsImpl, fd, probePath, null);
    return { ok: false, supported: false, profile, reason: `fsync-failed:${error?.code || 'unknown'}` };
  }
  try { fsImpl.closeSync(fd); } catch { /* best-effort */ }
  fd = null;

  try {
    fsImpl.linkSync(probePath, probeLinkPath);
    profile.hardlinkNoReplace = true;
  } catch (error) {
    cleanupProbe(fsImpl, null, probePath, null);
    return { ok: false, supported: false, profile, reason: `link-failed:${error?.code || 'unknown'}` };
  }

  cleanupProbe(fsImpl, null, probePath, probeLinkPath);

  return {
    ok: true,
    supported: true,
    profile,
    reason: null,
    parentIdentity,
    parentIdentityEnvelope: encodeFileIdentity(parentIdentity),
  };
}

/**
 * Spec §10.4: the selected parent must be outside Orbit's internal Session/
 * key/database/staging roots. Compared as canonical (resolved, no-follow)
 * paths, with containment checked in both directions.
 */
export function assertParentOutsideOrbitRoots(parentDir, { orbitRoots = [] } = {}) {
  const parent = normalizeParentPath(parentDir);
  const roots = (orbitRoots || []).filter(Boolean).map(normalizeParentPath);
  for (const root of roots) {
    if (pathIsOuterOrSame(root, parent) || pathIsOuterOrSame(parent, root)) {
      return { ok: false, reason: 'parent-inside-orbit-root', root, parent };
    }
  }
  return { ok: true, parent };
}

// ── Exact-byte export rendering (spec §10.4) ────────────────────────────────

function normalizeToLf(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function orderedBySequence(events) {
  return (Array.isArray(events) ? [...events] : [])
    .sort((a, b) => Number(a?.sequence ?? 0) - Number(b?.sequence ?? 0));
}

/**
 * Render the exact `rendered_text_utf8` bytes: UTF-8, no BOM, LF endings. Every
 * display field is routed through the caller-supplied `sanitize` function
 * (production callers pass hostile-text.js's sanitizeForDisplay) so this module
 * never has to know how control sequences or bidi overrides get neutralised —
 * it only has to guarantee every field passes through unconditionally.
 */
export function renderTextExport(events, { sanitize } = {}) {
  if (typeof sanitize !== 'function') throw new Error('sanitize-function-required');
  const list = orderedBySequence(events);

  const lines = list.map((event) => {
    const kind = sanitize(String(event?.kind ?? ''));
    const role = event?.role != null ? sanitize(String(event.role)) : '';
    const label = role || kind || 'event';
    const text = normalizeToLf(sanitize(String(event?.text ?? '')));
    return `${label}: ${text}`;
  });

  const content = lines.length ? `${lines.join('\n')}\n` : '';
  const bytes = Buffer.from(content, 'utf8');
  return {
    bytes,
    digest: sha256hex(bytes),
    lineCount: (content.match(/\n/g) || []).length,
    eventCount: list.length,
  };
}

/**
 * Render the exact `canonical_events_jsonl` bytes: a versioned header line
 * followed by one JSON-escaped record per event. Non-text bytes are base64
 * with an explicit `encoding` field, never embedded raw.
 */
export function renderJsonlExport(events, { schemaVersion = 1 } = {}) {
  const version = Number(schemaVersion) || 1;
  const list = orderedBySequence(events);

  const header = { schemaVersion: version, format: 'canonical_events_jsonl', eventCount: list.length };
  const recordLines = list.map((event) => {
    const record = {
      seq: Number(event?.sequence ?? 0),
      epochId: event?.epochId != null ? String(event.epochId) : null,
      occurredAt: event?.occurredAt != null ? String(event.occurredAt) : null,
      kind: event?.kind != null ? String(event.kind) : null,
      provenance: event?.provenance != null ? String(event.provenance) : null,
    };
    if (event?.text != null) record.text = String(event.text);
    if (event?.bytes != null) {
      const buffer = Buffer.isBuffer(event.bytes) ? event.bytes : Buffer.from(event.bytes);
      record.dataBase64 = buffer.toString('base64');
      record.encoding = event?.byteEncoding ? String(event.byteEncoding) : 'base64';
    }
    return JSON.stringify(record);
  });

  const lines = [JSON.stringify(header), ...recordLines];
  const content = `${lines.join('\n')}\n`;
  const bytes = Buffer.from(content, 'utf8');
  return {
    bytes,
    digest: sha256hex(bytes),
    lineCount: lines.length,
    eventCount: list.length,
  };
}

// ── SaveAsOperation lifecycle (spec §12.9) ──────────────────────────────────

/** The only legal state transitions. Enforced by advanceSaveAsOperation, not by caller discipline. */
export const SAVE_AS_TRANSITIONS = Object.freeze({
  destination_selected: Object.freeze(['unsupported_destination', 'planned']),
  planned: Object.freeze(['partial_created']),
  partial_created: Object.freeze(['flushed', 'error', 'ambiguous', 'removed']),
  flushed: Object.freeze(['published', 'ambiguous', 'error', 'removed']),
  ambiguous: Object.freeze(['removed']),
});

const SETTABLE_FIELDS = new Set(['primitive_profile', 'expected_digest', 'partial_identity', 'error_code', 'user_owned']);

export function createSaveAsOperation(
  db,
  { sessionId, sourceRevision, selectedRanges, format, parentIdentity, finalName } = {},
  contentKey,
) {
  if (!sessionId) throw new Error('session-id-required');
  if (!SAVE_AS_FORMATS[format]) throw new Error('save-as-format-unknown');
  if (!parentIdentity || !parentIdentity.path || parentIdentity.dev == null || parentIdentity.ino == null) {
    throw new Error('parent-identity-required');
  }
  if (!Buffer.isBuffer(contentKey)) throw new Error('content-key-required');

  const operationId = randomUUID();
  const now = new Date().toISOString();
  const destinationParentId = encodeFileIdentity(parentIdentity);
  const finalNameEnc = finalName != null ? encryptContent(contentKey, String(finalName)) : null;
  const selectedRangesEnc = selectedRanges != null ? encryptContent(contentKey, selectedRanges) : null;

  db.prepare(`
    INSERT INTO agent_session_saveas_operations (
      operation_id, session_id, source_revision, selected_ranges_enc, format,
      destination_parent_id, final_name_enc, primitive_profile, expected_digest,
      partial_identity, state, user_owned, error_code, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, 0, NULL, ?, ?)
  `).run(
    operationId,
    String(sessionId),
    Number(sourceRevision) || 0,
    selectedRangesEnc,
    format,
    destinationParentId,
    finalNameEnc,
    INITIAL_STATE,
    now,
    now,
  );

  return { operationId, state: INITIAL_STATE, createdAt: now };
}

/**
 * Compare-and-set state transition. Illegal transitions are rejected with a
 * reason and never touch the row; a legal transition that loses a race (the row
 * moved between the read and the write) reports `ok:false` with
 * `changes === 0` rather than silently doing nothing.
 */
export function advanceSaveAsOperation(db, operationId, nextState, fields = {}) {
  if (!SAVE_AS_STATES.includes(nextState)) {
    return { ok: false, reason: `unknown-state:${nextState}` };
  }
  const row = db.prepare('SELECT state FROM agent_session_saveas_operations WHERE operation_id = ?').get(operationId);
  if (!row) return { ok: false, reason: 'operation-not-found' };

  const currentState = row.state;
  const allowed = SAVE_AS_TRANSITIONS[currentState] || [];
  if (!allowed.includes(nextState)) {
    return { ok: false, reason: `illegal-transition:${currentState}->${nextState}`, changes: 0 };
  }

  const setColumns = ['state = ?', 'updated_at = ?'];
  const values = [nextState, new Date().toISOString()];
  // An unrecognised field used to be skipped silently. That is precisely the I12
  // hazard this module exists to prevent: a caller advancing to `partial_created`
  // with a mistyped `partialIdentity` instead of `partial_identity` would create a
  // real file on disk and then record nothing about it, leaving a partial that
  // nothing can ever identify or clean up. Refuse instead of forgetting.
  const unknownFields = Object.keys(fields || {}).filter(key => !SETTABLE_FIELDS.has(key));
  if (unknownFields.length) {
    return { ok: false, reason: `unknown-field:${unknownFields.join(',')}`, changes: 0 };
  }
  for (const [key, value] of Object.entries(fields || {})) {
    setColumns.push(`${key} = ?`);
    if (key === 'user_owned') values.push(value ? 1 : 0);
    else if (value != null && typeof value === 'object') values.push(JSON.stringify(value));
    else values.push(value);
  }
  // I12: user ownership only ever transfers as a consequence of a proved
  // no-replace publication, never as a caller-supplied side effect the caller
  // could forget.
  if (nextState === 'published' && !('user_owned' in (fields || {}))) {
    setColumns.push('user_owned = ?');
    values.push(1);
  }

  values.push(operationId, currentState);
  const result = db.prepare(`
    UPDATE agent_session_saveas_operations SET ${setColumns.join(', ')} WHERE operation_id = ? AND state = ?
  `).run(...values);

  if (!result || result.changes === 0) {
    return { ok: false, reason: 'state-changed-concurrently', changes: 0 };
  }
  return { ok: true, from: currentState, to: nextState, changes: result.changes };
}

// ── Filesystem primitives (spec §10.4 bullets 3-5) ──────────────────────────

/**
 * Create the Orbit-owned `.partial`: unpredictable name, exclusive create,
 * restrictive permissions, looped write (a short write is a named fault-test
 * case, not an edge case to ignore), fsync, then the exact identity of the
 * file this process just created — read back from the open descriptor, never
 * re-derived from a path lookup after the fact.
 */
export function writePartial(parentDir, { bytes, fsImpl = nodeFs } = {}) {
  if (!Buffer.isBuffer(bytes)) throw new Error('bytes-buffer-required');
  const parent = normalizeParentPath(parentDir);
  const name = `.orbit-saveas-${randomBytes(16).toString('hex')}.partial`;
  const path = join(parent, name);

  let fd = null;
  try {
    fd = fsImpl.openSync(path, 'wx', 0o600);
    let offset = 0;
    while (offset < bytes.length) {
      offset += fsImpl.writeSync(fd, bytes, offset, bytes.length - offset);
    }
    fsImpl.fsyncSync(fd);
    const stat = fsImpl.fstatSync(fd, { bigint: true });
    fsImpl.closeSync(fd);
    fd = null;
    const identity = { dev: stat.dev.toString(), ino: stat.ino.toString() };
    return { ok: true, path, identity, identityEnvelope: encodeFileIdentity({ path, ...identity }) };
  } catch (error) {
    if (fd != null) { try { fsImpl.closeSync(fd); } catch { /* best-effort */ } }
    try { fsImpl.unlinkSync(path); } catch { /* best-effort: nothing durable to protect */ }
    return { ok: false, path, reason: `write-partial-failed:${error?.code || error?.message || 'unknown'}` };
  }
}

/**
 * The publish primitive. linkSync + unlinkSync, never renameSync.
 *
 *   EEXIST                              -> destination-exists; partial is LEFT IN
 *                                          PLACE, still Orbit-owned (I12).
 *   EPERM / EXDEV / ENOSYS / EMLINK     -> no-replace-primitive-unsupported;
 *                                          partial is LEFT IN PLACE.
 *   anything else                       -> reported, partial LEFT IN PLACE.
 *
 * A failure to remove the partial AFTER a successful link is not a publish
 * failure: the final file is already durably published under its own name and
 * ownership has already transferred. It is reported via `partialRemoved`.
 */
export function publishNoReplace(partialPath, finalPath, { fsImpl = nodeFs } = {}) {
  try {
    fsImpl.linkSync(partialPath, finalPath);
  } catch (error) {
    const code = error?.code;
    if (code === 'EEXIST') return { ok: false, published: false, reason: 'destination-exists' };
    if (code === 'EPERM' || code === 'EXDEV' || code === 'ENOSYS' || code === 'EMLINK') {
      return { ok: false, published: false, reason: 'no-replace-primitive-unsupported' };
    }
    return { ok: false, published: false, reason: `link-failed:${code || 'unknown'}` };
  }

  try {
    fsImpl.unlinkSync(partialPath);
  } catch (error) {
    return {
      ok: true, published: true, reason: null, partialRemoved: false, unlinkError: error?.code || 'unknown',
    };
  }
  return { ok: true, published: true, reason: null, partialRemoved: true };
}

// ── Startup reconciliation (spec §10.4, §12.9) ──────────────────────────────

// destination_selected/planned rows have never touched the filesystem — there
// is nothing to reconcile, and inventing a mutation for them would itself be
// the kind of guess I9/I12 forbid. `error` is excluded deliberately: the spec's
// transition table gives it no legal outgoing edge, so an errored row is left
// for an operator/UI action outside this module's scope rather than silently
// routed to `removed`.
const RECONCILABLE_STATES = new Set(['partial_created', 'flushed', 'ambiguous']);

function maybeAdvance(db, operationId, currentState, targetState) {
  if (currentState === targetState) return { mutated: false, reason: 'already-in-target-state' };
  if (currentState === 'ambiguous') {
    // Sticky by invariant: once ambiguous, only an explicit identity-checked
    // user action (removeOrbitOwnedPartial) may move the row again — evidence
    // that now "looks fine" is never enough to auto-recover it.
    return { mutated: false, reason: 'ambiguous-state-is-sticky' };
  }
  const result = advanceSaveAsOperation(db, operationId, targetState, {});
  return { mutated: result.ok, reason: result.ok ? undefined : result.reason };
}

/**
 * Startup reconciliation. Recognises only:
 *   - the exact final identity+digest (requires `contentKey` to decrypt the
 *     chosen final name; without one, "published" can never be concluded and
 *     the row is left `ambiguous` rather than guessed at),
 *   - the exact partial identity (dev+ino match at the recorded path),
 *   - proved absence (both partial and, when checkable, final are confirmed
 *     gone).
 * Anything else — a mismatched identity, a stat error, or evidence that cannot
 * be fully checked — becomes `ambiguous` with no further mutation. Never globs
 * a directory, never recurses, never lists anything: every check is a stat of
 * an exact recorded path.
 */
export function reconcileSaveAsOperations(db, { fsImpl = nodeFs, contentKey = null } = {}) {
  const rows = db.prepare(`
    SELECT operation_id, state, destination_parent_id, final_name_enc, expected_digest, partial_identity
    FROM agent_session_saveas_operations
    WHERE state NOT IN ('published', 'removed', 'unsupported_destination')
  `).all();

  const report = [];
  for (const row of rows) {
    if (!RECONCILABLE_STATES.has(row.state) || !row.partial_identity) {
      report.push({ operationId: row.operation_id, priorState: row.state, classification: 'not-reconcilable', mutated: false });
      continue;
    }

    const partial = decodeFileIdentity(row.partial_identity);
    if (!partial) {
      const outcome = maybeAdvance(db, row.operation_id, row.state, 'ambiguous');
      report.push({ operationId: row.operation_id, priorState: row.state, classification: 'ambiguous', ...outcome });
      continue;
    }

    const partialStat = statIdentity(fsImpl, partial.path);
    const partialConfirmed = partialStat.exists && partialStat.dev === partial.dev && partialStat.ino === partial.ino;
    const partialMismatch = partialStat.exists && !partialConfirmed;
    const partialErrored = !!partialStat.error;

    let finalConfirmed = null; // true = published, false = proved absent, null = unknown
    if (contentKey && row.destination_parent_id && row.final_name_enc) {
      const parent = decodeFileIdentity(row.destination_parent_id);
      const nameResult = decryptContent(contentKey, row.final_name_enc);
      if (parent && nameResult.ok) {
        const finalPath = join(parent.path, String(nameResult.value));
        const finalStat = statIdentity(fsImpl, finalPath);
        if (finalStat.exists) finalConfirmed = fileDigestMatches(fsImpl, finalPath, row.expected_digest);
        else if (!finalStat.error) finalConfirmed = false;
      }
    }

    // A proved final identity+digest is decisive on its own: it outranks even a
    // mismatched or errored partial, because a foreign file occupying the old
    // partial's name must never suppress recognising an already-published
    // result. Only once "published" is ruled out does partial evidence decide
    // between a live partial, a proved absence, or an unresolved ambiguity.
    let classification;
    if (finalConfirmed === true) classification = 'published';
    else if (partialMismatch || partialErrored) classification = 'ambiguous';
    else if (partialConfirmed) classification = 'partial';
    else if (finalConfirmed === false) classification = 'absent';
    else classification = 'ambiguous';

    let target = null;
    if (classification === 'published') target = 'published';
    else if (classification === 'absent') target = 'removed';
    else if (classification === 'ambiguous') target = 'ambiguous';
    // classification === 'partial' -> the recorded partial is exactly where and
    // what it should be; no mutation is warranted.

    const outcome = target ? maybeAdvance(db, row.operation_id, row.state, target) : { mutated: false };
    report.push({ operationId: row.operation_id, priorState: row.state, classification, ...outcome });
  }
  return report;
}

/**
 * I12's cleanup action: re-stat the recorded partial and refuse unless dev+ino
 * match exactly. This is what makes it impossible for a reveal/remove action to
 * ever select a different file than the one Orbit actually created.
 */
export function removeOrbitOwnedPartial(db, operationId, { fsImpl = nodeFs } = {}) {
  const row = db.prepare('SELECT state, partial_identity FROM agent_session_saveas_operations WHERE operation_id = ?').get(operationId);
  if (!row) return { ok: false, reason: 'operation-not-found' };
  if (!['partial_created', 'flushed', 'ambiguous'].includes(row.state)) {
    return { ok: false, reason: `not-removable-from-state:${row.state}` };
  }
  const partial = decodeFileIdentity(row.partial_identity);
  if (!partial) return { ok: false, reason: 'partial-identity-missing' };

  let stat;
  try {
    stat = fsImpl.statSync(partial.path, { bigint: true });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      const advanced = advanceSaveAsOperation(db, operationId, 'removed', {});
      return advanced.ok ? { ok: true, removed: false, reason: 'already-absent' } : { ok: false, reason: advanced.reason };
    }
    return { ok: false, reason: `stat-failed:${error?.code || 'unknown'}` };
  }

  if (stat.dev.toString() !== partial.dev || stat.ino.toString() !== partial.ino) {
    // The path now names a different file. Refuse — never select another file.
    return { ok: false, reason: 'identity-mismatch' };
  }

  try {
    fsImpl.unlinkSync(partial.path);
  } catch (error) {
    return { ok: false, reason: `unlink-failed:${error?.code || 'unknown'}` };
  }

  const advanced = advanceSaveAsOperation(db, operationId, 'removed', {});
  return advanced.ok ? { ok: true, removed: true } : { ok: false, reason: advanced.reason };
}
