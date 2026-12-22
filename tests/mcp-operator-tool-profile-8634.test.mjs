// #8634 — core / full tool profiles for operator connections, built on the
// existing orbit_list_tools / orbit_call gateway.
//
// These tests drive the REAL /mcp-local and /mcp-v2 transports against a temp
// config. An operator session (no project header, loopback or a full-scope
// token) is the only thing the profile touches; project-agent sessions keep
// their own compact profile.

import './helpers/codex-mcp-sandbox.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import toml from '@iarna/toml';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/profile-8634-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR);
const projectDir = join(root, 'fixture');
mkdirSync(projectDir);
const config = {
  settings: {},
  projects: { fixture: { path: projectDir, settings: {} } },
  tokens: [],
};
const persistConfig = async () => {
  writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify(config));
};
await persistConfig();

const { initQueue } = await import('../src/queue.js');
await initQueue();
const { mountMcpServer } = await import('../src/mcp-server.js');
const { mintStoredToken } = await import('../src/auth-token-store.js');
const {
  AGENT_CORE_TOOL_NAMES,
  DEFAULT_OPERATOR_TOOL_PROFILE,
  OPERATOR_CORE_TOOL_NAMES,
  OPERATOR_CORE_TOOL_REASONS,
  ORBIT_CALL_NAME,
  ORBIT_LIST_TOOLS_NAME,
  normalizeOperatorToolProfile,
  resolveOperatorToolProfile,
  resolveToolCategory,
  searchTools,
  toolCategory,
} = await import('../src/mcp-agent-tool-profile.js');
const { listPendingDestructiveOps, respondToDestructiveOp } = await import('../src/destructive-op-gate.js');
const {
  buildClaudeLocalMcpEntry,
  buildGeminiLocalMcpEntry,
  syncLocalMcpAutoConfig,
  writeClaudeLocalMcpConfig,
  writeCodexLocalMcpConfig,
  writeGeminiLocalMcpConfig,
} = await import('../src/local-mcp-auto-config.js');

const { token: operatorToken } = await mintStoredToken(config, {
  label: '#8634 operator fixture',
  scope: 'full',
  persist: persistConfig,
});
const { token: projectToken } = await mintStoredToken(config, {
  label: '#8634 project fixture',
  scope: ['project', 'fixture'].join(':'),
  persist: persistConfig,
});

const approvalRequests = [];
const app = express();
mountMcpServer({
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

const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const port = server.address().port;
test.after(() => {
  server.closeAllConnections();
  server.close();
});

// ── transports ──
// A project agent over /mcp-local (loopback + project header). Operators come
// in over /mcp-v2 with a full-scope bearer; unauthenticated loopback is read-only.
function localOperator({ profile = null, via = 'header', project = null } = {}) {
  return async (method, params = {}) => {
    const url = new URL(`http://127.0.0.1:${port}/mcp-local`);
    const headers = { 'Content-Type': 'application/json', ...(project ? { 'X-Orbit-Project': project } : {}) };
    if (profile && via === 'header') headers['X-Orbit-Tool-Profile'] = profile;
    if (profile && via === 'query') url.searchParams.set('profile', profile);
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.error, undefined, JSON.stringify(body));
    return body.result;
  };
}

// A /mcp-v2 session with a bearer; the profile rides on the URL or a header.
async function v2Session({ bearer, profile = null, via = 'query' }) {
  const state = { session: null };
  const rpc = async (method, params = {}) => {
    const url = new URL(`http://127.0.0.1:${port}/mcp-v2`);
    if (profile && via === 'query') url.searchParams.set('profile', profile);
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${bearer}`,
        ...(profile && via === 'header' ? { 'X-Orbit-Tool-Profile': profile } : {}),
        ...(state.session ? { 'Mcp-Session-Id': state.session } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    state.session = response.headers.get('mcp-session-id') || state.session;
    assert.equal(response.status, 200);
    const text = await response.text();
    const body = text.startsWith('event:') || text.startsWith('data:')
      ? JSON.parse(text.split('\n').find(line => line.startsWith('data:')).slice(5))
      : JSON.parse(text);
    assert.equal(body.error, undefined, JSON.stringify(body));
    return body.result;
  };
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'claude-code', version: '1' } });
  return rpc;
}

const namesOf = async (rpc) => (await rpc('tools/list')).tools.map(tool => tool.name);
const callTool = (rpc, name, args = {}) => rpc('tools/call', { name, arguments: args });
const viaGateway = (rpc, tool, args = {}) => callTool(rpc, ORBIT_CALL_NAME, { tool, args });
const textOf = (result) => (result?.content || []).map(part => part.text || '').join('\n');
const discover = async (rpc, args) => JSON.parse(textOf(await callTool(rpc, ORBIT_LIST_TOOLS_NAME, args)));

const operatorRpc = (options = {}) => v2Session({ bearer: operatorToken, ...options });
const fullNames = await namesOf(await operatorRpc());

// ── profile resolution ──

test('#8634 the default is full, and a value that names neither profile never selects one', () => {
  assert.equal(DEFAULT_OPERATOR_TOOL_PROFILE, 'full');
  assert.equal(resolveOperatorToolProfile({}), 'full');
  assert.equal(resolveOperatorToolProfile({ query: { profile: 'bogus' }, headers: { 'x-orbit-tool-profile': 'nope' } }), 'full');
  assert.equal(normalizeOperatorToolProfile(' CORE '), 'core');
  assert.equal(normalizeOperatorToolProfile(['core']), 'core');
  assert.equal(normalizeOperatorToolProfile(''), null);
});

test('#8634 URL beats header beats the global setting', () => {
  const headers = { 'x-orbit-tool-profile': 'core' };
  assert.equal(resolveOperatorToolProfile({ headers, globalDefault: 'full' }), 'core');
  assert.equal(resolveOperatorToolProfile({ query: { profile: 'full' }, headers, globalDefault: 'core' }), 'full');
  assert.equal(resolveOperatorToolProfile({ globalDefault: 'core' }), 'core');
});

test('#8634 shipped settings carry no global default, so operators get the full list', async () => {
  assert.equal(config.settings.mcpToolProfile, undefined);
  assert.ok(fullNames.length > 100, `full list has ${fullNames.length} tools`);
  assert.equal(fullNames.includes(ORBIT_CALL_NAME), false, 'the full list has no gateway');
});

// ── the core list ──

test('#8634 OPERATOR_CORE_TOOL_NAMES: 25-40 tools, each with a reason, none a second gateway', () => {
  assert.ok(OPERATOR_CORE_TOOL_NAMES.length >= 25, `${OPERATOR_CORE_TOOL_NAMES.length} core tools`);
  assert.ok(OPERATOR_CORE_TOOL_NAMES.length + 2 <= 40, 'core plus the gateway pair stays within 40');
  assert.equal(new Set(OPERATOR_CORE_TOOL_NAMES).size, OPERATOR_CORE_TOOL_NAMES.length);
  for (const name of OPERATOR_CORE_TOOL_NAMES) {
    assert.ok(String(OPERATOR_CORE_TOOL_REASONS[name] || '').length > 3, `${name} has a reason`);
    assert.ok(fullNames.includes(name), `${name} is a real tool on the full list`);
  }
  for (const name of ['orbit_status', 'orbit_queue_list', 'orbit_queue_prompt', 'orbit_cancel_prompt', 'orbit_amend_prompt',
    'orbit_board_list', 'orbit_git_status', 'orbit_git_log', 'orbit_git_diff', 'orbit_needs_you_list', 'orbit_daily_summary',
    'orbit_get_context', 'orbit_write_context', 'orbit_read_file', 'orbit_write_file', 'orbit_note_send', 'orbit_server_status',
    'orbit_findings_search', 'orbit_recall_decision', 'orbit_plan_check']) {
    assert.ok(OPERATOR_CORE_TOOL_NAMES.includes(name), `${name} is core`);
  }
  assert.ok(!OPERATOR_CORE_TOOL_NAMES.includes('orbit_tools_search') && !OPERATOR_CORE_TOOL_NAMES.includes('orbit_tools_invoke'));
});

for (const [label, make] of [
  ['/mcp-v2 header', async () => operatorRpc({ profile: 'core', via: 'header' })],
  ['/mcp-v2 ?profile=', async () => operatorRpc({ profile: 'core', via: 'query' })],
]) {
  test(`#8634 core tools/list is 40 or fewer (${label}); the default session still gets the full list`, async () => {
    const core = await namesOf(await make());
    assert.ok(core.length <= 40, `core returned ${core.length}`);
    assert.ok(core.includes(ORBIT_LIST_TOOLS_NAME) && core.includes(ORBIT_CALL_NAME));
    for (const name of OPERATOR_CORE_TOOL_NAMES) assert.ok(core.includes(name), `core lists ${name}`);
    const full = await namesOf(await operatorRpc({ profile: 'full' }));
    assert.deepEqual(full, fullNames, 'an explicit full profile returns every tool the default does');
    assert.deepEqual(await namesOf(await operatorRpc()), fullNames);
  });
}

test('#8634 /mcp-v2 operator: ?profile=core and the header both select core; full stays whole', async () => {
  const byUrl = await v2Session({ bearer: operatorToken, profile: 'core', via: 'query' });
  const byHeader = await v2Session({ bearer: operatorToken, profile: 'core', via: 'header' });
  const full = await v2Session({ bearer: operatorToken });
  const coreUrl = await namesOf(byUrl);
  assert.ok(coreUrl.length <= 40, `core returned ${coreUrl.length}`);
  assert.deepEqual(await namesOf(byHeader), coreUrl);
  const fullV2 = await namesOf(full);
  assert.ok(fullV2.length > 100);
  assert.equal(fullV2.includes(ORBIT_CALL_NAME), false);
});

test('#8634 the global setting sets the default; a per-connection value still overrides it', async () => {
  config.settings.mcpToolProfile = 'core';
  try {
    assert.ok((await namesOf(await operatorRpc())).length <= 40, 'no choice follows the global default');
    assert.deepEqual(await namesOf(await operatorRpc({ profile: 'full' })), fullNames, 'a connection can ask for full');
    const v2 = await v2Session({ bearer: operatorToken });
    assert.ok((await namesOf(v2)).length <= 40);
  } finally {
    delete config.settings.mcpToolProfile;
  }
  assert.deepEqual(await namesOf(await operatorRpc()), fullNames);
});

test('#8634 project-agent sessions keep their own profile whatever the operator profile says', async () => {
  const agent = await namesOf(localOperator({ project: 'fixture', profile: 'full' }));
  assert.ok(agent.length <= AGENT_CORE_TOOL_NAMES.length + 2);
  const agentCore = await namesOf(localOperator({ project: 'fixture', profile: 'core' }));
  assert.deepEqual(agentCore, agent);
  const v2 = await v2Session({ bearer: projectToken, profile: 'core' });
  assert.deepEqual(await namesOf(v2), agent);
});

// ── every tool stays callable by name on core ──

test('#8634 every full-list tool is reachable by name on a core connection', async () => {
  for (const [label, rpc] of [
    ['/mcp-v2 query', await operatorRpc({ profile: 'core' })],
    ['/mcp-v2 header', await operatorRpc({ profile: 'core', via: 'header' })],
  ]) {
    const listed = new Set(await namesOf(rpc));
    const found = await discover(rpc, { limit: 1000 });
    const foundNames = new Set(found.tools.map(tool => tool.name));
    assert.equal(found.truncated, undefined, label);
    for (const name of fullNames) {
      assert.ok(listed.has(name) || foundNames.has(name), `${label}: ${name} is neither listed nor discoverable`);
    }
    // Discoverable is what orbit_call resolves: the gateway lists exactly the
    // tools it will dispatch, and refuses the rest with a reason.
    const hidden = fullNames.filter(name => !listed.has(name));
    assert.ok(hidden.length > 100, `${label}: core hides most of the surface`);
  }
});

test('#8634 a call by name returns the same result on core and full', async () => {
  const core = await operatorRpc({ profile: 'core' });
  const full = await operatorRpc({ profile: 'full' });
  for (const [tool, args] of [
    ['orbit_sweep_runs_list', {}],
    ['orbit_list_projects', {}],
    ['orbit_vercel_get_envs', {}],
  ]) {
    const onFull = await callTool(full, tool, args);
    const onCoreDirect = await callTool(core, tool, args);
    const onCoreGateway = await viaGateway(core, tool, args);
    assert.equal(textOf(onCoreDirect), textOf(onFull), `${tool} direct on core`);
    assert.equal(textOf(onCoreGateway), textOf(onFull), `${tool} via orbit_call on core`);
    assert.equal(Boolean(onCoreGateway.isError), Boolean(onFull.isError), tool);
  }
});

// ── orbit_call keeps every approval ──

test('#8634 a confirmation-card tool raises the same card through orbit_call as directly', async () => {
  const rpc = await operatorRpc({ profile: 'core' });
  const results = {};
  for (const how of ['direct', 'gateway']) {
    const target = join(projectDir, `keep-${how}.txt`);
    writeFileSync(target, 'must survive');
    approvalRequests.length = 0;
    const args = { project: 'fixture', path: target };
    results[how] = how === 'direct' ? await callTool(rpc, 'orbit_delete_file', args) : await viaGateway(rpc, 'orbit_delete_file', args);
    assert.equal(approvalRequests.length, 1, `${how}: ${textOf(results[how])}`);
    assert.equal(approvalRequests[0].operation, 'delete_file');
    assert.equal(results[how].isError, true, how);
    assert.match(textOf(results[how]), /destructive_op_rejected/, how);
    assert.equal(existsSync(target), true, `${how}: the file was not deleted`);
  }
});

test('#8634 a prepare/commit pair keeps both of its steps through orbit_call', async () => {
  const rpc = await operatorRpc({ profile: 'core' });
  const commit = 'orbit_danceos_commit_campaign_send';
  const sendToken = 'tok-send-8634-fixture';
  // Step one: the commit without confirmed:true is refused before any card.
  approvalRequests.length = 0;
  const directRefused = await callTool(rpc, commit, { sendToken });
  const gatewayRefused = await viaGateway(rpc, commit, { sendToken });
  assert.equal(directRefused.isError, true);
  assert.match(textOf(directRefused), /DESTRUCTIVE/);
  assert.equal(textOf(gatewayRefused), textOf(directRefused), 'the same refusal');
  assert.equal(approvalRequests.length, 0, 'no card until the caller confirms');
  // Step two: confirmed:true raises the real Orbit confirmation card, both ways.
  // DanceOS uses the shared destructive-op gate, so the card is a pending op
  // here; rejecting it plays the part of the human.
  for (const how of ['direct', 'gateway']) {
    const args = { sendToken: `${how}-${sendToken}`, confirmed: true };
    const call = how === 'direct' ? callTool(rpc, commit, args) : viaGateway(rpc, commit, args);
    let card = null;
    for (let attempt = 0; attempt < 100 && !card; attempt += 1) {
      card = listPendingDestructiveOps().find(op => op.operation === 'commit_campaign_send'
        && op.details?.sendTokenRef === args.sendToken.slice(0, 8) + '…') || null;
      if (!card) await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(card, `${how}: the confirmation card was raised`);
    assert.equal(respondToDestructiveOp(card.requestId, false).status, 'ok');
    const result = await call;
    assert.equal(result.isError, true, how);
    assert.match(textOf(result), /rejected/i, `${how}: ${textOf(result)}`);
  }
  // The prepare step is a normal listed-or-gateway tool, not a way around it.
  const prepare = await discover(rpc, { query: 'prepare campaign send' });
  assert.equal(prepare.tools[0].name, 'orbit_danceos_prepare_campaign_send');
});

test('#8634 vault-gated reads are refused the same way through orbit_call', async () => {
  // A project-scoped session may not read secrets. Direct and gateway must
  // refuse identically, on a core operator connection and on the project one.
  const projectRpc = await v2Session({ bearer: projectToken });
  for (const [tool, args] of [
    ['orbit_vault_get', { service: 'ANY' }],
    ['orbit_vercel_get_envs', { projectId: 'prj_fixture8634', unmask: true }],
  ]) {
    const direct = await callTool(projectRpc, tool, args);
    const gateway = await viaGateway(projectRpc, tool, args);
    assert.equal(direct.isError, true, `${tool} direct`);
    assert.equal(gateway.isError, true, `${tool} gateway`);
    assert.equal(textOf(gateway), textOf(direct), `${tool}: identical refusal`);
    assert.match(textOf(direct), /operator/i, tool);
  }
  // An operator on the core profile reaches the same vault handler both ways,
  // and an unauthenticated development bypass would be refused for both.
  const operator = await operatorRpc({ profile: 'core' });
  const direct = await callTool(operator, 'orbit_vault_get', { service: 'no-such-service-8634' });
  const gateway = await viaGateway(operator, 'orbit_vault_get', { service: 'no-such-service-8634' });
  assert.equal(textOf(gateway), textOf(direct));
  assert.equal(Boolean(gateway.isError), Boolean(direct.isError));
});

// ── orbit_list_tools: category, ranking, default limit ──

const SAMPLE_QUERIES = [
  ['vercel env', /^orbit_vercel_/],
  ['firestore query', /^orbit_firestore_query$/],
  ['sentry issues', /^orbit_sentry_issues$/],
  ['stripe revenue', /^orbit_stripe_revenue$/],
  ['neon schema', /^orbit_neon_schema$/],
  ['railway logs', /^orbit_railway_logs$/],
  ['supabase storage', /^orbit_supabase_storage$/],
  ['godot run project', /^orbit_godot_run_project$/],
  ['security audit start', /^orbit_security_audit_start$/],
  ['generate image', /^(is_generate_image|orbit_image_generate)/],
  ['benchmark create', /^orbit_benchmark_create$/],
  ['github pr', /^orbit_github_pr/],
];

test('#8634 orbit_list_tools finds the right tool for sample queries, best match first', async () => {
  assert.ok(SAMPLE_QUERIES.length >= 10);
  const rpc = await operatorRpc({ profile: 'core' });
  for (const [query, expected] of SAMPLE_QUERIES) {
    const found = await discover(rpc, { query });
    assert.ok(found.tools.length > 0, `"${query}" found nothing`);
    assert.match(found.tools[0].name, expected, `"${query}" -> ${found.tools.slice(0, 4).map(t => t.name).join(', ')}`);
  }
});

test('#8634 orbit_list_tools returns 15 by default, with full input schemas, and says when it truncated', async () => {
  const rpc = await operatorRpc({ profile: 'core' });
  const found = await discover(rpc, {});
  assert.equal(found.tools.length, 15);
  assert.equal(found.truncated, true);
  assert.ok(found.total > 100);
  for (const tool of found.tools) {
    assert.equal(typeof tool.inputSchema, 'object', tool.name);
    assert.ok(tool.description !== undefined);
  }
  const wide = await discover(rpc, { limit: 40 });
  assert.equal(wide.tools.length, 40);
  const fullRpc = await operatorRpc({ profile: 'full' });
  const direct = (await fullRpc('tools/list')).tools;
  const sample = found.tools[0];
  assert.deepEqual(sample.inputSchema, direct.find(tool => tool.name === sample.name).inputSchema, 'schemas are the real ones');
});

test('#8634 category narrows the search; query ranks inside it', async () => {
  const rpc = await operatorRpc({ profile: 'core' });
  for (const [category, expectedPrefix] of [
    ['security', /^orbit_security_/],
    ['image studio', /^(is_|orbit_image_)/],
    ['deploy', /^orbit_(vercel|railway|appstore|playstore|slack_deploy)_/],
    ['data', /^orbit_(neon|supabase|firestore|stripe|sentry)_/],
    ['github', /^orbit_github_/],
    ['godot', /^orbit_godot_/],
    ['danceos/reach', /^(orbit_danceos_|reach_)/],
    ['relay/discord', /^(relay_|discord_|orbit_discord_notify)/],
    ['benchmarks', /^orbit_benchmark_/],
  ]) {
    const found = await discover(rpc, { category, limit: 1000 });
    assert.ok(found.tools.length > 0, `${category} is empty`);
    for (const tool of found.tools) assert.match(tool.name, expectedPrefix, `${category}: ${tool.name}`);
    assert.ok(found.categories.includes(resolveToolCategory(category)), category);
  }
  const ranked = await discover(rpc, { category: 'data', query: 'sentry issues' });
  assert.equal(ranked.tools[0].name, 'orbit_sentry_issues');
  assert.ok(ranked.tools.every(tool => toolCategory(tool.name) === 'data'));
  assert.equal((await discover(rpc, { category: 'security', query: 'zzznomatch8634' })).tools.length, 0, 'a query outside the category finds nothing');
});

test('#8634 an unknown category is an error that names the real ones', async () => {
  const rpc = await operatorRpc({ profile: 'core' });
  const result = await callTool(rpc, ORBIT_LIST_TOOLS_NAME, { category: 'no-such-category' });
  assert.equal(result.isError, true);
  const body = JSON.parse(textOf(result));
  assert.match(body.error, /Unknown category/);
  assert.ok(body.categories.includes('security'));
});

test('#8634 category aliases and loose spellings resolve', () => {
  assert.equal(resolveToolCategory('Image-Studio'), 'image studio');
  assert.equal(resolveToolCategory('danceos'), 'danceos/reach');
  assert.equal(resolveToolCategory('reach'), 'danceos/reach');
  assert.equal(resolveToolCategory('discord'), 'relay/discord');
  assert.equal(resolveToolCategory('nope'), null);
  assert.deepEqual(searchTools([{ name: 'orbit_status', description: '' }], '', { category: 'nope' }), []);
});

test('#8634 there is exactly one gateway pair: no second search or invoke tool', async () => {
  const core = await namesOf(await operatorRpc({ profile: 'core' }));
  const gateways = core.filter(name => !OPERATOR_CORE_TOOL_NAMES.includes(name));
  assert.deepEqual(gateways.sort(), [ORBIT_CALL_NAME, ORBIT_LIST_TOOLS_NAME].sort());
  for (const name of [...fullNames, ...core]) assert.ok(!/^orbit_tools_(search|invoke)$/.test(name), name);
});

// ── client configs: Claude Code, Codex and AGY set the profile together ──

const TOK = 'tok_toolprofile8634abcd';

async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'orbit-profile-8634-'));
  await mkdir(join(home, '.claude'), { recursive: true });
  await mkdir(join(home, '.codex'), { recursive: true });
  await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  return {
    home,
    claude: join(home, '.claude.json'),
    claudeManaged: join(home, '.claude', 'orbit-local-mcp-managed.json'),
    codex: join(home, '.codex', 'config.toml'),
    codexManaged: join(home, '.codex', 'orbit-local-mcp-managed.json'),
    gemini: join(home, '.gemini', 'antigravity-cli', 'mcp_config.json'),
    geminiManaged: join(home, '.gemini', 'antigravity-cli', 'orbit-local-mcp-managed.json'),
  };
}

test('#8634 entries carry the profile header only when a profile was chosen', () => {
  const endpoint = 'http://127.0.0.1:4853/mcp-v2';
  assert.deepEqual(Object.keys(buildClaudeLocalMcpEntry({ endpoint, credential: TOK }).headers), ['Authorization']);
  assert.deepEqual(Object.keys(buildGeminiLocalMcpEntry({ endpoint, credential: TOK }).headers), ['Authorization']);
  assert.equal(buildClaudeLocalMcpEntry({ endpoint, credential: TOK, toolProfile: 'core' }).headers['X-Orbit-Tool-Profile'], 'core');
  assert.equal(buildGeminiLocalMcpEntry({ endpoint, credential: TOK, toolProfile: 'full' }).headers['X-Orbit-Tool-Profile'], 'full');
  assert.equal(buildClaudeLocalMcpEntry({ endpoint, credential: TOK, toolProfile: 'bogus' }).headers['X-Orbit-Tool-Profile'], undefined);
});

test('#8634 the three writers each write the profile into their own file', async () => {
  const paths = await makeHome();
  await writeFile(paths.gemini, '{}\n', 'utf8');
  const claude = await writeClaudeLocalMcpConfig({
    settingsPath: paths.claude, managedPath: paths.claudeManaged,
    endpoint: 'http://127.0.0.1:4853/mcp-v2', credential: TOK, toolProfile: 'core',
  });
  const codex = await writeCodexLocalMcpConfig({
    configPath: paths.codex, managedPath: paths.codexManaged, credential: TOK, toolProfile: 'core',
  });
  const gemini = await writeGeminiLocalMcpConfig({
    configPath: paths.gemini, managedPath: paths.geminiManaged,
    endpoint: 'http://127.0.0.1:4853/mcp-v2', credential: TOK, toolProfile: 'core',
  });
  assert.equal(claude.ok && codex.ok && gemini.ok, true);
  assert.equal(JSON.parse(await readFile(paths.claude, 'utf8')).mcpServers.claude_ai_orbit.headers['X-Orbit-Tool-Profile'], 'core');
  assert.equal(toml.parse(await readFile(paths.codex, 'utf8')).mcp_servers.orbit.http_headers['X-Orbit-Tool-Profile'], 'core');
  assert.equal(JSON.parse(await readFile(paths.gemini, 'utf8')).mcpServers.orbit.headers['X-Orbit-Tool-Profile'], 'core');
});

test('#8634 sync with a profile sets all three clients, remembers it, and a later sync keeps it', async () => {
  const paths = await makeHome();
  await writeFile(paths.gemini, '{}\n', 'utf8');
  const cfg = { port: 4853, tokens: [], settings: {} };
  const options = {
    loadConfig: () => cfg,
    saveConfig: (next) => { Object.assign(cfg, next); },
    homedir: paths.home,
    probe: false,
    orbitPort: 4853,
  };
  const first = await syncLocalMcpAutoConfig({ ...options, toolProfile: 'core' });
  assert.equal(first.ok, true);
  const headerOf = async () => ({
    claude: JSON.parse(await readFile(paths.claude, 'utf8')).mcpServers.claude_ai_orbit.headers['X-Orbit-Tool-Profile'],
    codex: toml.parse(await readFile(paths.codex, 'utf8')).mcp_servers.orbit.http_headers['X-Orbit-Tool-Profile'],
    gemini: JSON.parse(await readFile(paths.gemini, 'utf8')).mcpServers.orbit.headers['X-Orbit-Tool-Profile'],
  });
  assert.deepEqual(await headerOf(), { claude: 'core', codex: 'core', gemini: 'core' });
  assert.deepEqual(cfg.settings.mcpClientToolProfiles, { claude: 'core', codex: 'core', gemini: 'core' });
  // The sign-in refresh passes no profile; the remembered choice survives it.
  await syncLocalMcpAutoConfig(options);
  assert.deepEqual(await headerOf(), { claude: 'core', codex: 'core', gemini: 'core' });
  // And switching back is just as uniform.
  await syncLocalMcpAutoConfig({ ...options, toolProfile: 'full' });
  assert.deepEqual(await headerOf(), { claude: 'full', codex: 'full', gemini: 'full' });
});

test('#8634 a sync with no profile ever chosen writes entries with no profile header', async () => {
  const paths = await makeHome();
  await writeFile(paths.gemini, '{}\n', 'utf8');
  const cfg = { port: 4853, tokens: [], settings: {} };
  await syncLocalMcpAutoConfig({
    loadConfig: () => cfg, saveConfig: (next) => { Object.assign(cfg, next); },
    homedir: paths.home, probe: false, orbitPort: 4853,
  });
  assert.equal(JSON.parse(await readFile(paths.claude, 'utf8')).mcpServers.claude_ai_orbit.headers['X-Orbit-Tool-Profile'], undefined);
  assert.equal(toml.parse(await readFile(paths.codex, 'utf8')).mcp_servers.orbit.http_headers['X-Orbit-Tool-Profile'], undefined);
  assert.equal(JSON.parse(await readFile(paths.gemini, 'utf8')).mcpServers.orbit.headers['X-Orbit-Tool-Profile'], undefined);
});
