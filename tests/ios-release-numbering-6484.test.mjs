import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  deriveIosReleaseStateFromHistory,
  queryIosReleaseState,
  resolveIosBundleIdentifier,
  resolveIosReleaseNumbers,
} from '../src/appstore.js';

function storeState(overrides = {}) {
  return {
    appleAppId: '123456789',
    latestReleased: { version: '1.2.40', state: 'READY_FOR_SALE' },
    releasedVersions: [{ version: '1.2.40', state: 'READY_FOR_SALE' }],
    openTrains: [],
    uploadedBuilds: [{ version: '1.2.40', buildNumber: 29 }],
    latestUploadedBuildNumber: 29,
    ...overrides,
  };
}

test('App Store defaults resolve released 1.2.40/build 29 to 1.2.41/build 30', async () => {
  const result = await resolveIosReleaseNumbers({ query: async () => storeState() });
  assert.deepEqual(
    { version: result.version, buildNumber: result.buildNumber, versionSource: result.versionSource, buildNumberSource: result.buildNumberSource },
    { version: '1.2.41', buildNumber: 30, versionSource: 'app-store-patch-increment', buildNumberSource: 'app-store-increment' },
  );
});

test('explicit valid iOS version and build number bypass App Store history', async () => {
  let queryCalls = 0;
  const result = await resolveIosReleaseNumbers({
    requestedVersion: '1.3.0',
    requestedBuildNumber: '42',
    query: async () => { queryCalls += 1; throw new Error('must not query'); },
  });
  assert.equal(result.version, '1.3.0');
  assert.equal(result.buildNumber, 42);
  assert.equal(result.versionSource, 'user');
  assert.equal(result.buildNumberSource, 'user');
  assert.equal(queryCalls, 0);
});

test('malformed explicit values still fail locally without querying Apple', async (t) => {
  const cases = [
    { name: 'malformed version', version: '1.2', build: 30, message: /expected X\.Y\.Z/ },
    { name: 'malformed build', version: '1.2.41', build: '29.1', message: /expected a positive integer/ },
  ];
  for (const fixture of cases) {
    await t.test(fixture.name, async () => {
      await assert.rejects(resolveIosReleaseNumbers({
        requestedVersion: fixture.version,
        requestedBuildNumber: fixture.build,
        query: async () => storeState(),
      }), fixture.message);
    });
  }
});

test('the derived patch reuses an existing open train but still increments the global uploaded build', async () => {
  const result = await resolveIosReleaseNumbers({
    query: async () => storeState({
      openTrains: ['1.2.41'],
      uploadedBuilds: [
        { version: '1.2.40', buildNumber: 29 },
        { version: '1.2.41', buildNumber: 34 },
      ],
      latestUploadedBuildNumber: 34,
    }),
  });
  assert.equal(result.version, '1.2.41');
  assert.equal(result.versionSource, 'app-store-open-train');
  assert.equal(result.buildNumber, 35);
  assert.equal(result.openTrain, true);
});

test('App Store auth or network failures fall back to Orbit confirmed history', async () => {
  const result = await resolveIosReleaseNumbers({
    localState: storeState(),
    query: async () => { throw Object.assign(new Error('network unavailable'), { code: 'API_ERROR' }); },
  });
  assert.equal(result.version, '1.2.41');
  assert.equal(result.buildNumber, 30);
  assert.equal(result.versionSource, 'orbit-history-patch-increment');
  assert.equal(result.buildNumberSource, 'orbit-history-increment');
  assert.match(result.reconciliationWarning, /network unavailable/);
});

test('Orbit history uses only completed uploads and the stamped project as a conservative floor', async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-ios-local-ledger-'));
  const xcodeProject = join(projectRoot, 'ios', 'App', 'App.xcodeproj');
  mkdirSync(xcodeProject, { recursive: true });
  writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ version: '1.2.40' }), 'utf8');
  writeFileSync(join(xcodeProject, 'project.pbxproj'), 'MARKETING_VERSION = 1.2.40;\nCURRENT_PROJECT_VERSION = 30;\n', 'utf8');
  try {
    const state = deriveIosReleaseStateFromHistory([
      { version: '1.2.39', build_number: 29, upload_outcome: 'upload-completed' },
      { version: '9.9.9', build_number: 999, upload_outcome: 'upload-failed' },
    ], { projectRoot });
    assert.equal(state.latestReleased.version, '1.2.40');
    assert.equal(state.latestReleased.state, 'ORBIT_PROJECT_FLOOR');
    assert.equal(state.latestUploadedBuildNumber, 30);
    assert.doesNotMatch(JSON.stringify(state), /9\.9\.9|999/);
    const resolved = await resolveIosReleaseNumbers({
      localState: state,
      query: async () => { throw Object.assign(new Error('Apple metadata denied'), { code: 'AUTH_FAILED' }); },
    });
    assert.equal(resolved.version, '1.2.41');
    assert.equal(resolved.buildNumber, 31);

    const taggedSourceRelease = await resolveIosReleaseNumbers({
      requestedVersion: '1.2.40',
      localState: state,
      query: async () => { throw Object.assign(new Error('Apple metadata denied'), { code: 'AUTH_FAILED' }); },
    });
    assert.equal(taggedSourceRelease.version, '1.2.40');
    assert.equal(taggedSourceRelease.buildNumber, 31);
    assert.equal(taggedSourceRelease.versionSource, 'user');
    assert.match(taggedSourceRelease.reconciliationWarning, /Apple metadata denied/);
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('mocked App Store responses map released versions, open trains, and relationship-backed build numbers', async () => {
  const requested = [];
  const request = async (path) => {
    requested.push(path);
    if (path.startsWith('/v1/appStoreVersions')) return {
      data: [{ id: 'store-1', type: 'appStoreVersions', attributes: { versionString: '1.2.40', appStoreState: 'READY_FOR_SALE' } }],
    };
    if (path.startsWith('/v1/preReleaseVersions')) return {
      data: [
        { id: 'train-closed', type: 'preReleaseVersions', attributes: { version: '1.2.40', platform: 'IOS' } },
        { id: 'train-open', type: 'preReleaseVersions', attributes: { version: '1.2.41', platform: 'IOS' } },
      ],
    };
    if (path.startsWith('/v1/builds')) return {
      data: [{
        id: 'build-29', type: 'builds', attributes: { version: '29', uploadedDate: '2026-08-15T12:00:00Z' },
        relationships: { preReleaseVersion: { data: { id: 'train-closed', type: 'preReleaseVersions' } } },
      }],
      included: [{ id: 'train-closed', type: 'preReleaseVersions', attributes: { version: '1.2.40', platform: 'IOS' } }],
    };
    throw new Error(`Unexpected App Store path ${path}`);
  };
  const state = await queryIosReleaseState({ credentials: { appleAppId: '123456789' }, request });
  assert.equal(state.latestReleased.version, '1.2.40');
  assert.deepEqual(state.openTrains, ['1.2.41']);
  assert.equal(state.latestUploadedBuildNumber, 29);
  assert.equal(state.uploadedBuilds[0].version, '1.2.40');
  assert.equal(requested.length, 3);
});

test('legacy iOS projects discover exactly one App Store app by bundle ID and persist its numeric ID', async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-legacy-ios-app-id-'));
  const projectConfig = {
    path: projectRoot,
    mobile: { ios: {} },
    appstore_key_path: '/unused-in-mocked-request.p8',
  };
  const requested = [];
  const persisted = [];
  writeFileSync(join(projectRoot, 'capacitor.config.ts'), "export default { appId: 'com.sivants.hereforit' };\n", 'utf8');
  const request = async path => {
    requested.push(path);
    if (path.startsWith('/v1/apps?')) return {
      data: [{ id: '9876543210', type: 'apps', attributes: { name: 'HereForIt', bundleId: 'com.sivants.hereforit' } }],
    };
    if (path.startsWith('/v1/appStoreVersions')) return {
      data: [{ id: 'store-1', type: 'appStoreVersions', attributes: { versionString: '1.2.40', appStoreState: 'READY_FOR_SALE' } }],
    };
    if (path.startsWith('/v1/preReleaseVersions')) return { data: [] };
    if (path.startsWith('/v1/builds')) return {
      data: [{ id: 'build-29', type: 'builds', attributes: { version: '29' } }],
    };
    throw new Error(`Unexpected App Store path ${path}`);
  };
  try {
    const result = await resolveIosReleaseNumbers({
      projectConfig,
      projectRoot,
      credentials: { keyPath: 'mock', keyId: 'mock', issuerId: 'mock' },
      request,
      query: options => queryIosReleaseState({ ...options, request }),
      persistAppleAppId: value => persisted.push(value),
    });
    assert.equal(projectConfig.mobile.ios.apple_app_id, '9876543210');
    assert.deepEqual(persisted, [{ appleAppId: '9876543210', bundleId: 'com.sivants.hereforit' }]);
    assert.equal(result.appleAppId, '9876543210');
    assert.equal(result.version, '1.2.41');
    assert.equal(result.buildNumber, 30);
    assert.equal(requested.filter(path => path.startsWith('/v1/apps?')).length, 1);
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('bundle identifier discovery falls back to the Xcode project without a shell', () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-xcode-bundle-id-'));
  const xcodeProject = join(projectRoot, 'ios', 'App', 'App.xcodeproj');
  mkdirSync(xcodeProject, { recursive: true });
  writeFileSync(join(xcodeProject, 'project.pbxproj'), 'PRODUCT_BUNDLE_IDENTIFIER = com.sivants.hereforit;\n', 'utf8');
  try {
    assert.equal(resolveIosBundleIdentifier({ projectConfig: {}, projectRoot }), 'com.sivants.hereforit');
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('App Store app discovery gives precise zero-match and ambiguity diagnostics', async (t) => {
  for (const fixture of [
    { name: 'zero matches', apps: [], expected: /no App Store Connect app matches iOS bundle identifier com\.sivants\.hereforit.*Builds > Build settings > iOS release/s },
    {
      name: 'multiple matches',
      apps: [
        { id: '111', type: 'apps', attributes: { name: 'HereForIt A', bundleId: 'com.sivants.hereforit' } },
        { id: '222', type: 'apps', attributes: { name: 'HereForIt B', bundleId: 'com.sivants.hereforit' } },
      ],
      expected: /returned 2 apps.*HereForIt A \(111\).*HereForIt B \(222\).*mobile\.ios\.apple_app_id/s,
    },
  ]) {
    await t.test(fixture.name, async () => {
      await assert.rejects(queryIosReleaseState({
        projectConfig: { mobile: { ios: { bundle_id: 'com.sivants.hereforit' } } },
        credentials: { keyPath: 'mock', keyId: 'mock', issuerId: 'mock' },
        request: async path => path.startsWith('/v1/apps?') ? { data: fixture.apps } : { data: [] },
      }), fixture.expected);
    });
  }
});

test('malformed store marketing versions fail closed', async () => {
  const request = async (path) => {
    if (path.startsWith('/v1/appStoreVersions')) return {
      data: [{ id: 'bad', type: 'appStoreVersions', attributes: { versionString: 'release-40', appStoreState: 'READY_FOR_SALE' } }],
    };
    return { data: [] };
  };
  await assert.rejects(
    queryIosReleaseState({ credentials: { appleAppId: '123456789' }, request }),
    /malformed approved\/released marketing version 'release-40'/,
  );
});

test('both active runners resolve App Store numbers before preparation and transport/persistence fields stay wired', () => {
  const legacy = readFileSync(new URL('../src/build-runner.js', import.meta.url), 'utf8');
  const dispatch = readFileSync(new URL('../src/modules/build-runner.js', import.meta.url), 'utf8');
  const relay = readFileSync(new URL('../src/modules/remote-build-client.js', import.meta.url), 'utf8');
  const route = readFileSync(new URL('../src/routes/release.js', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const api = readFileSync(new URL('../orbit-mobile/src/services/api.ts', import.meta.url), 'utf8');
  const ui = readFileSync(new URL('../orbit-mobile/src/components/ProjectDetail.tsx', import.meta.url), 'utf8');
  const queue = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');

  assert.ok(legacy.indexOf('await resolver({') < legacy.indexOf('runMobileReleasePipeline({'));
  assert.ok(dispatch.indexOf('await iosReleaseNumbering({') < dispatch.indexOf("const rootVerifyRecord = config.commandRecords?.verify"));
  assert.match(legacy, /localState: getLocalIosReleaseState/);
  assert.match(legacy, /upload_outcome = 'upload-completed'/);
  assert.match(dispatch, /localState: getLocalIosReleaseState/);
  assert.match(dispatch, /upload_outcome = 'upload-completed'/);
  assert.match(relay, /buildNumber,/);
  assert.match(route, /buildNumber: req\.body\?\.buildNumber/);
  assert.match(server, /requestedBuildNumber: msg\.buildNumber/);
  assert.match(api, /numbers: \{ version\?: string; buildNumber\?: string \}/);
  assert.match(ui, /iOS release numbers/);
  assert.match(ui, /Resolved iOS/);
  assert.match(queue, /build_number\s+INTEGER/);
});
