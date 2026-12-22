import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  addClaudeIsolatedAllowRule,
  mergeClaudeOrbitReadPermissions,
} from '../src/agent-config-isolation.js';
import {
  MCP_READ_TOOL_NAMES,
  MCP_SECRET_READ_TOOL_NAMES,
  MCP_WRITE_TOOL_NAMES,
  mcpPreallowableReadToolNames,
} from '../src/mcp-tool-effects.js';

test('the pre-allow list is derived from reads and excludes every secret-returning tool', () => {
  const secretReturning = ['orbit_vault_get', 'orbit_vault_list', 'orbit_vault_search'];
  for (const name of secretReturning) {
    assert.ok(MCP_READ_TOOL_NAMES.has(name), `${name} must remain classified as a read`);
    assert.ok(MCP_SECRET_READ_TOOL_NAMES.has(name), `${name} must be excluded from pre-allowing`);
  }
  const allowed = mcpPreallowableReadToolNames();
  for (const name of allowed) {
    assert.ok(MCP_READ_TOOL_NAMES.has(name));
    assert.ok(!MCP_SECRET_READ_TOOL_NAMES.has(name));
    assert.ok(!MCP_WRITE_TOOL_NAMES.has(name));
  }
});

test('Claude read-rule seeding preserves user rules and is idempotent', () => {
  const isolated = mkdtempSync(join(tmpdir(), 'orbit-preallow-'));
  const settings = join(isolated, 'settings.json');
  writeFileSync(settings, JSON.stringify({ theme: 'dark', permissions: { allow: ['Read', 'mcp__other__tool'] } }, null, 2));
  const first = mergeClaudeOrbitReadPermissions(isolated, 'orbit');
  assert.equal(first.changed, true);
  const value = JSON.parse(readFileSync(settings, 'utf8'));
  assert.deepEqual(value.permissions.allow.slice(0, 2), ['Read', 'mcp__other__tool']);
  assert.ok(value.permissions.allow.includes('mcp__orbit__orbit_status'));
  assert.ok(!value.permissions.allow.includes('mcp__orbit__orbit_vault_list'));
  assert.equal(mergeClaudeOrbitReadPermissions(isolated, 'orbit').changed, false);
  assert.equal(mergeClaudeOrbitReadPermissions(isolated, null).reason, 'orbit-mcp-connector-unavailable');
});

test('Always allow adds exactly one Orbit MCP tool rule and rejects a non-Orbit tool', () => {
  const isolated = mkdtempSync(join(tmpdir(), 'orbit-preallow-'));
  const saved = addClaudeIsolatedAllowRule(isolated, 'mcp__orbit__orbit_queue_prompt');
  assert.equal(saved.ok, true);
  const value = JSON.parse(readFileSync(join(isolated, 'settings.json'), 'utf8'));
  assert.deepEqual(value.permissions.allow, ['mcp__orbit__orbit_queue_prompt']);
  assert.equal(addClaudeIsolatedAllowRule(isolated, 'mcp__other__read_file').ok, false);
  assert.equal(existsSync(join(isolated, 'settings.json')), true);
});

test('the card is gated for destructive writes while queueing remains eligible', () => {
  const runtime = readFileSync(new URL('../src/agent-sessions/session-runtime.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(runtime, /write\(\?:_\|\$\)/, 'write_file must not receive a standing rule');
  assert.ok(MCP_WRITE_TOOL_NAMES.has('orbit_queue_prompt'), 'the queue tool remains a normal MCP write');
  assert.match(dashboard, /Always allow this tool/);
  assert.match(dashboard, /alwaysAllowEligible === true/);
});
