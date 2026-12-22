// ============================================================
// Orbit — Linux helper release asset
// ============================================================
// One naming and matching contract for the Linux helper artifact published
// alongside the Windows release. It does NOT define a second package contract:
// the artifact inside the tarball is exactly what `scripts/wsl-node/
// build-artifact.mjs` produces and what `verify-package.py` verifies. This
// module only answers three questions:
//
//   1. What are this Orbit version's asset names on the release?
//   2. Does a downloaded pair actually belong to this Orbit version?
//   3. If not, what exactly is wrong — by name, so the guide can say it.
//
// Every refusal is a typed code with an operator-readable sentence. Nothing
// here reads or writes the filesystem, so both the desktop fetch path and the
// release packaging step can share it.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  ARCHITECTURE,
  ARTIFACT_FORMAT,
  ARTIFACT_FORMAT_VERSION,
  ELECTRON_ABI,
  ELECTRON_VERSION,
} from '../scripts/wsl-node/package-contract.mjs';

export const RELEASE_ASSET_PREFIX = 'orbit-linux-helper';
export const RELEASE_ASSET_PLATFORM = 'linux-x64';

/** Semver as the release tag and package.json carry it — no leading `v`. */
export function normalizeHelperVersion(value) {
  const text = String(value ?? '').trim().replace(/^v/i, '');
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(text)) {
    throw Object.assign(new Error(`Not a usable Orbit version: ${String(value ?? '')}`), {
      code: 'helper_asset_version_invalid',
    });
  }
  return text;
}

/** The two asset names for one Orbit version. Stable, version-locked, flat. */
export function helperAssetNames(version) {
  const resolved = normalizeHelperVersion(version);
  return Object.freeze({
    version: resolved,
    archive: `${RELEASE_ASSET_PREFIX}-${resolved}-${RELEASE_ASSET_PLATFORM}.tar.gz`,
    manifest: `${RELEASE_ASSET_PREFIX}-${resolved}-${RELEASE_ASSET_PLATFORM}.manifest.json`,
  });
}

/** Parse an asset name back to its version, or null when it is not ours. */
export function parseHelperAssetName(name) {
  const match = String(name || '').trim().match(
    new RegExp(`^${RELEASE_ASSET_PREFIX}-(.+)-${RELEASE_ASSET_PLATFORM}\\.(tar\\.gz|manifest\\.json)$`),
  );
  if (!match) return null;
  try {
    return Object.freeze({
      version: normalizeHelperVersion(match[1]),
      kind: match[2] === 'tar.gz' ? 'archive' : 'manifest',
    });
  } catch {
    return null;
  }
}

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * The release manifest that sits beside the tarball. It restates the package
 * contract fields the helper already enforces so the DESKTOP can refuse a
 * wrong artifact before it ever reaches the distro, plus the archive digest,
 * which is the only fact the inner manifest cannot carry about itself.
 */
export function buildHelperReleaseManifest({
  version,
  archiveBytes,
  archiveSha256,
  packageManifest,
  releaseTag = null,
  sourceCommit = null,
  builtOn = null,
  builtAt = Date.now(),
} = {}) {
  const resolved = normalizeHelperVersion(version);
  const size = Number(archiveBytes);
  if (!Number.isInteger(size) || size <= 0) {
    throw Object.assign(new Error('The helper archive size is missing.'), { code: 'helper_asset_manifest_invalid' });
  }
  const digest = String(archiveSha256 || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw Object.assign(new Error('The helper archive checksum is missing or malformed.'), { code: 'helper_asset_manifest_invalid' });
  }
  if (packageManifest?.applicationVersion !== resolved) {
    throw Object.assign(
      new Error(`The packaged helper says ${packageManifest?.applicationVersion || 'nothing'} but the release says ${resolved}.`),
      { code: 'helper_asset_version_mismatch' },
    );
  }
  const names = helperAssetNames(resolved);
  return Object.freeze({
    format: `${ARTIFACT_FORMAT}-release`,
    formatVersion: ARTIFACT_FORMAT_VERSION,
    applicationVersion: resolved,
    releaseTag: releaseTag ? String(releaseTag) : `v${resolved}`,
    archiveName: names.archive,
    archiveBytes: size,
    archiveSha256: digest,
    architecture: ARCHITECTURE,
    electronVersion: ELECTRON_VERSION,
    electronAbi: ELECTRON_ABI,
    protocolRange: packageManifest.protocolRange,
    supportedDistros: packageManifest.supportedDistros,
    requiredRuntimePackages: packageManifest.requiredRuntimePackages,
    runtimePackagesByDistro: packageManifest.runtimePackagesByDistro,
    packageFileCount: Array.isArray(packageManifest.files) ? packageManifest.files.length : 0,
    sourceCommit: sourceCommit ? String(sourceCommit) : null,
    builtOn: builtOn ? String(builtOn) : null,
    builtAt: Number(builtAt) || Date.now(),
  });
}

function refuse(code, message) {
  return Object.freeze({ ok: false, code, error: message });
}

/**
 * The desktop's gate. Refuses, by name, a release manifest that is not the
 * helper for THIS Orbit version, or an archive whose bytes do not match it.
 * `archiveSha256` is optional so the manifest can be judged before the (large)
 * archive is downloaded; passing it completes the check.
 */
export function verifyHelperReleaseAsset(manifest, {
  expectedVersion,
  archiveSha256 = null,
  archiveBytes = null,
  electronVersion = ELECTRON_VERSION,
  electronAbi = ELECTRON_ABI,
  architecture = ARCHITECTURE,
} = {}) {
  let wanted;
  try {
    wanted = normalizeHelperVersion(expectedVersion);
  } catch (error) {
    return refuse('helper_asset_version_invalid', error.message);
  }
  if (!manifest || typeof manifest !== 'object') {
    return refuse('helper_asset_manifest_missing', 'This Orbit version has no published Linux helper.');
  }
  if (manifest.format !== `${ARTIFACT_FORMAT}-release` || manifest.formatVersion !== ARTIFACT_FORMAT_VERSION) {
    return refuse('helper_asset_format_unsupported', 'The published Linux helper uses a format this Orbit does not understand.');
  }
  if (String(manifest.applicationVersion || '') !== wanted) {
    return refuse(
      'helper_asset_version_mismatch',
      `The published Linux helper is for Orbit ${manifest.applicationVersion || 'an unknown version'}, not Orbit ${wanted}.`,
    );
  }
  const names = helperAssetNames(wanted);
  if (String(manifest.archiveName || '') !== names.archive) {
    return refuse('helper_asset_name_mismatch', `The download is named ${manifest.archiveName || 'nothing'} instead of ${names.archive}.`);
  }
  if (manifest.architecture !== architecture) {
    return refuse('helper_asset_architecture_mismatch', `The published Linux helper is built for ${manifest.architecture || 'an unknown processor'}, not ${architecture}.`);
  }
  if (manifest.electronVersion !== electronVersion || String(manifest.electronAbi) !== String(electronAbi)) {
    return refuse('helper_asset_runtime_mismatch', 'The published Linux helper was built against a different Orbit runtime.');
  }
  if (!/^[0-9a-f]{64}$/.test(String(manifest.archiveSha256 || ''))) {
    return refuse('helper_asset_manifest_invalid', 'The published Linux helper has no usable checksum.');
  }
  if (archiveBytes != null && Number(archiveBytes) !== Number(manifest.archiveBytes)) {
    return refuse('helper_asset_size_mismatch', 'The downloaded Linux helper is not the size the release says it should be.');
  }
  if (archiveSha256 != null && String(archiveSha256).toLowerCase() !== String(manifest.archiveSha256).toLowerCase()) {
    return refuse('helper_asset_checksum_mismatch', 'The downloaded Linux helper does not match its published checksum.');
  }
  return Object.freeze({
    ok: true,
    version: wanted,
    archiveName: names.archive,
    manifestName: names.manifest,
    archiveSha256: String(manifest.archiveSha256).toLowerCase(),
    archiveBytes: Number(manifest.archiveBytes),
    verified: archiveSha256 != null,
  });
}

/**
 * Pick this version's helper assets out of `dist/` for the release upload.
 * Both files or neither: a tarball without its manifest cannot be verified by
 * the desktop, and a manifest that disagrees with this version is refused here
 * — by name — rather than published for the guide to trip over later.
 */
export function selectLinuxHelperReleaseAssets(version, distDir) {
  const names = helperAssetNames(version);
  const archive = resolve(join(distDir, names.archive));
  const manifestFile = resolve(join(distDir, names.manifest));
  const hasArchive = existsSync(archive);
  const hasManifest = existsSync(manifestFile);
  if (!hasArchive && !hasManifest) return [];
  if (!hasArchive || !hasManifest) {
    throw new Error(`The Linux helper needs both ${names.archive} and ${names.manifest}; only ${hasArchive ? names.archive : names.manifest} is in dist/.`);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  } catch {
    throw new Error(`${names.manifest} is not readable JSON.`);
  }
  const verdict = verifyHelperReleaseAsset(manifest, {
    expectedVersion: names.version,
    archiveBytes: statSync(archive).size,
    archiveSha256: sha256Hex(readFileSync(archive)),
  });
  if (!verdict.ok) throw new Error(`${verdict.code}: ${verdict.error}`);
  return [archive, manifestFile];
}

/** Where a version's assets live on the approved release origin. */
export function helperAssetUrls(version, {
  origin = 'https://releases.sivants.com',
  releaseTag = null,
} = {}) {
  const names = helperAssetNames(version);
  const tag = String(releaseTag || `v${names.version}`);
  const base = `${String(origin).replace(/\/+$/, '')}/download/${encodeURIComponent(tag)}`;
  return Object.freeze({
    ...names,
    releaseTag: tag,
    archiveUrl: `${base}/${names.archive}`,
    manifestUrl: `${base}/${names.manifest}`,
  });
}
