// ============================================================================
// Orbit — Ship build-number reconciliation
// ============================================================================
// Native project files are the last local authority before a release is built.
// Never let Orbit's convenience counter overwrite a higher native or recorded
// number: skipping a number is safe, reusing one is not.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const NATIVE_BUILD_FILES = {
  android: ['android', 'app', 'build.gradle'],
  ios: ['ios', 'App', 'App.xcodeproj', 'project.pbxproj'],
};

function positiveInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

export function nativeBuildNumberPath(platform, projectRoot) {
  const segments = NATIVE_BUILD_FILES[platform];
  return segments ? join(projectRoot, ...segments) : null;
}

export function readNativeBuildNumber(platform, projectRoot) {
  const path = nativeBuildNumberPath(platform, projectRoot);
  if (!path || !existsSync(path)) return 0;
  const source = readFileSync(path, 'utf8');
  const matches = platform === 'android'
    ? [...source.matchAll(/\bversionCode\s+(\d+)/g)]
    : [...source.matchAll(/CURRENT_PROJECT_VERSION\s*=\s*(\d+)\s*;/g)];
  return matches.reduce((highest, match) => Math.max(highest, positiveInteger(match[1])), 0);
}

function sourceSummary({ store, native, built, uploaded }) {
  return `store ${store}, native ${native}, recorded build ${built}, published/uploaded ${uploaded}`;
}

/**
 * Resolve a ship number before any native file is written.  `reconcileStore`
 * is deliberately injected so callers can persist the native-file correction
 * only after the native file has been read successfully.
 */
export function resolveShipBuildNumber({
  platform,
  projectRoot,
  storeValue,
  lastBuiltValue = 0,
  lastUploadedValue = 0,
  requestedBuildNumber = undefined,
  reconcileStore = null,
} = {}) {
  const store = positiveInteger(storeValue);
  const native = readNativeBuildNumber(platform, projectRoot);
  const built = positiveInteger(lastBuiltValue);
  const uploaded = positiveInteger(lastUploadedValue);
  const knownHighest = Math.max(store, native, built, uploaded);

  if (native > store && typeof reconcileStore === 'function') reconcileStore(native);

  const supplied = requestedBuildNumber !== undefined && requestedBuildNumber !== null;
  const selected = supplied ? positiveInteger(requestedBuildNumber) : knownHighest + 1;
  if (!selected) throw new Error(`Invalid ${platform} build number.`);
  if (selected <= knownHighest) {
    const source = supplied ? 'Requested' : 'Resolved';
    throw new Error(`${source} ${platform} build number ${selected} is unsafe; it must be greater than ${knownHighest} (${sourceSummary({ store, native, built, uploaded })}).`);
  }

  return {
    platform,
    buildNumber: selected,
    defaultBuildNumber: knownHighest + 1,
    requested: supplied,
    storeBuildNumber: store,
    nativeBuildNumber: native,
    lastBuiltBuildNumber: built,
    lastUploadedBuildNumber: uploaded,
    knownHighest,
    provenance: `max(${sourceSummary({ store, native, built, uploaded })}) + 1`,
  };
}
