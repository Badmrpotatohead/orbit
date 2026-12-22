import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildSelfReferentialOrbitMcpHeaders,
  filterSelfReferentialOrbitMcpTools,
  isOrbitSelfReferentialProjectSlug,
  isSelfReferentialOrbitMcpReadOnlyTool,
  isSelfReferentialOrbitMcpRequest,
  ORBIT_SELF_MCP_PROJECT_HEADER,
  ORBIT_SELF_MCP_SCOPE_HEADER,
} from './orbit-mcp-access.js';
import { injectManagedOrbitMcpServers } from './routes/settings.js';

test('self-referential Orbit MCP detection is explicit to project orbit', () => {
  assert.equal(isOrbitSelfReferentialProjectSlug('orbit'), true);
  assert.equal(isOrbitSelfReferentialProjectSlug('ORBIT'), true);
  assert.equal(isOrbitSelfReferentialProjectSlug('hereforit'), false);
});

test('self-referential Orbit MCP request requires both scope and project headers', () => {
  const headers = buildSelfReferentialOrbitMcpHeaders();
  assert.equal(isSelfReferentialOrbitMcpRequest({
    [ORBIT_SELF_MCP_SCOPE_HEADER.toLowerCase()]: headers[ORBIT_SELF_MCP_SCOPE_HEADER],
    [ORBIT_SELF_MCP_PROJECT_HEADER.toLowerCase()]: headers[ORBIT_SELF_MCP_PROJECT_HEADER],
  }), true);
  assert.equal(isSelfReferentialOrbitMcpRequest({
    [ORBIT_SELF_MCP_SCOPE_HEADER.toLowerCase()]: headers[ORBIT_SELF_MCP_SCOPE_HEADER],
    [ORBIT_SELF_MCP_PROJECT_HEADER.toLowerCase()]: 'hereforit',
  }), false);
});

test('self-referential Orbit MCP read-only surface excludes mutating tools', () => {
  assert.equal(isSelfReferentialOrbitMcpReadOnlyTool('orbit_status'), true);
  assert.equal(isSelfReferentialOrbitMcpReadOnlyTool('orbit_get_completions'), true);
  assert.equal(isSelfReferentialOrbitMcpReadOnlyTool('orbit_read_file'), true);
  assert.equal(isSelfReferentialOrbitMcpReadOnlyTool('orbit_git_diff'), true);

  assert.equal(isSelfReferentialOrbitMcpReadOnlyTool('orbit_queue_prompt'), false);
  assert.equal(isSelfReferentialOrbitMcpReadOnlyTool('orbit_decompose'), false);
  assert.equal(isSelfReferentialOrbitMcpReadOnlyTool('orbit_cancel_prompt'), false);
  assert.equal(isSelfReferentialOrbitMcpReadOnlyTool('orbit_write_file'), false);
  assert.equal(isSelfReferentialOrbitMcpReadOnlyTool('orbit_vault_set'), false);
  assert.equal(isSelfReferentialOrbitMcpReadOnlyTool('orbit_exec_shell'), false);

  const filtered = filterSelfReferentialOrbitMcpTools([
    { name: 'orbit_status' },
    { name: 'orbit_queue_prompt' },
    { name: 'orbit_decompose' },
    { name: 'orbit_read_file' },
  ]);
  assert.deepEqual(filtered.map((tool) => tool.name), ['orbit_status', 'orbit_read_file']);
});

test('Claude Code managed Orbit MCP injection only adds read-only headers when requested', async () => {
  const fullProjectRoot = await mkdtemp(join(tmpdir(), 'orbit-claude-mcp-full-'));
  await injectManagedOrbitMcpServers(fullProjectRoot, {
    mcpUrl: 'http://localhost:4853/mcp-v2',
    token: 'test-token',
  });
  const fullConfig = JSON.parse(await readFile(join(fullProjectRoot, '.mcp.json'), 'utf8'));
  assert.deepEqual(fullConfig.mcpServers.orbit.headers, {
    Authorization: 'Bearer test-token',
  });

  const restrictedProjectRoot = await mkdtemp(join(tmpdir(), 'orbit-claude-mcp-readonly-'));
  await injectManagedOrbitMcpServers(restrictedProjectRoot, {
    mcpUrl: 'http://localhost:4853/mcp-v2',
    token: 'test-token',
    selfReferentialReadOnly: true,
  });
  const restrictedConfig = JSON.parse(await readFile(join(restrictedProjectRoot, '.mcp.json'), 'utf8'));
  assert.equal(restrictedConfig.mcpServers.orbit.headers.Authorization, 'Bearer test-token');
  assert.equal(restrictedConfig.mcpServers.orbit.headers[ORBIT_SELF_MCP_SCOPE_HEADER], 'read-only');
  assert.equal(restrictedConfig.mcpServers.orbit.headers[ORBIT_SELF_MCP_PROJECT_HEADER], 'orbit');
});
