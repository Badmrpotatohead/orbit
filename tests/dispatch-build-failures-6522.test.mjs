import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const repoRoot = resolve(import.meta.dirname, '..');
const clientSource = readFileSync(resolve(repoRoot, 'src/modules/remote-build-client.js'), 'utf8');
const dashboardSource = readFileSync(resolve(repoRoot, 'src/dashboard.html'), 'utf8');
const serverSource = readFileSync(resolve(repoRoot, 'src/server.js'), 'utf8');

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

function remoteFailure(code, diagnostic = '') {
  const mapStart = clientSource.indexOf('const REMOTE_BUILD_FAILURE_MESSAGES =');
  const mapEnd = clientSource.indexOf('\n};\n\nexport function remoteBuildStartFailure', mapStart) + 3;
  const codeText = [
    extractFunction(clientSource, 'redactRemoteBuildText'),
    clientSource.slice(mapStart, mapEnd),
    extractFunction(clientSource, 'remoteBuildStartFailure'),
    `remoteBuildStartFailure(${JSON.stringify(code)}, ${JSON.stringify(diagnostic)});`,
  ].join('\n');
  return vm.runInNewContext(codeText, {});
}

function dashboardFailure(lane, error) {
  const code = [
    "function _pbPlatformName(key) { const map = { win: 'Windows', mac: 'macOS', linux: 'Linux', android: 'Android', ios: 'iOS' }; return map[key] || String(key || 'Unknown'); }",
    extractFunction(dashboardSource, '_pbStartFailureForLane'),
    `_pbStartFailureForLane(${JSON.stringify(lane)}, ${JSON.stringify(error)});`,
  ].join('\n');
  return vm.runInNewContext(code, {});
}

test('missing Mac node and stale roster are explicit, user-safe failures', () => {
  const transport = remoteFailure('missing_node', 'token=top-secret mac-node was absent');
  assert.equal(transport.code, 'missing_node');
  assert.match(transport.message, /no longer in the node roster/i);
  assert.doesNotMatch(transport.diagnostic, /top-secret/);

  const shown = dashboardFailure({ targetId: 'mac-release', platform: 'mac', node: null, source: 'remote' }, { code: transport.code, message: transport.message });
  assert.equal(shown.target, 'mac-release');
  assert.equal(shown.nodeId, null);
  assert.equal(shown.node, 'No compatible node selected');
  assert.equal(shown.platform, 'macOS');
  assert.equal(shown.code, 'missing_node');
  assert.equal(shown.message, 'The selected build machine is no longer in the node roster.');
  assert.ok(Number.isFinite(Date.parse(shown.failedAt)));
});

test('relay send failure and timeout stay distinct in Dispatch diagnostics', () => {
  const relay = remoteFailure('relay_send_failed', 'authorization=secret-value relay rejected write');
  const timeout = remoteFailure('node_timeout', 'No acknowledgement after 15000ms');
  assert.equal(relay.code, 'relay_send_failed');
  assert.match(relay.message, /could not send.*relay/i);
  assert.doesNotMatch(relay.diagnostic, /secret-value/);
  assert.equal(timeout.code, 'node_timeout');
  assert.match(timeout.message, /timed out/i);
});

test('Build All refreshes a stale roster and retains per-target mixed results', () => {
  const buildAll = extractFunction(dashboardSource, 'pdBuildsBuildAll');
  assert.ok(buildAll.indexOf('await _pbRefreshNodes') < buildAll.indexOf('Promise.allSettled'), 'node refresh must precede remote starts');
  assert.match(buildAll, /const dispatchable = lanes\.filter\(lane => lane\.state === 'active'/);
  assert.match(buildAll, /lane\.source === 'remote' && lane\.state === 'offline'/);
  assert.match(buildAll, /_pbStartFailureForLane\(dispatchable\[index\], result\.reason\)/);
  assert.match(buildAll, /st\.buildStartFailures = \[\.\.\.unavailable, \.\.\.failures\]/);

  const local = { targetId: 'win-release', platform: 'win', node: { nodeLabel: 'This machine' }, source: 'local' };
  const remote = { targetId: 'mac-release', platform: 'mac', node: { nodeLabel: 'Mac mini' }, source: 'remote' };
  const timeout = remoteFailure('node_timeout');
  const results = [{ status: 'fulfilled' }, { status: 'rejected', reason: { code: timeout.code, message: timeout.message } }];
  const failures = results.flatMap((result, index) => result.status === 'rejected'
    ? [dashboardFailure([local, remote][index], result.reason)] : []);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].target, 'mac-release');
  assert.equal(failures[0].nodeId, null);
  assert.equal(failures[0].node, 'Mac mini');
  assert.equal(failures[0].platform, 'macOS');
  assert.equal(failures[0].code, 'node_timeout');
  assert.equal(failures[0].message, 'The build machine did not respond before the request timed out.');
  assert.ok(Number.isFinite(Date.parse(failures[0].failedAt)));

  const localFailure = dashboardFailure(local, { message: 'sensitive local process output' });
  assert.equal(localFailure.code, 'local_build_start_failed');
  assert.equal(localFailure.message, 'This machine could not start the build.');
});

test('Build All starts local targets and reports remote targets when the node roster read fails', async () => {
  const state = {
    buildAllPending: false,
    buildStartFailures: [],
    error: null,
    nodeRosterStatus: 'available',
    nodes: [
      { nodeId: 'local', nodeLabel: 'This machine', platform: 'win', online: true, isLocal: true },
      { nodeId: 'mac-1', nodeLabel: 'Mac mini', platform: 'mac', online: true },
    ],
    builds: [],
  };
  const starts = [];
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
    _pbPanelStillCurrent: () => true,
    _pbLocalPlatform: () => 'win',
    _pbNormalizeNodePlatform: platform => platform,
    _pbPlatformName: platform => ({ win: 'Windows', mac: 'macOS' })[platform] || platform,
    _pbRenderBuilds: () => {},
    _pbBuildsConfig: () => ({ targets: {
      'win-release': { platform: 'win' },
      'mac-release': { platform: 'mac' },
    } }),
    _pbSelectedVersion: () => '7.8.9',
    _pbFetchJson: async () => ({ ok: true }),
    _pbStartLaneBuild: async (_cKey, _slug, lane) => { starts.push(lane.targetId); },
    fetch: async () => { throw new Error('Node roster request failed'); },
  };
  const actions = vm.runInNewContext([
    extractFunction(dashboardSource, '_pbLaneReadinessBlocker'),
    extractFunction(dashboardSource, '_pbErrorMessage'),
    extractFunction(dashboardSource, '_pbStartFailureForLane'),
    extractFunction(dashboardSource, '_pbRefreshNodes'),
    extractFunction(dashboardSource, '_pbResolveLanes'),
    extractFunction(dashboardSource, 'pdBuildsBuildAll'),
    '({ _pbRefreshNodes, pdBuildsBuildAll })',
  ].join('\n'), context);

  assert.equal(await actions._pbRefreshNodes('card', 'orbit', null), false);
  assert.equal(state.nodeRosterStatus, 'unavailable');
  assert.equal(state.nodes.length, 2, 'failed refresh must not replace the last successful roster');

  await actions.pdBuildsBuildAll('card', 'orbit');

  assert.deepEqual(starts, ['win-release']);
  assert.equal(state.error, null);
  assert.deepEqual(JSON.parse(JSON.stringify(state.buildStartFailures)), [{
    target: 'mac-release',
    nodeId: 'mac-1',
    node: 'Mac mini',
    platform: 'macOS',
    code: 'remote_readiness_failed',
    failedAt: state.buildStartFailures[0].failedAt,
    message: 'Mac mini: readiness unknown; node is unavailable.',
  }]);
  assert.equal(state.buildStartFailures[0].code, 'remote_readiness_failed');
});

test('retry refreshes node state and Mac relay health is separate from sync state', () => {
  const retry = extractFunction(dashboardSource, 'pdBuildsRetryFailed');
  assert.match(retry, /pdBuildsBuildAll\(cKey, slug, targets\)/);
  const buildAll = extractFunction(dashboardSource, 'pdBuildsBuildAll');
  assert.match(buildAll, /await _pbRefreshNodes\(cKey, slug, el\)/);
  assert.match(dashboardSource, /Relay: \$\{esc\(relayText \+ secondary\)\}/);
  assert.match(dashboardSource, /Sync: \$\{esc\(syncText\)\}/);
  assert.match(serverSource, /SUBDOMAIN_TAKEN/);
  assert.match(serverSource, /The Mac relay connection is being used elsewhere/);
});

test('Retry Failed rebuilds a target that failed mid-run, and says so when nothing failed', async () => {
  const lanes = [
    { targetId: 'win', platform: 'win', state: 'active', source: 'local', config: {} },
    { targetId: 'mac', platform: 'mac', state: 'active', source: 'remote', config: {}, node: { nodeId: 'mac-1' } },
  ];
  // Newest first, as _pbSortBuildRows orders them: Windows failed in release
  // tests after an older success of another version; the Mac succeeded.
  const state = {
    buildAllPending: false, buildStartFailures: [], lanes, error: null,
    builds: [
      { target: 'win', version: '2.163.77', status: 'failed' },
      { target: 'mac', version: '2.163.77', status: 'succeeded' },
      { target: 'win', version: '2.163.70', status: 'succeeded' },
    ],
  };
  const attempts = [];
  const context = {
    Promise, Set, Array, String, Map,
    _pbState: () => state,
    _pbReadinessBlocked: () => false,
    _pbLaneReadinessBlocker: () => null,
    _pbPanelEl: () => null,
    _pbRenderBuilds: () => {},
    _pbBuildsConfig: () => ({}),
    _pbRefreshNodes: async () => true,
    _pbResolveLanes: () => lanes,
    _pbSelectedVersion: () => '2.163.77',
    _pbFetchJson: async () => ({ ok: true, recorded: true }),
    _pbStartLaneBuild: async (_cKey, _slug, lane, _uploadIntent, requestedVersion) => {
      attempts.push({ target: lane.targetId, requestedVersion });
      return { id: `${lane.targetId}-build` };
    },
    _pbStartFailureForLane: (lane, error) => ({ target: lane.targetId, message: error.message }),
    _pbVisibleBuildStartFailures: st => st.buildStartFailures,
  };
  const actions = vm.runInNewContext([
    extractFunction(dashboardSource, 'pdBuildsBuildAll'),
    extractFunction(dashboardSource, 'pdBuildsRetryFailed'),
    '({ pdBuildsRetryFailed })',
  ].join('\n'), context);

  await actions.pdBuildsRetryFailed('card', 'orbit');
  assert.deepEqual(attempts, [{ target: 'win', requestedVersion: '2.163.77' }], 'only the failed target, on the same version');

  state.builds.unshift({ target: 'win', version: '2.163.77', status: 'succeeded' });
  await actions.pdBuildsRetryFailed('card', 'orbit');
  assert.equal(attempts.length, 1, 'nothing more to retry');
  assert.match(state.error, /Nothing to retry/);
});

test('Build All records one selected version before fan-out and Retry Failed reuses it', async () => {
  const lanes = [
    { targetId: 'win-release', platform: 'win', state: 'active', source: 'local', config: {} },
    { targetId: 'mac-release', platform: 'mac', state: 'active', source: 'remote', config: {}, node: { nodeId: 'mac-1' } },
  ];
  const state = { buildAllPending: false, buildStartFailures: [], lanes };
  const attempts = [];
  const versionRecords = [];
  let failMacOnce = true;
  const context = {
    Promise,
    Set,
    Array,
    String,
    _pbState: () => state,
    // These fan-out fixtures start after readiness has passed.
    _pbReadinessBlocked: () => false,
    _pbLaneReadinessBlocker: () => null,
    _pbPanelEl: () => null,
    _pbRenderBuilds: () => {},
    _pbBuildsConfig: () => ({}),
    _pbRefreshNodes: async () => true,
    _pbResolveLanes: () => lanes,
    _pbSelectedVersion: () => '7.8.9',
    _pbFetchJson: async (url, options) => {
      versionRecords.push({ url, version: JSON.parse(options.body).version });
      return { ok: true, recorded: true, versionCommit: 'a'.repeat(40) };
    },
    _pbStartLaneBuild: async (_cKey, _slug, lane, _uploadIntent, requestedVersion) => {
      attempts.push({ target: lane.targetId, requestedVersion });
      if (lane.targetId === 'mac-release' && failMacOnce) {
        failMacOnce = false;
        throw new Error('relay failed');
      }
      return { id: `${lane.targetId}-build` };
    },
    _pbStartFailureForLane: (lane, error) => ({ target: lane.targetId, message: error.message }),
    _pbVisibleBuildStartFailures: st => st.buildStartFailures,
  };
  const actions = vm.runInNewContext([
    extractFunction(dashboardSource, 'pdBuildsBuildAll'),
    extractFunction(dashboardSource, 'pdBuildsRetryFailed'),
    '({ pdBuildsBuildAll, pdBuildsRetryFailed })',
  ].join('\n'), context);

  await actions.pdBuildsBuildAll('card', 'orbit');

  assert.deepEqual(versionRecords, [{ url: '/release/version/orbit', version: '7.8.9' }]);
  assert.deepEqual(attempts, [
    { target: 'win-release', requestedVersion: '7.8.9' },
    { target: 'mac-release', requestedVersion: '7.8.9' },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(state.buildStartFailures)), [{ target: 'mac-release', message: 'relay failed' }]);

  await actions.pdBuildsRetryFailed('card', 'orbit');

  assert.deepEqual(versionRecords, [
    { url: '/release/version/orbit', version: '7.8.9' },
    { url: '/release/version/orbit', version: '7.8.9' },
  ]);
  assert.deepEqual(attempts.at(-1), { target: 'mac-release', requestedVersion: '7.8.9' });
  assert.equal(state.buildStartFailures.length, 0);
  const startLane = extractFunction(dashboardSource, '_pbStartLaneBuild');
  assert.match(startLane, /version: requestedVersion \|\| _pbSelectedVersion\(cKey\)/);
  assert.match(extractFunction(dashboardSource, 'pdBuildsBuildAll'), /await _pbFetchJson\(\(releaseOnly \? '\/release\/release-group\/' : '\/release\/version\/'\)/);
});
