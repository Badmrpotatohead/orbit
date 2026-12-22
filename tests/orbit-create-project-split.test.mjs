import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ORBIT_TOOL_DEFS } from '../src/tools.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const mcpServerSource = readFileSync(join(root, 'src/mcp-server.js'), 'utf8');
const serverSource = readFileSync(join(root, 'src/server.js'), 'utf8');
const generalDescription = 'Create and register a new Orbit project: scaffolds context files, bootstraps QA, and reports Git setup from registration settlement (including state and failure reason, or pending if still running). Do not run git init when the result is pending.';

test('general project handlers accept a non-Qubic slug and dispatch to project scaffolding', () => {
  const definition = ORBIT_TOOL_DEFS.find((tool) => tool.name === 'orbit_create_project');
  assert.ok(definition, 'general tools.js definition must be orbit_create_project');
  assert.equal(definition.description, generalDescription);

  const toolsDispatchStart = readFileSync(join(root, 'src/tools.js'), 'utf8').indexOf("if (name === 'orbit_create_project')");
  const toolsDispatchEnd = readFileSync(join(root, 'src/tools.js'), 'utf8').indexOf("if (name === 'orbit_status_markdown')", toolsDispatchStart);
  const toolsDispatch = readFileSync(join(root, 'src/tools.js'), 'utf8').slice(toolsDispatchStart, toolsDispatchEnd);
  assert.ok(toolsDispatchStart >= 0 && toolsDispatchEnd > toolsDispatchStart, 'general tools.js dispatcher must exist');
  assert.match(toolsDispatch, /createRegisteredProject/);
  assert.match(toolsDispatch, /git: result\.git/);
  assert.doesNotMatch(toolsDispatch, /qubic/i);
  assert.match(toolsDispatch, /const slug = args\.slug\.toLowerCase\(\)\.replace\(\/\\s\+\/g, '-'/);

  const mcpDefinitionStart = mcpServerSource.indexOf("name: 'orbit_create_project'");
  const mcpDispatchStart = mcpServerSource.indexOf("if (name === 'orbit_create_project')");
  assert.ok(mcpDefinitionStart >= 0, 'general MCP manifest must expose orbit_create_project');
  assert.ok(mcpDispatchStart >= 0, 'general MCP dispatcher must handle orbit_create_project');
  assert.match(mcpServerSource.slice(mcpDefinitionStart, mcpDispatchStart), /Create and register a new Orbit project/);
  const mcpDispatchEnd = mcpServerSource.indexOf("if (name === 'orbit_scaffold')", mcpDispatchStart);
  const mcpDispatch = mcpServerSource.slice(mcpDispatchStart, mcpDispatchEnd);
  // #8483 — the MCP handler and the brainstorm commit share createOrbitProject,
  // which is where createRegisteredProject is called.
  assert.match(mcpDispatch, /await createOrbitProject\(\{/);
  const sharedCreate = readFileSync(join(root, 'src/project-create.js'), 'utf8');
  assert.match(sharedCreate, /createProject = createRegisteredProject/);
  assert.match(sharedCreate, /await createProject\(\{/);
  assert.match(mcpDispatch, /git: result\.git/);
  assert.doesNotMatch(mcpDispatch, /slug !== 'qubic'/);
});

test('Apollo keeps the Qubic-only schema and dispatch names in lockstep', () => {
  const schemaStart = serverSource.indexOf('if (isOnboardingActive) {', serverSource.indexOf('const canonicalModelToolDefs'));
  const schemaEnd = serverSource.indexOf('const modelFacingTools', schemaStart);
  const schemaBlock = serverSource.slice(schemaStart, schemaEnd);
  const schemaName = schemaBlock.match(/name:\s*'(orbit_create_[^']+)'/)?.[1];

  const dispatchName = serverSource.match(/case\s+'(orbit_create_[^']+)'\s*:\s*\{[\s\S]*?slug !== 'qubic'/)?.[1];
  assert.equal(schemaName, 'orbit_create_qubic');
  assert.equal(dispatchName, schemaName, 'Apollo must dispatch the exact onboarding schema name it offers');

  const dispatchStart = serverSource.indexOf(`case '${dispatchName}':`);
  const dispatchEnd = serverSource.indexOf('default: {', dispatchStart);
  const dispatchBlock = serverSource.slice(dispatchStart, dispatchEnd);
  assert.match(dispatchBlock, /slug !== 'qubic'/);
  assert.match(dispatchBlock, /orbit_create_qubic is available to Apollo only for guided-onboarding Qubic registration/);
});
