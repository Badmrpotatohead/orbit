import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import toml from '@iarna/toml';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/codex-e2e-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR);
const config = { settings: {}, projects: { fixture: { path: root, settings: {} } }, tokens: [] };
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify(config));
const { initQueue, getDb } = await import('../src/queue.js');
await initQueue();
const { mountMcpServer } = await import('../src/mcp-server.js');
const { syncCodexMcpConfig, buildOrbitCodexEntry, prepareCodexRunMcpConfig } = await import('../src/codex-config.js');
const { checkRunnerOrbitMcpConnection, checkCodexMcpConnection } = await import('../src/codex-mcp-health.js');
const app = express();
mountMcpServer({ app, config, _internalServerToken: 'fixture-internal-only', pkg: { version: 'test' }, _qaRegistry: {},
  activeCodeProcesses: new Map(), isLocalhost: req => ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress),
  getRemoteMcpDevBypassStatus: () => ({ active: false }), getCachedOauthSecret: () => null,
  _getMcpDiscoveryUrls: () => ({}), getLocalNodeName: () => 'test', broadcastDeployEvent: () => {},
});
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const port = server.address().port;
// A real forwarding hop models the tunnel: Codex sends only its serialized
// headers; the relay, not the client, adds the trusted tunnel marker.
const relay = express();
relay.use(express.raw({ type: '*/*' }));
relay.use(async (req, res) => {
  const headers = { ...req.headers, 'x-orbit-tunneled': '1' };
  delete headers.host;
  delete headers['content-length'];
  const upstream = await fetch(`http://127.0.0.1:${port}${req.url}`, {
    method: req.method, headers, ...(req.body?.length ? { body: req.body } : {}),
  });
  for (const key of ['content-type', 'mcp-session-id']) if (upstream.headers.has(key)) res.set(key, upstream.headers.get(key));
  res.status(upstream.status).send(Buffer.from(await upstream.arrayBuffer()));
});
const relayServer = relay.listen(0, '127.0.0.1');
await new Promise(resolve => relayServer.once('listening', resolve));
const relayPort = relayServer.address().port;
test.after(() => { for (const listener of [relayServer, server]) { listener.closeAllConnections(); listener.close(); } });

async function rpc(entry, method, params = {}, extraHeaders = {}) {
  const response = await fetch(entry.url, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...entry.http_headers, ...(entry.session ? { 'Mcp-Session-Id': entry.session } : {}), ...extraHeaders },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  entry.session = response.headers.get('mcp-session-id') || entry.session;
  assert.equal(response.status, 200);
  const body = await response.text();
  const result = body.startsWith('event:') || body.startsWith('data:')
    ? JSON.parse(body.split('\n').find(line => line.startsWith('data:')).slice(5)) : JSON.parse(body);
  assert.equal(result.error, undefined, JSON.stringify(result));
  return result.result;
}

for (const iteration of [1, 2, 3]) for (const shape of ['local', 'stale', 'remote', 'stdio']) {
  test(`real Codex MCP transport: ${shape} repeat ${iteration}`, async () => {
    const codexDir = join(root, `${shape}-${iteration}`);
    mkdirSync(codexDir);
    if (shape === 'stale') writeFileSync(join(codexDir, 'config.toml'), '[mcp_servers.orbit]\nurl="https://stale.orbit.sivants.com/mcp-v2"\n');
    const options = { codexDir, orbitPort: port, projectSlug: 'fixture', credential: 'invalid-bearer',
      ...(shape === 'remote' ? { endpoint: `http://127.0.0.1:${relayPort}/mcp-v2`, remote: true, nodeName: 'test', tokenConfig: config, persistTokenConfig: async next => writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify(next)) } : {}),
      ...(shape === 'stdio' ? { transport: 'stdio' } : {}),
    };
    await syncCodexMcpConfig(options);
    let entry = toml.parse(readFileSync(join(codexDir, 'config.toml'), 'utf8')).mcp_servers.orbit;
    if (shape === 'stdio') {
      assert.match(entry.args[0], /codex-mcp-bridge.cjs$/);
      const child = spawn(process.execPath, entry.args, { env: { ...process.env, ...entry.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const lines = createInterface({ input: child.stdout });
      const answer = new Promise((resolve, reject) => { lines.once('line', line => resolve(JSON.parse(line))); child.once('error', reject); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'orbit_findings_search', arguments: { query: 'bridge' } } }) + '\n');
      try { assert.ok(!(await answer).result.isError); } finally { child.kill(); lines.close(); }
      entry = { url: `http://127.0.0.1:${entry.env.ORBIT_PORT}/mcp-local`, http_headers: { 'X-Orbit-Project': entry.env.ORBIT_PROJECT } };
    }
    assert.equal(entry.http_headers.Authorization !== undefined, shape === 'remote');
    assert.equal(entry.headers, undefined, 'Codex HTTP MCP uses http_headers');
    const headers = {};
    assert.ok((await rpc(entry, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'codex-test', version: '1' } }, headers)).serverInfo);
    const list = await rpc(entry, 'tools/list', {}, headers);
    for (const name of ['orbit_code_search', 'orbit_board_claim', 'orbit_findings_add', 'orbit_findings_search', 'orbit_findings_mark']) assert.ok(list.tools.some(tool => tool.name === name), name);
    const findingsAdd = list.tools.find(tool => tool.name === 'orbit_findings_add');
    assert.match(findingsAdd.description, /300 characters/);
    assert.match(findingsAdd.description, /2048 bytes/);
    assert.match(findingsAdd.description, /1024 bytes/);
    assert.match(findingsAdd.description, /behavior, procedure, constraint, failed_approach, issue/);
    assert.match(findingsAdd.description, /project, branch:<name>, task:<prompt-number>, env:<label>/);
    assert.match(findingsAdd.description, /prompt_number-only evidence is rejected/);
    assert.equal(findingsAdd.inputSchema.properties.findings.maxItems, 3);
    assert.equal(findingsAdd.inputSchema.properties.findings.items.properties.evidence.items.examples.length, 3);
    assert.ok(list.tools.find(tool => tool.name === 'orbit_findings_search').inputSchema.properties.run_id);
    if (shape === 'stdio') {
      assert.ok(list.tools.some(tool => tool.name === 'orbit_list_tools'));
      assert.ok(list.tools.some(tool => tool.name === 'orbit_call'));
      assert.ok(list.tools.length < 40, `expected compact /mcp-local profile, got ${list.tools.length} tools`);
      const gateway = await rpc(entry, 'tools/call', { name: 'orbit_call', arguments: { tool: 'orbit_list_projects', args: {} } }, headers);
      // The isolated fixture has no full project-path runtime, but reaching the
      // target's path validation proves orbit_call dispatched beyond its compact
      // advertised surface instead of being rejected as an unknown gateway tool.
      assert.match(JSON.stringify(gateway), /orbit_list_projects|path argument/);
    }
    const result = await rpc(entry, 'tools/call', { name: 'orbit_findings_search', arguments: { query: 'connection' } }, headers);
    assert.ok(!result.isError, JSON.stringify(result));
    assert.doesNotMatch(JSON.stringify(result), /project_scope_required|unscoped/);
    const mismatch = await rpc(entry, 'tools/call', { name: 'orbit_findings_search', arguments: { project: 'other', query: 'connection' } }, headers);
    assert.match(JSON.stringify(mismatch), /project_scope_mismatch/);
    if (shape === 'remote') {
      const before = entry.http_headers.Authorization;
      const stored = readFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), 'utf8');
      assert.ok(!stored.includes(before.slice(7)));
      assert.equal(JSON.parse(stored).tokens.at(-1).label, 'Codex MCP (test)');
      assert.equal(JSON.parse(stored).tokens.at(-1).scope, 'project:fixture');
      await syncCodexMcpConfig(options);
      assert.equal(toml.parse(readFileSync(join(codexDir, 'config.toml'), 'utf8')).mcp_servers.orbit.http_headers.Authorization, before);
      config.tokens = [];
      await syncCodexMcpConfig(options);
      assert.notEqual(toml.parse(readFileSync(join(codexDir, 'config.toml'), 'utf8')).mcp_servers.orbit.http_headers.Authorization, before);
    }
    if (shape === 'stdio') {
      const unscoped = await rpc({ ...entry, http_headers: {} }, 'tools/call', { name: 'orbit_findings_search', arguments: { query: 'connection' } });
      assert.match(JSON.stringify(unscoped), /mcp_authority_forbidden|loopback-anonymous/);
    }
  });
}

test('local builder drops bad bearers; remote requires credentials; self scope is retained', () => {
  assert.equal(buildOrbitCodexEntry({ credential: 'invalid' }).http_headers.Authorization, undefined);
  assert.throws(() => buildOrbitCodexEntry({ endpoint: 'https://remote.example/mcp-v2' }), /minted/);
  assert.equal(buildOrbitCodexEntry({ selfReferentialReadOnly: true }).http_headers['X-Orbit-Agent-MCP-Scope'], 'read-only');
});

test('desktop operator crosses projects over HTTP and stdio while queued runs remain scoped', async () => {
  const { issueLocalMcpToken } = await import('../src/auth-token-store.js');
  config.projects.other = { path: root, settings: {} };
  const persist = next => writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify(next));
  const issued = await issueLocalMcpToken(config, { saveConfig: persist });
  const codexDir = join(root, 'operator-home');
  const saved = await syncCodexMcpConfig({ codexDir, credential: issued.token, orbitPort: port });
  assert.equal(saved.connection.ok, true);
  const before = readFileSync(saved.configPath, 'utf8');
  const entry = toml.parse(before).mcp_servers.orbit;
  await rpc(entry, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'operator-test', version: '1' } });
  for (const project of ['fixture', 'other']) {
    const result = await rpc(entry, 'tools/call', { name: 'orbit_findings_search', arguments: { project, query: 'connection' } });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.doesNotMatch(JSON.stringify(result), /project_scope_mismatch|project_scope_required/);
  }
  const run = await prepareCodexRunMcpConfig({ codexDir, projectSlug: 'fixture', queueRowId: 1502, orbitPort: port });
  assert.equal(run.connection.ok, true);
  await rpc(run.entry, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'run-test', version: '1' } });
  const refused = await rpc(run.entry, 'tools/call', { name: 'orbit_findings_search', arguments: { project: 'other', query: 'connection' } });
  assert.match(JSON.stringify(refused), /project_scope_mismatch/);
  assert.equal(readFileSync(saved.configPath, 'utf8'), before);
  const stdio = buildOrbitCodexEntry({ transport: 'stdio', orbitPort: port, operatorCredential: issued.token });
  assert.equal((await checkRunnerOrbitMcpConnection({ entry: stdio, configPath: saved.configPath, shape: 'operator-stdio' })).ok, true);
});

test('bad bearer is rejected over real HTTP, including loopback', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/mcp-v2`, { method: 'POST', headers: { Authorization: 'Bearer invalid', 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) });
  assert.equal(response.status, 401);
});

test('routed CODEX_HOME is not written and the per-run override preserves scope', async () => {
  const original = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(root, 'routed-home');
  try {
    const result = await prepareCodexRunMcpConfig({ orbitPort: port, projectSlug: 'fixture', queueRowId: 1502 });
    assert.equal(result.configPath, null);
    const [, operatorOverride, , runOverride] = result.overrideArgs;
    assert.equal(toml.parse(operatorOverride).mcp_servers.orbit.enabled, false);
    const server = toml.parse(runOverride).mcp_servers[result.serverName];
    assert.deepEqual(server, result.entry);
    assert.equal(Object.hasOwn(server, 'trust'), false);
    assert.equal(server.http_headers['X-Orbit-Project'], 'fixture');
    assert.equal(result.connection.status, 'Local connection');
    assert.equal(result.entry.http_headers['X-Orbit-Queue-Row-Id'], '1502');
  } finally {
    if (original === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = original;
  }
});

test('runner stdio self-test uses the written bridge entry and records failure attention', async () => {
  const configPath = join(root, 'runner-mcp.json');
  const entry = buildOrbitCodexEntry({ transport: 'stdio', orbitPort: port, projectSlug: 'fixture' });
  const passed = await checkRunnerOrbitMcpConnection({ entry, projectSlug: 'fixture', configPath, shape: 'codewhale-bridge' });
  assert.equal(passed.ok, true);
  assert.equal(passed.shape, 'codewhale-bridge');

  const failed = await checkRunnerOrbitMcpConnection({
    entry: buildOrbitCodexEntry({ transport: 'stdio', orbitPort: 1, projectSlug: 'fixture' }),
    projectSlug: 'fixture', configPath, shape: 'codewhale-bridge',
  });
  assert.equal(failed.ok, false);
  const incident = getDb().prepare("SELECT * FROM autonomy_stall_incidents WHERE condition_id = 'codex-orbit-mcp' AND cleared_at IS NULL").get();
  assert.match(incident.diagnosis, /Codex has no Orbit tools:/);

  const recovered = await checkRunnerOrbitMcpConnection({ entry, projectSlug: 'fixture', configPath, shape: 'codewhale-bridge' });
  assert.equal(recovered.ok, true);
  assert.ok(getDb().prepare('SELECT cleared_at FROM autonomy_stall_incidents WHERE id = ?').get(incident.id).cleared_at);
});

test('forced self-test failure raises a redacted project attention item and next sync clears it', async () => {
  const codexDir = join(root, 'health');
  const failed = await syncCodexMcpConfig({ codexDir, projectSlug: 'fixture', orbitPort: 1 });
  assert.equal(failed.connection.status, 'Unavailable');
  const incident = getDb().prepare("SELECT * FROM autonomy_stall_incidents WHERE condition_id = 'codex-orbit-mcp' AND cleared_at IS NULL").get();
  assert.match(incident.diagnosis, /Codex has no Orbit tools:/);
  assert.equal(incident.project, 'fixture');
  const { redactCodexMcpEntry } = await import('../src/codex-mcp-health.js');
  assert.doesNotMatch(JSON.stringify(redactCodexMcpEntry({ url: 'http://localhost/mcp-v2', http_headers: { Authorization: 'Bearer secret-value' } })), /secret-value/);
  const passed = await syncCodexMcpConfig({ codexDir, projectSlug: 'fixture', orbitPort: port });
  assert.equal(passed.connection.ok, true);
  assert.ok(getDb().prepare('SELECT cleared_at FROM autonomy_stall_incidents WHERE id = ?').get(incident.id).cleared_at);
});

test('initialize 404 attention names its call, redacted endpoint, entry shape, and config path', async () => {
  const configPath = join(root, 'initialize-404', 'config.toml');
  const secrets = ['fixture-auth-value', 'extra-header-secret', 'query-secret', 'url-user-secret'];
  const entry = {
    url: 'https://url-user-secret:password-secret@127.0.0.1:4853/mcp-v2?token=query-secret',
    http_headers: { Authorization: 'fixture-auth-value', 'X-Custom-Secret': 'extra-header-secret' },
  };
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('', { status: 404 });
  try {
    const result = await checkCodexMcpConnection({ entry, projectSlug: 'fixture', configPath });
    assert.equal(result.ok, false);
    const incident = getDb().prepare("SELECT * FROM autonomy_stall_incidents WHERE condition_id = 'codex-orbit-mcp' AND instance_key = ? AND cleared_at IS NULL").get(`fixture:${configPath}`);
    assert.match(incident.diagnosis, /HTTP 404 on initialize at https:\/\/127\.0\.0\.1:4853\/mcp-v2/);
    assert.match(incident.diagnosis, /entry: remote-http/);
    assert.ok(incident.diagnosis.includes(`config: ${configPath}`));
    for (const secret of [...secrets, 'password-secret']) assert.ok(!incident.diagnosis.includes(secret), `diagnosis leaked ${secret}`);
    assert.ok(!incident.diagnosis.includes('?'), 'diagnosis must not contain the endpoint query string');
    const metadata = JSON.parse(incident.metadata_json);
    assert.equal(metadata.entry.url, 'https://127.0.0.1:4853/mcp-v2');
    assert.equal(metadata.entry.shape, 'remote-http');
    assert.equal(metadata.configPath, configPath);
    assert.ok(Object.values(metadata.entry.http_headers).every(value => value === '[redacted]'));
    assert.doesNotMatch(JSON.stringify(metadata), /fixture-auth-value|extra-header-secret|query-secret|password-secret|url-user-secret/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});
