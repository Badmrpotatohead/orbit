import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { remoteNodeCapabilityVersions } from '../src/node-capabilities.js';
import { dispatchReadinessUnsupported, supportsDispatchReadiness } from '../src/dispatch-readiness-capability.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const remoteBuildClientSource = readFileSync(new URL('../src/modules/remote-build-client.js', import.meta.url), 'utf8');

function extractFunction(name) {
  const start = remoteBuildClientSource.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing ${name}`);
  const open = remoteBuildClientSource.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < remoteBuildClientSource.length; index += 1) {
    if (remoteBuildClientSource[index] === '{') depth += 1;
    if (remoteBuildClientSource[index] === '}' && --depth === 0) {
      return remoteBuildClientSource.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

function buildRemoteNodes(relayNodes) {
  const code = [
    'function relayNodes() { return roster; }',
    extractFunction('normalizeRemoteBuildPlatform'),
    extractFunction('getRemoteBuildNodes').replace('export ', ''),
    'getRemoteBuildNodes();',
  ].join('\n');
  return vm.runInNewContext(code, { roster: relayNodes, remoteNodeCapabilityVersions });
}

test('relay shaped remote roster capability is normalized at the /api/nodes boundary', () => {
  const remote = {
    nodeId: 'mac-node',
    applicationVersion: '2.163.70',
    capabilities: ['dispatch-readiness-v1'],
  };
  assert.equal(Object.hasOwn(remote, 'capabilityVersions'), false);
  const capabilityVersions = remoteNodeCapabilityVersions(remote);
  assert.deepEqual({ ...capabilityVersions }, { 'dispatch-readiness': 1 });
  assert.equal(supportsDispatchReadiness(remote), true);
  assert.deepEqual(
    { ...remoteNodeCapabilityVersions({ ...remote, capabilityVersions: {} }) },
    { 'dispatch-readiness': 1 },
  );
  assert.equal(supportsDispatchReadiness({ ...remote, capabilityVersions: {} }), true);
  assert.match(serverSource, /capabilityVersions:\s*remoteNodeCapabilityVersions\(node\)/);
});

test('remote build roster derives readiness versions from relay capabilities', () => {
  const relayNode = {
    nodeId: 'mac-node',
    nodeLabel: 'Orbit-Chriss-Mac-mini.local',
    applicationVersion: '2.163.70',
    platform: 'darwin',
    capabilities: ['dispatch-readiness-v1'],
  };
  assert.equal(Object.hasOwn(relayNode, 'capabilityVersions'), false);

  const [node] = buildRemoteNodes([relayNode]);

  assert.deepEqual({ ...node.capabilityVersions }, { 'dispatch-readiness': 1 });
  assert.equal(supportsDispatchReadiness(node), true);
  assert.match(remoteBuildClientSource, /capabilityVersions:\s*remoteNodeCapabilityVersions\(node\)/);
});

test('a remote roster entry without readiness capability keeps the existing unsupported blocker', () => {
  const remote = { nodeId: 'older-node', applicationVersion: '2.163.70', capabilities: ['node-workspace-v1'] };
  assert.equal(supportsDispatchReadiness(remote), false);
  assert.match(dispatchReadinessUnsupported(remote), /dispatch readiness is not supported by this node's version/);
});
