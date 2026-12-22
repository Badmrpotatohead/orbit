import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';

// #8566 end to end: the real MCP SDK client over real HTTP calls a gated tool;
// Orbit asks the client with elicitation/create on the call's stream; the
// client's answer comes back as a separate POST and settles the real gate.
mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/client-approval-8566-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
process.env.ORBIT_LOG_DIR = join(root, 'logs');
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

const events = [];
gate.initDestructiveOpGate({ broadcastDeployEvent: (event) => events.push(event) });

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
const port = server.address().port;
test.after(() => { gate.rejectAllPendingDestructiveOps('server_restart'); server.closeAllConnections(); server.close(); });

const text = result => (result?.content || []).map(part => part.text || '').join('\n');
const servers = () => (JSON.parse(readFileSync(configPath, 'utf8')).projects?.fixture?.servers || []).concat(config.projects.fixture.servers || []);

async function connect(name, { elicitation = true, answer } = {}) {
  const client = new Client({ name, version: '1' }, { capabilities: elicitation ? { elicitation: {} } : {} });
  const asked = [];
  if (elicitation) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      asked.push(request.params);
      return answer(request.params);
    });
  }
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { 'X-Orbit-Project': 'fixture' } },
  });
  await client.connect(transport);
  return { client, asked };
}

test('a yes in Claude Code approves the card and the operation runs', async () => {
  const { client, asked } = await connect('claude-code', { answer: () => ({ action: 'accept', content: { approve: true } }) });
  try {
    const result = await client.callTool({ name: 'orbit_server_register', arguments: { project: 'fixture', name: 'dev', command: 'node server.js', port: 4300 } });
    assert.equal(asked.length, 1, 'the client was asked once');
    assert.match(asked[0].message, /Register dev server command/);
    assert.equal(asked[0].requestedSchema.properties.approve.type, 'boolean');
    assert.notEqual(result.isError, true, text(result));
    assert.ok(servers().some(entry => entry?.name === 'dev'), `registered: ${text(result)}`);
    assert.ok(events.some(event => event.type === 'destructive-op-settled' && event.reason === 'approved_in_client'));
    assert.equal(gate.listPendingDestructiveOps().length, 0);
  } finally { await client.close(); }
});

test('decline in the client is not a human answer: the card stays and the dashboard decides', async () => {
  const { client, asked } = await connect('claude-code', { answer: () => ({ action: 'decline' }) });
  try {
    const before = gate.listRememberedDestructiveOpDenials().length;
    const call = client.callTool({ name: 'orbit_server_register', arguments: { project: 'fixture', name: 'declined', command: 'node d.js' } });
    let card;
    for (let i = 0; i < 100 && !(card && asked.length); i++) { await new Promise(r => setTimeout(r, 20)); card = gate.listPendingDestructiveOps()[0]; }
    assert.equal(asked.length, 1);
    await new Promise(r => setTimeout(r, 50));
    assert.ok(gate.listPendingDestructiveOps().some(c => c.requestId === card.requestId), 'card still pending after client decline');
    assert.equal(gate.listRememberedDestructiveOpDenials().length, before, 'no remembered denial from the client');
    gate.respondToDestructiveOp(card.requestId, false);
    const result = await call;
    assert.equal(result.isError, true);
    assert.equal(servers().some(entry => entry?.name === 'declined'), false);
  } finally { await client.close(); }
});

test('a client not on the list is never asked; the dashboard card decides', async () => {
  const { client, asked } = await connect('some-sdk-bot', { answer: () => ({ action: 'accept', content: { approve: true } }) });
  try {
    const call = client.callTool({ name: 'orbit_server_register', arguments: { project: 'fixture', name: 'bot', command: 'node b.js' } });
    let card;
    for (let i = 0; i < 100 && !card; i++) { await new Promise(r => setTimeout(r, 20)); card = gate.listPendingDestructiveOps()[0]; }
    assert.ok(card, 'dashboard card raised');
    assert.equal(asked.length, 0, 'the unlisted client was not asked');
    gate.respondToDestructiveOp(card.requestId, false);
    const result = await call;
    assert.equal(result.isError, true);
  } finally { await client.close(); }
});

test('a client without elicitation gets the dashboard card only', async () => {
  const { client } = await connect('claude-code', { elicitation: false });
  try {
    const call = client.callTool({ name: 'orbit_server_register', arguments: { project: 'fixture', name: 'plain', command: 'node p.js' } });
    let card;
    for (let i = 0; i < 100 && !card; i++) { await new Promise(r => setTimeout(r, 20)); card = gate.listPendingDestructiveOps()[0]; }
    assert.ok(card);
    gate.respondToDestructiveOp(card.requestId, true);
    const result = await call;
    assert.notEqual(result.isError, true, text(result));
  } finally { await client.close(); }
});

test('a dashboard answer while the client form is open closes the client question', async () => {
  let release;
  const cancelled = [];
  const { client, asked } = await connect('claude-code', {
    answer: () => new Promise((resolve) => { release = resolve; }),
  });
  client.setNotificationHandler((await import('@modelcontextprotocol/sdk/types.js')).CancelledNotificationSchema, (n) => { cancelled.push(n.params); });
  try {
    const call = client.callTool({ name: 'orbit_server_register', arguments: { project: 'fixture', name: 'dash', command: 'node x.js' } });
    for (let i = 0; i < 100 && asked.length === 0; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(asked.length, 1);
    const [card] = gate.listPendingDestructiveOps();
    gate.respondToDestructiveOp(card.requestId, true);
    const result = await call;
    assert.notEqual(result.isError, true, text(result));
    release({ action: 'accept', content: { approve: false } });
    assert.ok(servers().some(entry => entry?.name === 'dash'), 'dashboard approval ran the operation');
  } finally { await client.close(); }
});
