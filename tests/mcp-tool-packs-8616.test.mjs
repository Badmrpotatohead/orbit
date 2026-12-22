// #8616 — opt-in tool packs. Drives the REAL /mcp-local and /mcp-v2 transports
// against a temp config (no vault, no live instance), like #8520.

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/packs-8616-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR);
const projectDir = join(root, 'fixture');
mkdirSync(projectDir);
const configPath = join(process.env.ORBIT_CONFIG_DIR, 'config.json');
const config = {
  settings: {},
  projects: { fixture: { path: projectDir, settings: {} }, plain: { path: projectDir, settings: {} } },
  tokens: [],
};
const writeConfig = (next) => writeFileSync(configPath, JSON.stringify(next));
writeConfig(config);
const setPack = (project, id, value) => {
  const next = JSON.parse(readFileSync(configPath, 'utf8'));
  if (value === null) delete next.projects[project].settings[`toolPacks.${id}`];
  else next.projects[project].settings[`toolPacks.${id}`] = value;
  writeConfig(next);
  config.projects[project].settings = next.projects[project].settings;
};

const { initQueue } = await import('../src/queue.js');
await initQueue();
const { mountMcpServer } = await import('../src/mcp-server.js');
const { mintStoredToken } = await import('../src/auth-token-store.js');
const { DANCEOS_TOOL_NAMES } = await import('../src/danceos.js');
const packs = await import('../src/mcp-tool-packs.js');
const { AGENT_CORE_TOOL_NAMES, ORBIT_CALL_NAME } = await import('../src/mcp-agent-tool-profile.js');

const { token: projectToken } = await mintStoredToken(config, {
  label: '#8616 project agent fixture',
  scope: ['project', 'fixture'].join(':'),
  persist: async (next) => writeConfig(next),
});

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
  requireDestructiveOpApproval: async () => ({ approved: false, reason: 'rejected' }),
  appReadSources: { readSweepRuns: () => ({ total: 0, rows: [] }), readSweepRun: () => null },
});

// Reach and Discord tools come from plugins that are not loaded here. Stand-ins
// with the real names; reach is "connected" (isListed true), as in a live setup.
const pluginCalls = [];
for (const name of ['reach_status', 'discord_channels']) {
  mounted.registerPluginTool({
    name,
    description: `Fixture ${name} (#8616).`,
    inputSchema: { type: 'object', properties: {}, required: [] },
    isListed: () => true,
    handler: async (args) => { pluginCalls.push(name); return { ok: true, reached: `${name} handler`, args }; },
  });
}

const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const port = server.address().port;
test.after(() => { server.closeAllConnections(); server.close(); });

async function localRpc(method, params = {}, project = 'fixture') {
  const response = await fetch(`http://127.0.0.1:${port}/mcp-local`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(project ? { 'X-Orbit-Project': project } : {}) },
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
const listNames = async (rpc) => (await rpc('tools/list')).tools.map(tool => tool.name);
const viaGateway = (rpc, tool, args = {}) => rpc('tools/call', { name: ORBIT_CALL_NAME, arguments: { tool, args } });
const textOf = (result) => (result?.content || []).map(part => part.text || '').join('\n');
const packNames = (names) => names.filter(name => packs.packForTool(name));

// One representative tool per pack. DanceOS is held out of the listing without a
// vault key, so it is reached by name; the others are real or fixture-registered.
const ONE_PER_PACK = {
  danceos: 'orbit_danceos_get_org_summary',
  reach: 'reach_status',
  itsaplan: 'orbit_itsaplan_status',
  discord: 'discord_channels',
  godot: 'orbit_godot_get_version',
};

test('#8616 the five packs exist, own their tools and are off by default', () => {
  assert.deepEqual([...packs.TOOL_PACK_IDS], ['danceos', 'reach', 'itsaplan', 'discord', 'godot']);
  for (const [id, tool] of Object.entries(ONE_PER_PACK)) assert.equal(packs.packForTool(tool), id, tool);
  assert.ok(DANCEOS_TOOL_NAMES.every(name => packs.packForTool(name) === 'danceos'));
  assert.equal(packs.packForTool('orbit_code_search'), null);
  assert.deepEqual(packs.enabledPacksForProject({ settings: {} }), []);
  assert.deepEqual(packs.enabledPacksForProject(undefined), []);
  assert.equal(packs.packForTool('orbit_discord_notify'), 'discord');
});

test('#8616 record and core tools are never in a pack', () => {
  for (const name of AGENT_CORE_TOOL_NAMES) assert.equal(packs.packForTool(name), null, name);
  for (const name of ['orbit_findings_add', 'orbit_board_claim', 'orbit_agent_activity', 'orbit_recall_decision']) {
    assert.ok(AGENT_CORE_TOOL_NAMES.includes(name), name);
  }
});

test('#8616 with every pack off, no pack tool is listed on either transport', async () => {
  for (const [label, rpc] of TRANSPORTS) {
    const names = await listNames(rpc);
    assert.deepEqual(packNames(names), [], label);
    for (const name of AGENT_CORE_TOOL_NAMES) assert.ok(names.includes(name), `${label}: ${name} stays direct`);
    console.log(`#8616 count ${label} agent default: ${names.length}`);
  }
  // No project header: the operator's full list, minus every pack tool.
  const full = await listNames((m, p) => localRpc(m, p, null));
  assert.deepEqual(packNames(full), []);
  console.log(`#8616 count full list, packs off: ${full.length}`);
  const registered = (await (await fetch(`http://127.0.0.1:${port}/mcp-tools`)).json()).tools;
  const inPacks = packNames(registered);
  console.log(`#8616 count registry ${registered.length}, pack tools ${inPacks.length}, non-pack ${registered.length - inPacks.length}`);
});

test('#8616 a gateway call reaches one tool from each pack while the packs are off', async () => {
  for (const [label, rpc] of TRANSPORTS) {
    for (const [id, tool] of Object.entries(ONE_PER_PACK)) {
      const result = await viaGateway(rpc, tool);
      assert.doesNotMatch(textOf(result), /Unknown tool/, `${label} ${id}/${tool}: ${textOf(result)}`);
    }
  }
  assert.ok(pluginCalls.includes('reach_status') && pluginCalls.includes('discord_channels'));
});

test('#8616 a project with the Reach pack on sees Reach tools directly, and only those', async () => {
  setPack('fixture', 'reach', true);
  for (const [label, rpc] of TRANSPORTS) {
    const names = await listNames(rpc);
    assert.ok(names.includes('reach_status'), `${label}: Reach is direct`);
    assert.deepEqual(packNames(names), ['reach_status'], `${label}: no other pack leaks in`);
    for (const name of AGENT_CORE_TOOL_NAMES) assert.ok(names.includes(name), `${label}: ${name}`);
    const direct = await rpc('tools/call', { name: 'reach_status', arguments: {} });
    assert.equal(textOf(direct), textOf(await viaGateway(rpc, 'reach_status')), label);
    console.log(`#8616 count ${label} agent, reach on: ${names.length}`);
  }
  // A project that did not turn it on is unaffected.
  assert.deepEqual(packNames(await listNames((m, p) => localRpc(m, p, 'plain'))), []);
});

test('#8616 turning the pack off again hides the tools but they stay callable', async () => {
  setPack('fixture', 'reach', null);
  for (const [label, rpc] of TRANSPORTS) {
    assert.deepEqual(packNames(await listNames(rpc)), [], label);
    assert.doesNotMatch(textOf(await viaGateway(rpc, 'reach_status')), /Unknown tool/, label);
  }
});

test('#8616 a pack setting is validated: known pack, boolean value', () => {
  assert.equal(packs.validateToolPackSetting('toolPacks.godot', true), null);
  assert.equal(packs.validateToolPackSetting('toolPacks.godot', null), null);
  assert.match(packs.validateToolPackSetting('toolPacks.godot', 'yes'), /true or false/);
  assert.match(packs.validateToolPackSetting('toolPacks.nope', true), /Unknown tool pack/);
  assert.equal(packs.validateToolPackSetting('somethingElse', 'x'), null);
});

test('#8616 a session with no project sees a pack only if some project turned it on', () => {
  const tools = [{ name: 'a' }, { name: 'reach_status' }, { name: 'orbit_godot_get_version' }];
  assert.deepEqual(packs.filterToolsByPacks(tools, []).map(t => t.name), ['a']);
  const projects = { x: { settings: { 'toolPacks.godot': true } }, y: { settings: {} } };
  assert.deepEqual(packs.enabledPacksForSession(projects, null), ['godot']);
  assert.deepEqual(packs.enabledPacksForSession(projects, 'y'), []);
  assert.deepEqual(packs.enabledPacksForSession(projects, 'x'), ['godot']);
  assert.deepEqual(packs.enabledPackTools(tools, ['godot']).map(t => t.name), ['orbit_godot_get_version']);
});

test('#8616 the Settings modal lists exactly the catalog packs, off unless the setting is true', () => {
  const html = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'latin1');
  const block = html.match(/const PSM_TOOL_PACKS = \[([\s\S]*?)\n\];/);
  assert.ok(block, 'PSM_TOOL_PACKS present');
  const ids = [...block[1].matchAll(/id: '([a-z]+)'/g)].map(m => m[1]);
  assert.deepEqual(ids, [...packs.TOOL_PACK_IDS]);
  assert.match(html, /ps\['toolPacks\.' \+ pack\.id\] === true/);
  assert.match(html, /saveProjectSetting\(slug, 'toolPacks\.' \+ pack\.id, packOn \? true : null\)/);
  assert.doesNotMatch(block[0], /#[0-9a-fA-F]{3,6}|rgba?\(/, 'no colour literals');
});
