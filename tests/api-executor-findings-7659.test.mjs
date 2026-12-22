import assert from 'node:assert/strict';
import test from 'node:test';

import {
  API_EXECUTOR_MCP_ALLOWLIST,
  fetchMcpToolSurface,
  runApiExecutor,
  toOpenAiTool,
} from '../src/api-executor.js';

const FINDINGS_TOOLS = ['orbit_findings_add', 'orbit_findings_search', 'orbit_findings_mark'];
const EXPECTED_ALLOWLIST = [
  'orbit_read_file',
  'orbit_write_file',
  'orbit_list_files',
  'orbit_delete_file',
  'orbit_exec_shell',
  'orbit_git_status',
  'orbit_git_log',
  'orbit_git_diff',
  'orbit_git_show',
  'orbit_get_completions',
  'orbit_status',
  'orbit_list_projects',
  'orbit_get_context_file',
  'orbit_list_context',
  'orbit_append_context',
  ...FINDINGS_TOOLS,
];

function rpcResponse(result) {
  return {
    ok: true,
    status: 200,
    async json() { return { jsonrpc: '2.0', id: 1, result }; },
  };
}

function toolCall(id, name, args) {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

const findingsAddSchema = {
  type: 'object',
  properties: {
    run_id: { type: 'number' },
    findings: {
      type: 'array',
      minItems: 1,
      maxItems: 3,
      items: {
        type: 'object',
        properties: {
          assertion: { type: 'string' },
          kind: { type: 'string', enum: ['behavior', 'procedure', 'constraint', 'failed_approach', 'issue'] },
          scope: { type: 'string' },
          evidence: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                commit: { type: 'string' },
              },
            },
          },
        },
        required: ['assertion', 'kind', 'scope', 'evidence'],
      },
    },
  },
  required: ['findings', 'run_id'],
};

const findingsSearchSchema = {
  type: 'object',
  properties: { query: { type: 'string' } },
  required: ['query'],
};

const findingsMarkSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    action: { type: 'string', enum: ['cited', 'stale', 'retired'] },
    run_id: { type: 'number' },
  },
  required: ['id', 'action', 'run_id'],
};

const findingsToolFixture = [
  { name: 'orbit_findings_add', description: 'add', inputSchema: findingsAddSchema },
  { name: 'orbit_findings_search', description: 'search', inputSchema: findingsSearchSchema },
  { name: 'orbit_findings_mark', description: 'mark', inputSchema: findingsMarkSchema },
  { name: 'orbit_unrelated_tool', description: 'must not be exposed', inputSchema: { type: 'object' } },
];

test('API executor allowlist contains exactly the findings tools in addition to its existing surface', () => {
  assert.deepEqual([...API_EXECUTOR_MCP_ALLOWLIST], EXPECTED_ALLOWLIST);
  for (const name of FINDINGS_TOOLS) assert.equal(API_EXECUTOR_MCP_ALLOWLIST.has(name), true, name);
});

test('fetchMcpToolSurface exposes findings tools for a project-scoped run', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return rpcResponse({ tools: findingsToolFixture });
  };
  try {
    const surface = await fetchMcpToolSurface({ projectSlug: 'orbit' });
    assert.equal(surface.mode, 'mcp');
    assert.deepEqual(surface.tools.map(tool => tool.function.name), FINDINGS_TOOLS);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].options.headers['x-orbit-project'], 'orbit');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('toOpenAiTool preserves the findings array item schema in a fixture round-trip', () => {
  const converted = toOpenAiTool(findingsToolFixture[0]);
  assert.equal(converted.type, 'function');
  assert.equal(converted.function.name, 'orbit_findings_add');
  assert.deepEqual(converted.function.parameters, findingsAddSchema);
  assert.deepEqual(converted.function.parameters.properties.findings.items, findingsAddSchema.properties.findings.items);
});

test('API executor sends project scope to /mcp-local for seeded findings search and add calls', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  const seededRunId = 7659;
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    const project = options.headers['x-orbit-project'];
    requests.push({ url, body, project });
    assert.match(url, /\/mcp-local$/);
    assert.equal(project, 'orbit');
    if (body.method === 'tools/list') return rpcResponse({ tools: findingsToolFixture });
    assert.equal(body.method, 'tools/call');
    if (body.params.name === 'orbit_findings_search') {
      return rpcResponse({
        content: [{ type: 'text', text: JSON.stringify({ project, findings: [{ project, assertion: 'seeded finding' }] }) }],
      });
    }
    assert.equal(body.params.name, 'orbit_findings_add');
    assert.equal(body.params.arguments.run_id, seededRunId);
    return rpcResponse({
      content: [{ type: 'text', text: JSON.stringify({ project, findings: [{ project, run_id: seededRunId }] }) }],
    });
  };

  let providerCall = 0;
  try {
    const facts = await runApiExecutor({
      baseUrl: 'https://mock.invalid',
      directBaseUrl: 'https://mock.invalid',
      routing: { baseUrl: 'https://mock.invalid', source: 'provider_default' },
      model: 'grok-4.6',
      apiKey: 'test-only',
      prompt: 'Capture the seeded finding.',
      projectRoot: process.cwd(),
      projectSlug: 'orbit',
      queueRowId: seededRunId,
      complexity: 'low',
      providerRequest: async ({ tools }) => {
        assert.ok(tools.some(tool => tool.function.name === 'orbit_findings_add'));
        assert.ok(tools.some(tool => tool.function.name === 'orbit_findings_search'));
        const responses = [
          { finish_reason: 'tool_calls', message: { content: '', tool_calls: [toolCall('search-1', 'orbit_findings_search', { query: 'seeded' })] } },
          { finish_reason: 'tool_calls', message: { content: '', tool_calls: [toolCall('add-1', 'orbit_findings_add', {
            run_id: seededRunId,
            findings: [{ assertion: 'seeded finding', kind: 'constraint', scope: 'task:#7659', evidence: [{ path: 'src/api-executor.js' }] }],
          })] } },
          { finish_reason: 'stop', message: { content: 'captured', tool_calls: [] } },
        ];
        return { choices: [responses[providerCall++]], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
      },
    });
    assert.equal(facts.exitCode, 0, JSON.stringify(facts));
    assert.equal(requests.length, 3);
    assert.deepEqual(requests.map(request => request.body.method), ['tools/list', 'tools/call', 'tools/call']);
    assert.deepEqual(requests.slice(1).map(request => request.body.params.name), ['orbit_findings_search', 'orbit_findings_add']);
    assert.ok(requests.slice(1).every(request => request.project === 'orbit'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
