// #7574 follow-up — ChatGPT receives a stable core plus the full-surface gateway.
//
// The original fix deleted ChatGPT's allowlist and expanded the connector from
// roughly 45 tools to the entire registry. OpenAI caches that catalog, so the
// expansion both bloated chat context and left installed connectors frozen on
// the obsolete list. These tests drive the REAL /mcp-v2 SDK transport and prove
// the stable profile, discovery schema, gateway dispatch, and Claude parity for
// the unfiltered surface.
//
// The Board route assertions use a stub Board host, never the live instance:
// resolveOrbitPort() reads ~/.orbit/orbit.pid first, so ORBIT_CONFIG_DIR is a
// temp directory (no pid file) and ORBIT_PORT points at the stub.

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/chatgpt-parity-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR);
// handoffDefaultMode='override' so the orbit_handoff write case exercises the
// real default-update path instead of stopping at the inherit warning.
const config = {
  settings: {},
  projects: { fixture: { path: root, settings: {}, handoffDefaultMode: 'override' } },
  tokens: [],
};
const persistConfig = async (next) => {
  writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify(next));
};
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify(config));

const { initQueue } = await import('../src/queue.js');
await initQueue();
const { mountMcpServer } = await import('../src/mcp-server.js');
const { LOCAL_MCP_TOKEN_SCOPE, mintStoredToken } = await import('../src/auth-token-store.js');
const {
  PROJECT_REPO_WRITE_TOOLS,
  MIXED_MODE_REPO_EFFECT_RESOLVERS,
} = await import('../src/mcp-repo-effect-classifier.js');
const { BOARD_MCP_TOOL_DEFINITIONS } = await import('../src/mcp-board-tools.js');
const { workingSessionSchemaContractErrors } = await import('../src/mcp-working-session-schema.js');
const {
  CHATGPT_CORE_TOOL_NAMES,
  ORBIT_CALL_NAME,
  ORBIT_LIST_TOOLS_NAME,
} = await import('../src/mcp-agent-tool-profile.js');

// An operator-scope token is the same credential a paired desktop client
// carries. It keeps authorization filtering out of the comparison so the only
// variable left between the two sessions is the client name.
const { token } = await mintStoredToken(config, {
  label: 'ChatGPT parity fixture',
  scope: LOCAL_MCP_TOKEN_SCOPE,
  persist: persistConfig,
});

// ── stub Board host ──
const boardCalls = [];
const boardApp = express();
boardApp.use(express.json({ limit: '1mb' }));
boardApp.use((req, _res, next) => {
  boardCalls.push({ method: req.method, path: req.path, body: req.body, headers: req.headers });
  next();
});
boardApp.post('/boards/:boardId/items/:slug/status', (req, res) => res.json({
  ok: true, board: req.params.boardId, slug: req.params.slug, status: req.body?.status,
}));
boardApp.post('/boards/:boardId/items/:slug/verify', (req, res) => res.json({
  ok: true, board: req.params.boardId, slug: req.params.slug, verified: true,
}));
boardApp.post('/boards/:boardId/items/:slug/claim', (req, res) => res.json({
  ok: true, board: req.params.boardId, slug: req.params.slug, claimed: true,
}));
boardApp.post('/boards', (req, res) => res.json({ ok: true, id: 'stub-board', title: req.body?.title }));
// No host argument: the Board client dials http://localhost:<port>, which can
// resolve to ::1 on Windows, so the stub must bind dual-stack.
const boardServer = boardApp.listen(0);
await new Promise((resolve) => boardServer.once('listening', resolve));
process.env.ORBIT_PORT = String(boardServer.address().port);

// ── real MCP server ──
const app = express();
mountMcpServer({
  app,
  config,
  _internalServerToken: 'fixture-internal-only',
  pkg: { version: 'test' },
  _qaRegistry: {},
  activeCodeProcesses: new Map(),
  isLocalhost: req => ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress),
  getRemoteMcpDevBypassStatus: () => ({ active: false }),
  getCachedOauthSecret: () => null,
  _getMcpDiscoveryUrls: () => ({}),
  getLocalNodeName: () => 'test',
  broadcastDeployEvent: () => {},
});
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const port = server.address().port;
test.after(() => {
  for (const listener of [boardServer, server]) {
    listener.closeAllConnections();
    listener.close();
  }
});

function entryFor(clientName) {
  return {
    url: `http://127.0.0.1:${port}/mcp-v2`,
    http_headers: { Authorization: `Bearer ${token}` },
    session: null,
    clientName,
  };
}

async function rpc(entry, method, params = {}) {
  const response = await fetch(entry.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...entry.http_headers,
      ...(entry.session ? { 'Mcp-Session-Id': entry.session } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  entry.session = response.headers.get('mcp-session-id') || entry.session;
  assert.equal(response.status, 200);
  const body = await response.text();
  const result = body.startsWith('event:') || body.startsWith('data:')
    ? JSON.parse(body.split('\n').find(line => line.startsWith('data:')).slice(5))
    : JSON.parse(body);
  assert.equal(result.error, undefined, JSON.stringify(result));
  return result.result;
}

async function openSession(entry) {
  await rpc(entry, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: entry.clientName, version: '1' },
  });
  return entry;
}

// Derived, so a Board tool added later is covered without editing this file:
// the #7574 incident was precisely a ChatGPT session that could not see a Board
// tool and fell back to a file writer.
const BOARD_TOOLS = BOARD_MCP_TOOL_DEFINITIONS.map(tool => tool.name);

const namesOf = (list) => list.tools.map(tool => tool.name);
let parityList = null;

test('#7574 follow-up gives ChatGPT a stable core plus gateway while Claude keeps the full list', async () => {
  // The ChatGPT session is deliberately first: it populates the memoized tool
  // profile, so a client-name filter would show up as a difference rather than
  // hiding behind another client's cached list.
  const chatgpt = await openSession(entryFor('openai-mcp'));
  const chatgptList = await rpc(chatgpt, 'tools/list');
  const claude = await openSession(entryFor('claude.ai'));
  const claudeList = await rpc(claude, 'tools/list');
  const chatgptAlias = await openSession(entryFor('ChatGPT'));
  const chatgptAliasList = await rpc(chatgptAlias, 'tools/list');
  const codex = await openSession(entryFor('openai-mcp (Codex)'));
  const codexList = await rpc(codex, 'tools/list');

  const claudeNames = namesOf(claudeList);
  const expectedChatGptNames = [
    ...claudeNames.filter(name => CHATGPT_CORE_TOOL_NAMES.includes(name)),
    ORBIT_LIST_TOOLS_NAME,
    ORBIT_CALL_NAME,
  ];
  assert.deepEqual(namesOf(chatgptList), expectedChatGptNames);
  assert.deepEqual(chatgptAliasList.tools, chatgptList.tools, 'the ChatGPT alias must receive the same profile');
  assert.deepEqual(codexList.tools, chatgptList.tools, 'OpenAI Codex app connections use the same bounded profile');
  assert.ok(claudeNames.length > namesOf(chatgptList).length, 'Claude must retain the full direct surface');

  for (const required of [
    'orbit_list_projects',
    'orbit_create_project',
    'orbit_start_worktree_session',
    'orbit_resume_worktree_session',
    'orbit_end_worktree_session',
    ORBIT_LIST_TOOLS_NAME,
    ORBIT_CALL_NAME,
  ]) {
    assert.ok(namesOf(chatgptList).includes(required), `${required} must be direct in ChatGPT`);
  }

  const discovery = await rpc(chatgpt, 'tools/call', {
    name: ORBIT_LIST_TOOLS_NAME,
    arguments: { query: 'board', limit: 50 },
  });
  const discoveredTools = JSON.parse(discovery.content[0].text).tools;
  for (const boardTool of BOARD_TOOLS) {
    const discovered = discoveredTools.find(tool => tool.name === boardTool);
    assert.ok(discovered, `${boardTool} must be discoverable through ${ORBIT_LIST_TOOLS_NAME}`);
    assert.ok(discovered.inputSchema, `${boardTool} discovery must include its input schema`);
  }
  parityList = claudeList;
});

test('Triage core tools have direct and gateway discovery parity; unavailable plugin fails safely', async () => {
  const chatgpt = await openSession(entryFor('openai-mcp'));
  const discovered = await rpc(chatgpt, 'tools/call', { name: ORBIT_LIST_TOOLS_NAME, arguments: { query: 'triage', limit: 50 } });
  const tools = JSON.parse(discovered.content[0].text).tools;
  for (const name of ['orbit_triage_status', 'orbit_triage_connect_project', 'orbit_triage_tickets']) {
    assert.ok(tools.some(tool => tool.name === name), name);
    assert.ok(parityList.tools.some(tool => tool.name === name), name);
  }
  const result = await rpc(chatgpt, 'tools/call', { name: ORBIT_CALL_NAME, arguments: { tool: 'orbit_triage_status', args: { project: 'fixture' } } });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /Enable the Triage plugin/);
});

test('itsaplan core status tool has direct and gateway discovery parity; unavailable plugin fails safely', async () => {
  const chatgpt = await openSession(entryFor('openai-mcp'));
  const discovered = await rpc(chatgpt, 'tools/call', { name: ORBIT_LIST_TOOLS_NAME, arguments: { query: 'itsaplan', limit: 50 } });
  const tools = JSON.parse(discovered.content[0].text).tools;
  assert.ok(tools.some(tool => tool.name === 'orbit_itsaplan_status'));
  assert.ok(parityList.tools.some(tool => tool.name === 'orbit_itsaplan_status'));
  const result = await rpc(chatgpt, 'tools/call', { name: ORBIT_CALL_NAME, arguments: { tool: 'orbit_itsaplan_status', args: { project: 'fixture' } } });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /Enable the itsaplan plugin/);
});

test('#7574 every tool description fits the reported ChatGPT character limit', async () => {
  const list = parityList || await rpc(await openSession(entryFor('claude.ai')), 'tools/list');
  const serialized = JSON.stringify(list);
  const longest = list.tools.reduce((max, tool) => Math.max(max, String(tool.description || '').length), 0);
  console.log(`[#7574] tools/list: ${list.tools.length} tools, ${Buffer.byteLength(serialized, 'utf8')} bytes serialized, longest description ${longest} chars`);

  for (const tool of list.tools) {
    const length = String(tool.description || '').length;
    assert.ok(length < 19_000, `${tool.name} description is ${length} chars (limit 19000)`);
  }
  assert.ok(longest > 0);
});

const MOVED_TO_CONTROL_PLANE = [
  'orbit_register_diary',
  'orbit_server_start',
  'orbit_godot_launch_editor',
  'orbit_godot_run_project',
  'orbit_godot_stop_project',
  'orbit_vercel_deploy',
  'orbit_railway_deploy',
  'orbit_github_pr',
];

test('#8199 repository tools and file readers advertise opt-in working_session handles', async () => {
  const list = parityList || await rpc(await openSession(entryFor('claude.ai')), 'tools/list');
  assert.ok(list.tools.length > 100, 'the profile list must be populated before this assertion runs');
  const gated = new Set([...PROJECT_REPO_WRITE_TOOLS, ...Object.keys(MIXED_MODE_REPO_EFFECT_RESOLVERS), 'orbit_read_file', 'orbit_list_files']);
  const registered = new Set(namesOf(list));
  const byName = new Map(list.tools.map(tool => [tool.name, tool]));

  // Vault approval binds an existing session; it never provisions or selects
  // an optional checkout. Its explicit security handle still must be present.
  assert.ok(byName.get('orbit_vault_delegate_exec').inputSchema.required.includes('working_session'));

  // The advisory identifies tools supporting opt-in checkout selection.
  // Lifecycle tools separately own their handle semantics.
  const advisories = list.tools
    .filter(tool => String(tool.description || '').includes('Isolation is opt-in:'))
    .map(tool => tool.name)
    .sort();
  assert.deepEqual(advisories, [...gated].filter(name => registered.has(name)).sort(),
    'repository tools and file readers advertise optional checkout selection');

  for (const name of gated) {
    if (!registered.has(name)) continue;
    assert.notEqual(byName.get(name).inputSchema.properties.working_session, undefined,
      `${name} can be a repository write and must advertise working_session`);
  }
  assert.deepEqual(workingSessionSchemaContractErrors(list.tools), [],
    'the real tools/list payload must satisfy the registry-wide working-session contract');
  assert.ok(byName.get('orbit_exec_shell').inputSchema.properties.node,
    'node-routed orbit_exec_shell must publish node alongside working_session');
  assert.ok(byName.get('orbit_exec_shell').inputSchema.properties.working_session,
    'node-routed orbit_exec_shell must preserve the explicit session field');

  // The tools #7462 exempted and #7574 completed — orbit_handoff among them:
  // their schemas must not carry a handle they will never need.
  for (const name of ['orbit_handoff', 'orbit_scaffold', ...MOVED_TO_CONTROL_PLANE]) {
    const tool = byName.get(name);
    assert.ok(tool, `${name} must be registered`);
    assert.equal(tool.inputSchema.properties?.working_session, undefined, `${name} must not advertise a handle`);
    assert.ok(!String(tool.description).includes('may pass working_session'), `${name} description must drop the suffix`);
  }
});

test('#7574 follow-up ChatGPT reaches a hidden Board tool through orbit_call', async () => {
  const chatgpt = await openSession(entryFor('openai-mcp'));
  boardCalls.length = 0;
  const result = await rpc(chatgpt, 'tools/call', {
    name: ORBIT_CALL_NAME,
    arguments: {
      tool: 'orbit_board_status',
      args: { board_id: 'agent-wiki', slug: 'p1-pilot', status: 'active' },
    },
  });

  assert.ok(!result.isError, JSON.stringify(result));
  const hit = boardCalls.find(call => call.path === '/boards/agent-wiki/items/p1-pilot/status');
  assert.ok(hit, `Board status route was not reached: ${JSON.stringify(boardCalls)}`);
  assert.equal(hit.method, 'POST');
  assert.equal(hit.body.status, 'active');
  assert.equal(hit.headers['x-orbit-surface'], 'automation');
  // The stub answered; Orbit then merged its own acting-node envelope into the
  // result, so assert the fields the stub supplied rather than one exact
  // serialization of the whole body.
  const body = JSON.parse(result.content[0].text);
  assert.equal(body.ok, true);
  assert.equal(body.board, 'agent-wiki');
  assert.equal(body.slug, 'p1-pilot');
  assert.equal(body.status, 'active');
});

test('#7574 ChatGPT Board verification and claims also reach the Board route unhooked', async () => {
  const chatgpt = await openSession(entryFor('openai-mcp'));
  boardCalls.length = 0;

  const verified = await rpc(chatgpt, 'tools/call', {
    name: 'orbit_board_verify',
    arguments: { board_id: 'agent-wiki', slug: 'p1-pilot', assertion: 'independent review passed' },
  });
  assert.ok(!verified.isError, JSON.stringify(verified));

  const claimed = await rpc(chatgpt, 'tools/call', {
    name: 'orbit_board_claim',
    arguments: { board_id: 'agent-wiki', slug: 'p1-pilot', note: 'evidence attached' },
  });
  assert.ok(!claimed.isError, JSON.stringify(claimed));

  const created = await rpc(chatgpt, 'tools/call', {
    name: 'orbit_board_write',
    arguments: { title: 'New Board', html: '<h1>New Board</h1>' },
  });
  assert.ok(!created.isError, JSON.stringify(created));

  assert.ok(boardCalls.some(call => call.path === '/boards/agent-wiki/items/p1-pilot/verify'),
    JSON.stringify(boardCalls.map(call => call.path)));
  assert.ok(boardCalls.some(call => call.path === '/boards/agent-wiki/items/p1-pilot/claim'),
    JSON.stringify(boardCalls.map(call => call.path)));
  assert.ok(boardCalls.some(call => call.method === 'POST' && call.path === '/boards'),
    JSON.stringify(boardCalls.map(call => call.path)));
});

test('#8199 orbit_write_file without a handle reaches the registered project handler', async () => {
  const chatgpt = await openSession(entryFor('openai-mcp'));
  const result = await rpc(chatgpt, 'tools/call', {
    name: 'orbit_write_file',
    arguments: { project: 'fixture', path: 'ordinary-mcp.js', content: 'export const proof = "registered project";' },
  });

  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.equal(JSON.parse(result.content[0].text).written, true);
  assert.equal(readFileSync(join(root, 'ordinary-mcp.js'), 'utf8'), 'export const proof = "registered project";');
});

test('#7574 an orbit_handoff write with no handle reaches the handler and succeeds', async () => {
  const chatgpt = await openSession(entryFor('openai-mcp'));
  const rules = '# Handoff rules\n\n- Standing rules go here.\n';
  const result = await rpc(chatgpt, 'tools/call', {
    name: 'orbit_handoff',
    arguments: { mode: 'update_project_default', project: 'fixture', content: rules },
  });

  // "not refused" alone would also pass on an unrelated handler error, which
  // is exactly how #7462's fix looked complete while orbit_handoff stayed
  // gated. Assert the write the handler performs.
  assert.ok(!result.isError, JSON.stringify(result));
  assert.match(result.content[0].text, /Updated handoff rules for project "fixture"/);
  assert.equal(readFileSync(join(root, 'context', 'handoff-default.md'), 'utf8'), `${rules.trim()}\n`);
});
