import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const root = resolve(import.meta.dirname, '..');
const read = path => readFileSync(resolve(root, path), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `missing ${name}`);
  const start = match.index;
  const open = source.indexOf('{', source.indexOf(')', start));
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

test('Mobile Builds selects only explicit online darwin roster nodes by canonical nodeId', () => {
  const source = read('src/modules/remote-build-client.js');
  assert.match(source, /reported === 'darwin' \|\| reported === 'mac' \|\| reported === 'macos'/);
  assert.doesNotMatch(source, /macbook|macmini|hostname guess/i);
  const findNode = extractFunction(source, 'findNode');
  const resolveNode = extractFunction(source, 'resolveNode');
  assert.match(findNode, /node\.nodeId === wanted/);
  assert.doesNotMatch(findNode, /node\.name === wanted|node\.nodeName === wanted/);
  assert.match(resolveNode, /node\?\.online \? node : null/);

  const routes = read('src/routes/release.js');
  assert.match(routes, /node\.online && node\.platform === 'darwin'/);
  assert.doesNotMatch(routes, /includes\(node\.platform\)/);
});

test('remote iOS actions use the bounded generic relay targets and receiver idempotency', () => {
  const client = read('src/modules/remote-build-client.js');
  assert.match(client, /action === 'ios-build' \|\| action === 'ios-ship'/);
  assert.match(client, /mobileActionKey\(nodeId, project, normalizedAction\)/);
  assert.match(client, /type: 'build:send'/);
  assert.match(client, /seq > sub\.highestSeq \+ 1/);
  assert.match(client, /error\.retryable = true/);
  assert.doesNotMatch(client, /fastlane\s+testflight|spawn\(|exec\(/);

  const server = read('src/server.js');
  assert.match(server, /relayBuildRequests\.get\(requestKey\)/);
  assert.match(server, /reply\(\{ type: 'build:accepted', buildId: active\.id, reused: true \}\)/);
  assert.match(server, /requestedAction && String\(msg\.platform/);
  assert.match(server, /_resolveMobileBuildAction\(config, msg\.project, requestedAction\)/);
  assert.match(server, /sourceNode = String\(msg\.sourceNodeId/);
});

test('capability discovery verifies registration, iOS sources, toolchain, lanes, and busy state', () => {
  const server = read('src/server.js');
  for (const contract of [
    /existsSync\(join\(projectRoot, 'ios'\)\)/,
    /spawnSync\('xcodebuild', \['-version'\]/,
    /spawnSync\('fastlane', \['--version'\]/,
    /_configuredFastlaneLanes\(projectRoot\)/,
    /iosProjectAvailable:/,
    /toolchainReady:/,
    /busy: !!active/,
    /iosBuildConfigured:/,
    /iosShipConfigured:/,
  ]) assert.match(server, contract);
});

test('desktop Mobile Builds recovers remote streams/history with compound identity and never fakes cancellation', () => {
  const dashboard = read('src/dashboard.html');
  assert.match(dashboard, /\/release\/remote-builds\/\$\{encodeURIComponent\(mbs\.remoteNodeId\)\}/);
  assert.match(dashboard, /remoteBuildKey: _mbRemoteBuildKey/);
  assert.match(dashboard, /data-build-key="\$\{esc\(identity\)\}"/);
  assert.match(dashboard, /if \(mbs\.building && mbs\.buildId && mbs\.remote\) _mbEnsureRemotePoll/);
  assert.match(dashboard, /Remote build — cancel unavailable/);
  assert.match(dashboard, /if \(mbs\?\.remote\) return;/);
  assert.match(dashboard, /Connect a Mac running Orbit to build for iPhone\./);
  assert.match(dashboard, /needsSelection: true/);
  assert.match(dashboard, /preferred_mac_node_id/);
  // #6053 — the Mobile Builds settings tab was removed; the nudge deep-links
  // to Integrations, which now owns the Google Play / App Store Connect keys.
  assert.match(dashboard, /Open Build Credentials/);

  const settings = read('src/modules/settings.js');
  assert.match(settings, /globalThis\.openSettingsToIntegrations = openSettingsToIntegrations/);
  assert.doesNotMatch(settings, /function openSettingsToMobileBuilds/);
  assert.doesNotMatch(settings, /case 'mobile-builds':/);
});

test('legacy mac_node_url is removed by the persisted settings migration', () => {
  const source = read('src/config.js');
  const fn = extractFunction(source, 'migrateLegacyMobileMacNodeUrl').replace('export ', '');
  const config = { projects: { hereforit: { mobile: { mac_node_url: 'https://stale.example', preferred_mac_node_id: ' mac-node ' } } } };
  const changed = vm.runInNewContext(`${fn}; migrateLegacyMobileMacNodeUrl(config)`, { config });
  assert.equal(changed, true);
  assert.equal('mac_node_url' in config.projects.hereforit.mobile, false);
  assert.equal(config.projects.hereforit.mobile.preferred_mac_node_id, 'mac-node');
  assert.match(source, /migratedLegacyMobileMacNodeUrl/);
});

test('legacy Mobile Builds write endpoints are tombstoned after the Dispatch cutover', () => {
  const server = read('src/server.js');
  const start = server.indexOf("'/api/projects/:slug/mobile-build'");
  const end = server.indexOf("app.get('/api/projects/:slug/mobile-build/:id/stream'", start);
  const route = server.slice(start, end);
  assert.match(route, /legacyMobileBuildRouteTelemetry\('\/api\/projects\/:slug\/mobile-build'\)/);
  assert.match(route, /rejectLegacyMobileReleaseStart\('\/api\/projects\/:slug\/mobile-build'\)/);
  assert.doesNotMatch(server, /new BuildRunner\s*\(/);

  const dashboard = read('src/dashboard.html');
  const renderer = extractFunction(dashboard, 'loadPdMobileBuildsContent');
  const reachable = renderer.slice(0, renderer.indexOf('\n  return;'));
  assert.match(reachable, /data-mobile-builds-mode="history-only"/);
  assert.doesNotMatch(reachable, /mbStartBuild|mbStartIosBuild|method:\s*'POST'/);
});
