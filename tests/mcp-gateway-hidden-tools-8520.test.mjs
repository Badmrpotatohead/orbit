// #8520 — the orbit_list_tools / orbit_call gateway resolves the same tools a
// direct call reaches, and keeps every limit a project-scoped session has.
//
// Project-scoped agents receive ~27 direct tools plus the gateway pair. Opt-in
// tools (DanceOS without a vault key, plugin tools whose isListed() is false)
// are held out of tools/list, yet executeMcpTool still dispatches them by name.
// The gateway checked only the listed array, so it answered "Unknown tool" for
// tools a direct call reached. These tests drive the REAL /mcp-local and
// /mcp-v2 transports against a temp config (no vault, no live instance).

import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/gateway-8520-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR);
const projectDir = join(root, 'fixture');
mkdirSync(projectDir);
const config = {
  settings: {},
  projects: { fixture: { path: projectDir, settings: {} } },
  tokens: [],
};
const persistConfig = async (next) => {
  writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify(next));
};
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify(config));

const { initQueue } = await import('../src/queue.js');
await initQueue();
const { mountMcpServer } = await import('../src/mcp-server.js');
const { mintStoredToken } = await import('../src/auth-token-store.js');
const { DANCEOS_TOOL_NAMES } = await import('../src/danceos.js');
const {
  AGENT_CORE_TOOL_NAMES,
  ORBIT_CALL_NAME,
  ORBIT_LIST_TOOLS_NAME,
} = await import('../src/mcp-agent-tool-profile.js');

// Project tokens are minted at runtime so no credential-looking literal exists.
const { token: projectToken } = await mintStoredToken(config, {
  label: '#8520 project agent fixture',
  scope: ['project', 'fixture'].join(':'),
  persist: persistConfig,
});

const approvalRequests = [];
const app = express();
const mounted = mountMcpServer({
  app,
  config,
  _internalServerToken: ['fixture', 'internal', 'only'].join('-'),
  pkg: { version: 'test' },
  _qaRegistry: {},
  activeCodeProcesses: new Map(),
  isLocalhost: req => ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress),
  getRemoteMcpDevBypassStatus: () => ({ active: false }),
  getCachedOauthSecret: () => null,
  _getMcpDiscoveryUrls: () => ({}),
  getLocalNodeName: () => 'test',
  broadcastDeployEvent: () => {},
  // The confirmation card: record the request and reject it, as a human would.
  requireDestructiveOpApproval: async (request) => {
    approvalRequests.push(request);
    return { approved: false, reason: 'rejected' };
  },
  appReadSources: {
    readSweepRuns: () => ({ total: 0, rows: [] }),
    readSweepRun: () => null,
  },
});

// An opt-in plugin tool that is not listed (e.g. Reach before it is connected).
const optInCalls = [];
mounted.registerPluginTool({
  name: 'fixture8520_optin_status',
  description: 'Fixture opt-in plugin status (#8520).',
  inputSchema: { type: 'object', properties: {}, required: [] },
  isListed: () => false,
  handler: async (args) => { optInCalls.push(args); return { ok: true, reached: 'opt-in handler' }; },
});

const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const port = server.address().port;
test.after(() => {
  server.closeAllConnections();
  server.close();
});

// ── transports ──
async function localRpc(method, params = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp-local`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Orbit-Project': 'fixture' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.error, undefined, JSON.stringify(body));
  return body.result;
}

const v2 = { session: null };
async function v2Rpc(method, params = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp-v2`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${projectToken}`,
      ...(v2.session ? { 'Mcp-Session-Id': v2.session } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  v2.session = response.headers.get('mcp-session-id') || v2.session;
  assert.equal(response.status, 200);
  const text = await response.text();
  const body = text.startsWith('event:') || text.startsWith('data:')
    ? JSON.parse(text.split('\n').find(line => line.startsWith('data:')).slice(5))
    : JSON.parse(text);
  assert.equal(body.error, undefined, JSON.stringify(body));
  return body.result;
}
await v2Rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'claude-code', version: '1' } });

const TRANSPORTS = [['/mcp-local', localRpc], ['/mcp-v2', v2Rpc]];
const callTool = (rpc, name, args = {}) => rpc('tools/call', { name, arguments: args });
const viaGateway = (rpc, tool, args = {}) => callTool(rpc, ORBIT_CALL_NAME, { tool, args });
const textOf = (result) => (result?.content || []).map(part => part.text || '').join('\n');
const discover = async (rpc, query) => JSON.parse(textOf(await callTool(rpc, ORBIT_LIST_TOOLS_NAME, { query, limit: 1000 })));

const HIDDEN_DANCEOS = DANCEOS_TOOL_NAMES.find(name => name === 'orbit_danceos_get_org_summary');

test('#8520 fixture: the session is project-scoped and the opt-in tools are really hidden', async () => {
  for (const [label, rpc] of TRANSPORTS) {
    const names = (await rpc('tools/list')).tools.map(tool => tool.name);
    assert.ok(names.includes(ORBIT_CALL_NAME) && names.includes(ORBIT_LIST_TOOLS_NAME), label);
    assert.ok(names.length <= AGENT_CORE_TOOL_NAMES.length + 2, `${label} gets the compact profile (${names.length})`);
    assert.equal(names.includes(HIDDEN_DANCEOS), false, `${label}: DanceOS is hidden without a key`);
    assert.equal(names.includes('fixture8520_optin_status'), false, `${label}: unlisted opt-in tool`);
  }
  const all = (await (await fetch(`http://127.0.0.1:${port}/mcp-tools`)).json()).tools;
  assert.equal(all.includes(HIDDEN_DANCEOS), false, 'DanceOS is held out of the full list too');
  assert.equal(all.includes('fixture8520_optin_status'), false);
});

test('#8520 a hidden DanceOS tool reaches the same handler through orbit_call as directly', async () => {
  for (const [label, rpc] of TRANSPORTS) {
    const direct = await callTool(rpc, HIDDEN_DANCEOS);
    assert.doesNotMatch(textOf(direct), /Unknown tool/, `${label}: direct call reaches the DanceOS handler`);
    const gateway = await viaGateway(rpc, HIDDEN_DANCEOS);
    assert.doesNotMatch(textOf(gateway), /Unknown tool/, `${label}: ${textOf(gateway)}`);
    assert.equal(textOf(gateway), textOf(direct), `${label}: gateway and direct answer identically`);
  }
});

test('#8520 an unlisted opt-in plugin tool reaches its handler through orbit_call', async () => {
  for (const [label, rpc] of TRANSPORTS) {
    optInCalls.length = 0;
    const direct = await callTool(rpc, 'fixture8520_optin_status', { probe: 'direct' });
    assert.notEqual(direct.isError, true, `${label}: ${textOf(direct)}`);
    const gateway = await viaGateway(rpc, 'fixture8520_optin_status', { probe: 'gateway' });
    assert.notEqual(gateway.isError, true, `${label}: ${textOf(gateway)}`);
    assert.match(textOf(gateway), /opt-in handler/);
    assert.deepEqual(optInCalls, [{ probe: 'direct' }, { probe: 'gateway' }]);
  }
});

test('#8520 orbit_list_tools lists exactly what orbit_call can reach for this session', async () => {
  for (const [label, rpc] of TRANSPORTS) {
    const danceos = await discover(rpc, 'danceos');
    assert.ok(danceos.tools.some(tool => tool.name === HIDDEN_DANCEOS), `${label}: hidden DanceOS is discoverable`);
    const optIn = await discover(rpc, 'fixture8520');
    assert.deepEqual(optIn.tools.map(tool => tool.name), ['fixture8520_optin_status'], label);
    const everything = await discover(rpc, '');
    const names = everything.tools.map(tool => tool.name);
    assert.equal(everything.total, names.length, `${label}: total counts every match`);
    // Operator-only tools are refused to project agents, so they are not offered.
    for (const operatorOnly of ['orbit_vault_get', 'orbit_vault_search', 'orbit_vault_delegate_exec', 'orbit_read_server_log', 'orbit_security_dashboard']) {
      assert.equal(names.includes(operatorOnly), false, `${label}: ${operatorOnly} must not be advertised`);
    }
  }
});

test('#8520 operator-only tools stay refused through orbit_call, with a plain reason', async () => {
  for (const [label, rpc] of TRANSPORTS) {
    for (const tool of ['orbit_vault_get', 'orbit_security_dashboard', 'orbit_read_server_log']) {
      const direct = await callTool(rpc, tool, { key: 'ANY' });
      const gateway = await viaGateway(rpc, tool, { key: 'ANY' });
      for (const [how, result] of [['direct', direct], ['gateway', gateway]]) {
        assert.equal(result.isError, true, `${label} ${how} ${tool}`);
        assert.doesNotMatch(textOf(result), /Unknown tool/, `${label} ${how} ${tool}`);
        assert.doesNotMatch(textOf(result), /read-only MCP sessions/, `${label} ${how} ${tool}: the session is not read-only`);
        assert.match(textOf(result), /operator/i, `${label} ${how} ${tool}: ${textOf(result)}`);
      }
    }
  }
});

test('#8520 a disabled agent capability stays refused through orbit_call', async () => {
  for (const [label, rpc] of TRANSPORTS) {
    const result = await viaGateway(rpc, 'orbit_devtools', { action: 'evaluate', expression: '1+1' });
    assert.equal(result.isError, true, label);
    assert.match(textOf(result), /evaluation is disabled/, label);
  }
});

test('#8520 a destructive tool still raises its confirmation card through orbit_call', async () => {
  for (const [label, rpc] of TRANSPORTS) {
    const target = join(projectDir, `keep-${label.replace(/\W/g, '')}.txt`);
    writeFileSync(target, 'must survive');
    approvalRequests.length = 0;
    const result = await viaGateway(rpc, 'orbit_delete_file', { project: 'fixture', path: target });
    assert.equal(approvalRequests.length, 1, `${label}: ${textOf(result)}`);
    assert.equal(approvalRequests[0].operation, 'delete_file');
    assert.equal(result.isError, true, label);
    assert.match(textOf(result), /destructive_op_rejected/, label);
    assert.equal(existsSync(target), true, `${label}: the file was not deleted`);
  }
});

test('#8520 project scoping still applies through orbit_call', async () => {
  for (const [label, rpc] of TRANSPORTS) {
    const own = await viaGateway(rpc, 'orbit_sweep_runs_list', {});
    assert.notEqual(own.isError, true, `${label}: ${textOf(own)}`);
    const other = await viaGateway(rpc, 'orbit_sweep_runs_list', { project: 'someone-else' });
    assert.equal(other.isError, true, label);
    assert.match(textOf(other), /project_scope_mismatch/, label);
  }
});

test('#8520 a genuinely unknown name still answers Unknown tool', async () => {
  for (const [label, rpc] of TRANSPORTS) {
    const result = await viaGateway(rpc, 'orbit_no_such_tool_8520');
    assert.equal(result.isError, true, label);
    assert.match(textOf(result), /Unknown tool: orbit_no_such_tool_8520/, label);
  }
});
