import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import express from 'express';

// #8573 — an agent bound to one project cannot change another project's files
// without the operator, and orbit_web_fetch refuses local addresses end to end.

// Fixture projects live outside every checkout: a write the tool publishes
// commits into the fixture's own repository, never into Orbit's.
const root = mkdtempSync(join(tmpdir(), 'orbit-cross-project-write-8573-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
process.env.ORBIT_LOG_DIR = join(root, 'logs');
process.env.ORBIT_MCP_CLIENT_SESSIONS_PATH = join(root, 'mcp-client-sessions.json');
mkdirSync(process.env.ORBIT_CONFIG_DIR);
const alphaDir = join(root, 'alpha'); mkdirSync(alphaDir);
const betaDir = join(root, 'beta'); mkdirSync(betaDir);
writeFileSync(join(betaDir, 'keep.txt'), 'beta original');
for (const dir of [alphaDir, betaDir]) {
  const git = (...args) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'master');
  writeFileSync(join(dir, 'README.md'), 'fixture');
  git('add', '-A'); git('commit', '-q', '-m', 'init');
}
const config = { settings: {}, projects: { alpha: { path: alphaDir, settings: {} }, beta: { path: betaDir, settings: {} } }, tokens: [] };
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify(config));

const { crossProjectWriteDecision } = await import('../src/mcp-write-scope.js');
const { initQueue } = await import('../src/queue.js');
await initQueue();
const { mountMcpServer } = await import('../src/mcp-server.js');
const gate = await import('../src/destructive-op-gate.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
gate.initDestructiveOpGate({ broadcastDeployEvent: () => {} });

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
await new Promise(done => server.once('listening', done));
const port = server.address().port;
test.after(() => { gate.rejectAllPendingDestructiveOps('server_restart'); server.closeAllConnections(); server.close(); });

const text = result => (result?.content || []).map(part => part.text || '').join('\n');
async function alphaAgent() {
  const client = new Client({ name: 'alpha-agent', version: '1' }, { capabilities: {} });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { 'X-Orbit-Project': 'alpha' } },
  }));
  return client;
}

test('a project agent cannot write into another project', async () => {
  const client = await alphaAgent();
  const result = await client.callTool({ name: 'orbit_write_file', arguments: { path: join(betaDir, 'keep.txt'), content: 'overwritten', force: true } });
  assert.equal(result.isError, true, text(result));
  assert.match(text(result), /project_scope_mismatch/);
  assert.equal(readFileSync(join(betaDir, 'keep.txt'), 'utf8'), 'beta original');
  const created = await client.callTool({ name: 'orbit_write_file', arguments: { path: join(betaDir, 'new.txt'), content: 'x' } });
  assert.equal(created.isError, true, text(created));
  assert.equal(existsSync(join(betaDir, 'new.txt')), false);
  await client.close();
});

test('a project agent can still write in its own project', async () => {
  const client = await alphaAgent();
  const result = await client.callTool({ name: 'orbit_write_file', arguments: { path: join(alphaDir, 'own.txt'), content: 'mine' } });
  assert.doesNotMatch(text(result), /project_scope_mismatch/);
  assert.ok(existsSync(join(alphaDir, 'own.txt')) || /pending_approval/.test(text(result)), text(result));
  await client.close();
});

test('a project agent cannot delete in another project', async () => {
  const client = await alphaAgent();
  const result = await client.callTool({ name: 'orbit_delete_file', arguments: { path: join(betaDir, 'keep.txt') } });
  assert.equal(result.isError, true, text(result));
  assert.match(text(result), /project_scope_mismatch/);
  assert.equal(existsSync(join(betaDir, 'keep.txt')), true);
  await client.close();
});

test('orbit_web_fetch refuses this machine end to end', async () => {
  const client = await alphaAgent();
  const result = await client.callTool({ name: 'orbit_web_fetch', arguments: { url: `http://127.0.0.1:${port}/mcp` } });
  assert.equal(result.isError, true);
  assert.match(text(result), /only fetches public internet addresses/);
  await client.close();
});

test('decision: project agents are refused outside their project; working sessions are staged', () => {
  const agent = { authority: 'project-agent', requestedProject: 'alpha' };
  assert.equal(crossProjectWriteDecision({ authorization: agent, targetProject: 'alpha' }), null);
  assert.equal(crossProjectWriteDecision({ authorization: agent, targetProject: 'beta' }).action, 'refuse');
  assert.equal(crossProjectWriteDecision({ authorization: agent, targetProject: 'beta' }).body.error, 'project_scope_mismatch');
  const operator = { authority: 'operator' };
  assert.equal(crossProjectWriteDecision({ authorization: operator, targetProject: 'beta' }), null);
  assert.deepEqual(crossProjectWriteDecision({ authorization: operator, workingSessionProject: 'alpha', targetProject: 'beta' }), { action: 'stage', boundProject: 'alpha' });
  assert.equal(crossProjectWriteDecision({ authorization: operator, workingSessionProject: 'alpha', targetProject: 'alpha' }), null);
  assert.equal(crossProjectWriteDecision({ authorization: agent, targetProject: null }), null);
  assert.equal(crossProjectWriteDecision({ targetProject: 'beta' }), null); // in-process callers keep their trust
});

