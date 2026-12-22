import test from 'node:test';
import assert from 'node:assert/strict';

import { fingerprintNodeValue, normalizeNodeRoster } from '../src/node-roster.js';

const nodeIdReference = '[VAULT:sivants-node-key-provisioned-for]';
const nodeLabelReference = '[VAULT:sivants-node-label]';

test('node roster resolves vault references before returning entries', () => {
  const nodes = normalizeNodeRoster([
    {
      node_id: nodeIdReference,
      node_label: nodeLabelReference,
      metadata: { provisionedFrom: nodeLabelReference },
      online: true,
    },
  ], {
    resolveVaultReference: (service) => ({
      'sivants-node-key-provisioned-for': 'node-1234',
      'sivants-node-label': 'Chris PC',
    }[service]),
  });

  assert.deepEqual(nodes[0], {
    node_id: 'node-1234',
    node_label: 'Chris PC',
    metadata: { provisionedFrom: fingerprintNodeValue(nodeLabelReference) },
    online: true,
  });
});

test('node roster falls back without leaking unresolved vault sentinels', () => {
  const nodes = normalizeNodeRoster([
    {
      node_id: nodeIdReference,
      node_label: nodeLabelReference,
      hostname: 'orbit-host',
      online: false,
    },
  ], {
    resolveVaultReference: () => { throw new Error('vault locked'); },
  });

  assert.equal(nodes[0].node_id, 'orbit-host');
  assert.equal(nodes[0].node_label, 'orbit-host');
  assert.equal(JSON.stringify(nodes).includes('[VAULT:'), false);
});

test('node roster uses a non-secret fingerprint when no hostname is available', () => {
  const nodes = normalizeNodeRoster([
    { node_id: nodeIdReference, node_label: nodeLabelReference },
  ], {
    resolveVaultReference: () => null,
    fallbackHostname: null,
  });

  assert.equal(nodes[0].node_id, fingerprintNodeValue(nodeIdReference));
  assert.equal(nodes[0].node_label, fingerprintNodeValue(nodeIdReference));
  assert.equal(JSON.stringify(nodes).includes('[VAULT:'), false);
});
