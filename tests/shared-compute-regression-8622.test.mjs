// Prompt #8622 — shared compute delivery 2, section 1: behaviour that must not
// regress while the job path is added. Written against the code as it stood
// before any #8622 change, and required to pass unchanged afterwards.
//
//  (a) build:artifact:* transfers: the source handler in
//      src/modules/remote-artifact-source.js (frames, 128 KB chunks, 16-chunk
//      ack window, cancel, refusal) and the receiver in remote-build-client.js
//      (request and ack frames, in-order delivery).
//  (b) the account roster: mergeNodeRosterUpdate, the onNodesUpdate consumers
//      in server.js, and the relay-client nodes:update case (agent-stream
//      reconciliation, work-claim replay and node-note replay).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';

import {
  ARTIFACT_ACK_WINDOW,
  ARTIFACT_CHUNK_BYTES,
  ARTIFACT_SOURCE_ERRORS,
  createArtifactSourceHandler,
} from '../src/modules/remote-artifact-source.js';
import { mergeNodeRosterUpdate } from '../src/node-roster.js';

const repoRoot = resolve(import.meta.dirname, '..');
const LOCAL = 'build-node-a';
const REQUESTER = 'requester-node-b';

function tempFile(bytes) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-8622-art-'));
  const path = join(dir, 'app.ipa');
  const data = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i += 1) data[i] = (i * 31 + 7) & 0xff;
  writeFileSync(path, data);
  return { dir, path, data };
}

function buildRow(path, size, sha512 = 'a'.repeat(128)) {
  return {
    id: 'build-42',
    project: 'orbit',
    artifact_manifest: JSON.stringify([{ relativePath: 'dist/app.ipa', path, size, sha512 }]),
  };
}

function request(size, extra = {}) {
  return {
    requestId: 'req-000001',
    sourceNodeId: REQUESTER,
    buildId: 'build-42',
    intendedAuthority: LOCAL,
    project: 'orbit',
    index: 0,
    relativePath: 'dist/app.ipa',
    expectedSize: size,
    expectedSha512: 'a'.repeat(128),
    ...extra,
  };
}

async function settle(predicate, ms = 3000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (predicate()) return true;
    await new Promise(r => setTimeout(r, 5));
  }
  return predicate();
}

test('(a) build artifact constants stay 128 KB chunks and a 16-chunk window', () => {
  assert.equal(ARTIFACT_CHUNK_BYTES, 128 * 1024);
  assert.equal(ARTIFACT_ACK_WINDOW, 16);
});

test('(a) build:artifact:chunk/complete frames, the ack window and the bytes are unchanged', async () => {
  const chunks = 20;
  const size = ARTIFACT_CHUNK_BYTES * chunks + 5;
  const { dir, path, data } = tempFile(size);
  const sent = [];
  try {
    const handler = createArtifactSourceHandler({
      localNodeId: LOCAL,
      getBuildRow: () => buildRow(path, size),
      send: (target, payload) => { sent.push({ target, payload }); return true; },
    });
    handler.handleRequest(request(size));
    await settle(() => sent.length >= 16);
    await new Promise(r => setTimeout(r, 50));
    // 16 chunks in flight, then the sender waits for an acknowledgement.
    assert.equal(sent.length, 16);
    assert.ok(sent.every(item => item.target === REQUESTER));
    const first = sent[0].payload;
    assert.deepEqual(Object.keys(first), ['type', 'requestId', 'buildId', 'targetNodeId', 'index', 'seq', 'data']);
    assert.equal(first.type, 'build:artifact:chunk');
    assert.equal(first.requestId, 'req-000001');
    assert.equal(first.buildId, 'build-42');
    assert.equal(first.targetNodeId, LOCAL);
    assert.equal(first.index, 0);
    assert.equal(first.seq, 0);
    assert.equal(Buffer.from(first.data, 'base64').length, ARTIFACT_CHUNK_BYTES);

    // An ack for the last chunk sent opens the window for the rest.
    handler.handleAck({ requestId: 'req-000001', seq: 15 });
    await settle(() => sent.some(item => item.payload.type === 'build:artifact:complete'));
    const types = sent.map(item => item.payload.type);
    assert.equal(types.filter(t => t === 'build:artifact:chunk').length, chunks + 1);
    const complete = sent.at(-1).payload;
    assert.deepEqual(Object.keys(complete), ['type', 'requestId', 'buildId', 'targetNodeId', 'index', 'chunks', 'size']);
    assert.equal(complete.chunks, chunks + 1);
    assert.equal(complete.size, size);
    const joined = Buffer.concat(sent.filter(item => item.payload.type === 'build:artifact:chunk')
      .map(item => Buffer.from(item.payload.data, 'base64')));
    assert.ok(joined.equals(data));
    assert.deepEqual(sent.filter(item => item.payload.type === 'build:artifact:chunk').map(item => item.payload.seq),
      Array.from({ length: chunks + 1 }, (_, i) => i));
    assert.equal(handler.activeTransfers(), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('(a) build:artifact:cancel stops a transfer and a refusal keeps its error frame shape', async () => {
  const size = ARTIFACT_CHUNK_BYTES * 40;
  const { dir, path } = tempFile(size);
  const sent = [];
  try {
    const handler = createArtifactSourceHandler({
      localNodeId: LOCAL,
      getBuildRow: () => buildRow(path, size),
      send: (target, payload) => { sent.push({ target, payload }); return true; },
    });
    handler.handleRequest(request(size));
    await settle(() => sent.length >= 16);
    assert.equal(handler.activeTransfers(), 1);
    handler.handleCancel({ requestId: 'req-000001' });
    assert.equal(handler.activeTransfers(), 0);
    handler.handleAck({ requestId: 'req-000001', seq: 15 });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(sent.length, 16);
    assert.ok(!sent.some(item => item.payload.type === 'build:artifact:complete'));

    sent.length = 0;
    handler.handleRequest(request(size, { requestId: 'req-000002', intendedAuthority: 'someone-else' }));
    assert.equal(sent.length, 1);
    const refusal = sent[0].payload;
    assert.deepEqual(Object.keys(refusal), ['type', 'requestId', 'buildId', 'targetNodeId', 'index', 'errorCode', 'error']);
    assert.equal(refusal.type, 'build:artifact:error');
    assert.equal(refusal.errorCode, ARTIFACT_SOURCE_ERRORS.UNAUTHORIZED_TRANSFER);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('(a) the build artifact receiver keeps its request and ack frames', async () => {
  const relay = await import('../src/relay-client.js');
  const client = await import('../src/modules/remote-build-client.js');
  const sent = [];
  relay.__setPromptNumberBlockRelayTestHooks({
    send: message => { sent.push(message); return true; },
    nodes: [{ node_id: LOCAL, node_label: 'Mac', online: true }],
  });
  try {
    const transfer = client.createRelayArtifactTransfer(LOCAL);
    const stream = transfer.fetchArtifact({ buildId: 'build-42', project: 'orbit', index: 0,
      entry: { relativePath: 'dist/app.ipa', size: 6, sha512: 'b'.repeat(128) } });
    const received = [];
    stream.on('data', chunk => received.push(chunk));
    const done = new Promise((resolveDone, rejectDone) => { stream.on('end', resolveDone); stream.on('error', rejectDone); });
    const req = sent.find(message => message.type === 'build:artifact:request');
    assert.ok(req, 'a build:artifact:request was sent');
    for (const key of ['type', 'sourceNode', 'sourceNodeId', 'target', 'targetNode', 'targetNodeId', 'intendedAuthority',
      'requestId', 'buildId', 'project', 'index', 'relativePath', 'expectedSize', 'expectedSha512', 'commandCapabilities']) {
      assert.ok(Object.hasOwn(req, key), `request keeps ${key}`);
    }
    assert.equal(req.targetNodeId, LOCAL);
    assert.equal(req.intendedAuthority, LOCAL);
    client.__handleRemoteBuildMessageForTests('build:artifact:chunk', { requestId: req.requestId, targetNodeId: LOCAL, seq: 0, data: Buffer.from('abc').toString('base64') });
    client.__handleRemoteBuildMessageForTests('build:artifact:chunk', { requestId: req.requestId, targetNodeId: LOCAL, seq: 1, data: Buffer.from('def').toString('base64') });
    client.__handleRemoteBuildMessageForTests('build:artifact:complete', { requestId: req.requestId, targetNodeId: LOCAL, chunks: 2, size: 6 });
    await done;
    assert.equal(Buffer.concat(received).toString(), 'abcdef');
    const acks = sent.filter(message => message.type === 'build:artifact:ack');
    assert.deepEqual(acks.map(ack => ack.seq), [0, 1]);
    for (const key of ['type', 'sourceNode', 'sourceNodeId', 'target', 'targetNode', 'targetNodeId', 'requestId', 'buildId', 'seq']) {
      assert.ok(Object.hasOwn(acks[0], key), `ack keeps ${key}`);
    }
    assert.equal(acks[0].requestId, req.requestId);
  } finally {
    relay.__setPromptNumberBlockRelayTestHooks(null);
  }
});

// ── relay-client message cases, run as written in the source ──────────────

function relaySource() {
  return readFileSync(resolve(repoRoot, 'src/relay-client.js'), 'utf8');
}

function caseBlock(source, firstCase, nextCase) {
  const start = source.indexOf(firstCase);
  assert.ok(start >= 0, `missing ${firstCase}`);
  const end = source.indexOf(nextCase, start);
  assert.ok(end > start, `missing ${nextCase}`);
  return source.slice(start, end);
}

test('(a) relay-client still routes every build:artifact:* frame to the build handlers', () => {
  const block = caseBlock(relaySource(), "case 'build:send':", "case 'vault:compare':");
  const calls = [];
  const context = {
    _onBuildMessage: (kind, msg) => calls.push(['message', kind, msg.type]),
    _onBuildEvent: (kind, msg) => calls.push(['event', kind, msg.type]),
    log: () => {},
  };
  const run = vm.runInNewContext(`(function (msg) { switch (msg.type) { ${block} } })`, context);
  for (const type of ['build:artifact:request', 'build:artifact:ack', 'build:artifact:cancel']) run({ type });
  for (const type of ['build:artifact:chunk', 'build:artifact:complete', 'build:artifact:error']) run({ type });
  assert.deepEqual(calls, [
    ['message', 'build:artifact:request', 'build:artifact:request'],
    ['message', 'build:artifact:ack', 'build:artifact:ack'],
    ['message', 'build:artifact:cancel', 'build:artifact:cancel'],
    ['event', 'build:artifact:chunk', 'build:artifact:chunk'],
    ['event', 'build:artifact:complete', 'build:artifact:complete'],
    ['event', 'build:artifact:error', 'build:artifact:error'],
  ]);
});

test('(b) relay-client nodes:update reconciles agent streams and replays work claims and node notes', () => {
  const block = caseBlock(relaySource(), "case 'node:status':", "case 'work-claim:announce':");
  const calls = [];
  const status = { connected: true, nodes: [{ node_id: 'old' }] };
  const context = {
    _status: status,
    _confirmRelayOwnership: () => calls.push('confirm'),
    mergeNodeRosterUpdate: (previous, next) => { calls.push(['merge', previous.length, next.length]); return next; },
    getSecret: () => null,
    reconcileAgentSessionStreamsWithRoster: (next, previous) => calls.push(['streams', next.length, previous.length]),
    _updateStatus: value => { calls.push('status'); Object.assign(status, value); },
    _onNodesUpdate: nodes => calls.push(['onNodesUpdate', nodes.map(node => node.node_id)]),
    _workClaimBoard: { list: () => [{ local: true, id: 'c1' }, { local: false, id: 'c2' }] },
    _workClaimNodeId: () => 'me',
    _publishWorkClaim: claim => calls.push(['claim', claim.id]),
    replayPendingNodeNotes: () => calls.push('notes'),
  };
  const run = vm.runInNewContext(`(function (msg) { switch (msg.type) { ${block} } })`, context);
  run({ type: 'nodes:update', nodes: [{ node_id: 'a' }, { node_id: 'b' }] });
  assert.deepEqual(calls, [
    'confirm', ['merge', 1, 2], ['streams', 2, 1], 'status', ['onNodesUpdate', ['a', 'b']], ['claim', 'c1'], 'notes',
  ]);
  calls.length = 0;
  run({ type: 'node:status', nodes: [{ node_id: 'a' }] });
  assert.equal(calls.filter(call => Array.isArray(call) && call[0] === 'onNodesUpdate').length, 1);
});

test('(b) server.js onNodesUpdate still feeds prompt-number authority, git prefetch, findings homes and spool replay', async () => {
  const source = readFileSync(resolve(repoRoot, 'src/server.js'), 'utf8');
  const start = source.indexOf('onNodesUpdate: (nodes) => {');
  assert.ok(start >= 0, 'server.js registers onNodesUpdate');
  const end = source.indexOf('onIncomingPrompt:', start);
  const body = source.slice(start + 'onNodesUpdate: '.length, end).trim().replace(/,$/, '');
  const calls = [];
  const context = {
    _configurePromptNumberAuthority: nodes => calls.push(['authority', nodes.length]),
    _nodeGitInfoPrefetcher: { schedule: () => calls.push('gitinfo') },
    reconcileProjectFindingsHomes: async nodes => { calls.push(['findings-homes', nodes.length]); },
    replayAllProjectFindingsSpools: async () => { calls.push('spool-replay'); },
    log: () => {},
  };
  const handler = vm.runInNewContext(`(${body})`, context);
  handler([{ node_id: 'a' }, { node_id: 'b' }]);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(calls, [['authority', 2], 'gitinfo', ['findings-homes', 2], 'spool-replay']);
});

test('(b) mergeNodeRosterUpdate keeps the incoming list authoritative for membership', () => {
  const previous = [
    { node_id: 'pc', node_label: 'PC', online: true, capabilities: ['a'] },
    { node_id: 'mac', node_label: 'Mac', online: true },
  ];
  const merged = mergeNodeRosterUpdate(previous, [{ node_id: 'PC', online: false }, { node_id: 'laptop', node_label: 'Laptop' }]);
  assert.deepEqual(merged.map(node => node.node_id), ['PC', 'laptop']);
  // A partial update keeps durable metadata of a known node.
  assert.equal(merged[0].node_label, 'PC');
  assert.equal(merged[0].online, false);
  // Removal is authoritative: the Mac is gone.
  assert.ok(!merged.some(node => node.node_id === 'mac'));
  assert.deepEqual(mergeNodeRosterUpdate(previous, []), []);
  // Vault references never leak into the roster.
  const masked = mergeNodeRosterUpdate([], [{ node_id: 'n1', node_label: '[VAULT:secret-label]' }]);
  assert.notEqual(masked[0].node_label, '[VAULT:secret-label]');
});
