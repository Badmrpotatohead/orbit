import assert from 'node:assert/strict';
import test from 'node:test';
import { openPairing } from '../orbit-mobile/src/services/pairedCredential.js';
import express from 'express';
import { request as httpRequest } from 'node:http';
import { attachTerminalWebSocketServer } from '../src/server.js';
import bcrypt from 'bcryptjs';
import { createRequestPipeline } from '../src/middleware/request-pipeline.js';
import { createMobileAgentSessionAuth } from '../src/middleware/mobile-agent-session-auth.js';
import { mountMobileNodeRoutes } from '../src/routes/mobile-nodes.js';

const origin = id => 'https://' + id + '.orbit.sivants.com';
const protocol = '/api/mobile/account/';
test('paired phones select account machines and keep their original pairing', async t => {
  const nodes = new Map();
  let elapsed = 0;
  const requests = [];
  async function transport(url, options) {
    const target = new URL(url);
    if (target.host === 'api.sivants.com') {
      const owner = [...nodes.values()].find(n => options.headers.Authorization === 'Bearer ' + n.key);
      assert.ok(owner, 'directory requires an account credential');
      return Response.json({ nodes: owner.members.map(id => ({ node_id: id, subdomain: id })) });
    }
    const other = [...nodes.values()].find(n => origin(n.id) === target.origin);
    assert.ok(other, 'only local service twins may receive traffic');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, undefined, 'no paired or directory bearer crosses machines');
    if (other.old && target.pathname === protocol + 'version') return new Response(null, { status: 404 });
    return fetch(other.url + target.pathname, options);
  }
  for (const id of ['pc', 'mac', 'other']) {
    const token = 'tok_' + id + '-paired-phone';
    const config = { tokens: [{ label: 'Mobile', scope: 'full', id, prefix: token.slice(0, 12), hash: await bcrypt.hash(token, 4) }],
      publicUrl: origin(id) };
    const node = { id, key: id + '-directory', token, config, members: id === 'other' ? ['other'] : ['pc', 'mac'], online: true };
    nodes.set(id, node);
    const readState = () => ({ localNodeId: id, relay: { connected: node.online,
      nodes: [...nodes.values()].map(n => ({ node_id: n.id, online: n.online })) } });
    const app = express();
    const { validateIncomingToken } = createRequestPipeline({ app, config, loadConfig: () => config, saveConfig() {},
      isLocalhost: () => false });
    const requireMobile = createMobileAgentSessionAuth({ validateIncomingToken });
    app._validateIncomingToken = validateIncomingToken;
    mountMobileNodeRoutes(app, { requireAuth: requireMobile, readState, readApiKey: () => node.key, readTokens: () => config.tokens, fetchImpl: transport, now: () => elapsed });
    app.post('/api/auth/validate-token', requireMobile, (_req, res) => res.json({ ok: true }));
    app.get('/projects', requireMobile, (req, res) => {
      requests.push({ id, bearer: req.headers.authorization });
      res.json({ projects: [id + '-project'] });
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const sockets = attachTerminalWebSocketServer({ httpServer: server, validateIncomingToken,
      loadBrowserConfig: () => config, nodePtyImpl: null, logFn() {} });
    t.after(async () => {
      await Promise.all(Object.values(sockets).map(socket => new Promise(resolve => socket.close(resolve))));
      await new Promise(resolve => server.close(resolve));
    });
    node.url = 'http://127.0.0.1:' + server.address().port;
  }
  function request(node, path, token, body, { cookie, browserOrigin = origin(node.id) } = {}) {
    return fetch(node.url + path, { method: body ? 'POST' : 'GET', headers: { Origin: browserOrigin,
      ...(token && { Authorization: 'Bearer ' + token }), ...(cookie && { Cookie: cookie }),
      'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  }
  const pc = nodes.get('pc'), mac = nodes.get('mac'), other = nodes.get('other');
  const issue = (src, dst) => request(src, protocol + 'switch', src.token, { destination: dst.id });
  const redeem = (dst, grant) => request(dst, protocol + 'redeem', null, {
    source: grant.source, nonce: grant.nonce, ticket: grant.ticket, parentOrigin: origin(grant.source),
  });
  const persisted = new Map();
  const storage = { getItem: key => persisted.get(key) ?? null, setItem: (key, value) => persisted.set(key, value) };
  const cookies = { cookie: '' };
  for (const mode of ['fresh pairing', 'existing saved pairing']) {
    await t.test(mode, async () => {
      const saved = openPairing(mode === 'fresh pairing' ? pc.token : null, storage, cookies);
      assert.equal(saved, pc.token);
      assert.equal((await request(pc, '/api/auth/validate-token', saved, {})).status, 200);
      const issued = await request(pc, protocol + 'switch', saved, { destination: mac.id });
      assert.equal(issued.status, 200);
      const grant = await issued.json();
      assert.equal(grant.origin, origin(mac.id));
      assert.equal((await request(pc, protocol + 'consume', null, {
        ticket: grant.ticket, destination: mac.id, parentOrigin: origin(pc.id),
      })).status, 403, 'ticket possession alone cannot impersonate the receiver');
      const responses = await Promise.all([redeem(mac, grant), redeem(mac, grant)]);
      assert.deepEqual(responses.map(r => r.status).sort(), [200, 403]);
      const accepted = responses.find(r => r.ok);
      const { handle } = await accepted.json();
      const cookie = accepted.headers.get('set-cookie').split(';')[0];
      assert.deepEqual(await (await request(mac, '/projects', handle, null, { cookie })).json(), { projects: ['mac-project'] });
      const selectedList = await request(mac, '/api/mobile/nodes', handle, null, { cookie });
      assert.equal((await selectedList.json()).nodes[0].nodeId, 'mac');
      const upgrade = await new Promise((resolve, reject) => {
        const req = httpRequest(mac.url + '/terminal?token=' + handle, { headers: {
          Cookie: cookie, Origin: origin(mac.id), 'X-Orbit-Tunneled': '1', Connection: 'Upgrade',
          Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        } });
        req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
        req.on('response', res => { res.resume(); resolve(res.statusCode); });
        req.on('error', reject);
        req.end();
      });
      assert.equal(upgrade, 101, 'remote WebSocket handshake uses the selected machine session');
      assert.equal((await request(mac, '/projects', handle)).status, 401);
      assert.equal((await request(mac, '/projects', handle, null, { cookie, browserOrigin: origin('other') })).status, 403);
      mac.config.tokens[0].revokedAt = 'revoked';
      assert.equal((await request(mac, '/projects', handle, null, { cookie })).status, 401);
      delete mac.config.tokens[0].revokedAt;
      assert.equal((await request(mac, '/api/mobile-setup-data', handle, null, { cookie })).status, 401);
      assert.deepEqual(await (await request(pc, '/projects', pc.token)).json(), { projects: ['pc-project'] });
      assert.deepEqual(requests.slice(-2), [{ id: 'mac', bearer: 'Bearer ' + handle }, { id: 'pc', bearer: 'Bearer ' + pc.token }]);
      pc.config.tokens[0].revokedAt = 'revoked';
      assert.equal((await request(mac, '/projects', handle, null, { cookie })).status, 401);
      delete pc.config.tokens[0].revokedAt;
      mac.members = ['mac'];
      assert.equal((await request(mac, '/projects', handle, null, { cookie })).status, 401);
      mac.members = ['pc', 'mac'];
    });
  }
  assert.equal((await issue(pc, other)).status, 403);
  const reverse = await redeem(pc, await (await issue(mac, pc)).json());
  assert.equal(reverse.status, 200);
  assert.deepEqual(await (await request(pc, '/projects', (await reverse.json()).handle, null,
    { cookie: reverse.headers.get('set-cookie').split(';')[0] })).json(), { projects: ['pc-project'] });
  const grant = await (await issue(mac, pc)).json();
  assert.equal((await redeem(other, grant)).status, 403);
  elapsed += 30001;
  assert.equal((await redeem(pc, grant)).status, 403);
  mac.old = true;
  assert.equal((await issue(pc, mac)).status, 409);
  mac.online = false;
  assert.equal((await issue(pc, mac)).status, 503);
  pc.key = null;
  assert.equal((await issue(pc, mac)).status, 503);
  assert.equal((await request(pc, '/projects', pc.token)).status, 200);
  assert.equal((await request(pc, '/api/mobile/nodes', pc.token)).status, 200);
});
