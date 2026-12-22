import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const routes = readFileSync(new URL('../src/routes/release.js', import.meta.url), 'utf8');
const remoteClient = readFileSync(new URL('../src/modules/remote-build-client.js', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function extractFunction(name) {
  const asyncStart = dashboard.indexOf(`async function ${name}(`);
  const start = asyncStart >= 0 ? asyncStart : dashboard.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} should exist`);
  const bodyStart = dashboard.indexOf(') {', start);
  assert.notEqual(bodyStart, -1, `${name} should have a function body`);
  let depth = 0;
  for (let index = bodyStart + 2; index < dashboard.length; index += 1) {
    if (dashboard[index] === '{') {
      depth += 1;
    } else if (dashboard[index] === '}') {
      depth -= 1;
      if (depth === 0) return dashboard.slice(start, index + 1);
    }
  }
  throw new Error(`Could not extract ${name}`);
}

function cancellationContext(st, fetch) {
  const context = {
    fetch,
    _pbState: () => st,
    _pbPanelEl: () => null,
    _pbRenderBuilds() {},
    _pbLoadBuilds: async () => {},
    _pbErrorMessage: (data, fallback) => data?.error || fallback,
    _pbBuildSourceNodeId: build => String(build?.sourceNodeId || (build?.source === 'remote' ? build?.targetNodeId : 'local') || 'local'),
    _pbIsRemoteBuild: build => build?.source === 'remote',
    _pbIsLiveBuild: build => ['preparing', 'running'].includes(String(build?.status || '')),
    _pbBuildKey: build => `${build?.sourceNodeId || (build?.source === 'remote' ? build?.targetNodeId : 'local') || 'local'}:${build?.id || ''}`,
    _pbTargetLabel: target => String(target),
  };
  vm.runInNewContext([
    extractFunction('_pbCancellationMessage'),
    extractFunction('pdBuildsCancelBuild'),
    extractFunction('pdBuildsCancelAll'),
  ].join('\n'), context);
  return context;
}

test('Dispatch lane Cancel covers preparing and running local and remote builds', () => {
  const laneStart = dashboard.indexOf('function _pbRenderLane');
  const laneEnd = dashboard.indexOf('function _pbLegacyAndroidCapability', laneStart);
  const lane = dashboard.slice(laneStart, laneEnd);

  assert.match(dashboard, /function _pbIsLiveBuild\(build\)[\s\S]*\['running', 'preparing'(?:, 'settling')?\]/);
  assert.match(lane, /OrbitDispatchPresentation.live\(row\)/);
  assert.match(lane, /lane\.source === 'remote'/);
  assert.match(lane, /pdBuildsCancelBuild\(/);
  assert.doesNotMatch(lane, /lane\.source === 'local' && build\?\.id/);
});

test('remote cancellation preserves honest outcomes through the relay route', () => {
  assert.match(dashboard, /\/release\/remote-build\/.*\/cancel/);
  assert.match(routes, /status: error\?\.cancellationStatus \|\| null/);
  assert.match(remoteClient, /cancellationStatus: msg\.status \|\| null/);
  assert.match(remoteClient, /cancellationCode: msg\.resultCode \|\| null/);
  assert.match(server, /resultCode: result\.code \|\| 'remote-cancel-failed'/);
  assert.match(server, /status: result\.status \|\| null/);
});

test('remote cancel wiring and Cancel all retain each lane’s confirmed or unconfirmed outcome', async () => {
  const requests = [];
  const st = {
    cancellingBuildIds: new Set(),
    laneNotices: [],
    localBuilds: [{ id: 'local-1', source: 'local', sourceNodeId: 'local', status: 'preparing' }],
    remoteBuilds: [{ id: 'remote-1', source: 'remote', sourceNodeId: 'mac-1', status: 'running' }],
    builds: [],
    activeBuilds: {},
    lanes: [
      { targetId: 'win', platform: 'win', source: 'local', build: { id: 'local-1', source: 'local', sourceNodeId: 'local', status: 'preparing' } },
      { targetId: 'mac', platform: 'mac', source: 'remote', node: { nodeId: 'mac-1' }, build: { id: 'remote-1', source: 'remote', sourceNodeId: 'mac-1', status: 'running' } },
    ],
  };
  const context = cancellationContext(st, async url => {
    requests.push(url);
    if (url.includes('remote-1')) {
      return { ok: false, json: async () => ({ ok: false, status: 'cancellation-unconfirmed', code: 'process-identity-changed' }) };
    }
    return { ok: true, json: async () => ({ ok: true, status: 'cancelled', code: 'cancelled' }) };
  });

  await context.pdBuildsCancelAll('panel', 'orbit');

  assert.deepEqual(requests, [
    '/release/build/local-1/cancel',
    '/release/remote-build/mac-1/remote-1/cancel',
  ]);
  assert.equal(st.localBuilds[0].status, 'cancelled');
  assert.equal(st.remoteBuilds[0].status, 'cancellation-unconfirmed');
  assert.ok(st.laneNotices.some(message => message.startsWith('win: Build cancelled.')));
  assert.ok(st.laneNotices.some(message => message.startsWith('mac: Orbit stopped short of a forced kill')));
  assert.equal(st.laneNotices.some(message => message.startsWith('mac: Build cancelled.')), false);
});

test('Cancel all reports each lane and cancelled rows are never publishable', () => {
  assert.match(dashboard, /function pdBuildsCancelAll\(/);
  assert.match(dashboard, /Promise\.all\(lanes\.map/);
  assert.match(dashboard, /\$\{lane\.label\}: \$\{outcome\.message\}/);
  assert.match(dashboard, /status === 'cancelled' \|\| status === 'cancellation-unconfirmed'/);
  assert.match(dashboard, /Cancelled builds cannot be published/);
});
