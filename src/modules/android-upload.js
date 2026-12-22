import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, dirname } from 'node:path';
import { assertVerifiedMobileUploadGate } from '../mobile-release-pipeline.js';

import { authorizeMobileUpload, mobileUploadAuthorizationMessage } from '../mobile-upload-authorization.js';
import { resolveAndroidPackageName, runFastlaneUpload } from '../fastfile-gen.js';
import {
  prepareGooglePlayReleaseNotes,
  recordGooglePlayUploadOutcome,
} from '../release-notes-dispatch.js';
import { buildChildEnv } from '../spawn-helpers.js';

export const ANDROID_AAB_MIN_UPLOAD_BYTES = 1_048_576;
const EXPECTED_AAB_MANIFEST = 'base/manifest/AndroidManifest.xml';
const activeAndroidUploadBuildIds = new Set();

function normalizeRelativePath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function pathInside(root, candidate) {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function writeLog(logLine, message) {
  try { logLine?.(message); } catch {}
}

function redact(value, secrets) {
  let output = String(value || '');
  for (const secret of secrets || []) {
    const text = String(secret || '');
    if (text) output = output.split(text).join('[REDACTED]');
  }
  return output;
}

function readExact(fd, length, position) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const bytes = readSync(fd, buffer, offset, length - offset, position + offset);
    if (bytes <= 0) throw new Error('The AAB zip archive ended unexpectedly.');
    offset += bytes;
  }
  return buffer;
}

function inspectZipArchive(filePath) {
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 22) throw new Error('The AAB is empty or is not a valid zip archive.');

    const tailLength = Math.min(stat.size, 65_557);
    const tailOffset = stat.size - tailLength;
    const tail = readExact(fd, tailLength, tailOffset);
    let eocdOffset = -1;
    for (let offset = tail.length - 22; offset >= 0; offset -= 1) {
      if (
        tail.readUInt32LE(offset) === 0x06054b50
        && offset + 22 + tail.readUInt16LE(offset + 20) === tail.length
      ) {
        eocdOffset = offset;
        break;
      }
    }
    if (eocdOffset < 0) throw new Error('The AAB is not a valid zip archive (end record missing).');

    const eocd = tail.subarray(eocdOffset);
    const disk = eocd.readUInt16LE(4);
    const centralDisk = eocd.readUInt16LE(6);
    const entriesOnDisk = eocd.readUInt16LE(8);
    const entryCount = eocd.readUInt16LE(10);
    const centralSize = eocd.readUInt32LE(12);
    const centralOffset = eocd.readUInt32LE(16);
    if (disk !== 0 || centralDisk !== 0 || entriesOnDisk !== entryCount) {
      throw new Error('Multi-disk AAB zip archives are not supported.');
    }
    if (entryCount === 0 || entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
      throw new Error('The AAB zip archive is empty or uses an unsupported ZIP64 directory.');
    }
    const absoluteEocdOffset = tailOffset + eocdOffset;
    if (centralOffset + centralSize > absoluteEocdOffset || centralOffset + centralSize > stat.size) {
      throw new Error('The AAB zip central directory is invalid.');
    }

    let cursor = centralOffset;
    let hasExpectedManifest = false;
    for (let index = 0; index < entryCount; index += 1) {
      const header = readExact(fd, 46, cursor);
      if (header.readUInt32LE(0) !== 0x02014b50) throw new Error('The AAB zip central directory is malformed.');
      const compressedSize = header.readUInt32LE(20);
      const uncompressedSize = header.readUInt32LE(24);
      const nameLength = header.readUInt16LE(28);
      const extraLength = header.readUInt16LE(30);
      const commentLength = header.readUInt16LE(32);
      const localOffset = header.readUInt32LE(42);
      if (compressedSize === 0xffffffff || localOffset === 0xffffffff) {
        throw new Error('The AAB uses unsupported ZIP64 entries.');
      }
      const name = readExact(fd, nameLength, cursor + 46).toString('utf8');
      const localHeader = readExact(fd, 30, localOffset);
      if (localHeader.readUInt32LE(0) !== 0x04034b50) throw new Error(`The AAB zip entry '${name}' has no valid local header.`);
      const localNameLength = localHeader.readUInt16LE(26);
      const localExtraLength = localHeader.readUInt16LE(28);
      const localName = readExact(fd, localNameLength, localOffset + 30).toString('utf8');
      const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
      if (localName !== name || dataOffset + compressedSize > centralOffset) {
        throw new Error(`The AAB zip entry '${name}' is malformed.`);
      }
      if (normalizeRelativePath(name) === EXPECTED_AAB_MANIFEST && uncompressedSize > 0) {
        hasExpectedManifest = true;
      }
      cursor += 46 + nameLength + extraLength + commentLength;
      if (cursor > centralOffset + centralSize) throw new Error('The AAB zip central directory exceeds its declared size.');
    }
    if (!hasExpectedManifest) {
      throw new Error(`The AAB is missing ${EXPECTED_AAB_MANIFEST}.`);
    }
    return { entryCount, size: stat.size };
  } finally {
    closeSync(fd);
  }
}

export function selectAndroidAabArtifact(artifactManifest, targetConfig = {}) {
  const candidates = (Array.isArray(artifactManifest) ? artifactManifest : [])
    .filter(artifact => extname(String(artifact?.relativePath || artifact?.path || '')).toLowerCase() === '.aab');
  const explicit = normalizeRelativePath(targetConfig.uploadArtifact);
  if (explicit) {
    const matches = candidates.filter(artifact => normalizeRelativePath(artifact.relativePath) === explicit);
    if (matches.length !== 1) {
      throw new Error(`The configured uploadArtifact '${explicit}' did not identify exactly one resolved .aab artifact.`);
    }
    return matches[0];
  }
  if (candidates.length === 0) {
    throw new Error('Play Store upload requires exactly one resolved .aab artifact; none were found. APK files are not eligible.');
  }
  if (candidates.length > 1) {
    throw new Error('Play Store upload found multiple .aab artifacts. Set target.uploadArtifact to one exact project-relative .aab path; Orbit will not guess.');
  }
  return candidates[0];
}

export function verifyAndroidAabArtifact(artifactManifest, targetConfig = {}) {
  try {
    const artifact = selectAndroidAabArtifact(artifactManifest, targetConfig);
    const stat = lstatSync(artifact.path);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('The selected AAB must be a regular file, not a symlink.');
    const inspected = inspectZipArchive(artifact.path);
    return {
      passed: true,
      output: `Valid Android App Bundle zip: ${inspected.entryCount} entries; found ${EXPECTED_AAB_MANIFEST}.`,
      artifact,
    };
  } catch (err) {
    return { passed: false, output: err?.message || String(err), artifact: null };
  }
}

export function resolveAndroidDispatchConfig(projectConfig, targetConfig = {}) {
  const mobileAndroid = projectConfig?.mobile?.android || {};
  return {
    uploadLane: mobileAndroid.upload_lane || targetConfig.uploadLane || 'internal',
    uploadBranch: mobileAndroid.upload_branch || targetConfig.uploadBranch || 'main',
    uploadTimeoutMs: Number.isFinite(mobileAndroid.upload_timeout_ms) ? mobileAndroid.upload_timeout_ms : 300_000,
    playStoreKeyPath: mobileAndroid.playstore_service_account_path || null,
    autoUploadDisabled: mobileAndroid.auto_upload === false,
    developerId: mobileAndroid.play_developer_id || null,
    appId: mobileAndroid.play_app_id || null,
  };
}

function checkUploadArtifact(projectRoot, artifact, releaseGate = null) {
  const selectedPath = resolve(String(artifact?.path || ''));
  let artifactRoot = projectRoot;
  if (releaseGate?.verification?.retainedChecksumVerified === true) {
    assertVerifiedMobileUploadGate(releaseGate, 'android');
    if (resolve(releaseGate.artifactPath) !== selectedPath) throw new Error('The retained upload gate belongs to another artifact.');
    artifactRoot = dirname(selectedPath);
  }
  if (!selectedPath || !pathInside(artifactRoot, selectedPath)) {
    throw new Error('The selected AAB path is outside the project root.');
  }
  const stat = lstatSync(selectedPath);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('The selected AAB must be a regular file, not a symlink.');
  const realPath = realpathSync(selectedPath);
  if (!pathInside(artifactRoot, realPath)) throw new Error('The selected AAB resolves outside its verified artifact root.');
  accessSync(selectedPath, constants.R_OK);
  const fd = openSync(selectedPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const current = fstatSync(fd);
    if (!current.isFile()) throw new Error('The selected AAB is not a regular readable file.');
    if (current.size < ANDROID_AAB_MIN_UPLOAD_BYTES) {
      throw new Error(`The selected AAB is ${current.size} bytes; Play Store upload requires at least ${ANDROID_AAB_MIN_UPLOAD_BYTES} bytes (1 MiB).`);
    }
    return { path: selectedPath, size: current.size };
  } finally {
    closeSync(fd);
  }
}

function credentialFileIsUsable(keyPath) {
  if (!existsSync(keyPath)) return false;
  const stat = lstatSync(keyPath);
  if (stat.isSymbolicLink() || !stat.isFile()) return false;
  accessSync(keyPath, constants.R_OK);
  return true;
}

export async function runAndroidPostBuildUpload({
  buildId,
  project,
  projectRoot,
  projectConfig,
  targetConfig,
  uploadIntent,
  verifyResult,
  artifactManifest,
  persistUpload,
  getUploadOutcome = null,
  getSecretFn,
  androidFastlane = { resolveAndroidPackageName, runFastlaneUpload },
  authorizeUpload = authorizeMobileUpload,
  releaseGate = null,
  sourceCommit = null,
  versionCommit = null,
  releaseVersion = null,
  logLine = null,
  onSpawn = null,
  // Reviewed release notes, supplied by the caller as
  // { db, identity, metadataPath, actor }. Absent for build-only flows and for
  // callers that have not resolved a complete release identity.
  releaseNotesContext = null,
} = {}) {
  const claimKey = String(buildId);
  if (activeAndroidUploadBuildIds.has(claimKey)) return { ok: false, duplicate: true, attempted: false };
  activeAndroidUploadBuildIds.add(claimKey);
  try {
    const previousOutcome = typeof getUploadOutcome === 'function' ? await getUploadOutcome() : null;
    if (previousOutcome === 'upload-attempted' || previousOutcome === 'upload-completed' || previousOutcome === 'upload-failed') {
      return { ok: false, duplicate: true, attempted: false };
    }
    const persist = async (outcome, message) => {
      await persistUpload?.({ upload_outcome: outcome, upload_message: message });
      return { outcome, message };
    };

    if (uploadIntent !== 'upload') {
      const state = await persist('build-only-by-request', 'Built without uploading because you chose Build only.');
      return { ok: true, attempted: false, ...state };
    }
    if (verifyResult !== 'passed') {
      const state = await persist('build-only-by-safety-gate', 'Built without uploading because AAB verification did not pass.');
      return { ok: false, attempted: false, ...state };
    }

    let artifact;
    try {
      artifact = selectAndroidAabArtifact(artifactManifest, targetConfig);
    } catch (err) {
      const detail = err?.message || String(err);
      const message = `The Android app was built, but Play Store upload could not start: ${detail} The AAB build record is still available.`;
      const state = await persist('upload-failed', message);
      writeLog(logLine, `[dispatch-upload-error] ${detail}\n`);
      return { ok: false, attempted: false, error: detail, ...state };
    }

    const cfg = resolveAndroidDispatchConfig(projectConfig, targetConfig);
    const strategy = {
      autoUpload: targetConfig?.autoUpload === true,
      uploadLane: targetConfig?.uploadLane,
      uploadBranch: targetConfig?.uploadBranch,
    };
    const gate = await authorizeUpload({
      projectRoot,
      strategy,
      request: { skipUpload: false },
      mobileConfig: cfg,
      sourceCommit: releaseGate?.provenance?.sourceCommit || sourceCommit,
      versionCommit,
      releaseVersion: releaseGate?.provenance?.version || releaseVersion,
    });
    if (!gate.allowed) {
      const state = await persist('build-only-by-safety-gate', mobileUploadAuthorizationMessage(gate));
      return { ok: true, attempted: false, gate, ...state };
    }

    const lane = cfg.uploadLane;
    if (lane !== 'internal' && lane !== 'alpha') {
      const detail = `Play Store upload lane '${lane}' is not supported. Use 'internal' or 'alpha'.`;
      const state = await persist('upload-failed', `The Android app was built successfully, but the configured Play Store track is invalid. The AAB is still available.`);
      writeLog(logLine, `[dispatch-upload-error] ${detail}\n`);
      return { ok: false, attempted: false, error: detail, ...state };
    }

    const packageName = androidFastlane.resolveAndroidPackageName(projectRoot, cfg.appId);
    if (!packageName) {
      const detail = 'No Android package name is configured or discoverable. Set mobile.android.play_app_id or applicationId in the Android Gradle app.';
      const state = await persist('upload-failed', 'The Android app was built successfully, but Play Store upload could not start because its package name is missing. The AAB is still available.');
      writeLog(logLine, `[dispatch-upload-error] ${detail}\n`);
      return { ok: false, attempted: false, error: detail, ...state };
    }

    let keyPath = null;
    try {
      keyPath = getSecretFn?.('playstore_service_account_path', project)
        || getSecretFn?.('playstore_service_account_path')
        || null;
    } catch {
      writeLog(logLine, '[dispatch-upload-error] Play Store credential lookup failed.\n');
    }
    if (!keyPath) keyPath = cfg.playStoreKeyPath;
    keyPath = String(keyPath || '').trim();
    if (!keyPath) {
      const detail = 'No Play Store service account key is configured.';
      const state = await persist('upload-failed', 'The Android app was built successfully, but Play Store upload could not start because no service account key is configured. The AAB is still available.');
      writeLog(logLine, `[dispatch-upload-error] ${detail}\n`);
      return { ok: false, attempted: false, error: detail, ...state };
    }
    try {
      if (!credentialFileIsUsable(keyPath)) throw new Error('missing');
    } catch {
      const detail = 'The configured Play Store service account key file does not exist or is not a regular readable file.';
      const state = await persist('upload-failed', 'The Android app was built successfully, but the configured Play Store service account key file could not be found. The AAB is still available.');
      writeLog(logLine, `[dispatch-upload-error] ${detail}\n`);
      return { ok: false, attempted: false, error: detail, ...state };
    }

    let checkedArtifact;
    try {
      checkedArtifact = checkUploadArtifact(projectRoot, artifact, releaseGate);
    } catch (err) {
      const detail = err?.message || 'The selected AAB is not a regular readable file.';
      const state = await persist('upload-failed', `The Android app was built successfully, but Play Store upload could not start because the AAB failed local preflight. The AAB build record is still available.`);
      writeLog(logLine, `[dispatch-upload-error] ${detail}\n`);
      return { ok: false, attempted: false, error: detail, ...state };
    }

    // Approved "What's new" text is staged for this exact version code before
    // the lane runs. Missing, placeholder, stale, or unapproved notes block the
    // customer-facing upload; the verified AAB is preserved either way.
    let notesEnv = {};
    let notesPublicationId = null;
    if (releaseNotesContext?.db && releaseNotesContext?.identity) {
      const prepared = prepareGooglePlayReleaseNotes(releaseNotesContext.db, {
        projectRoot,
        identity: releaseNotesContext.identity,
        metadataPath: releaseNotesContext.metadataPath || 'fastlane/metadata',
        artifactReference: { path: checkedArtifact.path, buildId },
        actor: releaseNotesContext.actor || null,
      });
      if (!prepared.ok) {
        const detail = prepared.reason || 'Approved release notes are required before publishing to Google Play.';
        const state = await persist('upload-failed', `The Android app was built successfully, but the Play Store upload was blocked: ${detail} The AAB is still available.`);
        writeLog(logLine, `[dispatch-upload-error] ${detail}` + '\n');
        return { ok: false, attempted: false, error: detail, releaseNotesBlocked: true, ...state };
      }
      if (prepared.skipUpload) {
        const state = await persist('upload-completed', 'This exact version code already has confirmed Play Store notes, so Orbit did not upload it again.');
        return { ok: true, attempted: false, idempotentReuse: true, ...state };
      }
      notesEnv = prepared.env || {};
      notesPublicationId = prepared.record?.id || null;
      writeLog(logLine, `[dispatch] Approved Play Store notes staged for version code ${prepared.changelog.versionCode} (${prepared.changelog.locale}).` + '\n');
    }

    await persist('upload-attempted', `Uploading the verified AAB to the Play Store ${lane} track.`);
    writeLog(logLine, `[dispatch] Play Store upload starting lane=${lane}\n`);
    const secrets = [keyPath];
    const onLine = line => writeLog(logLine, `${redact(line, secrets)}\n`);
    let result;
    try {
      result = await androidFastlane.runFastlaneUpload(projectRoot, lane, {
        ...buildChildEnv(),
        ORBIT_AAB_PATH: checkedArtifact.path,
        ORBIT_PLAY_KEY_PATH: keyPath,
        ORBIT_ANDROID_DIR: join(projectRoot, 'android'),
        ORBIT_ANDROID_PACKAGE: packageName,
        ...notesEnv,
      }, {
        releaseGate,
        managedFastfile: ![false, 'custom'].includes(projectConfig?.mobileBuilds?.fastlane?.managed),
        timeoutMs: cfg.uploadTimeoutMs,
        onStdoutLine: onLine,
        onStderrLine: onLine,
        onSpawn,
      });
    } catch (err) {
      result = { exitCode: -1, error: err?.message || String(err) };
    }
    if (result?.error || result?.exitCode !== 0) {
      const detail = redact(result?.error || `Fastlane exited with code ${result?.exitCode ?? 'unknown'}.`, secrets);
      const message = 'The Android app was built successfully, but the Play Store upload failed. The AAB is still available.';
      const state = await persist('upload-failed', message);
      writeLog(logLine, `[dispatch-upload-error] ${detail}\n`);
      if (notesPublicationId) {
        recordGooglePlayUploadOutcome(releaseNotesContext.db, notesPublicationId, { uploaded: false, response: detail });
      }
      return { ok: false, attempted: true, error: detail, ...state };
    }

    if (notesPublicationId) {
      // Fastlane's supply action fails the lane when Google Play rejects the
      // changelog it was handed, so a zero exit is real destination
      // confirmation for the notes rather than an assumption.
      recordGooglePlayUploadOutcome(releaseNotesContext.db, notesPublicationId, {
        uploaded: true,
        confirmed: true,
        destinationIdentifier: `play:${packageName}:${lane}`,
        response: `upload_to_play_store completed for track ${lane}.`,
      });
    }

    const state = await persist('upload-completed', `Uploaded the Android App Bundle to the Play Store ${lane} track.`);
    writeLog(logLine, `[dispatch] ${state.message}\n`);
    return { ok: true, attempted: true, artifact, ...state };
  } finally {
    activeAndroidUploadBuildIds.delete(claimKey);
  }
}

export const _activeAndroidUploadBuildIdsForTests = activeAndroidUploadBuildIds;
