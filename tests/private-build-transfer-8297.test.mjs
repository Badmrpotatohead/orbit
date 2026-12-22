import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { privateBuildFrames, createPrivateBuildAssembler, RELAY_BUILD_FRAME_BYTES } from '../src/modules/private-build-transfer.js';
import { packBuildSourceSnapshot, computeBuildSnapshotDigest } from '../src/modules/build-source-snapshot.js';
import { decodePrivateBuildSource } from '../src/modules/private-build-source.js';

test('private source crosses the real 1 MiB ws limit and verifies exactly once after assembly', async () => {
  const entries = [{ path: 'large.bin', type: 'file', content: randomBytes(2 * RELAY_BUILD_FRAME_BYTES).toString('base64') }];
  const snapshot = { schemaVersion: 1, sourceCommit: 'a'.repeat(40), entries, digest: computeBuildSnapshotDigest(entries) };
  const message = { type: 'build:send', requestId: 'build-test', sourceNodeId: 'pc', project: 'imagestudio', privateSource: {
    digest: snapshot.digest, sourceCommit: snapshot.sourceCommit, payload: packBuildSourceSnapshot(snapshot) } };
  assert.ok(Buffer.byteLength(JSON.stringify(message)) > RELAY_BUILD_FRAME_BYTES);
  const frames = privateBuildFrames(message);
  assert.ok(frames.every(f => Buffer.byteLength(JSON.stringify(f)) <= RELAY_BUILD_FRAME_BYTES));
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1', maxPayload: RELAY_BUILD_FRAME_BYTES });
  await once(server, 'listening');
  const assembled = createPrivateBuildAssembler();
  let starts = 0;
  server.on('connection', socket => socket.on('message', data => {
    const complete = assembled(JSON.parse(data));
    if (complete) {
      assert.equal(decodePrivateBuildSource(complete.privateSource).digest, snapshot.digest);
      starts++;
      socket.send('accepted');
    }
  }));
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  try {
    await once(client, 'open');
    const accepted = once(client, 'message');
    for (const frame of frames) client.send(JSON.stringify(frame));
    assert.equal(String((await accepted)[0]), 'accepted');
    assert.equal(starts, 1);
  } finally { client.terminate(); await new Promise(resolve => server.close(resolve)); }
});

test('chunk assembly rejects reordered, cross-request, oversized and expired transfers', async () => {
  const message = { sourceNodeId: 'pc', project: 'is', requestId: 'one', privateSource: { payload: 'a'.repeat(800) } };
  const frames = privateBuildFrames(message, 300);
  const assemble = createPrivateBuildAssembler({ timeoutMs: 10, maxBytes: 900 });
  assert.throws(() => assemble(frames[1]), /incomplete/);
  assert.equal(assemble(frames[0]), null);
  assert.throws(() => assemble({ ...frames[1], requestId: 'two' }), /identity/);
  assert.equal(assemble(frames[0]), null);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.throws(() => assemble(frames[1]), /expired/);
  const capped = createPrivateBuildAssembler({ maxBytes: 300 });
  assert.throws(() => { for (const frame of frames) capped(frame); }, /size cap/);
});
