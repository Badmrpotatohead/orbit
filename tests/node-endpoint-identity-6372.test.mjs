import assert from 'node:assert/strict';
import test from 'node:test';

import {
  attachActingNodeToToolResult,
  attachNodeNoteProvenance,
  buildReadableNodeIdentity,
  NODE_IDENTITY_VAULT_SERVICES,
} from '../src/node-identity-response.js';
import {
  redactVaultToolResult,
  setVaultRedactionEntries,
} from '../src/vault-redaction.js';

const MAC_ID = '337968c1-1111-4111-8111-111111111111';
const PC_ID = 'ea040ef5-2222-4222-8222-222222222222';

test('two endpoint identities remain readable and distinguishable after scoped vault redaction', () => {
  const apiKey = 'sk-orbit-super-secret-api-key';
  setVaultRedactionEntries([
    { service: 'sivants-node-id', value: MAC_ID },
    { service: 'sivants-node-key-provisioned-for', value: PC_ID },
    { service: 'sivants-node-label', value: 'Chriss-Mac-mini.local' },
    { service: 'sivants-api-key', value: apiKey },
  ]);
  const mac = buildReadableNodeIdentity({ nodeId: MAC_ID, nodeLabel: 'Chriss-Mac-mini.local', platform: 'darwin' });
  const pc = buildReadableNodeIdentity({ nodeId: PC_ID, nodeLabel: 'ChrisPC', platform: 'win32' });
  const result = redactVaultToolResult({
    content: [{ type: 'text', text: JSON.stringify({ nodes: [mac, pc], apiKey }) }],
  }, { exemptServices: NODE_IDENTITY_VAULT_SERVICES });
  const payload = JSON.parse(result.content[0].text);

  assert.equal(payload.nodes[0].nodeId, MAC_ID);
  assert.equal(payload.nodes[0].nodeIdPrefix, '337968c1');
  assert.equal(payload.nodes[0].platform, 'darwin');
  assert.equal(payload.nodes[1].nodeId, PC_ID);
  assert.equal(payload.nodes[1].nodeIdPrefix, 'ea040ef5');
  assert.equal(payload.nodes[1].platform, 'win32');
  assert.notEqual(payload.nodes[0].nodeIdPrefix, payload.nodes[1].nodeIdPrefix);
  assert.equal(payload.apiKey, '[VAULT:sivants-api-key]');
  setVaultRedactionEntries([]);
});

test('note direction and author provenance use node identity, never body prose', () => {
  const localNode = buildReadableNodeIdentity({ nodeId: MAC_ID, nodeLabel: 'Mac', platform: 'darwin' });
  const nodes = [{ nodeId: PC_ID, nodeLabel: 'PC', platform: 'win32' }];
  const incoming = attachNodeNoteProvenance({
    fromNodeId: PC_ID,
    body: 'Mac: this prose names the local node first',
  }, { localNode, nodes });
  const outgoing = attachNodeNoteProvenance({
    fromNodeId: MAC_ID,
    body: 'PC: this prose names the remote node first',
  }, { localNode, nodes });

  assert.equal(incoming.direction, 'incoming');
  assert.equal(incoming.authorNode.nodeLabel, 'PC');
  assert.deepEqual(incoming.localNode, localNode);
  assert.equal(outgoing.direction, 'outgoing');
  assert.equal(outgoing.authorNode.nodeLabel, 'Mac');
  assert.deepEqual(outgoing.localNode, localNode);
});

test('queue write results identify the node that acted', () => {
  const result = attachActingNodeToToolResult({
    content: [{ type: 'text', text: JSON.stringify({ queued: true, id: 6372 }) }],
  }, { nodeId: MAC_ID, nodeLabel: 'Mac', platform: 'darwin' });
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.queued, true);
  assert.deepEqual(payload.actingNode, {
    nodeId: MAC_ID,
    nodeIdPrefix: '337968c1',
    nodeLabel: 'Mac',
    platform: 'darwin',
  });
});
