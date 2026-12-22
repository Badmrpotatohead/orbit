import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeKnownVaultSyncTargets,
  syncVaultEntryAcrossTargets,
} from '../src/vault-sync.js';

test('known-node normalization keeps configured offline nodes and excludes only the local node', () => {
  const targets = normalizeKnownVaultSyncTargets([
    { node_id: 'local-id', node_name: 'This computer', online: true },
    { node_id: 'mac-id', node_name: 'Chris Mac', online: true },
    { node_id: 'studio-id', node_name: 'Studio PC', online: false },
  ], { localNodeId: 'local-id', statusAvailable: true });

  assert.deepEqual(targets, [
    { nodeId: 'mac-id', nodeLabel: 'Chris Mac', online: true, statusKnown: true },
    { nodeId: 'studio-id', nodeLabel: 'Studio PC', online: false, statusKnown: true },
  ]);
});

test('sync aggregation waits for persisted-write results and reports offline nodes without queue claims', async () => {
  const calls = [];
  const results = await syncVaultEntryAcrossTargets({
    entry: { service: 'openai', value: 'test-secret', label: 'OpenAI', scope: null },
    targets: [
      { nodeId: 'mac-id', nodeLabel: 'Chris Mac', online: true },
      { nodeId: 'studio-id', nodeLabel: 'Studio PC', online: false },
    ],
    localNodeId: 'local-id',
    statusAvailable: true,
    syncEntry: async (nodeId, entry) => {
      calls.push({ nodeId, service: entry.service });
      return { status: 'updated' };
    },
  });

  assert.deepEqual(calls, [{ nodeId: 'mac-id', service: 'openai' }]);
  assert.equal(results[0].status, 'updated');
  assert.equal(results[1].status, 'offline');
  assert.match(results[1].message, /Try syncing again when it's online/);
  assert.equal(JSON.stringify(results).toLowerCase().includes('queued'), false);
  assert.equal(JSON.stringify({ calls, results }).includes('test-secret'), false);
});

test('unknown heartbeat state still attempts every known node and reports acknowledgement failure honestly', async () => {
  const results = await syncVaultEntryAcrossTargets({
    entry: { service: 'github', value: 'test-secret', label: 'GitHub', scope: 'orbit' },
    targets: [{ nodeId: 'pc-id', nodeLabel: 'Chris PC', online: false, statusKnown: false }],
    statusAvailable: false,
    syncEntry: async () => ({ status: 'failed', code: 'NO_PERSISTENCE_ACK' }),
  });

  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].code, 'NO_PERSISTENCE_ACK');
  assert.match(results[0].message, /Open Orbit there, then try syncing again/);
});
