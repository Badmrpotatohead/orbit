import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });
const scratch = mkdtempSync(join(scratchRoot, 'relay-tunnel-'));
process.env.ORBIT_CONFIG_DIR = scratch;
process.env.ORBIT_TEST_MODE = '1';
writeFileSync(join(scratch, 'node_id'), 'tunnel-test-node');
const { __connectRelayForTests, getRelayStatus, stopRelay } = await import('../src/relay-client.js');
const { setTunnelHttpPathPolicyProvider } = await import('../src/tunnel-http-policy.js');
setTunnelHttpPathPolicyProvider(() => ({ allowedRoots: new Set(['mcp-v2']) }));

async function waitFor(read, expected, label) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (read() === expected) return;
    await delay(20);
  }
  assert.equal(read(), expected, label);
}

async function fixture(t) {
  const sockets = new Set();
  const responses = new Map();
  const requests = [];
  const local = createServer((req, res) => {
    const id = new URL(req.url, 'http://localhost').searchParams.get('id');
    requests.push(id);
    responses.set(id, res);
    res.writeHead(200, { 'content-type': id === 'gzip' ? 'application/json' : 'text/event-stream' });
    res.write('data: first\n\n');
  });
  local.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  local.listen(0, '127.0.0.1');
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    stopRelay();
    for (const peer of relay.clients) peer.terminate();
    local.closeAllConnections();
    await Promise.all([
      new Promise(resolve => local.close(resolve)),
      new Promise(resolve => relay.close(resolve)),
    ]);
  });
  await Promise.all([once(local, 'listening'), once(relay, 'listening')]);
  const port = local.address().port;
  process.env.ORBIT_PORT = String(port);
  writeFileSync(join(scratch, 'config.json'), JSON.stringify({ port, projectsRoot: scratch }));
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(new URL(url).origin, `http://127.0.0.1:${port}`);
    return realFetch(url, options);
  });

  async function connect() {
    const connected = once(relay, 'connection');
    const client = __connectRelayForTests(`ws://127.0.0.1:${relay.address().port}`);
    const [peer] = await connected;
    const frames = [];
    peer.on('message', data => frames.push(JSON.parse(data)));
    function send(type, requestId, extra = {}) {
      peer.send(JSON.stringify({ type: `tunnel:req_${type}`, requestId, ...extra }));
    }
    function start(id, end = true) {
      send('start', id, {
        method: 'GET',
        path: `/mcp-v2?id=${id}`,
        headers: { accept: 'text/event-stream', 'accept-encoding': 'gzip' },
      });
      if (end) send('end', id);
    }
    return { client, peer, frames, send, start };
  }
  return { connect, sockets, responses, requests };
}

test('closing the relay releases all local connections and discards buffered requests', async t => {
  const { connect, sockets, requests } = await fixture(t);
  const { peer, frames, start } = await connect();
  start('buffered', false);
  for (const id of ['one', 'two', 'three', 'gzip']) start(id);
  await waitFor(() => frames.filter(frame => frame.type === 'tunnel:res_chunk').length, 4, 'all responses streaming');
  assert.equal(sockets.size, 4);
  assert.equal(getRelayStatus().activeTunnelRequestCount, 5);
  peer.close(4003, 'REPLACED_BY_NEW_CONNECTION');
  await waitFor(() => getRelayStatus().displaced, true, 'relay socket closed');
  await waitFor(() => sockets.size, 0, 'local TCP connections after relay close');
  assert.equal(getRelayStatus().activeTunnelRequestCount, 0);

  const replacement = await connect();
  replacement.send('end', 'buffered');
  replacement.start('replacement');
  await waitFor(() => replacement.frames.some(frame => frame.requestId === 'replacement'), true, 'replacement response');
  assert.equal(requests.includes('buffered'), false);
  assert.equal(getRelayStatus().activeTunnelRequestCount, 1);
});

test('an open relay keeps the stream until the matching abort frame arrives', async t => {
  const { connect, sockets } = await fixture(t);
  const { frames, start, send } = await connect();
  start('one');
  start('two');
  await waitFor(() => frames.filter(frame => frame.type === 'tunnel:res_chunk').length, 2, 'both streams forwarding');
  assert.equal(sockets.size, 2);
  send('abort', 'one');
  await waitFor(() => sockets.size, 1, 'only the aborted local connection closes');
  send('abort', 'two');
  await waitFor(() => sockets.size, 0, 'second abort closes its local connection');
  assert.equal(getRelayStatus().activeTunnelRequestCount, 0);
});

test('a response chunk aborts the local connection when the relay is closing', async t => {
  const { connect, sockets, responses } = await fixture(t);
  const { client, frames, start } = await connect();
  start('one');
  await waitFor(() => frames.some(frame => frame.type === 'tunnel:res_chunk'), true, 'first chunk forwarded');
  assert.equal(sockets.size, 1);
  // Hold the close event back so only the response loop can end the local request.
  Object.defineProperty(client, 'readyState', { get: () => WebSocket.CLOSING, configurable: true });
  try {
    responses.get('one').write('data: second\n\n');
    await waitFor(() => sockets.size, 0, 'unsendable chunk closes the local TCP connection');
  } finally {
    delete client.readyState;
  }
  assert.equal(getRelayStatus().activeTunnelRequestCount, 0);
});

test('replacing a relay and handling a socket error each release local connections', async t => {
  const { connect, sockets } = await fixture(t);
  const first = await connect();
  first.start('one');
  await waitFor(() => first.frames.some(frame => frame.type === 'tunnel:res_chunk'), true, 'first stream forwarding');
  assert.equal(sockets.size, 1);

  const replacement = await connect();
  await waitFor(() => sockets.size, 0, 'local connection after reconnect');
  assert.equal(getRelayStatus().activeTunnelRequestCount, 0);
  replacement.start('two');
  await waitFor(() => replacement.frames.some(frame => frame.type === 'tunnel:res_chunk'), true, 'replacement stream forwarding');
  assert.equal(sockets.size, 1);

  replacement.client.emit('error', new Error('test relay transport error'));
  await waitFor(() => sockets.size, 0, 'local connection after relay error');
  assert.equal(getRelayStatus().activeTunnelRequestCount, 0);
});
