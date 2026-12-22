// ============================================================
// Orbit — App Store Connect Integration (Read-Only)
// ============================================================
// Provides read-only App Store Connect / TestFlight helpers.
// Uses JWT auth (ES256) with .p8 key file.
// Token is generated fresh on each call (never cached).
// Strictly read-only — no write operations.

import { getSecret } from './vault.js';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { createPrivateKey, sign } from 'crypto';
import { dirname, join, resolve } from 'path';

// ── Structured error helper ─────────────────────────────────
function ascError(code, message) {
  return { error: true, code, message };
}

const IOS_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const RELEASED_APP_STORE_STATES = new Set([
  'READY_FOR_SALE',
  'READY_FOR_DISTRIBUTION',
  'PREORDER_READY_FOR_SALE',
  'PENDING_DEVELOPER_RELEASE',
  'PENDING_APPLE_RELEASE',
  'PENDING_CONTRACT',
  'PROCESSING_FOR_APP_STORE',
  'ACCEPTED',
  'REPLACED_WITH_NEW_VERSION',
  'REMOVED_FROM_SALE',
  'DEVELOPER_REMOVED_FROM_SALE',
]);

// ── JWT generation for App Store Connect ────────────────────

function base64url(buf) {
  return Buffer.from(buf).toString('base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function generateJwt(issuerId, keyId, privateKeyPem) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'ES256', kid: keyId, typ: 'JWT' };
  const payload = {
    iss: issuerId,
    iat: now,
    exp: now + 1200, // 20 minutes
    aud: 'appstoreconnect-v1',
  };

  const headerB64 = base64url(JSON.stringify(header));
  const payloadB64 = base64url(JSON.stringify(payload));
  const signingInput = `${headerB64}.${payloadB64}`;

  const key = createPrivateKey(privateKeyPem);
  const signature = sign('sha256', Buffer.from(signingInput), { key, dsaEncoding: 'ieee-p1363' });

  return `${signingInput}.${base64url(signature)}`;
}

// ── Auth + fetch ────────────────────────────────────────────

function getAscCredentials(projectConfig, credentialOverride = null) {
  const issuerId = credentialOverride?.issuerId || projectConfig?.appstore_issuer_id || getSecret('appstore_issuer_id');
  const keyId = credentialOverride?.keyId || projectConfig?.appstore_key_id || getSecret('appstore_key_id');
  const keyPath = credentialOverride?.keyPath || projectConfig?.appstore_key_path || null;

  if (!issuerId) throw ascError('AUTH_FAILED', 'App Store Connect issuer ID not found in vault. Add it with: orbit vault set appstore_issuer_id');
  if (!keyId) throw ascError('AUTH_FAILED', 'App Store Connect key ID not found in vault. Add it with: orbit vault set appstore_key_id');
  if (!keyPath) throw ascError('NOT_CONFIGURED', 'App Store Connect key path not set in project config. Add "appstore_key_path" pointing to your .p8 file.');

  let privateKey;
  try {
    privateKey = readFileSync(keyPath, 'utf8');
  } catch (err) {
    throw ascError('AUTH_FAILED', `Cannot read App Store Connect .p8 key file at "${keyPath}": ${err.message}`);
  }

  return { issuerId, keyId, privateKey };
}

async function ascFetch(path, projectConfig, credentialOverride = null) {
  const { issuerId, keyId, privateKey } = getAscCredentials(projectConfig, credentialOverride);
  const token = generateJwt(issuerId, keyId, privateKey);
  const url = `https://api.appstoreconnect.apple.com${path}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 429) throw ascError('RATE_LIMITED', 'App Store Connect API rate limit exceeded. Try again shortly.');
  if (res.status === 401 || res.status === 403) throw ascError('AUTH_FAILED', 'App Store Connect JWT is invalid or lacks required permissions. Check issuer ID, key ID, and .p8 file.');
  if (res.status === 404) throw ascError('NOT_FOUND', `App Store Connect resource not found: ${path}`);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw ascError('API_ERROR', `App Store Connect API error ${res.status}: ${body}`);
  }
  return res.json();
}

async function ascFetchAll(path, projectConfig, credentialOverride, request = ascFetch) {
  const data = [];
  const included = [];
  let next = path;
  const visited = new Set();
  while (next) {
    const requestPath = String(next).replace(/^https:\/\/api\.appstoreconnect\.apple\.com/, '');
    if (visited.has(requestPath)) throw ascError('API_ERROR', 'App Store Connect returned a pagination loop.');
    visited.add(requestPath);
    const page = await request(requestPath, projectConfig, credentialOverride);
    if (!page || !Array.isArray(page.data)) throw ascError('API_ERROR', 'App Store Connect returned an invalid release-number response.');
    data.push(...page.data);
    if (Array.isArray(page.included)) included.push(...page.included);
    next = page.links?.next || null;
  }
  return { data, included };
}

const APP_STORE_ID_SETTINGS_PATH = 'Builds > Build settings > iOS release > App Store app ID (mobile.ios.apple_app_id)';

function cleanBundleIdentifier(value) {
  const text = String(value || '').trim().replace(/^['"]|['"]$/g, '');
  if (!text || text.includes('$(') || !/^[A-Za-z0-9][A-Za-z0-9.-]+$/.test(text)) return null;
  return text;
}

function xcodeProjectFiles(root, maxDepth = 4, depth = 0, out = []) {
  if (!root || depth > maxDepth || !existsSync(root)) return out;
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = join(root, entry.name);
    if (entry.name.endsWith('.xcodeproj')) {
      const projectFile = join(full, 'project.pbxproj');
      if (existsSync(projectFile)) out.push(projectFile);
      continue;
    }
    if (!['Pods', 'build', 'DerivedData', 'node_modules'].includes(entry.name)) {
      xcodeProjectFiles(full, maxDepth, depth + 1, out);
    }
  }
  return out;
}

export function configuredIosBundleIdentifier(projectConfig = {}) {
  const mobileIos = projectConfig?.mobile?.ios || {};
  const configured = [
    mobileIos.bundle_id,
    mobileIos.bundle_identifier,
    mobileIos.bundleId,
    projectConfig?.ios_bundle_id,
    projectConfig?.bundle_id,
  ].map(cleanBundleIdentifier).filter(Boolean);
  return configured[0] || null;
}

/** Resolve the iOS bundle identifier without invoking a shell or Xcode. */
export function resolveIosBundleIdentifier({ projectConfig = {}, projectRoot = null } = {}) {
  const configured = configuredIosBundleIdentifier(projectConfig);
  if (configured) return configured;
  const mobileIos = projectConfig?.mobile?.ios || {};

  const root = projectRoot || projectConfig?.path || null;
  if (!root || !existsSync(root)) return null;

  for (const filename of ['capacitor.config.json', 'capacitor.config.ts', 'capacitor.config.js', 'capacitor.config.mjs']) {
    const configPath = join(root, filename);
    if (!existsSync(configPath)) continue;
    try {
      const source = readFileSync(configPath, 'utf8');
      const match = source.match(/(?:["']?appId["']?\s*[:=]\s*)["']([^"']+)["']/);
      const bundleId = cleanBundleIdentifier(match?.[1]);
      if (bundleId) return bundleId;
    } catch {}
  }

  const workspace = String(mobileIos.workspace || '').trim();
  const likelyIosRoot = workspace
    ? resolve(root, dirname(workspace.replace(/\\/g, '/')))
    : join(root, 'ios');
  const projectFiles = xcodeProjectFiles(likelyIosRoot);
  const bundleIds = new Set();
  for (const projectFile of projectFiles) {
    try {
      const source = readFileSync(projectFile, 'utf8');
      for (const match of source.matchAll(/PRODUCT_BUNDLE_IDENTIFIER\s*=\s*([^;]+);/g)) {
        const bundleId = cleanBundleIdentifier(match[1]);
        if (bundleId) bundleIds.add(bundleId);
      }
    } catch {}
  }
  return bundleIds.size === 1 ? Array.from(bundleIds)[0] : null;
}

async function resolveAppleAppId({ projectConfig, projectRoot, credentials, request, persistAppleAppId }) {
  const explicit = credentials?.appleAppId || projectConfig?.apple_app_id || projectConfig?.mobile?.ios?.apple_app_id;
  if (explicit) {
    const appleAppId = String(explicit).trim();
    if (!/^\d+$/.test(appleAppId)) {
      throw ascError('APPLE_APP_ID_INVALID', `apple_app_id must be the numeric App Store Connect app ID. Update it in ${APP_STORE_ID_SETTINGS_PATH}.`);
    }
    return appleAppId;
  }

  const bundleId = resolveIosBundleIdentifier({ projectConfig, projectRoot });
  if (!bundleId) {
    throw ascError(
      'APPLE_APP_ID_DISCOVERY_UNAVAILABLE',
      `apple_app_id is absent and Orbit could not determine the iOS bundle identifier. Set the numeric App Store app ID in ${APP_STORE_ID_SETTINGS_PATH}.`,
    );
  }
  const apps = await ascFetchAll(
    `/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&fields[apps]=bundleId,name&limit=200`,
    projectConfig,
    credentials,
    request,
  );
  const matches = apps.data.filter(app => cleanBundleIdentifier(app?.attributes?.bundleId) === bundleId);
  if (matches.length === 0) {
    throw ascError(
      'APPLE_APP_ID_NOT_FOUND',
      `no App Store Connect app matches iOS bundle identifier ${bundleId}. Set its numeric App Store app ID in ${APP_STORE_ID_SETTINGS_PATH}.`,
    );
  }
  if (matches.length !== 1) {
    const candidates = matches.map(app => `${app?.attributes?.name || 'Unnamed app'} (${app?.id || 'missing id'})`).join(', ');
    throw ascError(
      'APPLE_APP_ID_AMBIGUOUS',
      `App Store Connect returned ${matches.length} apps for iOS bundle identifier ${bundleId}: ${candidates}. Set the correct numeric App Store app ID in ${APP_STORE_ID_SETTINGS_PATH}.`,
    );
  }
  const appleAppId = String(matches[0]?.id || '').trim();
  if (!/^\d+$/.test(appleAppId)) {
    throw ascError('APPLE_APP_ID_INVALID', `App Store Connect returned a non-numeric app ID for ${bundleId}. Set the numeric value in ${APP_STORE_ID_SETTINGS_PATH}.`);
  }

  if (!projectConfig.mobile || typeof projectConfig.mobile !== 'object' || Array.isArray(projectConfig.mobile)) projectConfig.mobile = {};
  if (!projectConfig.mobile.ios || typeof projectConfig.mobile.ios !== 'object' || Array.isArray(projectConfig.mobile.ios)) projectConfig.mobile.ios = {};
  projectConfig.mobile.ios.apple_app_id = appleAppId;
  if (typeof persistAppleAppId === 'function') await persistAppleAppId({ appleAppId, bundleId });
  return appleAppId;
}

function parseIosVersion(value, source) {
  const text = String(value || '').trim();
  const match = text.match(IOS_VERSION_PATTERN);
  if (!match) throw new Error(`App Store Connect returned malformed ${source} version '${text || 'missing'}'; expected X.Y.Z.`);
  return { text, parts: match.slice(1).map(Number) };
}

function compareIosVersions(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left.parts[index] !== right.parts[index]) return left.parts[index] - right.parts[index];
  }
  return 0;
}

function optionalIosVersion(value) {
  try { return parseIosVersion(value, 'Orbit history'); } catch { return null; }
}

function optionalBuildNumber(value) {
  try { return parseBuildNumber(value, 'Orbit history'); } catch { return null; }
}

function readIosProjectReleaseFloor({ projectConfig = {}, projectRoot = null } = {}) {
  const versions = [];
  const buildNumbers = [];
  const configuredVersion = optionalIosVersion(
    projectConfig?.mobile?.ios?.version
      || projectConfig?.mobile?.ios?.marketing_version
      || projectConfig?.version,
  );
  const configuredBuild = optionalBuildNumber(
    projectConfig?.mobile?.ios?.build_number
      || projectConfig?.mobile?.ios?.current_project_version,
  );
  if (configuredVersion) versions.push(configuredVersion);
  if (configuredBuild) buildNumbers.push(configuredBuild);

  const root = projectRoot || projectConfig?.path || null;
  if (root && existsSync(root)) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      const pkgVersion = optionalIosVersion(pkg?.version);
      if (pkgVersion) versions.push(pkgVersion);
    } catch {}
    for (const projectFile of xcodeProjectFiles(join(root, 'ios'))) {
      try {
        const source = readFileSync(projectFile, 'utf8');
        for (const match of source.matchAll(/MARKETING_VERSION\s*=\s*([^;]+);/g)) {
          const version = optionalIosVersion(String(match[1] || '').trim());
          if (version) versions.push(version);
        }
        for (const match of source.matchAll(/CURRENT_PROJECT_VERSION\s*=\s*([^;]+);/g)) {
          const buildNumber = optionalBuildNumber(String(match[1] || '').trim());
          if (buildNumber) buildNumbers.push(buildNumber);
        }
      } catch {}
    }
  }

  versions.sort((a, b) => compareIosVersions(b, a));
  return {
    version: versions[0]?.text || null,
    buildNumber: buildNumbers.length ? Math.max(...buildNumbers) : null,
  };
}

/**
 * Build the durable local numbering floor from uploads Orbit recorded as
 * completed plus the version currently stamped in the project. The project
 * value is a conservative floor: it may skip a number, but it cannot reuse one.
 */
export function deriveIosReleaseStateFromHistory(rows = [], options = {}) {
  const confirmed = (Array.isArray(rows) ? rows : [])
    .filter(row => !row?.upload_outcome || row.upload_outcome === 'upload-completed')
    .map(row => ({
      version: optionalIosVersion(row?.version),
      buildNumber: optionalBuildNumber(row?.build_number ?? row?.buildNumber),
      versionState: 'ORBIT_UPLOAD_CONFIRMED',
    }));
  const floor = readIosProjectReleaseFloor(options);
  if (floor.version || floor.buildNumber) {
    confirmed.push({
      version: optionalIosVersion(floor.version),
      buildNumber: optionalBuildNumber(floor.buildNumber),
      // A source-tree stamp is a lower bound, not evidence that Apple has
      // closed that version train. Keep it distinct from completed uploads so
      // the tagged source version may be built when ASC is unavailable.
      versionState: 'ORBIT_PROJECT_FLOOR',
    });
  }
  const versions = confirmed
    .filter(item => item.version)
    .sort((a, b) => compareIosVersions(b.version, a.version));
  const buildNumbers = confirmed.map(item => item.buildNumber).filter(Number.isSafeInteger);
  if (!versions.length && !buildNumbers.length) return null;
  const uniqueVersions = [];
  for (const item of versions) {
    const existing = uniqueVersions.find(version => version.version === item.version.text);
    if (!existing) {
      uniqueVersions.push({ version: item.version.text, state: item.versionState });
    } else if (existing.state === 'ORBIT_PROJECT_FLOOR' && item.versionState !== 'ORBIT_PROJECT_FLOOR') {
      existing.state = item.versionState;
    }
  }
  return {
    source: 'orbit-history',
    latestReleased: uniqueVersions[0] || null,
    releasedVersions: uniqueVersions,
    openTrains: [],
    uploadedBuilds: confirmed
      .filter(item => item.buildNumber)
      .map(item => ({ version: item.version?.text || null, buildNumber: item.buildNumber })),
    latestUploadedBuildNumber: buildNumbers.length ? Math.max(...buildNumbers) : 0,
  };
}

function mergeIosReleaseStates(localState, storeState) {
  if (!localState) return storeState;
  if (!storeState) return localState;
  const versions = [...(localState.releasedVersions || []), ...(storeState.releasedVersions || [])]
    .map(item => ({ ...item, parsed: optionalIosVersion(item?.version) }))
    .filter(item => item.parsed)
    .sort((a, b) => compareIosVersions(b.parsed, a.parsed));
  const uniqueVersions = [];
  const seen = new Set();
  for (const item of versions) {
    if (seen.has(item.parsed.text)) {
      const existing = uniqueVersions.find(version => version.version === item.parsed.text);
      if (existing?.state === 'ORBIT_PROJECT_FLOOR' && item.state !== 'ORBIT_PROJECT_FLOOR') {
        existing.state = item.state;
      }
      continue;
    }
    seen.add(item.parsed.text);
    uniqueVersions.push({ version: item.parsed.text, state: item.state });
  }
  const latestVersion = uniqueVersions[0] || null;
  return {
    ...storeState,
    source: 'orbit-history+app-store',
    latestReleased: latestVersion,
    releasedVersions: uniqueVersions,
    openTrains: [...new Set([...(localState.openTrains || []), ...(storeState.openTrains || [])])]
      .filter(version => !seen.has(version)),
    uploadedBuilds: [...(localState.uploadedBuilds || []), ...(storeState.uploadedBuilds || [])],
    latestUploadedBuildNumber: Math.max(
      Number(localState.latestUploadedBuildNumber || 0),
      Number(storeState.latestUploadedBuildNumber || 0),
    ),
  };
}

function parseBuildNumber(value, source) {
  const text = String(value ?? '').trim();
  if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new Error(`App Store Connect returned malformed ${source} build number '${text || 'missing'}'; expected a positive integer.`);
  }
  return Number(text);
}

function actionableAscError(error) {
  const message = error?.message || (typeof error === 'string' ? error : 'App Store Connect could not be queried.');
  if (message.startsWith('App Store Connect version validation failed:')) return error;
  const wrapped = new Error(`App Store Connect version validation failed: ${message}`);
  wrapped.code = error?.code || 'ASC_VALIDATION_FAILED';
  return wrapped;
}

/**
 * Query the three App Store Connect release-number surfaces needed by a canonical
 * iOS release. Builds are paged so the selected build number is greater than
 * every uploaded build visible to App Store Connect, not merely the first page.
 */
export async function queryIosReleaseState({
  projectConfig = {},
  projectRoot = null,
  credentials = null,
  request = ascFetch,
  persistAppleAppId = null,
} = {}) {
  try {
    const appleId = await resolveAppleAppId({ projectConfig, projectRoot, credentials, request, persistAppleAppId });
    const encodedApp = encodeURIComponent(appleId);
    const [storeVersions, preReleaseVersions, builds] = await Promise.all([
      ascFetchAll(`/v1/appStoreVersions?filter[app]=${encodedApp}&filter[platform]=IOS&limit=200`, projectConfig, credentials, request),
      ascFetchAll(`/v1/preReleaseVersions?filter[app]=${encodedApp}&filter[platform]=IOS&limit=200`, projectConfig, credentials, request),
      ascFetchAll(`/v1/builds?filter[app]=${encodedApp}&include=preReleaseVersion&fields[builds]=version,uploadedDate,processingState,preReleaseVersion&fields[preReleaseVersions]=version,platform&sort=-uploadedDate&limit=200`, projectConfig, credentials, request),
    ]);

    const released = storeVersions.data
      .filter(item => RELEASED_APP_STORE_STATES.has(String(item?.attributes?.appStoreState || '').toUpperCase()))
      .map(item => ({
        version: parseIosVersion(item?.attributes?.versionString, 'approved/released marketing'),
        state: String(item?.attributes?.appStoreState || '').toUpperCase(),
      }))
      .sort((a, b) => compareIosVersions(b.version, a.version));

    // Fail closed on malformed trains too: silently ignoring one could make a
    // duplicate train look available.
    const trains = preReleaseVersions.data.map(item => ({
      id: String(item?.id || ''),
      version: parseIosVersion(item?.attributes?.version, 'pre-release train'),
    }));
    const releasedStrings = new Set(released.map(item => item.version.text));
    const openTrains = trains.filter(train => !releasedStrings.has(train.version.text));

    const includedTrains = new Map(
      [...preReleaseVersions.included, ...builds.included]
        .filter(item => item?.type === 'preReleaseVersions')
        .map(item => [String(item.id), String(item?.attributes?.version || '')]),
    );
    for (const train of trains) includedTrains.set(train.id, train.version.text);
    const uploadedBuilds = builds.data.map(item => {
      const trainId = String(item?.relationships?.preReleaseVersion?.data?.id || '');
      return {
        buildNumber: parseBuildNumber(item?.attributes?.version ?? item?.attributes?.buildNumber, 'uploaded'),
        version: includedTrains.get(trainId) || null,
        uploadedDate: item?.attributes?.uploadedDate || null,
      };
    });

    return {
      appleAppId: String(appleId),
      latestReleased: released[0] ? { version: released[0].version.text, state: released[0].state } : null,
      releasedVersions: released.map(item => ({ version: item.version.text, state: item.state })),
      openTrains: openTrains.map(train => train.version.text),
      uploadedBuilds,
      latestUploadedBuildNumber: uploadedBuilds.reduce((latest, build) => Math.max(latest, build.buildNumber), 0),
    };
  } catch (error) {
    if (String(error?.message || '').startsWith('App Store Connect version validation failed:')) throw error;
    throw actionableAscError(error);
  }
}

/** Resolve and validate the exact MARKETING_VERSION/CURRENT_PROJECT_VERSION pair. */
export async function resolveIosReleaseNumbers({
  projectConfig = {},
  projectRoot = null,
  credentials = null,
  requestedVersion = null,
  requestedBuildNumber = null,
  query = queryIosReleaseState,
  persistAppleAppId = null,
  localState = null,
} = {}) {
  const hasRequestedVersion = requestedVersion !== null && requestedVersion !== undefined && String(requestedVersion).trim();
  const hasRequestedBuild = requestedBuildNumber !== null && requestedBuildNumber !== undefined && String(requestedBuildNumber).trim();
  if (hasRequestedVersion && hasRequestedBuild) {
    return {
      version: parseIosVersion(requestedVersion, 'requested marketing').text,
      buildNumber: parseBuildNumber(requestedBuildNumber, 'requested'),
      versionSource: 'user',
      buildNumberSource: 'user',
      latestReleasedVersion: localState?.latestReleased?.version || null,
      latestUploadedBuildNumber: Number(localState?.latestUploadedBuildNumber || 0),
      openTrain: false,
      appleAppId: credentials?.appleAppId || projectConfig?.apple_app_id || projectConfig?.mobile?.ios?.apple_app_id || null,
      reconciliationWarning: null,
    };
  }

  let storeState = null;
  let reconciliationWarning = null;
  try {
    storeState = await query({ projectConfig, projectRoot, credentials, persistAppleAppId });
  } catch (error) {
    if (!localState) throw actionableAscError(error);
    reconciliationWarning = actionableAscError(error).message;
  }
  const state = mergeIosReleaseStates(localState, storeState);
  const latestReleased = state.latestReleased?.version
    ? parseIosVersion(state.latestReleased.version, 'approved/released marketing')
    : null;
  const closedVersions = new Set(
    (state.releasedVersions || [])
      .filter(item => item?.state !== 'ORBIT_PROJECT_FLOOR')
      .map(item => String(item.version)),
  );
  const projectFloorVersions = new Set(
    (state.releasedVersions || [])
      .filter(item => item?.state === 'ORBIT_PROJECT_FLOOR')
      .map(item => String(item.version)),
  );

  let selectedVersion;
  let versionSource;
  if (hasRequestedVersion) {
    selectedVersion = parseIosVersion(requestedVersion, 'requested marketing');
    if (closedVersions.has(selectedVersion.text)) {
      throw new Error(`App Store Connect version validation failed: marketing version ${selectedVersion.text} is a closed approved/released train.`);
    }
    if (latestReleased
      && compareIosVersions(selectedVersion, latestReleased) <= 0
      && !projectFloorVersions.has(selectedVersion.text)) {
      throw new Error(`App Store Connect version validation failed: marketing version ${selectedVersion.text} must be newer than approved/released version ${latestReleased.text}.`);
    }
    versionSource = 'user';
  } else {
    if (!latestReleased) {
      throw new Error('App Store Connect version validation failed: no approved/released version exists; supply an explicit X.Y.Z marketing version for the first release.');
    }
    selectedVersion = {
      text: `${latestReleased.parts[0]}.${latestReleased.parts[1]}.${latestReleased.parts[2] + 1}`,
      parts: [latestReleased.parts[0], latestReleased.parts[1], latestReleased.parts[2] + 1],
    };
    if (closedVersions.has(selectedVersion.text)) {
      throw new Error(`App Store Connect version validation failed: derived marketing version ${selectedVersion.text} is already a closed train.`);
    }
    versionSource = (state.openTrains || []).includes(selectedVersion.text) ? 'app-store-open-train' : 'app-store-patch-increment';
  }

  const latestBuildNumber = Number(state.latestUploadedBuildNumber || 0);
  if (!Number.isSafeInteger(latestBuildNumber) || latestBuildNumber < 0) {
    throw new Error('App Store Connect version validation failed: latest uploaded build number is invalid.');
  }
  let selectedBuildNumber;
  let buildNumberSource;
  if (hasRequestedBuild) {
    selectedBuildNumber = parseBuildNumber(requestedBuildNumber, 'requested');
    if (selectedBuildNumber === latestBuildNumber) {
      throw new Error(`App Store Connect version validation failed: build number ${selectedBuildNumber} is already uploaded; choose a value greater than ${latestBuildNumber}.`);
    }
    if (selectedBuildNumber < latestBuildNumber) {
      throw new Error(`App Store Connect version validation failed: build number ${selectedBuildNumber} is stale; choose a value greater than ${latestBuildNumber}.`);
    }
    buildNumberSource = 'user';
  } else {
    selectedBuildNumber = latestBuildNumber + 1;
    buildNumberSource = 'app-store-increment';
  }

  return {
    version: selectedVersion.text,
    buildNumber: selectedBuildNumber,
    versionSource: localState && versionSource.startsWith('app-store-')
      ? versionSource.replace('app-store-', storeState ? 'orbit-history+app-store-' : 'orbit-history-')
      : versionSource,
    buildNumberSource: localState && buildNumberSource === 'app-store-increment'
      ? (storeState ? 'orbit-history+app-store-increment' : 'orbit-history-increment')
      : buildNumberSource,
    latestReleasedVersion: latestReleased?.text || null,
    latestUploadedBuildNumber: latestBuildNumber,
    openTrain: (state.openTrains || []).includes(selectedVersion.text),
    appleAppId: state.appleAppId || credentials?.appleAppId || projectConfig?.apple_app_id || projectConfig?.mobile?.ios?.apple_app_id || null,
    reconciliationWarning,
  };
}

// ── Public API ──────────────────────────────────────────────

function configuredAppleAppId(projectConfig) {
  const raw =
    projectConfig?.mobile?.ios?.apple_app_id
    ?? projectConfig?.apple_app_id
    ?? projectConfig?.appleAppId
    ?? '';
  return String(raw).trim() || null;
}

/**
 * Combined app status: latest build + current app store version state.
 */
export async function appstoreStatus(projectConfig) {
  const appleId = configuredAppleAppId(projectConfig);
  if (!appleId) throw ascError('NOT_CONFIGURED', 'apple_app_id not set in project config.');

  const [buildsData, versionsData] = await Promise.all([
    ascFetch(`/v1/builds?filter[app]=${encodeURIComponent(appleId)}&sort=-uploadedDate&limit=1`, projectConfig),
    ascFetch(`/v1/appStoreVersions?filter[app]=${encodeURIComponent(appleId)}&filter[platform]=IOS`, projectConfig),
  ]);

  const latestBuild = (buildsData.data || [])[0];
  const build = latestBuild ? {
    version: latestBuild.attributes?.version || null,
    buildNumber: latestBuild.attributes?.buildNumber || null,
    processingState: latestBuild.attributes?.processingState || null,
    uploadedDate: latestBuild.attributes?.uploadedDate || null,
    expirationDate: latestBuild.attributes?.expirationDate || null,
  } : null;

  const versions = (versionsData.data || []).map(v => ({
    versionString: v.attributes?.versionString || null,
    appStoreState: v.attributes?.appStoreState || null,
    releaseType: v.attributes?.releaseType || null,
    createdDate: v.attributes?.createdDate || null,
  }));

  return { apple_app_id: appleId, latest_build: build, app_store_versions: versions };
}

/**
 * List recent TestFlight builds.
 */
export async function appstoreBuilds(projectConfig, limit = 5) {
  const appleId = configuredAppleAppId(projectConfig);
  if (!appleId) throw ascError('NOT_CONFIGURED', 'apple_app_id not set in project config.');

  const safeLimit = Math.min(Math.max(1, limit || 5), 25);
  const data = await ascFetch(
    `/v1/builds?filter[app]=${encodeURIComponent(appleId)}&sort=-uploadedDate&limit=${safeLimit}`,
    projectConfig,
  );

  return (data.data || []).map(b => ({
    version: b.attributes?.version || null,
    buildNumber: b.attributes?.buildNumber || null,
    uploadedDate: b.attributes?.uploadedDate || null,
    processingState: b.attributes?.processingState || null,
    usesNonExemptEncryption: b.attributes?.usesNonExemptEncryption ?? null,
  }));
}
