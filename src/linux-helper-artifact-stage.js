// ============================================================
// Orbit — stage the Linux helper for this Orbit version
// ============================================================
// Two sources, in order:
//
//   1. release — the helper published beside this Orbit version's Windows
//      build. Its manifest is checked against THIS version and its archive
//      against the published checksum before a single byte enters the distro.
//   2. dev build — only for a build running from a checkout, only when
//      explicitly allowed, and always labelled `dev-build` in the result so
//      nothing downstream can mistake it for a released helper.
//
// A refusal is always typed and always names what was wrong. There is no
// "close enough" path: a mismatched or unverified artifact is not staged.

import { execFile } from './managed-child-process.js';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { basename, join } from 'node:path';

import {
  helperAssetUrls,
  helperAssetNames,
  normalizeHelperVersion,
  sha256Hex,
  verifyHelperReleaseAsset,
} from './linux-helper-release-asset.js';
import { windowsPathToWslPath } from './wsl-helper-connect.js';

/** Where the archive lands inside the distro. Native Linux storage, 0600. */
export const HELPER_STAGE_DIR = '/var/tmp/orbit-helper-artifact';
export const MANIFEST_MAX_ATTEMPTS = 3;
export const MANIFEST_TIMEOUT_MS = 30_000;
export const MANIFEST_RETRY_BACKOFF_MS = Object.freeze([2_000, 5_000]);
export const ARCHIVE_MAX_ATTEMPTS = 5;
export const ARCHIVE_TIMEOUT_MS = 10 * 60 * 1_000;
export const ARCHIVE_RETRY_BACKOFF_MS = Object.freeze([2_000, 5_000, 10_000, 20_000]);

function defaultRun(args, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolvePromise) => {
    execFile('wsl.exe', args, {
      encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      resolvePromise({
        status: error ? Number(error.code) || 1 : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

function refuse(code, error, extra = {}) {
  return Object.freeze({ ok: false, code, error, ...extra });
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}

function validateArchiveName(archiveName) {
  const name = String(archiveName || '');
  if (!name || name.includes('\0') || basename(name) !== name) {
    return refuse('helper_asset_name_mismatch', 'Orbit will not stage a helper archive with an unsafe file name.');
  }
  return null;
}

function responseStatus(response) {
  return Number(response?.status || 0);
}

function httpError(response) {
  const status = responseStatus(response);
  const error = new Error(`HTTP ${status || 'unknown'} ${String(response?.statusText || '').trim()}`.trim());
  error.code = status ? `HTTP_${status}` : 'HTTP_ERROR';
  return error;
}

function timeoutError(url, timeoutMs) {
  const cause = Object.assign(
    new Error(`Request timed out after ${timeoutMs}ms.`),
    { code: 'ETIMEDOUT' },
  );
  return Object.assign(
    new Error(`Request timed out for ${url}.`),
    { code: 'ETIMEDOUT', cause },
  );
}

async function withTimeout(operation, { timeoutMs, url }) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = timeoutError(url, timeoutMs);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function causeDetails(error) {
  const cause = error?.cause && typeof error.cause === 'object' ? error.cause : error;
  return {
    code: String(cause?.code || error?.code || 'unknown'),
    message: String(cause?.message || error?.message || cause || 'Unknown download failure'),
  };
}

function downloadFailure(url, error, { bytesReceived = 0, attempts = 1, noun = 'Ubuntu helper' } = {}) {
  const cause = causeDetails(error);
  return refuse(
    'helper_asset_unreachable',
    `Orbit could not download the ${noun} from ${url}: cause ${cause.code}: ${cause.message}; ${bytesReceived} bytes arrived after ${attempts} attempt${attempts === 1 ? '' : 's'}.`,
    { url, bytesReceived, attempts, causeCode: cause.code, causeMessage: cause.message },
  );
}

function nodeReadable(body) {
  if (body && typeof body.getReader === 'function') return Readable.fromWeb(body);
  if (body && typeof body[Symbol.asyncIterator] === 'function') return body;
  throw Object.assign(new Error('The download response did not contain a readable body.'), { code: 'ERR_DOWNLOAD_BODY' });
}

async function streamToFile(body, filePath, {
  append = false,
  hash,
  receivedBytes = 0,
  totalBytes,
  attempt,
  onProgress,
} = {}) {
  let received = receivedBytes;
  const progress = new Transform({
    transform(chunk, _encoding, callback) {
      try {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        hash.update(buffer);
        received += buffer.length;
        onProgress?.({ receivedBytes: received, totalBytes, attempt, phase: 'download' });
        callback(null, buffer);
      } catch (error) {
        callback(error);
      }
    },
  });
  await pipeline(
    nodeReadable(body),
    progress,
    createWriteStream(filePath, { flags: append ? 'a' : 'w', mode: 0o600 }),
  );
  return received;
}

async function hashFile(filePath, { onProgress, totalBytes = null, phase = 'verify' } = {}) {
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    for await (const chunk of createReadStream(filePath)) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buffer);
      bytes += buffer.length;
      onProgress?.({ receivedBytes: bytes, totalBytes, phase });
    }
  } catch (error) {
    throw Object.assign(new Error(`Could not read ${filePath}: ${error?.message || error}`), {
      code: error?.code || 'ERR_FILE_READ',
      cause: error,
    });
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function updateHashFromFile(filePath, hash) {
  let bytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    hash.update(buffer);
    bytes += buffer.length;
  }
  return bytes;
}

async function readManifestFile(manifestPath, expectedName) {
  if (basename(String(manifestPath || '')) !== expectedName) {
    return refuse(
      'helper_asset_name_mismatch',
      `The manifest is named ${basename(String(manifestPath || '')) || 'nothing'} instead of ${expectedName}.`,
    );
  }
  try {
    return Object.freeze({ ok: true, manifest: JSON.parse(readFileSync(manifestPath, 'utf8')) });
  } catch (error) {
    return refuse('helper_asset_manifest_invalid', `The downloaded helper manifest could not be read: ${error?.message || error}`);
  }
}

async function fetchManifest(version, {
  fetchImpl,
  origin,
  releaseTag,
  sleepImpl = sleep,
} = {}) {
  const urls = helperAssetUrls(version, { ...(origin ? { origin } : {}), releaseTag: releaseTag || null });
  let lastError = null;
  for (let attempt = 1; attempt <= MANIFEST_MAX_ATTEMPTS; attempt += 1) {
    try {
      const manifest = await withTimeout(async (signal) => {
        const response = await fetchImpl(urls.manifestUrl, { cache: 'no-store', signal });
        if (responseStatus(response) === 404) return { missing: true };
        if (!response?.ok) throw httpError(response);
        return { manifest: await response.json() };
      }, { timeoutMs: MANIFEST_TIMEOUT_MS, url: urls.manifestUrl });
      if (manifest.missing) {
        return refuse('helper_asset_manifest_missing', `Orbit ${version} has no published Ubuntu helper yet.`, { url: urls.manifestUrl });
      }
      return Object.freeze({ ok: true, manifest: manifest.manifest, urls });
    } catch (error) {
      lastError = error;
      if (attempt < MANIFEST_MAX_ATTEMPTS) {
        await sleepImpl(MANIFEST_RETRY_BACKOFF_MS[attempt - 1] || 0);
      }
    }
  }
  return downloadFailure(urls.manifestUrl, lastError, { attempts: MANIFEST_MAX_ATTEMPTS, noun: 'Ubuntu helper details' });
}

async function downloadArchive(url, archivePath, expectedBytes, {
  fetchImpl,
  sleepImpl = sleep,
  onProgress,
  missingError = 'The Ubuntu helper file is not on the release.',
} = {}) {
  let lastError = null;
  let bytesReceived = 0;
  for (let attempt = 1; attempt <= ARCHIVE_MAX_ATTEMPTS; attempt += 1) {
    try {
      const existing = statSync(archivePath, { throwIfNoEntry: false });
      const offset = existing?.isFile() ? existing.size : 0;
      let attemptHash = createHash('sha256');
      if (offset > 0) await updateHashFromFile(archivePath, attemptHash);
      bytesReceived = offset;
      onProgress?.({ receivedBytes: bytesReceived, totalBytes: expectedBytes, attempt, phase: 'download' });
      const responseResult = await withTimeout(async (signal) => {
        const headers = offset > 0 ? { Range: `bytes=${offset}-` } : undefined;
        const response = await fetchImpl(url, { cache: 'no-store', ...(headers ? { headers } : {}), signal });
        if (responseStatus(response) === 404) {
          return refuse(
            'helper_asset_archive_missing',
            `${missingError} URL ${url}; cause HTTP_404: Not Found; ${offset} bytes arrived after ${attempt} attempt${attempt === 1 ? '' : 's'}.`,
            { url, bytesReceived: offset, attempts: attempt, causeCode: 'HTTP_404', causeMessage: 'Not Found' },
          );
        }
        if (!response?.ok) throw httpError(response);
        const append = offset > 0 && responseStatus(response) === 206;
        if (append) {
          const range = String(response?.headers?.get?.('content-range') || '');
          const start = range.match(/^bytes\s+(\d+)-/i)?.[1];
          if (start != null && Number(start) !== offset) {
            throw Object.assign(new Error(`The server resumed at byte ${start}, not byte ${offset}.`), { code: 'ERR_RANGE_OFFSET' });
          }
        }
        if (!append) {
          bytesReceived = 0;
          attemptHash = createHash('sha256');
        }
        bytesReceived = await streamToFile(response.body, archivePath, {
          append,
          hash: attemptHash,
          receivedBytes: append ? offset : 0,
          totalBytes: expectedBytes,
          attempt,
          onProgress,
        });
        return null;
      }, { timeoutMs: ARCHIVE_TIMEOUT_MS, url });
      if (responseResult?.ok === false) return responseResult;
      const actual = statSync(archivePath).size;
      bytesReceived = actual;
      if (actual !== Number(expectedBytes)) {
        throw Object.assign(new Error(`The download ended at ${actual} bytes; the release says ${expectedBytes}.`), {
          code: 'ERR_INCOMPLETE_DOWNLOAD',
        });
      }
      return Object.freeze({ ok: true, archivePath, archiveBytes: actual, archiveSha256: attemptHash.digest('hex') });
    } catch (error) {
      if (error?.code === 'helper_asset_archive_missing') return error;
      lastError = error;
      bytesReceived = statSync(archivePath, { throwIfNoEntry: false })?.size || 0;
      if (attempt < ARCHIVE_MAX_ATTEMPTS) {
        await sleepImpl(ARCHIVE_RETRY_BACKOFF_MS[attempt - 1] || 0);
      }
    }
  }
  return downloadFailure(url, lastError, { bytesReceived, attempts: ARCHIVE_MAX_ATTEMPTS });
}

async function prepareLocalArtifact(version, {
  archivePath,
  manifestPath = null,
  fetchImpl,
  origin,
  releaseTag,
  onProgress,
  sleepImpl,
} = {}) {
  const resolved = normalizeHelperVersion(version);
  const names = helperAssetNames(resolved);
  const manifestResult = manifestPath
    ? await readManifestFile(manifestPath, names.manifest)
    : await fetchManifest(resolved, { fetchImpl, origin, releaseTag, sleepImpl });
  if (!manifestResult.ok) return manifestResult;
  const early = verifyHelperReleaseAsset(manifestResult.manifest, { expectedVersion: resolved });
  if (!early.ok) return early;
  const localName = basename(String(archivePath || ''));
  if (localName !== early.archiveName) {
    return refuse('helper_asset_name_mismatch', `The download is named ${localName || 'nothing'} instead of ${early.archiveName}.`);
  }
  let digest;
  try {
    digest = await hashFile(archivePath, { onProgress, totalBytes: early.archiveBytes });
  } catch (error) {
    return refuse('helper_asset_file_unreadable', error?.message || String(error));
  }
  const verdict = verifyHelperReleaseAsset(manifestResult.manifest, {
    expectedVersion: resolved,
    archiveBytes: digest.bytes,
    archiveSha256: digest.sha256,
  });
  if (!verdict.ok) return verdict;
  return Object.freeze({
    ok: true,
    source: 'file',
    version: resolved,
    archivePath: String(archivePath),
    manifest: manifestResult.manifest,
    ...verdict,
  });
}

/**
 * Download and verify the published helper for `version` into a Windows temp
 * file. The archive never enters a Buffer; callers must invoke `cleanup`.
 */
export async function fetchHelperReleaseArtifact(version, {
  fetchImpl = globalThis.fetch,
  origin,
  releaseTag,
  onProgress,
  sleepImpl = sleep,
} = {}) {
  let resolved;
  try {
    resolved = normalizeHelperVersion(version);
  } catch (error) {
    return refuse('helper_asset_version_invalid', error.message);
  }
  if (typeof fetchImpl !== 'function') {
    return refuse('helper_asset_unreachable', 'Orbit cannot reach the download service on this computer.');
  }
  const manifestResult = await fetchManifest(resolved, { fetchImpl, origin, releaseTag, sleepImpl });
  if (!manifestResult.ok) return manifestResult;
  const { manifest, urls } = manifestResult;
  const early = verifyHelperReleaseAsset(manifest, { expectedVersion: resolved });
  if (!early.ok) return early;
  const directory = mkdtempSync(join(tmpdir(), 'orbit-helper-download-'));
  const archivePath = join(directory, early.archiveName);
  const cleanup = () => { try { rmSync(directory, { recursive: true, force: true }); } catch { /* already gone */ } };
  const archive = await downloadArchive(urls.archiveUrl, archivePath, early.archiveBytes, {
    fetchImpl,
    sleepImpl,
    onProgress,
    missingError: `The Ubuntu helper file named ${early.archiveName} is not on the release.`,
  });
  if (!archive.ok) {
    cleanup();
    return archive;
  }
  const verdict = verifyHelperReleaseAsset(manifest, {
    expectedVersion: resolved,
    archiveBytes: archive.archiveBytes,
    archiveSha256: archive.archiveSha256,
  });
  if (!verdict.ok) {
    cleanup();
    return verdict;
  }
  return Object.freeze({
    ok: true,
    source: 'release',
    version: resolved,
    archivePath,
    manifest,
    cleanup,
    ...verdict,
  });
}

/**
 * Move a verified archive file into the distro on native Linux storage.
 */
export async function stageArtifactFileInDistro(distro, archivePath, archiveName, {
  run = defaultRun,
  stageDir = HELPER_STAGE_DIR,
  archiveSha256,
} = {}) {
  const target = String(distro || '').trim();
  if (!target) return refuse('distro_required', 'Choose an Ubuntu installation first.');
  const invalidName = validateArchiveName(archiveName);
  if (invalidName) return invalidName;
  if (!archiveSha256) {
    return refuse('helper_asset_checksum_mismatch', 'Orbit cannot stage a helper without its published checksum.');
  }
  const source = windowsPathToWslPath(archivePath);
  const destination = `${stageDir}/${archiveName}`;
  const copy = await run(['-d', target, '--', 'bash', '-lc',
    `set -e; mkdir -p ${shellQuote(stageDir)}; chmod 0700 ${shellQuote(stageDir)}; cp -- ${shellQuote(source)} ${shellQuote(destination)}; chmod 0600 ${shellQuote(destination)}; echo ${shellQuote(destination)}`,
  ]);
  if (copy.status !== 0) {
    return refuse('helper_asset_stage_failed',
      `Orbit could not copy the Ubuntu helper into ${target}. The command that failed was: cp ${source} ${destination}`);
  }
  // Prove the copy, in Ubuntu, before anything is asked to install it.
  const digest = await run(['-d', target, '--', 'sha256sum', destination]);
  const staged = String(digest.stdout || '').trim().split(/\s+/)[0];
  if (digest.status !== 0 || staged !== String(archiveSha256).toLowerCase()) {
    await run(['-d', target, '--', 'rm', '-f', '--', destination]);
    return refuse('helper_asset_checksum_mismatch', 'The Ubuntu helper changed while it was being copied, so Orbit removed it.');
  }
  return Object.freeze({ ok: true, distro: target, archivePath: destination, sha256: staged });
}

/**
 * Backward-compatible Buffer entry point for callers that already have bytes.
 * Release downloads use stageArtifactFileInDistro so the archive is never
 * buffered in memory.
 */
export async function stageArtifactInDistro(distro, bytes, archiveName, options = {}) {
  const invalidName = validateArchiveName(archiveName);
  if (invalidName) return invalidName;
  const directory = mkdtempSync(join(tmpdir(), 'orbit-helper-artifact-'));
  const archivePath = join(directory, archiveName);
  try {
    writeFileSync(archivePath, bytes, { mode: 0o600 });
    return await stageArtifactFileInDistro(distro, archivePath, archiveName, {
      ...options,
      archiveSha256: sha256Hex(bytes),
    });
  } finally {
    try { rmSync(directory, { recursive: true, force: true }); } catch { /* already gone */ }
  }
}

/**
 * Development-only fallback: build the helper from this checkout inside the
 * distro. Never silent — the caller must pass `allowDevBuild` and the result
 * says `dev-build`.
 */
export async function buildHelperArtifactInDistro(distro, {
  run = defaultRun,
  checkoutPath,
  version,
  timeoutMs = 45 * 60 * 1000,
} = {}) {
  const target = String(distro || '').trim();
  if (!target) return refuse('distro_required', 'Choose an Ubuntu installation first.');
  const resolved = normalizeHelperVersion(version);
  const source = String(checkoutPath || '').trim();
  if (!source) return refuse('helper_dev_build_source_missing', 'Orbit has no checkout to build the Ubuntu helper from.');
  const script = `set -euo pipefail; cd '${source}'; `
    + `ORBIT_WSL_ALLOW_ANY_UBUNTU=1 ORBIT_WSL_ARTIFACT_APPLICATION_VERSION=${resolved} `
    + `node scripts/wsl-node/package-release-asset.mjs --in-distro --version ${resolved}`;
  const result = await run(['-d', target, '--', 'bash', '-lc', script], { timeoutMs });
  if (result.status !== 0) {
    return refuse('helper_dev_build_failed',
      `Building the Ubuntu helper from this checkout did not finish. The command that failed was: node scripts/wsl-node/package-release-asset.mjs --in-distro`,
      { output: String(result.stderr || result.stdout || '').split('\n').slice(-5).join('\n') });
  }
  let summary;
  try {
    summary = JSON.parse(String(result.stdout).trim().split('\n').filter(Boolean).pop());
  } catch {
    return refuse('helper_dev_build_failed', 'The Ubuntu helper build finished but did not report where it put the file.');
  }
  return Object.freeze({
    ok: true,
    source: 'dev-build',
    version: resolved,
    archivePath: String(summary.archive),
    sha256: String(summary.archiveSha256 || ''),
    distro: target,
  });
}

/**
 * The whole staging decision in one call: released helper first, development
 * build only when explicitly allowed, refusal otherwise — always by name.
 */
export async function resolveHelperArtifact({
  distro,
  version,
  fetchImpl,
  run = defaultRun,
  origin,
  releaseTag,
  allowDevBuild = false,
  checkoutPath = null,
  archivePath = null,
  manifestPath = null,
  onProgress,
  sleepImpl = sleep,
} = {}) {
  const released = archivePath
    ? await prepareLocalArtifact(version, {
      archivePath,
      manifestPath,
      fetchImpl,
      origin,
      releaseTag,
      onProgress,
      sleepImpl,
    })
    : await fetchHelperReleaseArtifact(version, { fetchImpl, origin, releaseTag, onProgress, sleepImpl });
  if (released.ok) {
    try {
      const staged = await stageArtifactFileInDistro(distro, released.archivePath, released.archiveName, {
        run,
        archiveSha256: released.archiveSha256,
      });
      if (!staged.ok) return staged;
      return Object.freeze({ ...staged, source: released.source, version: released.version });
    } finally {
      released.cleanup?.();
    }
  }
  if (!allowDevBuild || archivePath) return released;
  const built = await buildHelperArtifactInDistro(distro, { run, checkoutPath, version });
  if (!built.ok) {
    return refuse(built.code, `${released.error} Building it from this checkout also failed: ${built.error}`);
  }
  return built;
}
