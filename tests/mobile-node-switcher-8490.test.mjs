import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { mobileNodeList, mobileNodeUrl, readMobileNodes } from '../src/mobile-node-list.js';
import { mountMobileNodeRoutes } from '../src/routes/mobile-nodes.js';

const state = {
  localNodeId: 'pc',
  localNodeLabel: 'Main PC',
  platform: 'win32',
  relay: { connected: true, nodes: [
    { node_id: 'mac', node_label: 'Mac mini', platform: 'darwin', online: true },
  ] },
  accountNodes: [
    { node_id: 'pc', node_name: 'Main PC', subdomain: 'main-pc' },
    { node_id: 'mac', node_name: 'Mac mini', tunnel_url: 'https://mac-mini.orbit.sivants.com/' },
    { node_id: 'backup', node_name: 'Backup PC', subdomain: 'backup-pc', api_key: 'never-expose' },
  ],
};

test('#8490 lists this PC, an online Mac and an offline backup with correct destinations', () => {
  const result = mobileNodeList(state);
  assert.equal(result.nodes.length, 3);
  assert.deepEqual(result.nodes.map(n => [n.nodeId, n.isLocal, n.online]), [
    ['pc', true, true], ['mac', false, true], ['backup', false, false],
  ]);
  assert.equal(result.nodes[1].mobileUrl, 'https://mac-mini.orbit.sivants.com/mobile/');
  assert.equal(result.nodes[1].platform, 'darwin');
  assert.equal(result.nodes[2].mobileUrl, 'https://backup-pc.orbit.sivants.com/mobile/');
  assert.doesNotMatch(JSON.stringify(result), /never-expose|api_key/);
  assert.equal(mobileNodeList({ ...state, relay: { ...state.relay, connected: false } }).nodes[1].online, false);
});

test('#8490 never creates destinations on another host or carrying credentials or deep links', () => {
  for (const value of ['https://evil.test/', 'javascript:alert(1)', '//evil.test', '../evil', '[VAULT:key]', 'https://a.orbit.sivants.com.evil.test', 'https://secret@a.orbit.sivants.com', 'https://a.orbit.sivants.com:444', 'https://a.b.orbit.sivants.com', '-bad', 'bad-']) {
    assert.equal(mobileNodeUrl({ subdomain: value }), null, value);
  }
  assert.equal(mobileNodeUrl({ tunnel_url: 'https://mac.orbit.sivants.com/mobile/?token=secret#prompt-123' }), 'https://mac.orbit.sivants.com/mobile/');
});

test('#8490 uses the authenticated account directory rather than assuming relay peers carry addresses', async () => {
  const result = await readMobileNodes({ ...state, accountNodes: undefined }, {
    apiKey: 'server-only-key',
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://api.sivants.com/api/nodes');
      assert.equal(options.headers.Authorization, 'Bearer server-only-key');
      assert.equal(options.redirect, 'error');
      return { ok: true, json: async () => ({ nodes: state.accountNodes }) };
    },
  });
  assert.equal(result.nodes[1].mobileUrl, 'https://mac-mini.orbit.sivants.com/mobile/');
  assert.doesNotMatch(JSON.stringify(result), /server-only-key/);
});

test('#8490 directory failures keep this machine usable and report address discovery failure', async () => {
  const result = await readMobileNodes(state, { apiKey: 'key', fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(result.nodes[0].isLocal, true);
  assert.match(result.discoveryError, /Try Refresh/);
  const missing = await readMobileNodes(state);
  assert.match(missing.discoveryError, /Sign in/);
});

test('#8490 route rejects unauthenticated requests before reading the vault or directory', async () => {
  const app = express();
  let reads = 0;
  mountMobileNodeRoutes(app, {
    requireAuth: (_req, res) => res.status(401).end(),
    readApiKey: () => { reads++; return 'key'; },
    readState: () => { reads++; return state; },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/mobile/nodes`);
    assert.equal(response.status, 401);
    assert.equal(reads, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
