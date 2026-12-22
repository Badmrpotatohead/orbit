/**
 * Verified local artifact availability — a publish predicate that is deliberately
 * SEPARATE from build provenance.
 *
 * `builds.node` answers "which machine built this?" It is history, and nothing in
 * this module writes it. This module answers a different, present-tense question:
 * "is every artifact this exact build declared present on THIS machine right now,
 * byte-for-byte?" Publishing needs the second fact; it has been reading the first
 * one as a proxy for it, which is why a build made on another node could never be
 * published from here even after its files were copied across.
 *
 * The two facts coexist: a remote-origin build stays remote-origin forever, and
 * may additionally be locally available.
 *
 * Shape of the cache (one directory per build id, never shared, never partial):
 *
 *   <orbitDir>/fetched-artifacts/<project>/<buildId>/
 *       <relativePath...>            the artifacts, exactly as the source declared them
 *       fetched-manifest.json        the authorized manifest that was transferred
 *       FETCH_COMPLETE.json          written last, inside the temp dir, before promotion
 *
 * Files are staged into `<project>/.fetching-<buildId>-<uuid>/`, the COMPLETE set is
 * verified there, and only then is the temp directory renamed into place. No single
 * arriving file is ever visible at the publish path.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { orbitDir } from '../paths.js';

export const FETCHED_ARTIFACT_SCHEMA_VERSION = 1;
export const FETCHED_ARTIFACT_ROOT = join(orbitDir, 'fetched-artifacts');
export const FETCHED_MANIFEST_NAME = 'fetched-manifest.json';
export const FETCH_COMPLETE_NAME = 'FETCH_COMPLETE.json';
const TEMP_PREFIX = '.fetching-';

/**
 * Every distinct outcome this feature can produce. Callers switch on these, so a
 * new failure mode means a new code here — never a reused one.
 */
export const ARTIFACT_FETCH_CODES = Object.freeze({
  VERIFIED: 'verified',
  ALREADY_CACHED: 'already_cached',
  NOT_FETCHED: 'not_fetched',
  UNAUTHORIZED_TRANSFER: 'unauthorized_transfer',
  SOURCE_OFFLINE: 'source_offline',
  PARTIAL_SOURCE_RESPONSE: 'partial_source_response',
  ARTIFACT_MISSING_ON_SOURCE: 'artifact_missing_on_source',
  BUILD_IDENTITY_MISMATCH: 'build_identity_mismatch',
  SIZE_MISMATCH: 'size_mismatch',
  CHECKSUM_MISMATCH: 'checksum_mismatch',
  INCOMPLETE_SET: 'incomplete_set',
  TRANSFER_FAILED: 'transfer_failed',
  PROMOTION_FAILED: 'promotion_failed',
});

export const FETCH_IN_PROGRESS_MESSAGE = sourceLabel =>
  `Fetching build files from ${sourceLabel || 'the build machine'} before publishing… Orbit will verify the files before publishing.`;

export const FETCH_VERIFICATION_FAILED_MESSAGE =
  'Couldn’t verify the transferred build files. Publishing was stopped. The original build is unchanged.';

function nowIso() {
  return new Date().toISOString();
}

function sanitizeSegment(value, fallback) {
  const cleaned = String(value ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

/** A build id is an opaque identity token, never a path component we trust blindly. */
export function normalizeBuildIdentity(buildId) {
  const raw = String(buildId ?? '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw) ? raw : '';
}

/**
 * Relative paths that arrive from another machine are the classic injection
 * surface. Accept only forward-slash relative paths with ordinary segments.
 */
export function normalizeArtifactRelativePath(value) {
  const normalized = String(value ?? '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized) return '';
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) return '';
  const pieces = normalized.split('/');
  if (pieces.some(piece => !piece || piece === '.' || piece === '..' || /[\0:*?"<>|]/.test(piece))) return '';
  return normalized;
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])]));
  }
  return value;
}

export function canonicalJson(value) {
  return `${JSON.stringify(canonicalize(value), null, 2)}\n`;
}

function hashText(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function parseBuildManifest(row) {
  const raw = row?.artifact_manifest;
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function refusal(code, reason) {
  return { ok: false, code, reason, authorization: null };
}

/**
 * Scope the transfer authority.
 *
 * The receiver authorizes a fetch against exactly four things: the exact build id,
 * the exact manifest (every declared artifact, by relative path), the expected
 * size and sha512 of each artifact, and the identity of the node that built it.
 * Nothing else can authorize a byte. In particular no absolute path is carried:
 * the source resolves each artifact from its OWN row for this build id, and the
 * receiver only ever names an index into the authorized manifest.
 */
export function authorizeArtifactTransfer({ row, sourceNodeId = null } = {}) {
  const buildId = normalizeBuildIdentity(row?.id);
  if (!buildId) return refusal(ARTIFACT_FETCH_CODES.UNAUTHORIZED_TRANSFER, 'The build has no usable build identifier, so no transfer can be authorized.');
  const project = String(row?.project || '').trim();
  if (!project) return refusal(ARTIFACT_FETCH_CODES.UNAUTHORIZED_TRANSFER, 'The build has no project, so no transfer can be authorized.');
  const originNode = String(sourceNodeId || row?.node || '').trim();
  if (!originNode) return refusal(ARTIFACT_FETCH_CODES.UNAUTHORIZED_TRANSFER, 'The build records no originating node, so Orbit cannot say which machine may serve its files.');

  const entries = [];
  const seen = new Set();
  for (const item of parseBuildManifest(row)) {
    const relativePath = normalizeArtifactRelativePath(item?.relativePath || item?.staged_relative_path || item?.source_relative_path);
    if (!relativePath) return refusal(ARTIFACT_FETCH_CODES.UNAUTHORIZED_TRANSFER, 'The build manifest contains an artifact path Orbit will not accept from another machine.');
    if (seen.has(relativePath)) return refusal(ARTIFACT_FETCH_CODES.UNAUTHORIZED_TRANSFER, `The build manifest lists ${relativePath} more than once.`);
    const size = Number(item?.size);
    if (!Number.isInteger(size) || size < 0) return refusal(ARTIFACT_FETCH_CODES.UNAUTHORIZED_TRANSFER, `The build manifest has no expected size for ${relativePath}.`);
    const sha512 = String(item?.sha512 || '').trim().toLowerCase();
    if (!/^[0-9a-f]{128}$/.test(sha512)) return refusal(ARTIFACT_FETCH_CODES.UNAUTHORIZED_TRANSFER, `The build manifest has no expected checksum for ${relativePath}, so a transfer could not be verified.`);
    const sha256 = String(item?.sha256 || '').trim().toLowerCase();
    seen.add(relativePath);
    entries.push({ relativePath, size, sha512, sha256: /^[0-9a-f]{64}$/.test(sha256) ? sha256 : null });
  }
  if (!entries.length) return refusal(ARTIFACT_FETCH_CODES.UNAUTHORIZED_TRANSFER, 'The build declares no artifacts, so there is nothing to transfer.');

  const authorization = {
    schema_version: FETCHED_ARTIFACT_SCHEMA_VERSION,
    build_id: buildId,
    project,
    version: String(row?.version || '').trim(),
    target: String(row?.target || row?.platform || '').trim(),
    source_node_id: originNode,
    entries,
  };
  authorization.manifest_sha256 = hashText(canonicalJson(entries));
  return { ok: true, code: null, reason: null, authorization };
}

export function fetchedArtifactDir(authorization, root = FETCHED_ARTIFACT_ROOT) {
  return join(resolve(root), sanitizeSegment(authorization?.project, 'project'), sanitizeSegment(authorization?.build_id, 'build'));
}

function pathIsWithin(parent, candidate) {
  const base = resolve(parent);
  const target = resolve(candidate);
  return target === base || target.startsWith(base + sep);
}

async function hashAndSizeOf(path) {
  const handle = await open(path, 'r');
  try {
    const sha256 = createHash('sha256');
    const sha512 = createHash('sha512');
    let size = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      size += chunk.length;
      sha256.update(chunk);
      sha512.update(chunk);
    }
    return { size, sha256: sha256.digest('hex'), sha512: sha512.digest('hex') };
  } finally {
    await handle.close().catch(() => {});
  }
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; }
}

/**
 * Verify a COMPLETE artifact set inside `root` against `authorization`.
 * `mode` 'full' rehashes every file; 'quick' checks presence and size only.
 */
export async function verifyFetchedArtifactSet(root, authorization, { mode = 'full' } = {}) {
  const artifacts = [];
  for (const entry of authorization?.entries || []) {
    const path = resolve(root, entry.relativePath);
    if (!pathIsWithin(root, path)) {
      return { ok: false, code: ARTIFACT_FETCH_CODES.UNAUTHORIZED_TRANSFER, reason: `${entry.relativePath} resolves outside the fetched-artifact directory.`, artifacts: [] };
    }
    let fileStat;
    try { fileStat = await stat(path); } catch {
      return { ok: false, code: ARTIFACT_FETCH_CODES.INCOMPLETE_SET, reason: `${entry.relativePath} is not present locally.`, artifacts: [] };
    }
    if (!fileStat.isFile()) {
      return { ok: false, code: ARTIFACT_FETCH_CODES.INCOMPLETE_SET, reason: `${entry.relativePath} is not a file.`, artifacts: [] };
    }
    if (fileStat.size !== entry.size) {
      return { ok: false, code: ARTIFACT_FETCH_CODES.SIZE_MISMATCH, reason: `${entry.relativePath} is ${fileStat.size} bytes locally but the build declared ${entry.size}.`, artifacts: [] };
    }
    if (mode === 'full') {
      const hashes = await hashAndSizeOf(path);
      if (hashes.sha512 !== entry.sha512) {
        return { ok: false, code: ARTIFACT_FETCH_CODES.CHECKSUM_MISMATCH, reason: `${entry.relativePath} does not match the checksum the build recorded for it.`, artifacts: [] };
      }
      if (entry.sha256 && hashes.sha256 !== entry.sha256) {
        return { ok: false, code: ARTIFACT_FETCH_CODES.CHECKSUM_MISMATCH, reason: `${entry.relativePath} does not match the checksum the build recorded for it.`, artifacts: [] };
      }
    }
    artifacts.push(path);
  }
  return { ok: true, code: ARTIFACT_FETCH_CODES.VERIFIED, reason: null, artifacts };
}

/**
 * The publish predicate. Answers, for one build row, whether a complete,
 * checksum-verified copy of its declared artifacts is present on this machine.
 * Reads `row` only; writes nothing, and never touches `row.node`.
 */
export async function describeLocalArtifactAvailability({
  row,
  sourceNodeId = null,
  root = FETCHED_ARTIFACT_ROOT,
  mode = 'full',
} = {}) {
  const authorized = authorizeArtifactTransfer({ row, sourceNodeId });
  if (!authorized.ok) {
    return { available: false, code: authorized.code, reason: authorized.reason, artifacts: [], authorization: null, directory: null, fetchedAt: null };
  }
  const authorization = authorized.authorization;
  const directory = fetchedArtifactDir(authorization, root);
  const marker = await readJson(join(directory, FETCH_COMPLETE_NAME));
  if (!marker) {
    return { available: false, code: ARTIFACT_FETCH_CODES.NOT_FETCHED, reason: 'The artifacts for this build have not been transferred to this machine yet.', artifacts: [], authorization, directory, fetchedAt: null };
  }
  // A same-version, different-build-id local build must never be mistaken for
  // this one: identity here is the build id AND the manifest that build declared.
  if (marker.schema_version !== FETCHED_ARTIFACT_SCHEMA_VERSION
    || String(marker.build_id) !== authorization.build_id
    || String(marker.project) !== authorization.project
    || String(marker.version || '') !== authorization.version
    || String(marker.manifest_sha256) !== authorization.manifest_sha256) {
    return {
      available: false,
      code: ARTIFACT_FETCH_CODES.BUILD_IDENTITY_MISMATCH,
      reason: 'The locally cached files belong to a different build than the one being published.',
      artifacts: [], authorization, directory, fetchedAt: marker.fetched_at || null,
    };
  }
  const verified = await verifyFetchedArtifactSet(directory, authorization, { mode });
  if (!verified.ok) {
    return { available: false, code: verified.code, reason: verified.reason, artifacts: [], authorization, directory, fetchedAt: marker.fetched_at || null };
  }
  return {
    available: true,
    code: ARTIFACT_FETCH_CODES.VERIFIED,
    reason: null,
    artifacts: verified.artifacts,
    authorization,
    directory,
    fetchedAt: marker.fetched_at || null,
    sourceNodeId: String(marker.source_node_id || authorization.source_node_id),
  };
}

function transferFailure(code, reason, cause = null) {
  const error = new Error(reason);
  error.code = code;
  error.reason = reason;
  if (cause) error.cause = cause;
  return error;
}

export { transferFailure as artifactTransferFailure };

async function writeOneArtifact(tempRoot, entry, transfer, authorization) {
  const destination = resolve(tempRoot, entry.relativePath);
  if (!pathIsWithin(tempRoot, destination)) {
    throw transferFailure(ARTIFACT_FETCH_CODES.UNAUTHORIZED_TRANSFER, `${entry.relativePath} resolves outside the staging directory.`);
  }
  await mkdir(resolve(destination, '..'), { recursive: true });
  let source;
  try {
    source = await transfer.fetchArtifact({
      buildId: authorization.build_id,
      project: authorization.project,
      sourceNodeId: authorization.source_node_id,
      index: authorization.entries.indexOf(entry),
      entry,
    });
  } catch (error) {
    throw error?.code ? error : transferFailure(ARTIFACT_FETCH_CODES.TRANSFER_FAILED, error?.message || 'The build files could not be transferred.', error);
  }
  if (!source) {
    throw transferFailure(ARTIFACT_FETCH_CODES.PARTIAL_SOURCE_RESPONSE, `${authorization.source_node_id} answered for this build but sent nothing for ${entry.relativePath}.`);
  }
  try {
    await pipeline(source, createWriteStream(destination));
  } catch (error) {
    throw error?.code && ARTIFACT_FETCH_CODES[String(error.code).toUpperCase()]
      ? error
      : transferFailure(ARTIFACT_FETCH_CODES.TRANSFER_FAILED, error?.message || `The transfer of ${entry.relativePath} did not finish.`, error);
  }
}

/**
 * Stage → verify the COMPLETE set → atomically promote.
 *
 * Nothing this function writes is publish-visible until the final rename, and a
 * failure at any step removes the staging directory and leaves both the local
 * cache and the source build untouched.
 */
export async function fetchAndVerifyArtifacts({
  row,
  transfer,
  sourceNodeId = null,
  root = FETCHED_ARTIFACT_ROOT,
  log = null,
} = {}) {
  const authorized = authorizeArtifactTransfer({ row, sourceNodeId });
  if (!authorized.ok) return { ok: false, code: authorized.code, reason: authorized.reason, artifacts: [] };
  const authorization = authorized.authorization;

  // Already here and still correct: this is a skip, not a failure.
  const existing = await describeLocalArtifactAvailability({ row, sourceNodeId, root, mode: 'full' });
  if (existing.available) {
    return { ok: true, code: ARTIFACT_FETCH_CODES.ALREADY_CACHED, reason: null, artifacts: existing.artifacts, authorization, directory: existing.directory };
  }
  if (existing.code === ARTIFACT_FETCH_CODES.BUILD_IDENTITY_MISMATCH) {
    return { ok: false, code: existing.code, reason: existing.reason, artifacts: [], authorization };
  }

  if (typeof transfer?.describeSource === 'function') {
    const source = await transfer.describeSource();
    if (!source?.online) {
      return {
        ok: false,
        code: ARTIFACT_FETCH_CODES.SOURCE_OFFLINE,
        reason: source?.reason || `${authorization.source_node_id} is not connected, so its build files cannot be fetched.`,
        artifacts: [],
        authorization,
      };
    }
  }

  const finalDir = fetchedArtifactDir(authorization, root);
  const tempDir = join(resolve(finalDir, '..'), `${TEMP_PREFIX}${sanitizeSegment(authorization.build_id, 'build')}-${randomUUID()}`);
  try {
    await mkdir(tempDir, { recursive: true });
    for (const entry of authorization.entries) {
      log?.(`[fetched-artifacts] ${authorization.project} build ${authorization.build_id}: fetching ${entry.relativePath} from ${authorization.source_node_id}`);
      await writeOneArtifact(tempDir, entry, transfer, authorization);
    }
    // Verify the COMPLETE set before anything is promoted.
    const verified = await verifyFetchedArtifactSet(tempDir, authorization, { mode: 'full' });
    if (!verified.ok) {
      await rm(tempDir, { recursive: true, force: true });
      return { ok: false, code: verified.code, reason: verified.reason, artifacts: [], authorization };
    }
    await writeFile(join(tempDir, FETCHED_MANIFEST_NAME), canonicalJson(authorization), 'utf8');
    await writeFile(join(tempDir, FETCH_COMPLETE_NAME), canonicalJson({
      schema_version: FETCHED_ARTIFACT_SCHEMA_VERSION,
      build_id: authorization.build_id,
      project: authorization.project,
      version: authorization.version,
      target: authorization.target,
      // Provenance of the BYTES, recorded for display only. `builds.node` is not
      // rewritten by this feature; this says where the copy came from, not who built it.
      source_node_id: authorization.source_node_id,
      manifest_sha256: authorization.manifest_sha256,
      fetched_at: nowIso(),
      status: 'complete',
    }), 'utf8');

    await mkdir(resolve(finalDir, '..'), { recursive: true });
    await rm(finalDir, { recursive: true, force: true });
    try {
      await rename(tempDir, finalDir);
    } catch (error) {
      await rm(tempDir, { recursive: true, force: true });
      return { ok: false, code: ARTIFACT_FETCH_CODES.PROMOTION_FAILED, reason: `The verified build files could not be moved into place: ${error?.message || error}`, artifacts: [], authorization };
    }
    const promoted = await verifyFetchedArtifactSet(finalDir, authorization, { mode: 'quick' });
    if (!promoted.ok) {
      return { ok: false, code: promoted.code, reason: promoted.reason, artifacts: [], authorization };
    }
    log?.(`[fetched-artifacts] ${authorization.project} build ${authorization.build_id}: ${authorization.entries.length} artifact(s) verified locally`);
    return { ok: true, code: ARTIFACT_FETCH_CODES.VERIFIED, reason: null, artifacts: promoted.artifacts, authorization, directory: finalDir };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    const code = ARTIFACT_FETCH_CODES[String(error?.code || '').toUpperCase()] ? error.code : ARTIFACT_FETCH_CODES.TRANSFER_FAILED;
    return { ok: false, code, reason: error?.reason || error?.message || 'The build files could not be transferred.', artifacts: [], authorization };
  }
}

/** One honest sentence per outcome, for the Dispatch panel and the API. */
export function describeArtifactFetchOutcome(code, { sourceLabel = 'the build machine', reason = '' } = {}) {
  switch (code) {
    case ARTIFACT_FETCH_CODES.VERIFIED:
      return `The build files were transferred from ${sourceLabel} and verified on this machine.`;
    case ARTIFACT_FETCH_CODES.ALREADY_CACHED:
      return 'The build files were already on this machine and still match the build; nothing was transferred again.';
    case ARTIFACT_FETCH_CODES.NOT_FETCHED:
      return `The build files are still on ${sourceLabel}. Fetch them here to publish from this machine.`;
    case ARTIFACT_FETCH_CODES.SOURCE_OFFLINE:
      return `${sourceLabel} is not connected, so its build files cannot be fetched. ${FETCH_VERIFICATION_FAILED_MESSAGE}`;
    case ARTIFACT_FETCH_CODES.PARTIAL_SOURCE_RESPONSE:
      return `${sourceLabel} answered for this build but did not send every file. ${FETCH_VERIFICATION_FAILED_MESSAGE}`;
    case ARTIFACT_FETCH_CODES.ARTIFACT_MISSING_ON_SOURCE:
      return `${sourceLabel} still lists this build, but one of its files is gone from that machine. ${FETCH_VERIFICATION_FAILED_MESSAGE}`;
    case ARTIFACT_FETCH_CODES.BUILD_IDENTITY_MISMATCH:
      return `The files held here are from a different build of the same version. ${FETCH_VERIFICATION_FAILED_MESSAGE}`;
    case ARTIFACT_FETCH_CODES.UNAUTHORIZED_TRANSFER:
      return reason || 'Orbit could not authorize this transfer, so no files were requested.';
    case ARTIFACT_FETCH_CODES.SIZE_MISMATCH:
    case ARTIFACT_FETCH_CODES.CHECKSUM_MISMATCH:
    case ARTIFACT_FETCH_CODES.INCOMPLETE_SET:
    case ARTIFACT_FETCH_CODES.TRANSFER_FAILED:
    case ARTIFACT_FETCH_CODES.PROMOTION_FAILED:
      return FETCH_VERIFICATION_FAILED_MESSAGE;
    default:
      return reason || FETCH_VERIFICATION_FAILED_MESSAGE;
  }
}
