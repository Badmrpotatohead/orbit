import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  APOLLO_MODEL_FACING_TOOL_NAMES,
  buildApolloExternalMcpToolDefinitions,
  buildApolloModelToolDefinitions,
  buildApolloToolDiagnostics,
  getApolloModelToolContracts,
} from '../src/apollo/apollo-tool-schema.js';
import {
  describeMcpBindingClassification,
  legacyMcpNameToCanonical,
  normalizeApolloMcpToolName,
} from '../src/apollo/bindings/mcp-namespace.js';
import { classifyPlan } from '../src/apollo/approval-modes.js';
import { classifyApolloAction } from '../src/apollo/action-gate.js';
import { classifyToolFailure, isToolConfirmationGate } from '../src/chat.js';
import { ALLOWED_APOLLO_TOOLS, APOLLO_GATED_WRITE_TOOLS } from '../src/config/tools.js';
import { validateExecCommand } from '../src/shell-exec-policy.js';
import { formatToolsForProvider, ORBIT_TOOL_DEFS } from '../src/tools.js';
import { apolloImageErrorEnvelope, apolloImageSuccessEnvelope } from '../src/apollo/image-tool.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const serverSrc = readFileSync(resolve(root, 'src/server.js'), 'utf8');
const dashboardSrc = readFileSync(resolve(root, 'src/dashboard.html'), 'utf8');
const toolsSrc = readFileSync(resolve(root, 'src/tools.js'), 'utf8');
const chatSrc = readFileSync(resolve(root, 'src/chat.js'), 'utf8');

const safeArgsByTool = Object.freeze({
  orbit_status: {},
  orbit_status_markdown: {},
  orbit_list_projects: {},
  orbit_get_context: { project: 'orbit' },
  orbit_get_context_file: { project: 'orbit', name: 'orbit-workflow' },
  orbit_list_context: { project: 'orbit' },
  orbit_get_completions: { project: 'orbit', count: 1 },
  orbit_get_completion_full: { project: 'orbit', number: '1' },
  orbit_read_file: { project: 'orbit', path: 'package.json', startLine: 1, endLine: 20 },
  orbit_grep_file: { project: 'orbit', path: 'package.json', pattern: '"name"' },
  orbit_list_files: { project: 'orbit', directory: '.', maxFiles: 20 },
  orbit_web_fetch: { url: 'http://localhost:4853/api/apollo/tool-schema' },
  orbit_exec_shell: { project: 'orbit', command: 'git status --short' },
  orbit_stash_resolve: { project: 'orbit', action: 'show', stash_id: 'stash@{0}' },
  orbit_image_generate: { prompt: 'small blue circle', project: 'orbit', size: 64 },
  orbit_find_tool: { query: 'vercel deploy' },
  orbit_queue_list: { project: 'orbit' },
  orbit_git_status: { project: 'orbit' },
  orbit_git_log: { project: 'orbit', count: 1 },
  orbit_git_diff: { project: 'orbit' },
  orbit_vault_list: {},
  // The two writers and the delegator are covered for CONTRACT shape only — this
  // table is presence-checked, not executed. Keep the args inert if that changes.
  orbit_queue_prompt: { project: 'orbit', content: 'no-op smoke prompt' },
  orbit_create_project: { slug: 'smoke-contract-probe', name: 'Smoke Contract Probe' },
  orbit_call_tool: { name: 'orbit_status', args: {} },
});

const expectedPermissionByTool = Object.freeze({
  orbit_status: 'read',
  orbit_status_markdown: 'read',
  orbit_list_projects: 'read',
  orbit_get_context: 'read',
  orbit_get_context_file: 'read',
  orbit_list_context: 'read',
  orbit_get_completions: 'read',
  orbit_get_completion_full: 'read',
  orbit_read_file: 'read',
  orbit_grep_file: 'read',
  orbit_list_files: 'read',
  orbit_web_fetch: 'read-network',
  orbit_exec_shell: 'read-allowlist',
  orbit_stash_resolve: 'gated-write',
  orbit_image_generate: 'spend-metered',
  orbit_find_tool: 'read',
  orbit_queue_list: 'read',
  orbit_git_status: 'read',
  orbit_git_log: 'read',
  orbit_git_diff: 'read',
  orbit_vault_list: 'read-secret-metadata',
  orbit_queue_prompt: 'gated-destructive',
  orbit_create_project: 'gated-write',
  orbit_call_tool: 'delegated-to-target',
});

test('canonical Apollo tool contracts cover every model-facing tool', () => {
  const contracts = getApolloModelToolContracts();
  assert.deepEqual(contracts.map((contract) => contract.name).sort(), [...APOLLO_MODEL_FACING_TOOL_NAMES].sort());

  for (const contract of contracts) {
    assert.equal(contract.dispatch, 'api/apollo/tool-call', contract.name);
    assert.ok(contract.executor, `${contract.name} must declare an executor`);
    assert.ok(contract.renderer, `${contract.name} must declare renderer behavior`);
    assert.ok(contract.expectedEnvelope, `${contract.name} must declare a result envelope`);
    assert.notEqual(contract.permissionMode, 'missing-contract', contract.name);
  }
});

test('table-driven smoke matrix verifies definitions, dispatcher, permissions, envelope, and renderer', () => {
  const definitionNames = new Set(ORBIT_TOOL_DEFS.map((tool) => tool.name));
  const formattedNames = new Set(formatToolsForProvider('google')[0].functionDeclarations.map((tool) => tool.name));
  const contracts = getApolloModelToolContracts();

  for (const contract of contracts) {
    assert.ok(definitionNames.has(contract.name), `${contract.name} must have ORBIT_TOOL_DEFS definition`);
    assert.ok(formattedNames.has(contract.name), `${contract.name} must be formatted for Gemini`);
    assert.match(serverSrc, new RegExp(`case '${contract.name}'|const gateDecision = classifyApolloAction|isApolloImageToolName\\(name\\)`), `${contract.name} must dispatch`);
  }

  const diagnostics = buildApolloToolDiagnostics(ORBIT_TOOL_DEFS);
  assert.equal(diagnostics.counts.missingDefinitions, 0);
  assert.equal(diagnostics.counts.missingContracts, 0);
  assert.deepEqual(
    buildApolloModelToolDefinitions(ORBIT_TOOL_DEFS).map((tool) => tool.name).sort(),
    [...ALLOWED_APOLLO_TOOLS, ...APOLLO_GATED_WRITE_TOOLS].sort(),
  );
});

test('unknown tools fail closed while declared tools are not reported unavailable', () => {
  // #7648 - rejection is driven by the gate classifier now, not by an allowlist
  // miss, and a name Orbit does not define is refused before it can be staged.
  assert.match(serverSrc, /Rejected tool call: \$\{resolvedCall\.name \|\| name\}/);
  assert.match(serverSrc, /is not available to Apollo/);
  assert.equal(
    classifyApolloAction('orbit_not_a_real_tool', {}, { knownToolNames: new Set(['orbit_status']) }).reason,
    'unknown_tool',
  );
  assert.doesNotMatch(toolsSrc, /if \(name === 'orbit_chat_history'\)[\s\S]{0,80}return \{[^}]*success/i);
  assert.ok(!APOLLO_MODEL_FACING_TOOL_NAMES.includes('orbit_chat_history'));
});




test('confirmation gates are detected through the Apollo tool-call envelope', () => {
  assert.equal(isToolConfirmationGate({
    result: {
      confirmation_required: true,
      approvalId: 'apollo:test',
      confirmationCard: { title: 'Confirm' },
    },
  }), true);
});

test('external MCP tools use canonical namespace in Apollo schema and diagnostics', () => {
  const readBinding = {
    name: 'mcp.github.listIssues',
    tier: 'Read',
    destructive: false,
    affectsProduction: false,
    batchable: true,
    serverName: 'github',
    parameterSchema: { type: 'object', properties: { repo: { type: 'string' } } },
    _mcpMeta: { serverName: 'github', toolName: 'listIssues' },
  };
  const writeBinding = {
    name: 'mcp.github.createIssue',
    tier: 'Operate',
    destructive: false,
    affectsProduction: true,
    batchable: false,
    serverName: 'github',
    parameterSchema: { type: 'object', properties: { title: { type: 'string' } } },
    _mcpMeta: { serverName: 'github', toolName: 'createIssue' },
  };

  const defs = buildApolloExternalMcpToolDefinitions([readBinding, writeBinding]);
  assert.deepEqual(defs.map((tool) => tool.name).sort(), ['mcp.github.createIssue', 'mcp.github.listIssues']);
  assert.ok(defs.every((tool) => tool.name.startsWith('mcp.')));
  assert.ok(defs.every((tool) => !tool.name.startsWith('mcp__')));

  const diagnostics = buildApolloToolDiagnostics(ORBIT_TOOL_DEFS, [readBinding, writeBinding]);
  assert.equal(diagnostics.canonicalExternalMcpNamespace, 'mcp.');
  assert.equal(diagnostics.deprecatedExternalMcpNamespace, 'mcp__');
  assert.ok(diagnostics.modelFacingToolNames.includes('mcp.github.listIssues'));
  assert.equal(diagnostics.externalMcpTools.find((tool) => tool.name === 'mcp.github.listIssues').classification, 'read');
  assert.equal(diagnostics.externalMcpTools.find((tool) => tool.name === 'mcp.github.createIssue').classification, 'write');
});

test('hidden MCP tools stay out of canonical model-facing schema diagnostics', () => {
  const hiddenBinding = {
    name: 'mcp.hidden.serverTool',
    enabled: false,
    tier: 'Read',
    destructive: false,
    affectsProduction: false,
    batchable: true,
    serverName: 'hidden',
    parameterSchema: { type: 'object', properties: {} },
    _mcpMeta: { serverName: 'hidden', toolName: 'serverTool' },
  };

  assert.deepEqual(buildApolloExternalMcpToolDefinitions([hiddenBinding]), []);
  const diagnostics = buildApolloToolDiagnostics(ORBIT_TOOL_DEFS, [hiddenBinding]);
  assert.ok(!diagnostics.modelFacingToolNames.includes('mcp.hidden.serverTool'));
  assert.equal(diagnostics.externalMcpTools[0].visibility, 'hidden');
  assert.equal(diagnostics.counts.externalMcpHidden, 1);
});

test('legacy MCP namespace normalizes before dispatch or fails clearly', () => {
  assert.deepEqual(legacyMcpNameToCanonical('mcp__github__listIssues'), {
    ok: true,
    name: 'mcp.github.listIssues',
    legacyName: 'mcp__github__listIssues',
  });
  assert.deepEqual(normalizeApolloMcpToolName('mcp.github.listIssues'), {
    ok: true,
    name: 'mcp.github.listIssues',
    legacyName: null,
  });
  const invalid = normalizeApolloMcpToolName('mcp__missing');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error, 'legacy_mcp_namespace_invalid');
  assert.match(invalid.message, /Use mcp\.<server>\.<tool>/);
});

test('MCP confirmation classification fails closed for write-like and unclassified tools', () => {
  const read = { name: 'mcp.github.listIssues', tier: 'Read', destructive: false, affectsProduction: false, batchable: true };
  assert.equal(classifyPlan([{ binding: read.name, params: {}, meta: read }]).mode, 'mode1');

  const write = { name: 'mcp.github.createIssue', tier: 'Operate', destructive: false, affectsProduction: true, batchable: false };
  assert.equal(classifyPlan([{ binding: write.name, params: {}, meta: write }]).mode, 'mode2');
  assert.equal(describeMcpBindingClassification(write), 'write');

  const unclassified = { name: 'mcp.github.mystery', tier: null, destructive: false, affectsProduction: false, batchable: false };
  assert.equal(classifyPlan([{ binding: unclassified.name, params: {}, meta: unclassified }]).mode, 'mode2');
  assert.equal(describeMcpBindingClassification(unclassified), 'unclassified');
});

test('Apollo chat MCP calls route through the common tool-call endpoint', () => {
  assert.doesNotMatch(chatSrc, /tc\.name\.startsWith\('mcp__'\)/);
  assert.doesNotMatch(chatSrc, /mcpConnectionManager\.callTool/);
  assert.match(chatSrc, /\/api\/apollo\/tool-call/);
  assert.match(serverSrc, /normalizeApolloMcpToolName\(name\)/);
  assert.match(serverSrc, /isCanonicalMcpToolName\(name\)/);
});
