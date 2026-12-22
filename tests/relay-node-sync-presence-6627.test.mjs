import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { createNodeSyncStatusTracker } from '../src/node-sync-status.js';
import { mergeNodeRosterUpdate } from '../src/node-roster.js';
import { relayHeartbeatTick } from '../src/relay-client.js';

const START = Date.parse('2026-08-24T12:00:00.000Z');
const NODE_ID = 'pc-stable-node';

function fakeGit(now) {
  const head = 'a'.repeat(40);
  return async (args) => {
    const command = args.join(' ');
    if (command === 'rev-parse --abbrev-ref --symbolic-full-name @{upstream}') return { code: 0, stdout: 'origin/master\n' };
    if (command === 'rev-parse --revs-only HEAD origin/master') return { code: 0, stdout: `${head}\n${head}\n` };
    if (command === `rev-list --count ${head}..${head}`) return { code: 0, stdout: '0\n' };
    if (command === `show -s --format=%cI ${head}`) return { code: 0, stdout: `${new Date(now()).toISOString()}\n` };
    throw new Error(`unexpected git command: ${command}`);
  };
}

function dashboardSyncHelpers() {
  const source = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const start = source.indexOf('function _nodeRelayPresence(');
  const end = source.indexOf('function _nodeSyncStatusRows()', start);
  assert.ok(start >= 0 && end > start, 'dashboard sync helpers must remain discoverable');
  const context = vm.createContext({});
  vm.runInContext(`${source.slice(start, end)}\nglobalThis.result = { _nodeRelayPresence, _nodeSyncStatusView };`, context);
  return context.result;
}

function syncStatus(reportedAt) {
  return {
    currentHead: 'a'.repeat(40),
    processHead: 'a'.repeat(40),
    originHead: 'a'.repeat(40),
    behind: 0,
    reportedAt,
  };
}

test('relay ping carries advancing sync metadata across refresh intervals on one socket', async () => {
  let now = START;
  const tracker = createNodeSyncStatusTracker({
    cwd: '/repo',
    runGit: fakeGit(() => now),
    now: () => now,
  });
  const sent = [];
  let terminated = false;
  const socket = {
    readyState: 1,
    send: (payload) => sent.push(JSON.parse(payload)),
    terminate: () => { terminated = true; },
  };

  for (let interval = 0; interval < 3; interval += 1) {
    await tracker.refresh();
    const result = relayHeartbeatTick({
      socket,
      openState: 1,
      lastPongAt: START,
      nodeId: NODE_ID,
      connectionGeneration: 7,
      now: () => now,
      getSyncStatus: tracker.getStatus,
    });
    assert.equal(result.sent, true);
    now += 15_000;
  }

  assert.equal(terminated, false);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent.map((message) => message.type), ['ping', 'ping', 'ping']);
  assert.deepEqual(sent.map((message) => message.nodeMetadata.nodeId), [NODE_ID, NODE_ID, NODE_ID]);
  assert.deepEqual(sent.map((message) => message.nodeMetadata.connectionGeneration), [7, 7, 7]);
  assert.deepEqual(sent.map((message) => message.nodeMetadata.nodeSyncStatus.reportedAt), [
    '2026-08-24T12:00:00.000Z',
    '2026-08-24T12:00:15.000Z',
    '2026-08-24T12:00:30.000Z',
  ]);
});

test('heartbeat timeout still terminates the owned socket for the existing close/reconnect path', () => {
  let terminated = 0;
  let sent = 0;
  const result = relayHeartbeatTick({
    socket: {
      readyState: 1,
      send: () => { sent += 1; },
      terminate: () => { terminated += 1; },
    },
    openState: 1,
    lastPongAt: START,
    nodeId: NODE_ID,
    connectionGeneration: 7,
    now: () => START + 40_000,
    intervalMs: 15_000,
  });

  assert.deepEqual(result, { sent: false, timedOut: true });
  assert.equal(sent, 0);
  assert.equal(terminated, 1);
});

test('online stale or missing checkout metadata remains online, while offline stale is not running', () => {
  const { _nodeRelayPresence, _nodeSyncStatusView } = dashboardSyncHelpers();
  const stale = syncStatus(new Date(Date.now() - 91_000).toISOString());

  const onlineStale = _nodeSyncStatusView(stale, { online: _nodeRelayPresence({ online: true }) });
  assert.equal(onlineStale.presence, 'online');
  assert.equal(onlineStale.state, 'stale');
  assert.equal(onlineStale.label, 'ONLINE · CHECKOUT STATUS STALE');
  assert.doesNotMatch(onlineStale.label, /OFFLINE|NOT RUNNING/);
  assert.doesNotMatch(onlineStale.detail, /powered off|Orbit may be closed/i);

  const onlineMissing = _nodeSyncStatusView(null, { online: true });
  assert.equal(onlineMissing.presence, 'online');
  assert.equal(onlineMissing.state, 'unknown');
  assert.equal(onlineMissing.label, 'ONLINE · CHECKOUT STATUS UNAVAILABLE');

  const offlineStale = _nodeSyncStatusView(stale, { online: _nodeRelayPresence({ online: false }) });
  assert.equal(offlineStale.presence, 'offline');
  assert.equal(offlineStale.state, 'not_running');
  assert.equal(offlineStale.label, 'OFFLINE · NOT RUNNING');
});

test('roster refresh merges metadata into the same stable node without duplication', () => {
  const previous = [{
    schemaVersion: 1,
    nodeId: NODE_ID,
    nodeLabel: 'PC',
    online: true,
    capabilities: ['project-snapshot-v1'],
    connectionGeneration: 7,
    nodeSyncStatus: syncStatus('2026-08-24T12:00:00.000Z'),
  }];
  const refreshed = [{
    nodeId: NODE_ID,
    online: true,
    nodeSyncStatus: syncStatus('2026-08-24T12:00:30.000Z'),
  }];

  const merged = mergeNodeRosterUpdate(previous, refreshed);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].nodeId, NODE_ID);
  assert.equal(merged[0].nodeLabel, 'PC');
  assert.equal(merged[0].connectionGeneration, 7);
  assert.deepEqual(merged[0].capabilities, ['project-snapshot-v1']);
  assert.equal(merged[0].nodeSyncStatus.reportedAt, '2026-08-24T12:00:30.000Z');
});

test('dashboard renders relay presence separately from checkout freshness', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /presenceLabel: presenceLabels\[presence\]/);
  assert.match(dashboard, /syncLabel: presentation\.label/);
  assert.match(dashboard, /CHECKOUT STATUS STALE/);
  assert.match(dashboard, /view\.presenceColor/);
  assert.match(dashboard, /view\.syncLabel/);
});
