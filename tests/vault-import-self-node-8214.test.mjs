import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const selfCheck = dashboard.match(/function _vaultNodeIsSelf\(n\) \{[\s\S]*?\n\}/)?.[0];
const relayPoll = dashboard.match(/async function _pollRelayStatus\(\) \{[\s\S]*?\n\}/)?.[0];
assert.ok(selfCheck, 'dashboard defines _vaultNodeIsSelf');
assert.ok(relayPoll, 'dashboard defines _pollRelayStatus');

function makeContext(relayStatus) {
  const context = vm.createContext({
    safeFetch: async () => relayStatus,
    _pollRemoteCliSnapshots() {},
    _renderNodeSyncStatusIndicator() {},
    _renderSidebarCheckoutIndicator() {},
    document: { querySelectorAll: () => [] },
    state: { settings: { nodeName: 'ChrisPC' } },
  });
  vm.runInContext(`
    var _relayConnected = false;
    var _relayHasApiKey = false;
    var _localNodeSyncStatus = null;
    var _localNodeName = 'ChrisPC';
    var _localRelayNodeId = null;
    var _remoteNodes = [];
    ${selfCheck}
    ${relayPoll}
    globalThis.getSelfId = () => _localRelayNodeId;
    globalThis.getNodes = () => _remoteNodes;
    globalThis.isSelf = node => _vaultNodeIsSelf(node);
  `, context);
  return context;
}

test('relay node id filters self even when its display name differs', async () => {
  const context = makeContext({
    connected: false,
    nodeId: '3e2dc03a-1234-4234-9234-123456789abc',
    nodes: [
      { name: 'Orbit-DESKTOP-HDP3E97', nodeId: '3e2dc03a-1234-4234-9234-123456789abc', online: true },
      { name: 'ChrisPC', nodeId: 'b14f7bd0-9a12-4ef5-8c16-123456789abc', online: true },
      { name: 'Mac mini', nodeId: 'f24f7bd0-9a12-4ef5-8c16-123456789abc', online: true },
    ],
  });

  await vm.runInContext('_pollRelayStatus()', context);

  assert.equal(vm.runInContext('getSelfId()', context), '3e2dc03a-1234-4234-9234-123456789abc');
  const visibleNames = Array.from(vm.runInContext('getNodes().filter(node => !_vaultNodeIsSelf(node)).map(node => node.name)', context));
  assert.deepEqual(visibleNames, ['ChrisPC', 'Mac mini']);
});

test('unknown local id does not guess by name, while explicit local nodes stay excluded', () => {
  const context = makeContext({ connected: false, nodeId: null, nodes: [] });

  assert.equal(vm.runInContext("isSelf({ name: 'ChrisPC', nodeId: 'other-id' })", context), false);
  assert.equal(vm.runInContext("isSelf({ name: 'Unrelated label', isLocal: true })", context), true);
});

test('Vault import source picker filters through the id-based self predicate', () => {
  const picker = dashboard.match(/function openVaultImportFlow\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(picker, 'dashboard defines openVaultImportFlow');
  assert.match(picker, /\.filter\(n => n && n\.online !== false && !_vaultNodeIsSelf\(n\)\)/);
  assert.doesNotMatch(selfCheck, /_localNodeName|state\.settings\.nodeName|n\.name|n\.nodeName|n\.label|n\.nodeLabel/);
});
