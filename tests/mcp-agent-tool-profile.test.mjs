import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AGENT_CORE_TOOL_NAMES,
  CHATGPT_CORE_TOOL_NAMES,
  ORBIT_CALL_NAME,
  ORBIT_LIST_TOOLS_NAME,
  filterToolsForAgent,
  filterToolsForChatGpt,
  filterToolsForGeminiChat,
  handleAgentGatewayTool,
  isChatGptMcpClient,
  isGeminiChatMcpClient,
  isAgentGatewayTool,
  isProjectScopedAgentRequest,
  searchTools,
  toolGroups,
} from '../src/mcp-agent-tool-profile.js';

const TOOLS = [
  { name: 'orbit_code_search', description: 'Search indexed code', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
  { name: 'orbit_recall_decision', description: 'Recall past decisions', inputSchema: { type: 'object' } },
  { name: 'orbit_why_here', description: 'Explain symbol decision lineage', inputSchema: { type: 'object' } },
  { name: 'orbit_decision_detail', description: 'Verify decision and retrieve arc', inputSchema: { type: 'object' } },
  { name: 'orbit_claim_work', description: 'Announce advisory cross-node work', inputSchema: { type: 'object' } },
  { name: 'orbit_list_work_claims', description: 'List advisory cross-node work', inputSchema: { type: 'object' } },
  { name: 'orbit_note_send', description: 'Send an agent note', inputSchema: { type: 'object' } },
  { name: 'orbit_swarm_propose', description: 'Propose a swarm plan', inputSchema: { type: 'object' } },
  { name: 'orbit_note_join', description: 'Join an agent thread', inputSchema: { type: 'object' } },
  { name: 'orbit_note_list', description: 'List agent notes', inputSchema: { type: 'object' } },
  { name: 'orbit_note_ack', description: 'Acknowledge an agent note', inputSchema: { type: 'object' } },
  { name: 'orbit_agent_identify', description: 'Register this agent for notes', inputSchema: { type: 'object' } },
  { name: 'orbit_agent_peers', description: 'List note agents', inputSchema: { type: 'object' } },
  { name: 'orbit_findings_add', description: 'Record project findings', inputSchema: { type: 'object' } },
  { name: 'orbit_findings_search', description: 'Search project findings', inputSchema: { type: 'object' } },
  { name: 'orbit_findings_mark', description: 'Mark project findings', inputSchema: { type: 'object' } },
  { name: 'orbit_plan_check', description: 'Check a plan against active decisions', inputSchema: { type: 'object' } },
  { name: 'orbit_board_list', description: 'List boards', inputSchema: { type: 'object' } },
  { name: 'orbit_board_read', description: 'Read a board', inputSchema: { type: 'object' } },
  { name: 'orbit_board_activate', description: 'Activate a board', inputSchema: { type: 'object' } },
  { name: 'orbit_board_update', description: 'Update a board', inputSchema: { type: 'object' } },
  { name: 'orbit_board_delete', description: 'Delete a board', inputSchema: { type: 'object' } },
  { name: 'orbit_board_write', description: 'Write a board', inputSchema: { type: 'object' } },
  { name: 'orbit_board_claim', description: 'Claim a board item', inputSchema: { type: 'object' } },
  { name: 'orbit_board_status', description: 'Read board status', inputSchema: { type: 'object' } },
  { name: 'orbit_board_verify', description: 'Verify a board item', inputSchema: { type: 'object' } },
  { name: 'orbit_board_attach_asset', description: 'Attach a board asset', inputSchema: { type: 'object' } },
  { name: 'orbit_agent_work_list', description: 'List agent work items', inputSchema: { type: 'object' } },
  { name: 'orbit_agent_work_complete', description: 'Hand back an agent work result', inputSchema: { type: 'object' } },
  { name: 'orbit_agent_activity', description: 'Read the agent scorecard and everyday views', inputSchema: { type: 'object' } },
  { name: 'orbit_read_file', description: 'Read a file from disk', inputSchema: { type: 'object' } },
  { name: 'orbit_list_projects', description: 'List registered projects', inputSchema: { type: 'object' } },
  { name: 'orbit_create_project', description: 'Create a project', inputSchema: { type: 'object', required: ['slug'] } },
  { name: 'orbit_start_worktree_session', description: 'Start a working session', inputSchema: { type: 'object' } },
  { name: 'orbit_resume_worktree_session', description: 'Resume a working session', inputSchema: { type: 'object' } },
  { name: 'orbit_end_worktree_session', description: 'End a working session', inputSchema: { type: 'object' } },
  { name: 'orbit_vercel_deploy', description: 'Deploy to Vercel', inputSchema: { type: 'object' } },
  { name: 'is_generate_image', description: 'Generate an image', inputSchema: { type: 'object' } },
];

const parse = (result) => JSON.parse(result.content[0].text);

test('detects an Orbit-managed agent connection by project header', () => {
  assert.equal(isProjectScopedAgentRequest({ 'x-orbit-project': 'kpmg-it-audit-hub' }), true);
  assert.equal(isProjectScopedAgentRequest({ 'X-Orbit-Project': 'kpmg-it-audit-hub' }), true);
});

test('a connection without the project header is not an agent session', () => {
  assert.equal(isProjectScopedAgentRequest({}), false);
  assert.equal(isProjectScopedAgentRequest({ 'x-orbit-project': '   ' }), false);
});

test('self-referential read-only sessions keep their own profile', () => {
  assert.equal(isProjectScopedAgentRequest({
    'x-orbit-project': 'orbit',
    'x-orbit-agent-mcp-scope': 'read-only',
    'x-orbit-agent-project': 'orbit',
  }), false);
});

test('the agent surface is the core tools plus the gateway pair', () => {
  const filtered = filterToolsForAgent(TOOLS);
  assert.deepEqual(filtered.map((tool) => tool.name), [
    ...AGENT_CORE_TOOL_NAMES,
    ORBIT_LIST_TOOLS_NAME,
    ORBIT_CALL_NAME,
  ]);
});

test('detects OpenAI chat and Codex MCP clients without matching Claude', () => {
  assert.equal(isChatGptMcpClient({ name: 'openai-mcp' }), true);
  assert.equal(isChatGptMcpClient({ name: 'openai-mcp (Codex)' }), true);
  assert.equal(isChatGptMcpClient({ name: 'ChatGPT' }), true);
  assert.equal(isChatGptMcpClient({ name: 'claude.ai' }), false);
});

test('the ChatGPT surface includes project/session essentials plus the gateway pair', () => {
  const filtered = filterToolsForChatGpt(TOOLS);
  const names = filtered.map(tool => tool.name);
  for (const required of [
    'orbit_list_projects',
    'orbit_create_project',
    'orbit_start_worktree_session',
    'orbit_resume_worktree_session',
    'orbit_end_worktree_session',
    ORBIT_LIST_TOOLS_NAME,
    ORBIT_CALL_NAME,
  ]) {
    assert.ok(names.includes(required), `${required} must be direct`);
    assert.ok(CHATGPT_CORE_TOOL_NAMES.includes(required) || [ORBIT_LIST_TOOLS_NAME, ORBIT_CALL_NAME].includes(required));
  }
  assert.ok(!names.includes('is_generate_image'), 'long-tail tools stay behind the gateway');
});

test('core tools keep their real schemas', () => {
  const codeSearch = filterToolsForAgent(TOOLS).find((tool) => tool.name === 'orbit_code_search');
  assert.deepEqual(codeSearch.inputSchema, TOOLS[0].inputSchema);
});

test('project-scoped agents receive the findings tools directly', () => {
  const filtered = filterToolsForAgent(TOOLS);
  assert.deepEqual(
    filtered.filter((tool) => tool.name.startsWith('orbit_findings_')).map((tool) => tool.name),
    ['orbit_findings_add', 'orbit_findings_search', 'orbit_findings_mark'],
  );
  assert.deepEqual(
    AGENT_CORE_TOOL_NAMES.filter((name) => name.startsWith('orbit_findings_')),
    ['orbit_findings_add', 'orbit_findings_search', 'orbit_findings_mark'],
  );
  assert.equal(isProjectScopedAgentRequest({}), false, 'unscoped sessions do not use the agent profile');
  assert.equal(isProjectScopedAgentRequest({ 'x-orbit-agent-project': 'orbit', 'x-orbit-agent-mcp-scope': 'read-only' }), false, 'self-referential sessions use their own profile');
});

test('the discovery tool advertises the groups it can reach', () => {
  const listTool = filterToolsForAgent(TOOLS).find((tool) => tool.name === ORBIT_LIST_TOOLS_NAME);
  assert.match(listTool.description, /image-studio/);
  assert.match(listTool.description, /vercel/);
  assert.ok(toolGroups(TOOLS).includes('image-studio'));
});

test('search matches on name and description, and requires every term', () => {
  assert.deepEqual(searchTools(TOOLS, 'image').map((t) => t.name), ['is_generate_image']);
  assert.deepEqual(searchTools(TOOLS, 'deploy vercel').map((t) => t.name), ['orbit_vercel_deploy']);
  assert.deepEqual(searchTools(TOOLS, 'deploy nonsense'), []);
});

test('search honours the limit', () => {
  assert.equal(searchTools(TOOLS, '', { limit: 2 }).length, 2);
});

test('orbit_list_tools returns the full reachable surface', async () => {
  const result = await handleAgentGatewayTool(ORBIT_LIST_TOOLS_NAME, { limit: 1000 }, { tools: TOOLS, dispatch: () => {
    throw new Error('dispatch must not be called for discovery');
  } });
  assert.equal(parse(result).total, TOOLS.length);
  const createProject = parse(result).tools.find(tool => tool.name === 'orbit_create_project');
  assert.deepEqual(createProject.inputSchema, TOOLS.find(tool => tool.name === 'orbit_create_project').inputSchema);
});

test('orbit_call dispatches through the normal executor', async () => {
  const calls = [];
  const result = await handleAgentGatewayTool(
    ORBIT_CALL_NAME,
    { tool: 'is_generate_image', args: { prompt: 'a cat' } },
    { tools: TOOLS, dispatch: (name, args) => { calls.push([name, args]); return { ok: true }; } },
  );
  assert.deepEqual(calls, [['is_generate_image', { prompt: 'a cat' }]]);
  assert.deepEqual(result, { ok: true });
});

test('orbit_call reaches the project-scoped findings search tool', async () => {
  const calls = [];
  await handleAgentGatewayTool(
    ORBIT_CALL_NAME,
    { tool: 'orbit_findings_search', args: { query: 'runner capture' } },
    { tools: TOOLS, dispatch: (name, args) => { calls.push([name, args]); return { ok: true }; } },
  );
  assert.deepEqual(calls, [['orbit_findings_search', { query: 'runner capture' }]]);
});

test('orbit_call defaults missing args to an empty object', async () => {
  const calls = [];
  await handleAgentGatewayTool(
    ORBIT_CALL_NAME,
    { tool: 'orbit_read_file' },
    { tools: TOOLS, dispatch: (name, args) => { calls.push([name, args]); return {}; } },
  );
  assert.deepEqual(calls, [['orbit_read_file', {}]]);
});

test('orbit_call rejects an unknown tool and suggests alternatives', async () => {
  const result = await handleAgentGatewayTool(
    ORBIT_CALL_NAME,
    { tool: 'generate_image' },
    { tools: TOOLS, dispatch: () => { throw new Error('must not dispatch'); } },
  );
  assert.equal(result.isError, true);
  assert.deepEqual(parse(result).suggestions, ['is_generate_image']);
});

test('orbit_call cannot invoke the gateway tools recursively', async () => {
  const result = await handleAgentGatewayTool(
    ORBIT_CALL_NAME,
    { tool: ORBIT_CALL_NAME },
    { tools: TOOLS, dispatch: () => { throw new Error('must not dispatch'); } },
  );
  assert.equal(result.isError, true);
});

test('orbit_call requires a tool name', async () => {
  const result = await handleAgentGatewayTool(ORBIT_CALL_NAME, {}, { tools: TOOLS, dispatch: () => ({}) });
  assert.equal(result.isError, true);
});

test('non-gateway tool names fall through untouched', async () => {
  assert.equal(isAgentGatewayTool('orbit_read_file'), false);
  const result = await handleAgentGatewayTool('orbit_read_file', {}, { tools: TOOLS, dispatch: () => ({}) });
  assert.equal(result, null);
});

test('Gemini chat lists only the gateway pair so it needs two approvals', () => {
  const listed = filterToolsForGeminiChat(TOOLS);
  assert.deepEqual(listed.map((tool) => tool.name), [ORBIT_LIST_TOOLS_NAME, ORBIT_CALL_NAME]);
  assert.ok(listed.every((tool) => isAgentGatewayTool(tool.name)));
});

test('Gemini chat profile applies to tunneled Gemini clients only', () => {
  assert.equal(isGeminiChatMcpClient({ name: 'Gemini' }, { remote: true }), true);
  assert.equal(isGeminiChatMcpClient({ name: 'gemini-cli-mcp-client' }, { remote: true }), true);
  assert.equal(isGeminiChatMcpClient({ name: 'gemini-cli-mcp-client' }, { remote: false }), false);
  assert.equal(isGeminiChatMcpClient({ name: 'openai-mcp' }, { remote: true }), false);
  assert.equal(isGeminiChatMcpClient(undefined, { remote: true }), false);
});
