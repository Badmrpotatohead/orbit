import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const repoRoot = resolve(import.meta.dirname, '..');
const dashboardSource = readFileSync(resolve(repoRoot, 'src/dashboard.html'), 'utf8');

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

function loadLaneHelpers() {
  return vm.runInNewContext([
    "function _pbPlatformName(key) { const map = { win: 'Windows', mac: 'macOS', linux: 'Linux', android: 'Android', ios: 'iOS' }; return map[key] || String(key || 'Unknown'); }",
    "function _pbNormalizeNodePlatform(value) { const p = String(value || '').toLowerCase(); if (p === 'win' || p === 'windows' || p === 'win32') return 'win'; if (p === 'mac' || p === 'macos' || p === 'darwin') return 'mac'; if (p === 'linux') return 'linux'; return p || null; }",
    "function _pbLocalPlatform() { return 'win'; }",
    extractFunction(dashboardSource, '_pbLaneInactiveCopy'),
    extractFunction(dashboardSource, '_pbResolveLanes'),
    '({ _pbLaneInactiveCopy, _pbResolveLanes })',
  ].join('\n'), { Map, String, Object, Array });
}

function macConfig() {
  return {
    targets: {
      'win-release': { platform: 'win' },
      'mac-release': { platform: 'mac' },
    },
  };
}

function resolveMacLane(nodes, extraState = {}) {
  const { _pbResolveLanes, _pbLaneInactiveCopy } = loadLaneHelpers();
  const lanes = _pbResolveLanes(macConfig(), {
    nodes,
    builds: [],
    nodeRosterStatus: 'available',
    ...extraState,
  });
  const lane = lanes.find(entry => entry.targetId === 'mac-release');
  assert.ok(lane, 'mac-release lane missing');
  return { lane, copy: _pbLaneInactiveCopy(lane), lanes };
}

const OFFLINE_COPY = 'macOS builds are not available right now — Mac mini is not connected.';

test('no matching node registered uses present-tense copy without a never claim', () => {
  const { lane, copy } = resolveMacLane([
    { nodeId: 'local', nodeLabel: 'This machine', platform: 'win', online: true, isLocal: true },
  ]);
  assert.equal(lane.state, 'missing');
  assert.equal(lane.node, null);
  assert.equal(copy.message, 'No matching macOS node is registered.');
  assert.doesNotMatch(copy.message, /never/i);
  assert.doesNotMatch(copy.message, /appear here when/i);
  assert.doesNotMatch(copy.message, /connected/i);
  assert.equal(copy.nodeLabel, 'No matching node');
});

test('matching node registered but offline keeps the original connected-style copy', () => {
  const { lane, copy } = resolveMacLane([
    { nodeId: 'local', nodeLabel: 'This machine', platform: 'win', online: true, isLocal: true },
    { nodeId: 'mac-1', nodeLabel: 'Mac mini', platform: 'mac', online: false },
  ]);
  assert.equal(lane.state, 'offline');
  assert.equal(lane.node.nodeId, 'mac-1');
  assert.equal(copy.message, OFFLINE_COPY);
  assert.equal(copy.badgeState, 'offline');
});

test('matching node registered but incompatible is its own state', () => {
  const { lane, copy } = resolveMacLane([
    { nodeId: 'local', nodeLabel: 'This machine', platform: 'win', online: true, isLocal: true },
    {
      nodeId: 'mac-1',
      nodeLabel: 'Mac mini',
      platform: 'mac',
      online: true,
      compatibilityState: 'incompatible',
    },
  ]);
  assert.equal(lane.state, 'incompatible');
  assert.equal(lane.incompatibleReason, 'incompatible');
  assert.equal(copy.message, 'Mac mini is registered but is not compatible with macOS builds.');
  assert.notEqual(copy.message, 'No matching macOS node is registered.');
  assert.notEqual(copy.message, OFFLINE_COPY);
  assert.doesNotMatch(copy.message, /never/i);
  assert.doesNotMatch(copy.message, /appear here when/i);
  assert.equal(copy.badgeState, 'incompatible');
});

test('capability and OS-version mismatches stay distinct from missing and offline', () => {
  const capability = resolveMacLane([
    { nodeId: 'local', nodeLabel: 'This machine', platform: 'win', online: true, isLocal: true },
    {
      nodeId: 'mac-1',
      nodeLabel: 'Mac mini',
      platform: 'mac',
      online: true,
      compatibilityResult: { compatible: false, code: 'capability_unsupported' },
    },
  ]);
  assert.equal(capability.lane.state, 'incompatible');
  assert.match(capability.copy.message, /does not match the capabilities required/);
  assert.notEqual(capability.copy.message, 'No matching macOS node is registered.');
  assert.notEqual(capability.copy.message, OFFLINE_COPY);

  const osVersion = resolveMacLane([
    { nodeId: 'local', nodeLabel: 'This machine', platform: 'win', online: true, isLocal: true },
    {
      nodeId: 'mac-1',
      nodeLabel: 'Mac mini',
      platform: 'mac',
      online: true,
      compatibilityResult: { compatible: false, code: 'platform_incompatible' },
    },
  ]);
  assert.equal(osVersion.lane.state, 'incompatible');
  assert.match(osVersion.copy.message, /OS version is not compatible/);
  assert.notEqual(osVersion.copy.message, capability.copy.message);
});

test('an offline registered node stays offline even when also incompatible', () => {
  const { lane, copy } = resolveMacLane([
    { nodeId: 'local', nodeLabel: 'This machine', platform: 'win', online: true, isLocal: true },
    {
      nodeId: 'mac-1',
      nodeLabel: 'Mac mini',
      platform: 'mac',
      online: false,
      compatibilityState: 'incompatible',
    },
  ]);
  assert.equal(lane.state, 'offline');
  assert.equal(copy.message, OFFLINE_COPY);
});

test('Build All and start-lane dispatch predicates are unchanged', () => {
  const buildAll = extractFunction(dashboardSource, 'pdBuildsBuildAll');
  const startLane = extractFunction(dashboardSource, '_pbStartLaneBuild');
  assert.match(buildAll, /const dispatchable = lanes\.filter\(lane => lane\.state === 'active'/);
  assert.match(buildAll, /lane\.source === 'remote' && lane\.state === 'offline' && lane\.node\?\.nodeId/);
  assert.match(startLane, /const durableOfflineTarget = lane\?\.source === 'remote' && lane\?\.state === 'offline' && lane\?\.node\?\.nodeId/);
  assert.match(startLane, /if \(!lane \|\| \(lane\.state !== 'active' && !durableOfflineTarget\)\)/);
  assert.doesNotMatch(startLane, /incompatible/);
  assert.doesNotMatch(buildAll, /incompatible/);
});
