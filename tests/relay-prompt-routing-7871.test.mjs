// #7871 — all prompt-path relay frames carry the sivants-api `target` field.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = path => readFileSync(join(repoRoot, path), 'utf8');

// Mirrors sivants-api getTargetWs: resolve the stable node id first, then the
// legacy display name so rows created by an older Orbit remain replyable.
function getTargetWs(nodes, target) {
  return nodes.find(node => node.id === target) || nodes.find(node => node.name === target) || null;
}

test('#7871 prompt frames resolve to their intended relay node by id or legacy name', () => {
  const nodes = [
    { id: 'origin-node-id', name: 'OriginNode' },
    { id: 'target-node-id', name: 'TargetNode' },
  ];
  const origin = { sourceNodeId: 'origin-node-id', sourceNode: 'OriginNode' };
  const legacyOrigin = { sourceNode: 'OriginNode' };
  const target = { targetNodeId: 'target-node-id', targetNode: 'TargetNode' };
  const targetFor = metadata => metadata.sourceNodeId || metadata.sourceNode;
  const frames = [
    { type: 'prompt:send', target: target.targetNodeId },
    { type: 'prompt:ack', target: targetFor(origin) },
    { type: 'output:chunk', target: targetFor(origin) },
    { type: 'prompt:complete', target: targetFor(origin) },
    { type: 'output:chunk', target: targetFor(origin), replay: true },
    { type: 'prompt:complete', target: targetFor(origin), replay: true },
    { type: 'prompt:sync:complete', target: targetFor(origin) },
    { type: 'prompt:sync:miss', target: targetFor(legacyOrigin) },
  ];
  for (const frame of frames) {
    const resolved = getTargetWs(nodes, frame.target);
    assert.ok(resolved, `${frame.type} resolves target ${frame.target}`);
    assert.equal(resolved.id, frame.type === 'prompt:send' ? target.targetNodeId : 'origin-node-id');
  }
});

test('#7871 production prompt emitters pass those resolved targets to the relay', () => {
  const relay = source('src/relay-client.js');
  const server = source('src/server.js');
  const moves = source('src/relay-prompt-move.js');

  assert.match(relay, /type: 'prompt:send',[\s\S]{0,120}target: targetNodeId/);
  assert.match(relay, /type: 'prompt:ack',[\s\S]{0,120}target,/);
  assert.match(relay, /type: 'prompt:sync:request',[\s\S]{0,160}target: targetNode \|\| null/);
  assert.match(server, /type: 'output:chunk',[\s\S]{0,140}target: relayMeta\.sourceNodeId \|\| relayMeta\.sourceNode/);
  assert.match(server, /type: 'prompt:complete',[\s\S]{0,140}target: _relayMetaExit\.sourceNodeId \|\| _relayMetaExit\.sourceNode/);
  const syncReply = source('src/relay-sync-reply.js');
  assert.match(syncReply, /type: 'prompt:sync:complete',[\s\S]{0,120}target,/);
  assert.match(syncReply, /type: 'prompt:sync:miss',[\s\S]{0,160}target,/);
  assert.match(server, /planRelayPromptSyncReply\(/);
  assert.match(server, /if \(!_planned\.ok\)/);
  assert.match(server, /const _dest = _planned\.target/);
  assert.match(moves, /type: 'prompt:complete',[\s\S]{0,120}target: metadata\.sourceNodeId \|\| metadata\.sourceNode/);
});
