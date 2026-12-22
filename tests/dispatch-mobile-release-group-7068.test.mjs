import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { ANDROID_TARGETS, IOS_TARGET, detectReleaseTargets } from '../src/modules/release-detect.js';
import { normalizeReleaseConfig } from '../src/modules/release-config.js';
import { normalizeNodeSyncStatus } from '../src/node-sync-status.js';

const dashboardSource = await import('node:fs').then(({ readFileSync }) => readFileSync(join(process.cwd(), 'src/dashboard.html'), 'utf8'));

function extractFunction(source, name) {
  const match = new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `missing ${name}`);
  const open = source.indexOf('{', match.index);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}' && --depth === 0) return source.slice(match.index, index + 1).replace(/^export\s+/, '');
  }
  throw new Error(`unterminated ${name}`);
}

function mobileConfig() {
  return {
    targets: {
      'android-debug': { label: 'Debug APK', platform: 'win', kind: 'apk', storeBound: false },
      'android-release-apk': { label: 'Release APK', platform: 'win', kind: 'apk', storeBound: false },
      'android-release-aab': { label: 'Release AAB', platform: 'win', kind: 'aab', storeBound: true, autoUpload: true },
      'ios-release': { label: 'iOS Release', platform: 'mac', kind: 'ipa', storeBound: true },
    },
  };
}

function loadReleaseActions(state, config, starts, fetches = []) {
  const context = {
    Array,
    Date,
    Map,
    Object,
    Promise,
    Set,
    String,
    _pbState: () => state,
    // These fan-out fixtures start after readiness has passed.
    _pbReadinessBlocked: () => false,
    _pbLaneReadinessBlocker: () => null,
    _pbPanelEl: () => null,
    _pbRenderBuilds: () => {},
    _pbBuildsConfig: () => config,
    _pbRefreshNodes: async () => true,
    _pbLocalPlatform: () => 'win',
    _pbNormalizeNodePlatform: value => value,
    _pbPlatformName: value => ({ win: 'Windows', mac: 'macOS' })[value] || value,
    _pbSelectedVersion: () => '1.2.3',
    _pbFetchJson: async (url, options = {}) => {
      const body = options.body ? JSON.parse(options.body) : null;
      fetches.push({ url, body });
      if (url.startsWith('/release/version/')) return { ok: true, versionCommit: 'a'.repeat(40), tag: 'v1.2.3' };
      return { ok: true };
    },
    _pbStartLaneBuild: async (_cKey, _slug, lane, uploadIntent, requestedVersion) => {
      starts.push({ target: lane.targetId, uploadIntent, requestedVersion });
      return { id: lane.targetId };
    },
    _pbStartFailureForLane: (lane, error) => ({ target: lane.targetId, code: error.code, message: error.message || error.code }),
  };
  return vm.runInNewContext([
    extractFunction(dashboardSource, '_pbStoreMobileTargetIds'),
    extractFunction(dashboardSource, '_pbReleaseSyncState'),
    extractFunction(dashboardSource, '_pbReleaseLaneFailureCode'),
    extractFunction(dashboardSource, '_pbResolveLanes'),
    extractFunction(dashboardSource, 'pdBuildsBuildAll'),
    '({ _pbStoreMobileTargetIds, pdBuildsBuildAll })',
  ].join('\n'), context);
}

test('built-in mobile target definitions carry distribution intent without label matching', () => {
  assert.deepEqual(ANDROID_TARGETS.map(target => [target.id, target.storeBound]), [
    ['android-debug', false],
    ['android-release-apk', false],
    ['android-release-aab', true],
  ]);
  assert.equal(IOS_TARGET.storeBound, true);

  const root = mkdtempSync(join(tmpdir(), 'orbit-release-detect-'));
  try {
    mkdirSync(join(root, 'android'));
    mkdirSync(join(root, 'ios'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { build: 'vite build' }, dependencies: { '@capacitor/cli': '1' } }));
    const proposals = Object.fromEntries(detectReleaseTargets(root).proposals.map(entry => [entry.id, entry.proposal]));
    assert.equal(proposals['android-debug'].storeBound, false);
    assert.equal(proposals['android-release-apk'].storeBound, false);
    assert.equal(proposals['android-release-aab'].storeBound, true);
    assert.equal(proposals['ios-release'].storeBound, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('project target configuration preserves a store-bound override', () => {
  const config = normalizeReleaseConfig({
    displayName: 'Sideloaded mobile app',
    targets: {
      apk: { label: 'Distribution binary', platform: 'win', buildCommand: 'npm run apk', artifacts: ['dist/app.apk'], kind: 'apk', storeBound: true },
      aab: { label: 'Play package', platform: 'win', buildCommand: 'npm run aab', artifacts: ['dist/app.aab'], kind: 'aab', storeBound: false },
    },
  });
  assert.equal(config.enabled, true, config.details?.join('\n'));
  assert.equal(config.config.targets.apk.storeBound, true);
  assert.equal(config.config.targets.aab.storeBound, false);

  const legacyIntent = normalizeReleaseConfig({
    displayName: 'Existing mobile app',
    targets: {
      apk: { label: 'APK', platform: 'win', buildCommand: 'npm run apk', artifacts: ['dist/app.apk'], kind: 'apk' },
      aab: { label: 'AAB', platform: 'win', buildCommand: 'npm run aab', artifacts: ['dist/app.aab'], kind: 'aab' },
      ios: { label: 'iOS', platform: 'mac', kind: 'ipa' },
    },
  });
  assert.equal(legacyIntent.enabled, true, legacyIntent.details?.join('\n'));
  assert.equal(legacyIntent.config.targets.apk.storeBound, undefined);
  assert.equal(legacyIntent.config.targets.aab.storeBound, true);
  assert.equal(legacyIntent.config.targets.ios.storeBound, true);
});

test('Build All Release selects only store-classified mobile targets and fans out across nodes', async () => {
  const config = mobileConfig();
  const state = {
    buildAllPending: false,
    buildStartFailures: [],
    nodes: [
      { nodeId: 'local', nodeLabel: 'This machine', platform: 'win', online: true, isLocal: true },
      { nodeId: 'mac-1', nodeLabel: 'Mac mini', platform: 'mac', online: true, syncState: normalizeNodeSyncStatus({
        currentHead: 'a'.repeat(40), originHead: 'a'.repeat(40), processHead: 'a'.repeat(40),
        behind: 0, reportedAt: '2026-08-09T12:00:00Z',
      }, { now: Date.parse('2026-08-09T12:00:00Z') }) },
    ],
    builds: [],
  };
  const starts = [];
  const fetches = [];
  const actions = loadReleaseActions(state, config, starts, fetches);
  const targetIds = actions._pbStoreMobileTargetIds(config);
  assert.deepEqual(JSON.parse(JSON.stringify(targetIds)), ['android-release-aab', 'ios-release']);
  await actions.pdBuildsBuildAll('card', 'hereforit', targetIds, 'upload', true);
  assert.deepEqual(JSON.parse(JSON.stringify(starts)), [
    { target: 'android-release-aab', uploadIntent: 'upload', requestedVersion: '1.2.3' },
    { target: 'ios-release', uploadIntent: 'upload', requestedVersion: '1.2.3' },
  ]);
  const preflight = fetches.find(item => item.url === '/release/release-group-preflight/hereforit');
  assert.ok(preflight, 'release group must run the cross-node preflight before starting lanes');
  assert.deepEqual(preflight.body.participants.map(item => [item.target, item.nodeId]), [
    ['android-release-aab', 'local'],
    ['ios-release', 'mac-1'],
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(state.buildStartFailures)), []);
});

test('desktop selection and existing Build all behavior remain unchanged', async () => {
  const config = { targets: {
    installer: { label: 'Windows installer', platform: 'win', kind: 'installer' },
    dmg: { label: 'macOS DMG', platform: 'mac', kind: 'dmg' },
  } };
  const state = {
    buildAllPending: false,
    buildStartFailures: [],
    nodes: [
      { nodeId: 'local', nodeLabel: 'This machine', platform: 'win', online: true, isLocal: true },
      { nodeId: 'mac-1', nodeLabel: 'Mac mini', platform: 'mac', online: true },
    ],
    builds: [],
  };
  const starts = [];
  const fetches = [];
  const actions = loadReleaseActions(state, config, starts, fetches);
  assert.deepEqual(JSON.parse(JSON.stringify(actions._pbStoreMobileTargetIds(config))), []);
  await actions.pdBuildsBuildAll('card', 'orbit');
  assert.deepEqual(JSON.parse(JSON.stringify(starts.map(item => item.target))), ['installer', 'dmg']);
  assert.equal(fetches.some(item => item.url.includes('release-group-preflight')), false, 'desktop Build all must remain outside the release-group preflight');
});

test('Build All Release reports an unknown-sync target instead of silently omitting it', async () => {
  const config = mobileConfig();
  const state = {
    buildAllPending: false,
    buildStartFailures: [],
    nodes: [
      { nodeId: 'local', nodeLabel: 'This machine', platform: 'win', online: true, isLocal: true },
      { nodeId: 'mac-1', nodeLabel: 'Mac mini', platform: 'mac', online: true, syncState: 'unknown' },
    ],
    builds: [],
  };
  const starts = [];
  const actions = loadReleaseActions(state, config, starts);
  await actions.pdBuildsBuildAll('card', 'hereforit', actions._pbStoreMobileTargetIds(config), 'build_only', true);
  assert.deepEqual(JSON.parse(JSON.stringify(starts.map(item => item.target))), []);
  assert.deepEqual(JSON.parse(JSON.stringify(state.buildStartFailures)), [{
    target: 'ios-release',
    code: 'sync_unknown',
    message: 'sync_unknown',
    releaseOnly: true,
    uploadIntent: 'build_only',
  }]);
});

test('release preflight blocks unsafe reporter snapshots before any build or version staging', async () => {
  const now = Date.parse('2026-08-09T12:00:00Z');
  const current = { currentHead: 'a'.repeat(40), originHead: 'a'.repeat(40), processHead: 'a'.repeat(40), behind: 0, reportedAt: '2026-08-09T12:00:00Z' };
  for (const [expected, snapshot] of [
    ['not_running', {}],
    ['not_running', { ...current, reportedAt: '2026-08-09T11:58:00Z' }],
    ['unknown', { ...current, originHead: null }],
    ['behind', { ...current, originHead: 'b'.repeat(40), behind: 1 }],
    ['divergence', { ...current, originHead: 'b'.repeat(40), behind: 1, comparisonKind: 'canonical' }],
    ['different', { ...current, originHead: 'b'.repeat(40) }],
    ['pulled_not_restarted', { ...current, processHead: 'b'.repeat(40) }],
  ]) {
    const syncState = normalizeNodeSyncStatus(snapshot, { now });
    assert.equal(syncState.state, expected);
    const state = { buildAllPending: false, buildStartFailures: [], builds: [], nodes: [
      { nodeId: 'local', platform: 'win', online: true, isLocal: true },
      { nodeId: 'mac-1', platform: 'mac', online: true, syncState },
    ] };
    const starts = [], fetches = [];
    const actions = loadReleaseActions(state, mobileConfig(), starts, fetches);
    await actions.pdBuildsBuildAll('card', 'hereforit', actions._pbStoreMobileTargetIds(mobileConfig()), 'build_only', true);
    assert.equal(starts.length, 0, expected);
    assert.equal(fetches.length, 0, expected);
    assert.equal(state.buildStartFailures[0]?.code, 'sync_unknown', expected);
  }
});

test('release upload is a visible, explicit user choice', () => {
  const choice = extractFunction(dashboardSource, 'pdBuildsBuildAllRelease');
  const confirm = extractFunction(dashboardSource, 'pdBuildsConfirmAllRelease');
  assert.match(choice, /Build only/);
  assert.match(choice, /Build &amp; upload/);
  assert.match(confirm, /uploadIntent === 'upload' \? 'upload' : 'build_only'/);
});
