import { spawnSync } from '../instrumented-child-process.js';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { hostname } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { orbitDir } from '../paths.js';
import { isAsarPathSegment } from '../no-asar-fs.js';
import { isPidAlive } from '../pid-utils.js';

export const ARTIFACT_SPEC_SCHEMA_VERSION = 1;
export const ARTIFACT_MANIFEST_SCHEMA_VERSION = 1;
export const TEMP_READY_SCHEMA_VERSION = 1;
export const STAGING_COMPLETE_SCHEMA_VERSION = 1;
export const RELEASE_BUILDS_ROOT = join(orbitDir, 'release-builds');

export const STAGING_INSPECTION_REASONS = Object.freeze({
  COMPLETE: 'COMPLETE',
  INVALID_MODE: 'INVALID_MODE',
  ARTIFACT_ROOT_MISSING: 'ARTIFACT_ROOT_MISSING',
  ARTIFACT_ROOT_INVALID: 'ARTIFACT_ROOT_INVALID',
  FINAL_DIR_MISSING: 'FINAL_DIR_MISSING',
  MANIFEST_MISSING: 'MANIFEST_MISSING',
  MANIFEST_INVALID: 'MANIFEST_INVALID',
  OWNER_MISMATCH: 'OWNER_MISMATCH',
  PATH_ESCAPE: 'PATH_ESCAPE',
  FILE_MISSING: 'FILE_MISSING',
  SIZE_MISMATCH: 'SIZE_MISMATCH',
  SHA256_MISMATCH: 'SHA256_MISMATCH',
  SHA512_MISMATCH: 'SHA512_MISMATCH',
  SPEC_HASH_MISMATCH: 'SPEC_HASH_MISMATCH',
  FINAL_MARKER_MISSING: 'FINAL_MARKER_MISSING',
  FINAL_MARKER_INVALID: 'FINAL_MARKER_INVALID',
  FINAL_MARKER_INCOMPLETE: 'FINAL_MARKER_INCOMPLETE',
});

const TEMP_PREFIX = '.staging-';
const MANIFEST_NAME = 'manifest.json';
const TEMP_READY_NAME = 'TEMP_READY.json';
const COMPLETE_NAME = 'STAGING_COMPLETE.json';
const QUARANTINE_NAME = 'QUARANTINED.json';

function nowIso() {
  return new Date().toISOString();
}

function normalizeRelativePath(value, label) {
  const normalized = String(value || '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || /^[a-z]:\//i.test(normalized)) {
    throw new Error(`${label} must be a non-empty relative path.`);
  }
  const pieces = normalized.split('/');
  if (pieces.some(piece => !piece || piece === '.' || piece === '..')) {
    throw new Error(`${label} contains an unsafe path segment.`);
  }
  return normalized;
}

function inferArtifactRole(source) {
  const lower = String(source).toLowerCase();
  if (lower.endsWith('.blockmap')) return 'differential_metadata';
  if (lower.endsWith('.yml') || lower.endsWith('.yaml')) return 'update_metadata';
  if (lower.endsWith('.exe') || lower.endsWith('.dmg') || lower.endsWith('.pkg')) return 'installer';
  return 'release_artifact';
}

export function normalizeArtifactSpec(targetConfig = {}) {
  const artifacts = Array.isArray(targetConfig?.artifacts) ? targetConfig.artifacts : [];
  if (artifacts.length === 0) throw new Error('A self-build target must declare at least one artifact.');
  return {
    schema_version: ARTIFACT_SPEC_SCHEMA_VERSION,
    artifacts: artifacts.map((artifact, index) => {
      const value = typeof artifact === 'string' ? { source_relative_path: artifact } : artifact;
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`Artifact specification ${index} is invalid.`);
      }
      const source = normalizeRelativePath(
        value.source_relative_path ?? value.source ?? value.path,
        `Artifact ${index} source_relative_path`,
      );
      const destination = normalizeRelativePath(
        value.destination_relative_path ?? value.destination ?? source,
        `Artifact ${index} destination_relative_path`,
      );
      return {
        source_relative_path: source,
        destination_relative_path: destination,
        role: String(value.role || inferArtifactRole(source)),
        required: value.required !== false,
      };
    }),
  };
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

function hashText(value, algorithm = 'sha256') {
  return createHash(algorithm).update(value, 'utf8').digest('hex');
}

export function artifactSpecHash(spec) {
  return hashText(canonicalJson(spec));
}

export function freezeArtifactRequest({ artifactSpec, requestedTarget, pinnedCommit, frozenAt = nowIso() } = {}) {
  const spec = canonicalize(artifactSpec);
  if (spec?.schema_version !== ARTIFACT_SPEC_SCHEMA_VERSION || !Array.isArray(spec.artifacts)) {
    throw new Error('Cannot freeze an invalid artifact specification.');
  }
  const commit = String(pinnedCommit || '').trim().toLowerCase();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) throw new Error('A full pinned commit or snapshot digest is required to freeze an artifact request.');
  return {
    schema_version: ARTIFACT_SPEC_SCHEMA_VERSION,
    requested_target: String(requestedTarget || '').trim(),
    pinned_commit: commit,
    frozen_at: frozenAt,
    spec_hash: artifactSpecHash(spec),
    artifact_spec: spec,
  };
}

function parseArtifactRequest(row) {
  let request;
  try { request = JSON.parse(row?.artifact_request_json || 'null'); } catch {}
  if (!request || request.schema_version !== ARTIFACT_SPEC_SCHEMA_VERSION || !Array.isArray(request.artifact_spec?.artifacts)) {
    throw new Error(`Self-build ${row?.build_id || 'unknown'} has no valid frozen artifact request.`);
  }
  if (artifactSpecHash(request.artifact_spec) !== request.spec_hash) {
    throw new Error(`Self-build ${row?.build_id || 'unknown'} frozen artifact request has drifted.`);
  }
  if (String(request.pinned_commit || '').toLowerCase() !== String(row?.pinned_commit || '').toLowerCase()) {
    throw new Error(`Self-build ${row?.build_id || 'unknown'} frozen request does not match its pinned commit.`);
  }
  return request;
}

function normalizeComparablePath(value) {
  let normalized = resolve(value);
  if (process.platform === 'win32') {
    normalized = normalized.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/i, '').toLowerCase();
  }
  return normalized.replace(/[\\/]+$/, '');
}

function pathIsWithin(parent, candidate, { allowEqual = false } = {}) {
  const parentPath = normalizeComparablePath(parent);
  const candidatePath = normalizeComparablePath(candidate);
  if (candidatePath === parentPath) return allowEqual;
  const rel = relative(parentPath, candidatePath);
  return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function expectedFinalRoot(buildId, releaseBuildsRoot = RELEASE_BUILDS_ROOT) {
  return join(resolve(releaseBuildsRoot), String(buildId || ''));
}

function validateFinalArtifactRoot(buildRow, releaseBuildsRoot = RELEASE_BUILDS_ROOT) {
  const declared = String(buildRow?.artifact_root || '').trim();
  if (!declared) return { ok: false, reason: STAGING_INSPECTION_REASONS.ARTIFACT_ROOT_MISSING };
  const root = resolve(releaseBuildsRoot);
  const expected = expectedFinalRoot(buildRow.build_id, root);
  const actual = resolve(declared);
  if (!pathIsWithin(root, actual) || normalizeComparablePath(actual) !== normalizeComparablePath(expected)) {
    return { ok: false, reason: STAGING_INSPECTION_REASONS.ARTIFACT_ROOT_INVALID };
  }
  return { ok: true, artifactRoot: actual };
}

function abortError() {
  const error = new Error('Artifact staging aborted.');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

function injectFailure(injectFailureAt, step) {
  if (typeof injectFailureAt === 'function') injectFailureAt(step);
  if (injectFailureAt === step) throw new Error(`Injected artifact-staging failure at ${step}.`);
}

function ownerFromLease(row) {
  return {
    attempt_id: String(row?.staging_attempt_id || ''),
    host_identity: String(row?.staging_lease_host_identity || ''),
    process_pid: Number(row?.staging_lease_process_pid) || null,
    process_started_at: row?.staging_lease_process_started_at || null,
  };
}

export function acquireStagingLease({
  db,
  buildId,
  attemptId = randomUUID(),
  hostIdentity = `${hostname().trim().toLowerCase() || 'unknown-host'}:${process.platform}`,
  processPid = process.pid,
  processStartedAt = null,
  acquiredAt = nowIso(),
} = {}) {
  if (!db) throw new Error('A database is required to acquire a staging lease.');
  const result = db.prepare(`
    UPDATE self_builds
       SET staging_attempt_id = @attempt_id,
           staging_lease_host_identity = @host_identity,
           staging_lease_process_pid = @process_pid,
           staging_lease_process_started_at = @process_started_at,
           staging_lease_acquired_at = @acquired_at
     WHERE build_id = @build_id
       AND phase = 'artifact_staging'
       AND staging_attempt_id IS NULL
  `).run({
    build_id: String(buildId || ''),
    attempt_id: String(attemptId || ''),
    host_identity: String(hostIdentity || ''),
    process_pid: Number(processPid) || null,
    process_started_at: processStartedAt || null,
    acquired_at: acquiredAt,
  });
  return { acquired: result.changes === 1, changes: result.changes, attemptId: String(attemptId || '') };
}

export function reclaimStagingLease({ db, buildRow, evidence, auditedAt = nowIso() } = {}) {
  if (!db) throw new Error('A database is required to reclaim a staging lease.');
  if (evidence?.filesystemInspected !== true || evidence?.allTempsClassified !== true || evidence?.ownerGone !== true) {
    throw new Error('A staging lease may be reclaimed only after full filesystem-first abandonment proof.');
  }
  const result = db.prepare(`
    UPDATE self_builds
       SET staging_attempt_id = NULL,
           staging_lease_host_identity = NULL,
           staging_lease_process_pid = NULL,
           staging_lease_process_started_at = NULL,
           staging_lease_acquired_at = NULL
     WHERE build_id = @build_id
       AND phase = 'artifact_staging'
       AND staging_attempt_id = @attempt_id
       AND staging_lease_host_identity = @host_identity
       AND staging_lease_process_pid IS @process_pid
       AND staging_lease_process_started_at IS @process_started_at
  `).run({
    build_id: buildRow.build_id,
    attempt_id: buildRow.staging_attempt_id,
    host_identity: buildRow.staging_lease_host_identity,
    process_pid: buildRow.staging_lease_process_pid,
    process_started_at: buildRow.staging_lease_process_started_at,
  });
  return {
    reclaimed: result.changes === 1,
    changes: result.changes,
    audit: {
      operation: 'staging_lease_reclaim',
      audited_at: auditedAt,
      build_id: buildRow.build_id,
      prior_owner: ownerFromLease(buildRow),
      evidence,
    },
  };
}

function getProcessStartMarker(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return null;
  if (process.platform === 'win32') {
    // This synchronous compatibility path cannot use the async inspector.
    // Unknown identity preserves the lease; asynchronous recovery owns reaping.
    return null;
  }
  const probe = spawnSync('ps', ['-p', String(numeric), '-o', 'lstart='], { encoding: 'utf8', timeout: 5_000 });
  return probe.status === 0 ? String(probe.stdout || '').trim() || null : null;
}

export function stagingLeaseOwnerIsGone(row, {
  localHostIdentity = `${hostname().trim().toLowerCase() || 'unknown-host'}:${process.platform}`,
  pidAlive = isPidAlive,
  processStartMarker = getProcessStartMarker,
} = {}) {
  if (!row?.staging_attempt_id) return true;
  if (String(row.staging_lease_host_identity || '') !== String(localHostIdentity || '')) return false;
  const pid = Number(row.staging_lease_process_pid);
  if (!Number.isInteger(pid) || pid <= 0 || !pidAlive(pid)) return true;
  const liveStart = processStartMarker(pid);
  return !!liveStart && liveStart !== row.staging_lease_process_started_at;
}

function wildcardRegex(pattern) {
  let result = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '*' && pattern[index + 1] === '*') {
      result += '.*';
      index += 1;
    } else if (char === '*') result += '[^/]*';
    else if (char === '?') result += '[^/]';
    else result += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
  }
  return new RegExp(`${result}$`, process.platform === 'win32' ? 'i' : '');
}

async function walkFiles(root, current = root, output = []) {
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const absolute = join(current, entry.name);
    if (entry.isDirectory() && !isAsarPathSegment(absolute)) await walkFiles(root, absolute, output);
    else if (entry.isFile() || entry.isSymbolicLink()) output.push(relative(root, absolute).replaceAll('\\', '/'));
  }
  return output;
}

async function expandSourcePattern(worktreeRoot, pattern) {
  if (!/[?*]/.test(pattern)) return [pattern];
  const firstWildcard = pattern.search(/[?*]/);
  const prefix = pattern.slice(0, firstWildcard);
  const slash = prefix.lastIndexOf('/');
  const scanRelative = slash < 0 ? '' : prefix.slice(0, slash);
  const scanRoot = resolve(worktreeRoot, scanRelative || '.');
  if (!pathIsWithin(worktreeRoot, scanRoot, { allowEqual: true })) throw new Error('Artifact glob escapes the worktree.');
  let files;
  try { files = await walkFiles(worktreeRoot, scanRoot); } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const matcher = wildcardRegex(pattern);
  return files.filter(file => matcher.test(file)).sort();
}

function stagedPathFor(spec, sourceRelative, matchCount) {
  const destination = spec.destination_relative_path;
  if (destination === spec.source_relative_path) return sourceRelative;
  if (/[?*]/.test(destination)) {
    if (matchCount !== 1) throw new Error(`Wildcard destination ${destination} is ambiguous for ${matchCount} artifacts.`);
    return destination.replace(/\*\*?|\?/g, basename(sourceRelative));
  }
  if (matchCount > 1) return `${destination.replace(/\/$/, '')}/${basename(sourceRelative)}`;
  return destination;
}

async function hashOpenFile(fileHandle, signal) {
  const sha256 = createHash('sha256');
  const sha512 = createHash('sha512');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let position = 0;
  let size = 0;
  while (true) {
    throwIfAborted(signal);
    const { bytesRead } = await fileHandle.read(buffer, 0, buffer.length, position);
    if (!bytesRead) break;
    const chunk = buffer.subarray(0, bytesRead);
    sha256.update(chunk);
    sha512.update(chunk);
    position += bytesRead;
    size += bytesRead;
  }
  return { size, sha256: sha256.digest('hex'), sha512: sha512.digest('hex') };
}

function sameStableStat(before, after) {
  return before.dev === after.dev
    && before.ino === after.ino
    && before.size === after.size
    && before.mtimeNs === after.mtimeNs;
}

async function openedHandlePath(fileHandle) {
  if (process.platform === 'win32') return null;
  try { return await realpath(`/proc/self/fd/${fileHandle.fd}`); } catch { return null; }
}

async function copyArtifactFromStableHandle({
  worktreeReal,
  sourceRelative,
  stagingRoot,
  stagedRelative,
  signal,
  injectFailureAt,
  limitations,
}) {
  throwIfAborted(signal);
  const sourcePath = resolve(worktreeReal, sourceRelative);
  if (!pathIsWithin(worktreeReal, sourcePath)) throw new Error(`Artifact source escapes the worktree: ${sourceRelative}`);
  const sourceReal = await realpath(sourcePath);
  if (!pathIsWithin(worktreeReal, sourceReal)) throw new Error(`Artifact source resolves outside the worktree: ${sourceRelative}`);
  const destination = resolve(stagingRoot, stagedRelative);
  if (!pathIsWithin(stagingRoot, destination)) throw new Error(`Artifact destination escapes staging: ${stagedRelative}`);
  await mkdir(dirname(destination), { recursive: true });

  const source = await open(sourceReal, fsConstants.O_RDONLY);
  let destinationHandle;
  try {
    const before = await source.stat({ bigint: true });
    if (!before.isFile()) throw new Error(`Artifact source is not a regular file: ${sourceRelative}`);
    const handlePathBefore = await openedHandlePath(source);
    if (handlePathBefore && !pathIsWithin(worktreeReal, handlePathBefore)) {
      throw new Error(`Opened artifact handle resolves outside the worktree: ${sourceRelative}`);
    }
    if (!handlePathBefore && process.platform === 'win32') {
      limitations.add('Windows Node.js does not expose a final-path-by-handle API; pre-open realpath validation is paired with stable-handle copy and a post-copy full source rehash.');
    }

    destinationHandle = await open(destination, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
    const sha256 = createHash('sha256');
    const sha512 = createHash('sha512');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    while (true) {
      throwIfAborted(signal);
      const { bytesRead } = await source.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, bytesRead);
      sha256.update(chunk);
      sha512.update(chunk);
      let written = 0;
      while (written < bytesRead) {
        throwIfAborted(signal);
        const result = await destinationHandle.write(chunk, written, bytesRead - written, position + written);
        written += result.bytesWritten;
      }
      position += bytesRead;
    }
    injectFailure(injectFailureAt, 'before_artifact_fsync');
    throwIfAborted(signal);
    await destinationHandle.sync();
    await destinationHandle.close();
    destinationHandle = null;

    const copied = { size: position, sha256: sha256.digest('hex'), sha512: sha512.digest('hex') };
    const after = await source.stat({ bigint: true });
    if (!sameStableStat(before, after)) throw new Error(`Artifact source changed during staging: ${sourceRelative}`);
    const rehashed = await hashOpenFile(source, signal);
    if (rehashed.size !== copied.size || rehashed.sha256 !== copied.sha256 || rehashed.sha512 !== copied.sha512) {
      throw new Error(`Artifact source changed during post-copy verification: ${sourceRelative}`);
    }
    const handlePathAfter = await openedHandlePath(source);
    if (handlePathBefore && handlePathAfter && normalizeComparablePath(handlePathBefore) !== normalizeComparablePath(handlePathAfter)) {
      throw new Error(`Opened artifact handle identity changed during staging: ${sourceRelative}`);
    }
    return copied;
  } finally {
    if (destinationHandle) await destinationHandle.close().catch(() => {});
    await source.close().catch(() => {});
  }
}

async function writeSyncedJson(path, value, signal = null) {
  throwIfAborted(signal);
  const handle = await open(path, fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_WRONLY, 0o600);
  try {
    throwIfAborted(signal);
    await handle.writeFile(canonicalJson(value), 'utf8');
    throwIfAborted(signal);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function fsyncDirectory(path) {
  if (process.platform === 'win32') {
    return {
      outcome: 'unsupported',
      error: 'Node.js does not expose a reliable Windows directory-fsync primitive; opening directory handles can itself block the required rename.',
    };
  }
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY);
    await handle.sync();
    return { outcome: 'success', error: null };
  } catch (error) {
    const unsupported = ['EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM', 'EACCES'].includes(error?.code);
    return { outcome: unsupported ? 'unsupported' : 'failed', error: error?.code || error?.message || String(error) };
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

async function atomicRenameWithWindowsRetry(source, destination) {
  // Windows antivirus/indexers can briefly retain a just-fsynced artifact
  // handle. Bound the retry window; each successful rename is still one atomic
  // filesystem operation, and non-sharing errors fail immediately.
  const attempts = process.platform === 'win32' ? 51 : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      const retryable = process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code);
      if (!retryable || attempt === attempts - 1) throw error;
      await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
    }
  }
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; }
}

async function hashFilePath(path) {
  const handle = await open(path, fsConstants.O_RDONLY);
  try { return await hashOpenFile(handle); } finally { await handle.close(); }
}

async function verifyManifestTree(root, manifest, mode) {
  if (!manifest || manifest.schema_version !== ARTIFACT_MANIFEST_SCHEMA_VERSION || !Array.isArray(manifest.entries)) {
    return { complete: false, reason: STAGING_INSPECTION_REASONS.MANIFEST_INVALID };
  }
  for (const entry of manifest.entries) {
    let stagedRelative;
    try { stagedRelative = normalizeRelativePath(entry?.staged_relative_path, 'Manifest staged_relative_path'); } catch {
      return { complete: false, reason: STAGING_INSPECTION_REASONS.PATH_ESCAPE };
    }
    const path = resolve(root, stagedRelative);
    if (!pathIsWithin(root, path)) return { complete: false, reason: STAGING_INSPECTION_REASONS.PATH_ESCAPE };
    let fileStat;
    try { fileStat = await stat(path); } catch {
      return { complete: false, reason: STAGING_INSPECTION_REASONS.FILE_MISSING, entry };
    }
    if (!fileStat.isFile()) return { complete: false, reason: STAGING_INSPECTION_REASONS.FILE_MISSING, entry };
    if (fileStat.size !== entry.size) return { complete: false, reason: STAGING_INSPECTION_REASONS.SIZE_MISMATCH, entry };
    if (mode === 'full') {
      const hashes = await hashFilePath(path);
      if (hashes.sha256 !== entry.sha256) return { complete: false, reason: STAGING_INSPECTION_REASONS.SHA256_MISMATCH, entry };
      if (hashes.sha512 !== entry.sha512) return { complete: false, reason: STAGING_INSPECTION_REASONS.SHA512_MISMATCH, entry };
    }
  }
  return { complete: true, reason: STAGING_INSPECTION_REASONS.COMPLETE };
}

async function inspectFinalRoot(buildRow, artifactRoot, mode) {
  let rootStat;
  try { rootStat = await stat(artifactRoot); } catch {
    return { complete: false, reason: STAGING_INSPECTION_REASONS.FINAL_DIR_MISSING, manifest: null };
  }
  if (!rootStat.isDirectory()) return { complete: false, reason: STAGING_INSPECTION_REASONS.FINAL_DIR_MISSING, manifest: null };
  const manifest = await readJson(join(artifactRoot, MANIFEST_NAME));
  if (!manifest) return { complete: false, reason: STAGING_INSPECTION_REASONS.MANIFEST_MISSING, manifest: null };
  let request = null;
  try { request = parseArtifactRequest(buildRow); } catch {}
  if (request && manifest.spec_hash !== request.spec_hash) {
    return { complete: false, reason: STAGING_INSPECTION_REASONS.SPEC_HASH_MISMATCH, manifest };
  }
  const tree = await verifyManifestTree(artifactRoot, manifest, mode);
  if (!tree.complete) return { ...tree, manifest };
  const marker = await readJson(join(artifactRoot, COMPLETE_NAME));
  if (!marker) {
    return { complete: false, filesValid: true, reason: STAGING_INSPECTION_REASONS.FINAL_MARKER_MISSING, manifest };
  }
  if (marker.schema_version !== STAGING_COMPLETE_SCHEMA_VERSION || marker.build_id !== buildRow.build_id) {
    return { complete: false, filesValid: true, reason: STAGING_INSPECTION_REASONS.FINAL_MARKER_INVALID, manifest };
  }
  const manifestHash = hashText(canonicalJson(manifest));
  if (marker.manifest_sha256 !== manifestHash || marker.status !== 'complete' || marker.durability?.atomic_rename !== true) {
    return { complete: false, filesValid: true, reason: STAGING_INSPECTION_REASONS.FINAL_MARKER_INCOMPLETE, manifest };
  }
  if (buildRow.staging_attempt_id) {
    const expectedOwner = ownerFromLease(buildRow);
    const markerOwner = marker.owner || {};
    if (markerOwner.attempt_id !== expectedOwner.attempt_id
      || markerOwner.host_identity !== expectedOwner.host_identity
      || markerOwner.process_pid !== expectedOwner.process_pid
      || markerOwner.process_started_at !== expectedOwner.process_started_at) {
      return { complete: false, filesValid: true, reason: STAGING_INSPECTION_REASONS.OWNER_MISMATCH, manifest };
    }
  }
  return { complete: true, reason: STAGING_INSPECTION_REASONS.COMPLETE, manifest, marker };
}

export async function inspectStagingDurability(buildRow, { mode = 'full', releaseBuildsRoot = RELEASE_BUILDS_ROOT } = {}) {
  const checkedAt = nowIso();
  if (mode !== 'quick' && mode !== 'full') {
    return { complete: false, assurance: mode, reason: STAGING_INSPECTION_REASONS.INVALID_MODE, manifest: null, checkedAt };
  }
  const validated = validateFinalArtifactRoot(buildRow, releaseBuildsRoot);
  if (!validated.ok) return { complete: false, assurance: mode, reason: validated.reason, manifest: null, checkedAt };
  const result = await inspectFinalRoot(buildRow, validated.artifactRoot, mode);
  return { ...result, assurance: mode, checkedAt };
}

/**
 * Remove only release directories that the staging state machine recorded as
 * complete. Unknown directories, temporary attempts, and failed rows are
 * intentionally outside this retention boundary.
 */
export async function pruneSuccessfulStagedReleaseBuilds({
  db,
  releaseBuildsRoot = RELEASE_BUILDS_ROOT,
  keep = 2,
  log = () => {},
} = {}) {
  if (!db) throw new Error('A database is required to prune staged release builds.');
  const root = resolve(releaseBuildsRoot);
  const retain = Math.max(1, Number.isFinite(Number(keep)) ? Math.floor(Number(keep)) : 2);
  const rows = db.prepare(`
    SELECT build_id, phase, artifact_root, staged_at
      FROM self_builds
     WHERE phase = 'verified'
       AND artifact_root IS NOT NULL
       AND staged_at IS NOT NULL
  `).all();
  const candidates = [];
  for (const row of rows) {
    const validated = validateFinalArtifactRoot(row, root);
    if (!validated.ok) continue;
    const marker = await readJson(join(validated.artifactRoot, COMPLETE_NAME));
    if (marker?.status !== 'complete' || marker.build_id !== row.build_id) continue;
    const stagedAtMs = Date.parse(String(row.staged_at || marker.staged_at || ''));
    if (!Number.isFinite(stagedAtMs)) continue;
    let rootStat;
    try { rootStat = await stat(validated.artifactRoot); } catch { continue; }
    if (!rootStat.isDirectory()) continue;
    candidates.push({ buildId: row.build_id, path: validated.artifactRoot, stagedAtMs });
  }
  candidates.sort((left, right) => right.stagedAtMs - left.stagedAtMs || right.buildId.localeCompare(left.buildId));

  const deleted = [];
  for (const candidate of candidates.slice(retain)) {
    const current = db.prepare('SELECT phase, artifact_root, staged_at FROM self_builds WHERE build_id = ?').get(candidate.buildId);
    if (!current || current.phase !== 'verified') continue;
    if (resolve(String(current.artifact_root || '')) !== candidate.path) continue;
    try {
      await rm(candidate.path, { recursive: true, force: true });
      deleted.push(candidate);
    } catch (error) {
      log(`[artifact-retention] failed to remove staged release ${candidate.buildId}: ${error?.message || error}`);
    }
  }
  return {
    scanned: rows.length,
    eligible: candidates.length,
    retained: Math.min(candidates.length, retain),
    deleted: deleted.length,
    deletedBuildIds: deleted.map((candidate) => candidate.buildId),
  };
}

function finalMarker({ buildRow, owner, manifestHash, durability, recovered = false }) {
  return {
    schema_version: STAGING_COMPLETE_SCHEMA_VERSION,
    build_id: buildRow.build_id,
    attempt_id: owner.attempt_id,
    owner,
    manifest_sha256: manifestHash,
    status: 'complete',
    recovered,
    durability,
  };
}

async function writeRecoveredCompletionMarker({ buildRow, artifactRoot, manifest, owner }) {
  const durability = {
    files_fsynced: null,
    manifest_fsynced: null,
    temp_ready_fsynced: null,
    staging_dir_fsynced: 'unknown',
    atomic_rename: true,
    parent_dir_fsynced: 'unknown',
    limitations: [
      'Recovered after final-directory promotion; original fsync outcomes were not observed.',
      'Original parent-directory fsync outcome is unknown.',
      'A completion marker cannot truthfully attest to its own subsequent fsync; marker write/fsync failure is instead surfaced as an operation failure.',
    ],
  };
  const marker = finalMarker({ buildRow, owner, manifestHash: hashText(canonicalJson(manifest)), durability, recovered: true });
  await writeSyncedJson(join(artifactRoot, COMPLETE_NAME), marker);
  await fsyncDirectory(artifactRoot);
  return marker;
}

export function finalizeStagingDatabase({ db, buildRow, artifactRoot, manifest, stagedAt = nowIso() } = {}) {
  if (!db) throw new Error('A database is required to finalize artifact staging.');
  const manifestJson = canonicalJson(manifest);
  const perform = () => {
    const result = db.prepare(`
      UPDATE self_builds
         SET artifact_root = @artifact_root,
             artifact_manifest_json = @artifact_manifest_json,
             staged_at = @staged_at,
             phase = 'verifying'
       WHERE build_id = @build_id
         AND phase = 'artifact_staging'
    `).run({
      build_id: buildRow.build_id,
      artifact_root: resolve(artifactRoot),
      artifact_manifest_json: manifestJson,
      staged_at: stagedAt,
    });
    if (result.changes === 1) return { changed: true, phase: 'verifying' };
    const current = db.prepare('SELECT phase, artifact_root, artifact_manifest_json FROM self_builds WHERE build_id = ?').get(buildRow.build_id);
    if (!current) throw new Error(`Self-build ${buildRow.build_id} disappeared during staging finalization.`);
    if (current.phase === 'verifying'
      && current.artifact_root
      && normalizeComparablePath(current.artifact_root) === normalizeComparablePath(artifactRoot)
      && current.artifact_manifest_json === manifestJson) {
      return { changed: false, idempotent: true, phase: current.phase };
    }
    return { changed: false, idempotent: false, phase: current.phase };
  };
  return typeof db.transaction === 'function' ? db.transaction(perform)() : perform();
}

async function promoteReadyTemp({ buildRow, tempRoot, finalRoot, owner, manifest, ready, releaseBuildsRoot, signal, injectFailureAt }) {
  throwIfAborted(signal);
  const readiness = {
    ...ready,
    attempt_id: owner.attempt_id,
    owner,
    resumed_from_attempt_id: ready.owner?.attempt_id === owner.attempt_id ? null : ready.owner?.attempt_id || null,
  };
  await writeSyncedJson(join(tempRoot, TEMP_READY_NAME), readiness, signal);
  const stagingDirSync = await fsyncDirectory(tempRoot);
  throwIfAborted(signal);
  await atomicRenameWithWindowsRetry(tempRoot, finalRoot);
  injectFailure(injectFailureAt, 'after_rename_before_parent_fsync');
  throwIfAborted(signal);
  let parentSync;
  if (injectFailureAt === 'parent_fsync_failed') parentSync = { outcome: 'failed', error: 'injected' };
  else parentSync = await fsyncDirectory(releaseBuildsRoot);
  injectFailure(injectFailureAt, 'after_rename_before_complete_marker');
  throwIfAborted(signal);
  const limitations = Array.isArray(readiness.limitations) ? [...readiness.limitations] : [];
  if (stagingDirSync.outcome !== 'success') limitations.push(`Temp staging directory fsync ${stagingDirSync.outcome}: ${stagingDirSync.error || 'unsupported'}.`);
  if (parentSync.outcome !== 'success') limitations.push(`Release-builds parent directory fsync ${parentSync.outcome}: ${parentSync.error || 'unsupported'}.`);
  const durability = {
    files_fsynced: true,
    manifest_fsynced: true,
    temp_ready_fsynced: true,
    staging_dir_fsynced: stagingDirSync.outcome,
    atomic_rename: true,
    parent_dir_fsynced: parentSync.outcome,
    limitations: [
      ...limitations,
      'A completion marker cannot truthfully attest to its own subsequent fsync; marker write/fsync failure is instead surfaced as an operation failure.',
    ],
  };
  const marker = finalMarker({ buildRow, owner, manifestHash: readiness.manifest_sha256, durability });
  await writeSyncedJson(join(finalRoot, COMPLETE_NAME), marker, signal);
  await fsyncDirectory(finalRoot);
  return marker;
}

async function inspectTempDirectory({ path, name, buildRow, mode = 'full' }) {
  const manifest = await readJson(join(path, MANIFEST_NAME));
  const ready = await readJson(join(path, TEMP_READY_NAME));
  if (!manifest || !ready || ready.schema_version !== TEMP_READY_SCHEMA_VERSION || ready.build_id !== buildRow.build_id) {
    return { name, path, classification: 'incomplete_or_malformed', assurance: 'full', manifest, ready };
  }
  if (!ready.owner?.attempt_id || ready.attempt_id !== ready.owner.attempt_id) {
    return { name, path, classification: 'incomplete_or_malformed', assurance: 'full', reason: STAGING_INSPECTION_REASONS.OWNER_MISMATCH, manifest, ready };
  }
  let request;
  try { request = parseArtifactRequest(buildRow); } catch {
    return { name, path, classification: 'incomplete_or_malformed', assurance: 'full', reason: STAGING_INSPECTION_REASONS.SPEC_HASH_MISMATCH, manifest, ready };
  }
  if (manifest.spec_hash !== request.spec_hash) {
    return { name, path, classification: 'incomplete_or_malformed', assurance: 'full', reason: STAGING_INSPECTION_REASONS.SPEC_HASH_MISMATCH, manifest, ready };
  }
  if (ready.manifest_sha256 !== hashText(canonicalJson(manifest))) {
    return { name, path, classification: 'incomplete_or_malformed', assurance: 'full', reason: 'TEMP_READY_MANIFEST_HASH_MISMATCH', manifest, ready };
  }
  const tree = await verifyManifestTree(path, manifest, mode);
  if (!tree.complete) return { name, path, classification: 'incomplete_or_malformed', assurance: mode, reason: tree.reason, manifest, ready };
  const currentAttempt = ready.owner?.attempt_id === buildRow.staging_attempt_id;
  return {
    name,
    path,
    classification: currentAttempt ? 'current_attempt' : 'valid_completed_predecessor',
    assurance: mode,
    manifest,
    ready,
  };
}

async function quarantineTemp(candidate, buildRow, classification, reason) {
  const marker = {
    schema_version: 1,
    status: 'quarantined',
    build_id: buildRow.build_id,
    classified_at: nowIso(),
    classification,
    reason,
    automatic_deletion_permitted: false,
  };
  try { await writeSyncedJson(join(candidate.path, QUARANTINE_NAME), marker); } catch {}
  return marker;
}

async function listBuildTemps(buildRow, releaseBuildsRoot) {
  const prefix = `${TEMP_PREFIX}${buildRow.build_id}-`;
  let entries = [];
  try { entries = await readdir(releaseBuildsRoot, { withFileTypes: true }); } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  return entries.filter(entry => entry.isDirectory() && entry.name.startsWith(prefix))
    .map(entry => ({ name: entry.name, path: join(releaseBuildsRoot, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function recoverStagingBuild({
  db,
  buildRow,
  releaseBuildsRoot = RELEASE_BUILDS_ROOT,
  leaseOwnerIsGone = stagingLeaseOwnerIsGone,
  processStartedAt = null,
  signal = null,
} = {}) {
  if (!db || !buildRow) throw new Error('Database and build row are required for staging recovery.');
  const root = resolve(releaseBuildsRoot);
  const finalRoot = expectedFinalRoot(buildRow.build_id, root);
  await mkdir(root, { recursive: true });

  // Filesystem evidence is authoritative and is always inspected before lease liveness.
  const inspectionRow = { ...buildRow, artifact_root: finalRoot };
  const finalInspection = await inspectStagingDurability(inspectionRow, { mode: 'full', releaseBuildsRoot: root });
  if (finalInspection.complete) {
    const dbResult = finalizeStagingDatabase({ db, buildRow, artifactRoot: finalRoot, manifest: finalInspection.manifest });
    return { outcome: 'recovered_final', inspection: finalInspection, dbResult, classifications: [] };
  }
  if (finalInspection.filesValid && finalInspection.reason === STAGING_INSPECTION_REASONS.FINAL_MARKER_MISSING) {
    const owner = ownerFromLease(buildRow);
    await writeRecoveredCompletionMarker({ buildRow, artifactRoot: finalRoot, manifest: finalInspection.manifest, owner });
    const repaired = await inspectStagingDurability(inspectionRow, { mode: 'full', releaseBuildsRoot: root });
    if (!repaired.complete) throw new Error(`Recovered final staging tree did not pass full inspection: ${repaired.reason}.`);
    const dbResult = finalizeStagingDatabase({ db, buildRow, artifactRoot: finalRoot, manifest: repaired.manifest });
    return { outcome: 'recovered_missing_complete_marker', inspection: repaired, dbResult, classifications: [] };
  }

  const candidates = await listBuildTemps(buildRow, root);
  const classifications = [];
  for (const candidate of candidates) classifications.push(await inspectTempDirectory({ ...candidate, buildRow, mode: 'full' }));

  // Liveness is deliberately checked only after the final directory and every temp candidate.
  const ownerGone = leaseOwnerIsGone(buildRow);
  for (const candidate of classifications) {
    if (candidate.classification === 'valid_completed_predecessor' && !ownerGone) {
      candidate.classification = 'active_foreign_attempt';
    } else if (candidate.classification === 'incomplete_or_malformed') {
      const markerAttempt = candidate.ready?.owner?.attempt_id || null;
      const nameAttempt = candidate.name.slice(`${TEMP_PREFIX}${buildRow.build_id}-`.length);
      const ownedAttempt = markerAttempt || (nameAttempt === buildRow.staging_attempt_id ? nameAttempt : null);
      if (ownedAttempt === buildRow.staging_attempt_id && !ownerGone) {
        candidate.classification = 'current_attempt_incomplete_active';
      } else if (ownedAttempt === buildRow.staging_attempt_id && ownerGone) {
        candidate.classification = 'abandoned_incomplete_attempt';
      } else {
        candidate.classification = 'malformed_or_unowned';
      }
    }
  }

  const readyCandidate = classifications.find(item => item.classification === 'current_attempt' && ownerGone)
    || classifications.find(item => item.classification === 'valid_completed_predecessor');
  let activeRow = buildRow;
  let reclaim = null;
  if (readyCandidate && readyCandidate.classification === 'valid_completed_predecessor') {
    reclaim = reclaimStagingLease({
      db,
      buildRow,
      evidence: { filesystemInspected: true, allTempsClassified: true, ownerGone, finalReason: finalInspection.reason },
    });
    if (!reclaim.reclaimed) return { outcome: 'lease_changed_during_recovery', finalInspection, classifications, reclaim };
    const acquisition = acquireStagingLease({ db, buildId: buildRow.build_id, processStartedAt });
    if (!acquisition.acquired) return { outcome: 'lease_lost_during_recovery', finalInspection, classifications, reclaim, acquisition };
    activeRow = db.prepare('SELECT * FROM self_builds WHERE build_id = ?').get(buildRow.build_id);
  }
  if (readyCandidate && (readyCandidate.classification === 'current_attempt' || activeRow.staging_attempt_id)) {
    const owner = ownerFromLease(activeRow);
    const marker = await promoteReadyTemp({
      buildRow: activeRow,
      tempRoot: readyCandidate.path,
      finalRoot,
      owner,
      manifest: readyCandidate.manifest,
      ready: readyCandidate.ready,
      releaseBuildsRoot: root,
      signal,
    });
    const dbResult = finalizeStagingDatabase({ db, buildRow: activeRow, artifactRoot: finalRoot, manifest: readyCandidate.manifest });
    return { outcome: 'resumed_temp_ready', marker, dbResult, classifications, reclaim };
  }

  if (ownerGone && buildRow.staging_attempt_id) {
    for (const candidate of classifications.filter(item => ['abandoned_incomplete_attempt', 'malformed_or_unowned'].includes(item.classification))) {
      candidate.quarantine = await quarantineTemp(candidate, buildRow, candidate.classification, candidate.reason || 'No valid TEMP_READY marker.');
    }
    reclaim = reclaimStagingLease({
      db,
      buildRow,
      evidence: { filesystemInspected: true, allTempsClassified: true, ownerGone: true, finalReason: finalInspection.reason },
    });
  }
  return { outcome: 'not_complete', finalInspection, classifications, ownerGone, reclaim };
}

export async function stageSelfBuildArtifacts({
  db,
  buildRow,
  releaseBuildsRoot = RELEASE_BUILDS_ROOT,
  signal = null,
  processStartedAt = null,
  injectFailureAt = null,
} = {}) {
  if (!db || !buildRow) throw new Error('Database and build row are required for artifact staging.');
  if (buildRow.phase !== 'artifact_staging') throw new Error(`Self-build ${buildRow.build_id} is not in artifact_staging.`);
  const root = resolve(releaseBuildsRoot);
  await mkdir(root, { recursive: true });

  const withRetention = async (result) => {
    try {
      return {
        ...result,
        retention: await pruneSuccessfulStagedReleaseBuilds({ db, releaseBuildsRoot: root }),
      };
    } catch (error) {
      return { ...result, retention: { error: error?.message || String(error) } };
    }
  };
  const recovery = await recoverStagingBuild({ db, buildRow, releaseBuildsRoot: root, processStartedAt, signal });
  if (['recovered_final', 'recovered_missing_complete_marker', 'resumed_temp_ready'].includes(recovery.outcome)) return withRetention(recovery);

  let current = db.prepare('SELECT * FROM self_builds WHERE build_id = ?').get(buildRow.build_id);
  if (current.phase !== 'artifact_staging') return { outcome: 'already_advanced', phase: current.phase, recovery };
  if (current.staging_attempt_id) {
    return { outcome: 'lease_held', recovery };
  }
  throwIfAborted(signal);
  const acquisition = acquireStagingLease({ db, buildId: current.build_id, processStartedAt });
  if (!acquisition.acquired) return { outcome: 'lease_lost', acquisition, recovery };
  current = db.prepare('SELECT * FROM self_builds WHERE build_id = ?').get(current.build_id);
  const owner = ownerFromLease(current);
  const request = parseArtifactRequest(current); // Staging never reads targetConfig/artifact_spec_json.
  const tempRoot = join(root, `${TEMP_PREFIX}${current.build_id}-${owner.attempt_id}`);
  const finalRoot = expectedFinalRoot(current.build_id, root);
  await mkdir(tempRoot, { recursive: false });
  const limitations = new Set();
  const entries = [];
  try {
    const worktreeReal = await realpath(current.worktree_path);
    for (const spec of request.artifact_spec.artifacts) {
      throwIfAborted(signal);
      const sources = await expandSourcePattern(worktreeReal, spec.source_relative_path);
      if (sources.length === 0 && spec.required) throw new Error(`Required artifact was not produced: ${spec.source_relative_path}`);
      for (const sourceRelative of sources) {
        throwIfAborted(signal);
        const stagedRelative = normalizeRelativePath(stagedPathFor(spec, sourceRelative, sources.length), 'Staged artifact path');
        if (entries.some(entry => entry.staged_relative_path === stagedRelative)) {
          throw new Error(`Multiple artifacts resolve to ${stagedRelative}.`);
        }
        const copied = await copyArtifactFromStableHandle({
          worktreeReal,
          sourceRelative,
          stagingRoot: tempRoot,
          stagedRelative,
          signal,
          injectFailureAt,
          limitations,
        });
        entries.push({
          source_relative_path: sourceRelative,
          staged_relative_path: stagedRelative,
          role: spec.role,
          required: spec.required,
          size: copied.size,
          sha256: copied.sha256,
          sha512: copied.sha512,
        });
      }
    }
    entries.sort((left, right) => left.staged_relative_path.localeCompare(right.staged_relative_path));
    const manifest = { schema_version: ARTIFACT_MANIFEST_SCHEMA_VERSION, spec_hash: request.spec_hash, entries };
    const manifestText = canonicalJson(manifest);
    await writeSyncedJson(join(tempRoot, MANIFEST_NAME), manifest, signal);
    injectFailure(injectFailureAt, 'after_manifest_fsync_before_temp_ready');
    throwIfAborted(signal);
    const ready = {
      schema_version: TEMP_READY_SCHEMA_VERSION,
      build_id: current.build_id,
      attempt_id: owner.attempt_id,
      owner,
      manifest_sha256: hashText(manifestText),
      ready: true,
      limitations: [...limitations],
    };
    await writeSyncedJson(join(tempRoot, TEMP_READY_NAME), ready, signal);
    injectFailure(injectFailureAt, 'after_temp_ready_fsync_before_rename');
    throwIfAborted(signal);
    const marker = await promoteReadyTemp({
      buildRow: current,
      tempRoot,
      finalRoot,
      owner,
      manifest,
      ready,
      releaseBuildsRoot: root,
      signal,
      injectFailureAt,
    });
    injectFailure(injectFailureAt, 'before_db_cas');
    try {
      throwIfAborted(signal);
    } catch (error) {
      const dbResult = finalizeStagingDatabase({ db, buildRow: current, artifactRoot: finalRoot, manifest });
      return withRetention({ outcome: 'completed_after_abort', marker, manifest, dbResult, limitations: [...limitations] });
    }
    const dbResult = finalizeStagingDatabase({ db, buildRow: current, artifactRoot: finalRoot, manifest });
    return withRetention({ outcome: 'staged', marker, manifest, dbResult, limitations: [...limitations] });
  } catch (error) {
    if (error?.name === 'AbortError') {
      let finalExists = false;
      try { finalExists = (await stat(finalRoot)).isDirectory(); } catch {}
      if (finalExists) {
        const refreshed = db.prepare('SELECT * FROM self_builds WHERE build_id = ?').get(current.build_id);
        const recovered = await recoverStagingBuild({ db, buildRow: refreshed, releaseBuildsRoot: root, leaseOwnerIsGone: () => false });
        if (['recovered_final', 'recovered_missing_complete_marker'].includes(recovered.outcome)) {
          return { outcome: 'completed_after_abort', recovery: recovered };
        }
      }
    }
    throw error;
  }
}

export async function reconcileArtifactStagingOnStartup({ db, releaseBuildsRoot = RELEASE_BUILDS_ROOT, log = null } = {}) {
  if (!db) throw new Error('A database is required for startup staging reconciliation.');
  const rows = db.prepare("SELECT * FROM self_builds WHERE phase = 'artifact_staging' ORDER BY created_at, build_id").all();
  const results = [];
  for (const row of rows) {
    try {
      const result = await recoverStagingBuild({ db, buildRow: row, releaseBuildsRoot });
      results.push({ buildId: row.build_id, ...result });
      if (typeof log === 'function') log(`[queue] Artifact staging recovery: ${row.build_id} ${result.outcome}`);
    } catch (error) {
      results.push({ buildId: row.build_id, outcome: 'recovery_error', error: error?.message || String(error) });
      if (typeof log === 'function') log(`[queue] Artifact staging recovery failed: ${row.build_id} ${error?.message || error}`);
    }
  }
  return results;
}
