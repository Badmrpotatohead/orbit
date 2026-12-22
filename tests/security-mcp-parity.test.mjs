import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSecurityService } from '../src/security/service.js';
import { SECURITY_MCP_TOOL_DEFINITIONS } from '../src/mcp-security-tool-definitions.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const inventory = JSON.parse(read('../src/security/mcp-parity.json'));
const routeSource = read('../src/routes/security.js');
const mcpSource = read('../src/mcp-security-tools.js');
const toolsByName = new Map(SECURITY_MCP_TOOL_DEFINITIONS.map(tool => [tool.name, tool]));
const DECISIONS = new Set(['mcp', 'presentation', 'unavailable']);

function routeKeys() {
  return [...routeSource.matchAll(/app\.(get|post|put|patch|delete)\('(\/api\/security[^']*)'/g)].map(([, method, path]) => `${method.toUpperCase()} ${path}`);
}

function serviceCapabilityKeys() {
  const service = createSecurityService({ store: {}, scanProject: async () => ({}), resolveProject: () => null, getProjects: () => ({}) });
  const keys = [];
  for (const [key, value] of Object.entries(service)) {
    if (typeof value === 'function') keys.push(`service.${key}`);
    else if (value && typeof value === 'object') for (const [inner, fn] of Object.entries(value)) if (typeof fn === 'function') keys.push(`service.${key}.${inner}`);
  }
  return keys;
}

function storeCallKeys() {
  const fromRoutes = [...routeSource.matchAll(/getStore\(\)\.(\w+)\(/g)].map(([, name]) => `store.${name}`);
  const fromMcp = [...mcpSource.matchAll(/\bstore\.(\w+)\(/g)].map(([, name]) => `store.${name}`);
  return [...new Set([...fromRoutes, ...fromMcp])];
}

function assertDecision(key, entry) {
  assert.ok(entry && DECISIONS.has(entry.decision), `${key} needs a decision of mcp, presentation, or unavailable`);
  if (entry.decision === 'mcp') assert.ok(toolsByName.has(entry.tool), `${key} names an unregistered Security MCP tool: ${entry.tool}`);
  else assert.ok(typeof entry.reason === 'string' && entry.reason.length >= 60, `${key} needs a written reason for having no MCP tool`);
}

test('every Security HTTP route has exactly one MCP parity decision', () => {
  const routes = routeKeys();
  assert.equal(routes.length, 44, 'Security includes protected evidence, fixed-name Full audit reports and native preview staging routes');
  assert.equal(new Set(routes).size, routes.length, 'route keys are unique');
  assert.deepEqual([...routes].sort(), Object.keys(inventory.routes).sort(), 'a new, renamed, or removed Security route needs an inventory decision in src/security/mcp-parity.json');
  for (const key of routes) assertDecision(key, inventory.routes[key]);
});

test('every Security service capability and store call has an MCP parity decision', () => {
  const capabilities = [...serviceCapabilityKeys(), ...storeCallKeys()];
  const missing = capabilities.filter(key => !inventory.capabilities[key]);
  assert.deepEqual(missing, [], `Security capabilities without a parity decision: ${missing.join(', ')}`);
  const stale = Object.keys(inventory.capabilities).filter(key => !capabilities.includes(key));
  assert.deepEqual(stale, [], `parity inventory names capabilities that no longer exist: ${stale.join(', ')}`);
  for (const [key, entry] of Object.entries(inventory.capabilities)) assertDecision(key, entry);
  for (const [key, entry] of Object.entries(inventory.presentation)) {
    assert.equal(entry.decision, 'presentation', `${key} is presentation-only`);
    assertDecision(key, entry);
  }
});

test('every Security MCP tool is justified by a route or service capability', () => {
  const referenced = new Set([...Object.values(inventory.routes), ...Object.values(inventory.capabilities)].filter(entry => entry.decision === 'mcp').map(entry => entry.tool));
  const orphaned = [...toolsByName.keys()].filter(name => !referenced.has(name));
  assert.deepEqual(orphaned, [], `Security MCP tools with no parity source: ${orphaned.join(', ')}`);
});

test('Security MCP schemas accept the same bounded request vocabulary as the HTTP routes', () => {
  const snake = key => key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
  const allowedSets = [...routeSource.matchAll(/const allowed=new Set\(\[([^\]]*)\]\)/g)].map(([, body]) => [...body.matchAll(/'([^']+)'/g)].map(([, key]) => snake(key)).sort());
  assert.equal(allowedSets.length, 3, 'checklist assessment, audit start, and triage routes declare allowed keys');
  const properties = (name, omit = []) => Object.keys(toolsByName.get(name).inputSchema.properties).filter(key => !omit.includes(key)).sort();
  assert.deepEqual(properties('orbit_security_checklist_record'), allowedSets[0]);
  assert.deepEqual(properties('orbit_security_audit_start'), allowedSets[1]);
  assert.deepEqual(properties('orbit_security_finding_triage', ['finding_id']), allowedSets[2]);
  assert.deepEqual(properties('orbit_security_fix_approve', ['fix_id']), ['preview_hash']);
  assert.deepEqual(properties('orbit_security_plan_step_approve', ['plan_id', 'step']), ['preview_hash']);
  assert.deepEqual(properties('orbit_security_schedule_set_enabled', ['schedule_id']), ['enabled']);
  for (const tool of SECURITY_MCP_TOOL_DEFINITIONS) assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} rejects undeclared arguments`);
});
