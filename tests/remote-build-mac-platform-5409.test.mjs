import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const source = readFileSync(resolve(import.meta.dirname, '../src/modules/remote-build-client.js'), 'utf8');

function extractFunction(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing ${name}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function getNodes(nodes) {
  const code = [
    'function relayNodes() { return nodes; }',
    extractFunction('normalizeRemoteBuildPlatform'),
    extractFunction('getRemoteBuildNodes').replace('export ', ''),
    'getRemoteBuildNodes();',
  ].join('\n');
  return vm.runInNewContext(code, { nodes });
}

test('platform-less roster nodes are never guessed to be Macs from display labels', () => {
  const result = getNodes([
    { node_id: 'mac-1', node_label: 'Build Mac mini', platform: null, online: true },
    { node_id: 'pc-1', node_label: 'Windows workstation', platform: null, online: true },
  ]);

  assert.equal(result[0].platform, '');
  assert.equal(result[0].online, true);
  assert.equal(result[1].platform, '');
});

test('reported relay platform remains authoritative', () => {
  const [node] = getNodes([{ node_id: 'node-1', node_label: 'Mac-looking Linux host', platform: 'linux', online: true }]);
  assert.equal(node.platform, 'linux');
});

test('darwin platform aliases normalize to one deterministic value', () => {
  const result = getNodes([
    { node_id: 'mac-1', node_label: 'One', platform: 'darwin', online: true },
    { node_id: 'mac-2', node_label: 'Two', platform: 'mac', online: true },
    { node_id: 'mac-3', node_label: 'Three', platform: 'macos', online: true },
  ]);
  assert.deepEqual(Array.from(result, node => node.platform), ['darwin', 'darwin', 'darwin']);
});
