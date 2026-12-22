import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const root = mkdtempSync(join(tmpdir(), 'orbit-mcp-session-contract-'));
const configDir = join(root, 'config');
const projectRoot = join(root, 'project');
mkdirSync(configDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = configDir;

const git = (args) => execFileSync('git', ['-c', `core.hooksPath=${join(projectRoot, '.test-hooks')}`, ...args], { cwd: projectRoot, encoding: 'utf8', stdio: 'pipe' });
git(['init', '-b', 'master']);
git(['config', 'user.email', 'session-contract@example.com']);
git(['config', 'user.name', 'Session Contract']);
git(['config', 'commit.gpgsign', 'false']);
mkdirSync(join(projectRoot, '.test-hooks'), { recursive: true });
git(['config', 'core.hooksPath', '.test-hooks']);
writeFileSync(join(projectRoot, 'package.json'), '{"name":"session-contract","version":"1.0.0"}\n');
git(['add', '-A']);
git(['commit', '-m', 'fixture']);

const config = {
  settings: {},
  projects: { fixture: { path: projectRoot, completion_log: 'COMPLETION_LOG.md', settings: {} } },
  tokens: [],
};
const persistConfig = async next => writeFileSync(join(configDir, 'config.json'), JSON.stringify(next));
writeFileSync(join(configDir, 'config.json'), JSON.stringify(config));

const { initQueue } = await import('../src/queue.js');
const { mountMcpServer } = await import('../src/mcp-server.js');
const { LOCAL_MCP_TOKEN_SCOPE, mintStoredToken } = await import('../src/auth-token-store.js');
const { workingSessionSchemaContractErrors } = await import('../src/mcp-working-session-schema.js');
await initQueue();
const { token } = await mintStoredToken(config, {
  label: 'working-session-contract',
  scope: LOCAL_MCP_TOKEN_SCOPE,
  persist: persistConfig,
});

const shellCalls = [];
const app = express();
mountMcpServer({
  app,
  config,
  pkg: { version: 'test' },
  _qaRegistry: {},
  _internalServerToken: 'fixture-internal',
  activeCodeProcesses: new Map(),
  isLocalhost: req => ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress),
  getRemoteMcpDevBypassStatus: () => ({ active: false }),
  getCachedOauthSecret: () => null,
  _getMcpDiscoveryUrls: () => ({}),
  getLocalNodeName: () => 'session-contract-node',
  broadcastDeployEvent: () => {},
  executeShellExec: async (command, cwd) => {
    shellCalls.push({ command, cwd });
    writeFileSync(join(cwd, 'shell-proof.txt'), `${command}\n`);
    return { ok: true, cwd };
  },
});
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const url = `http://127.0.0.1:${server.address().port}/mcp-v2`;

test.after(() => {
  server.closeAllConnections();
  server.close();
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});

function client() {
  return { session: null };
}

async function rpc(entry, method, params = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(entry.session ? { 'Mcp-Session-Id': entry.session } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  entry.session = response.headers.get('mcp-session-id') || entry.session;
  assert.equal(response.status, 200);
  const text = await response.text();
  const body = text.startsWith('event:') || text.startsWith('data:')
    ? JSON.parse(text.split('\n').find(line => line.startsWith('data:')).slice(5))
    : JSON.parse(text);
  assert.equal(body.error, undefined, JSON.stringify(body));
  return body.result;
}

async function initialize(entry) {
  await rpc(entry, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'working-session-contract-test', version: '1' },
  });
  return entry;
}

function toolBody(result) {
  return JSON.parse(result.content[0].text);
}

test('#8199 real HTTP MCP calls use the registered project across stateless transports and logical task ids', async () => {
  const owner = await initialize(client());
  const listed = await rpc(owner, 'tools/list');
  assert.deepEqual(workingSessionSchemaContractErrors(listed.tools), []);
  const shell = listed.tools.find(tool => tool.name === 'orbit_exec_shell');
  assert.ok(shell.inputSchema.properties.working_session);
  assert.match(shell.description, /registered project path/);
  const started = toolBody(await rpc(owner, 'tools/call', { name: 'orbit_start_worktree_session', arguments: { project: 'fixture', task: 'opt-in' } }));
  assert.ok(started.working_session);
  for (const taskId of [null, 'real-mcp-task', null]) {
    const transport = await initialize(client());
    const result = await rpc(transport, 'tools/call', {
      name: 'orbit_exec_shell', arguments: { project: 'fixture', command: 'npm run perf:journeys' },
      ...(taskId ? { _meta: { 'io.modelcontextprotocol/related-task': { taskId } } } : {}),
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(toolBody(result).cwd, projectRoot);
    assert.equal(shellCalls.at(-1).cwd, projectRoot);
  }
  const transport = await initialize(client());
  const read = await rpc(transport, 'tools/call', { name: 'orbit_read_file', arguments: { project: 'fixture', path: 'shell-proof.txt' } });
  assert.notEqual(read.isError, true, JSON.stringify(read));
  assert.match(read.content[0].text, /npm run perf:journeys/);
  const isolated = await rpc(transport, 'tools/call', { name: 'orbit_exec_shell', arguments: { project: 'fixture', command: 'npm run perf:journeys', working_session: started.working_session } });
  assert.equal(toolBody(isolated).cwd, started.working_directory);
  const ended = await rpc(transport, 'tools/call', { name: 'orbit_end_worktree_session', arguments: { working_session: started.working_session } });
  assert.equal(toolBody(ended).ok, true);
  assert.equal(existsSync(join(projectRoot, '.worktrees', 'sessions')) && readdirSync(join(projectRoot, '.worktrees', 'sessions')).length > 0, false);
});
