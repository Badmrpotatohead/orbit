import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';

// #8570: a client keeps its session id across an Orbit restart and is
// re-admitted without a new initialize. Orbit must still know it can show the
// approval form, and must log why when it cannot.
mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/client-approval-restart-8570-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
process.env.ORBIT_LOG_DIR = join(root, 'logs');
process.env.ORBIT_MCP_CLIENT_SESSIONS_PATH = join(root, 'mcp-client-sessions.json');
mkdirSync(process.env.ORBIT_CONFIG_DIR);
const ownDir = join(root, 'fixture');
mkdirSync(ownDir);
const config = { settings: {}, projects: { fixture: { path: ownDir, settings: {} } }, tokens: [] };
const configPath = join(process.env.ORBIT_CONFIG_DIR, 'config.json');
writeFileSync(configPath, JSON.stringify(config));

const { initQueue } = await import('../src/queue.js');
await initQueue();
const { mountMcpServer } = await import('../src/mcp-server.js');
const gate = await import('../src/destructive-op-gate.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { ElicitRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');

gate.initDestructiveOpGate({ broadcastDeployEvent: () => {} });

const running = [];
async function startOrbit() {
  const app = express();
  mountMcpServer({
    app, config, _internalServerToken: ['fixture', 'internal', 'only'].join('-'), pkg: { version: 'test' }, _qaRegistry: {},
    activeCodeProcesses: new Map(),
    isLocalhost: req => ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress),
    getRemoteMcpDevBypassStatus: () => ({ active: false }), getCachedOauthSecret: () => null,
    _getMcpDiscoveryUrls: () => ({}), getLocalNodeName: () => 'test', broadcastDeployEvent: () => {},
    requireDestructiveOpApproval: gate.requireDestructiveOpApproval,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((done) => server.once('listening', done));
  running.push(server);
  return server.address().port;
}
test.after(() => {
  gate.rejectAllPendingDestructiveOps('server_restart');
  for (const server of running) { server.closeAllConnections(); server.close(); }
});

const text = result => (result?.content || []).map(part => part.text || '').join('\n');
const servers = () => (JSON.parse(readFileSync(configPath, 'utf8')).projects?.fixture?.servers || []).concat(config.projects.fixture.servers || []);
const logText = () => { try { return readFileSync(join(process.env.ORBIT_CONFIG_DIR, 'orbit.log'), 'utf8'); } catch { return ''; } };
const transportTo = (port, sessionId) => new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
  sessionId, requestInit: { headers: { 'X-Orbit-Project': 'fixture' } },
});

async function initializeThenRestart(name, capabilities) {
  const before = await startOrbit();
  const first = new Client({ name, version: '1' }, { capabilities });
  const firstTransport = transportTo(before);
  await first.connect(firstTransport);
  const sessionId = firstTransport.sessionId;
  assert.ok(sessionId);
  // Wait for the details to be saved, then "restart": a new Orbit with an
  // empty session table, reached with the old session id and no initialize.
  await new Promise(r => setTimeout(r, 1300));
  const after = await startOrbit();
  const asked = [];
  const client = new Client({ name, version: '1' }, { capabilities });
  if (capabilities.elicitation) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      asked.push(request.params);
      return { action: 'accept', content: { approve: true } };
    });
  }
  await client.connect(transportTo(after, sessionId));
  return { client, asked, sessionId };
}

test('after a restart the re-admitted Claude session is still offered the form', async () => {
  const { client, asked, sessionId } = await initializeThenRestart('claude-code', { elicitation: {} });
  try {
    const result = await client.callTool({ name: 'orbit_server_register', arguments: { project: 'fixture', name: 'restarted', command: 'node r.js' } });
    assert.equal(asked.length, 1, 'the form was offered after the restart');
    assert.notEqual(result.isError, true, text(result));
    assert.ok(servers().some(entry => entry?.name === 'restarted'));
    assert.match(logText(), new RegExp(`session ${sessionId.slice(0, 8)}… re-admitted with saved client details client=claude-code form=yes`));
  } finally { await client.close(); }
});

test('when no form can be offered, the log says why', async () => {
  const { client, asked } = await initializeThenRestart('claude-code', {});
  try {
    const call = client.callTool({ name: 'orbit_server_register', arguments: { project: 'fixture', name: 'plain-after', command: 'node p.js' } });
    let card;
    for (let i = 0; i < 100 && !card; i++) { await new Promise(r => setTimeout(r, 20)); card = gate.listPendingDestructiveOps()[0]; }
    assert.ok(card, 'dashboard card raised');
    assert.equal(asked.length, 0);
    gate.respondToDestructiveOp(card.requestId, false);
    await call;
    assert.match(logText(), /server_register no in-window form \(client_did_not_offer_forms\) client=claude-code; dashboard card only/);
  } finally { await client.close(); }
});

test('initialize logs whether the client can show forms', () => {
  assert.match(logText(), /\[client-approval\] session .{8}… client=claude-code form=yes listed=yes/);
  assert.match(logText(), /\[client-approval\] session .{8}… client=claude-code form=no listed=yes/);
});
