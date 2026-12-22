// Prompt #8438 — the setup sheet starts on the model it shows.
// Agent default sends no model id. A queued-prompt routing choice is not consulted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {
  AGENT_DEFAULT_MODEL_ID,
  agentDefaultResolutionForLaunch,
  cliConfiguredDefaultModel,
  explicitLaunchModelId,
} from '../src/agent-sessions/runner-model-catalog.js';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const runtime = readFileSync(new URL('../src/agent-sessions/session-runtime.js', import.meta.url), 'utf8');
const routes = readFileSync(new URL('../src/routes/agent-sessions.js', import.meta.url), 'utf8');
const catalogue = readFileSync(new URL('../src/agent-sessions/runner-model-catalog.js', import.meta.url), 'utf8');

function functionSource(name) {
  const match = new RegExp(`function\\s+${name}\\s*\\(`).exec(dashboard);
  assert.ok(match, `${name} must exist`);
  const paramsStart = dashboard.indexOf('(', match.index);
  let paramsDepth = 0;
  let paramsEnd = -1;
  for (let i = paramsStart; i < dashboard.length; i += 1) {
    if (dashboard[i] === '(') paramsDepth += 1;
    if (dashboard[i] === ')' && --paramsDepth === 0) { paramsEnd = i; break; }
  }
  let depth = 0;
  const bodyStart = dashboard.indexOf('{', paramsEnd);
  for (let i = bodyStart; i < dashboard.length; i += 1) {
    if (dashboard[i] === '{') depth += 1;
    if (dashboard[i] === '}' && --depth === 0) return dashboard.slice(match.index, i + 1);
  }
  assert.fail(`could not bound ${name}`);
}

function sheetContext(state) {
  const context = vm.createContext({
    _apolloAgentSessionState: state,
    _apolloRunnerModelsCache: state.cache || {},
  });
  for (const name of [
    '_apolloAgentSessionPreselectedModel',
    '_apolloAgentSessionDisplayedModel',
    '_apolloAgentSessionLaunchModelId',
    '_apolloAgentSessionSelectedAgentRecord',
    '_apolloAgentSessionCliConfiguredDefault',
    '_apolloAgentSessionModelOptionLabel',
    '_apolloAgentSessionAgentDefaultSentence',
  ]) {
    vm.runInContext(functionSource(name), context);
  }
  return context;
}

const claude = { runnerId: 'claude', label: 'Claude Code', defaultModelId: AGENT_DEFAULT_MODEL_ID };
const sonnet = { id: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' };
const agentDefault = { id: AGENT_DEFAULT_MODEL_ID, displayName: 'Agent default', isDefault: true };
const haiku = { id: 'claude-haiku-6', displayName: 'Haiku 6' };

test('an untouched sheet launches the remembered model it displays', () => {
  const context = sheetContext({
    selectedModel: null,
    selectedAgent: 'claude-code',
    lastUsed: { models: { 'claude-code': 'claude-sonnet-5-5' } },
  });
  const models = [agentDefault, haiku, sonnet];
  assert.equal(context._apolloAgentSessionDisplayedModel(claude, models), 'claude-sonnet-5-5');
  assert.equal(context._apolloAgentSessionLaunchModelId(claude, models), 'claude-sonnet-5-5');
});

test('Agent default displays the sentinel and launches with no model id', () => {
  const context = sheetContext({
    selectedModel: null,
    selectedAgent: 'claude-code',
    lastUsed: { models: {} },
  });
  const models = [agentDefault, haiku, sonnet];
  assert.equal(context._apolloAgentSessionDisplayedModel(claude, models), AGENT_DEFAULT_MODEL_ID);
  assert.equal(context._apolloAgentSessionLaunchModelId(claude, models), undefined);
});

test('a touched dropdown launches that value, not the remembered model', () => {
  const context = sheetContext({
    selectedModel: 'claude-haiku-6',
    selectedAgent: 'claude-code',
    lastUsed: { models: { 'claude-code': 'claude-sonnet-5-5' } },
  });
  const models = [agentDefault, haiku, sonnet];
  assert.equal(context._apolloAgentSessionDisplayedModel(claude, models), 'claude-haiku-6');
  assert.equal(context._apolloAgentSessionLaunchModelId(claude, models), 'claude-haiku-6');
});

test('a touched Agent default still sends no model id', () => {
  const context = sheetContext({
    selectedModel: AGENT_DEFAULT_MODEL_ID,
    selectedAgent: 'claude-code',
    lastUsed: { models: { 'claude-code': 'claude-sonnet-5-5' } },
  });
  const models = [agentDefault, haiku, sonnet];
  assert.equal(context._apolloAgentSessionDisplayedModel(claude, models), AGENT_DEFAULT_MODEL_ID);
  assert.equal(context._apolloAgentSessionLaunchModelId(claude, models), undefined);
});

test('Agent default names the configured model only when the response provided one', () => {
  const context = sheetContext({
    selectedModel: null,
    selectedAgent: 'claude-code',
    setupAgents: [claude],
    cache: { 'claude-code': { agentDefaultModel: 'opus' } },
  });
  context._apolloRunnerModelsCache = context._apolloAgentSessionState.cache;
  assert.equal(context._apolloAgentSessionModelOptionLabel(agentDefault), 'Agent default (opus)');
  assert.equal(
    context._apolloAgentSessionAgentDefaultSentence(claude),
    "Agent default uses Claude Code's configured model (opus).",
  );
  context._apolloRunnerModelsCache = { 'claude-code': { agentDefaultModel: null } };
  assert.equal(context._apolloAgentSessionModelOptionLabel(agentDefault), 'Agent default');
  assert.equal(
    context._apolloAgentSessionAgentDefaultSentence(claude),
    "Agent default uses Claude Code's configured model.",
  );
});

test('explicit launch ids drop empty values and the Agent default sentinel', () => {
  assert.equal(explicitLaunchModelId(null), '');
  assert.equal(explicitLaunchModelId(undefined), '');
  assert.equal(explicitLaunchModelId(''), '');
  assert.equal(explicitLaunchModelId('   '), '');
  assert.equal(explicitLaunchModelId(AGENT_DEFAULT_MODEL_ID), '');
  assert.equal(explicitLaunchModelId('  claude-sonnet-5-5  '), 'claude-sonnet-5-5');
});

test('the configured Claude model is the settings string, and isolation hides it', () => {
  const fs = { readFileSync: () => JSON.stringify({ model: ' opus ' }) };
  assert.equal(cliConfiguredDefaultModel({ runnerId: 'claude', home: '/fixture', fs }), 'opus');
  assert.equal(cliConfiguredDefaultModel({ runnerId: 'claude-code', home: '/fixture', fs }), 'opus');
  assert.equal(cliConfiguredDefaultModel({ runnerId: 'codex', home: '/fixture', fs }), null);
  assert.equal(cliConfiguredDefaultModel({
    runnerId: 'claude',
    fs: { readFileSync: () => { throw new Error('missing'); } },
  }), null);
  assert.equal(cliConfiguredDefaultModel({
    runnerId: 'claude',
    fs: { readFileSync: () => JSON.stringify({ model: { id: 'opus' } }) },
  }), null);
  assert.equal(cliConfiguredDefaultModel({
    runnerId: 'claude',
    fs: { readFileSync: () => JSON.stringify({ model: AGENT_DEFAULT_MODEL_ID }) },
  }), null);
  assert.equal(agentDefaultResolutionForLaunch({ runnerId: 'claude', isolate: true, fs }), null);
  assert.equal(agentDefaultResolutionForLaunch({ runnerId: 'claude', isolate: false, fs }), 'opus');
});

test('an empty Agent Session model does not become a catalogue --model', () => {
  assert.match(runtime, /const requestedModel = explicitLaunchModelId\(modelId\) \|\| null/);
  assert.doesNotMatch(runtime, /VENDOR_DEFAULT_MODEL_IDS/);
  assert.match(runtime, /const modelArgs = requestedModel && !hasModelFlag\(args\)\s*\n\s*\? \[\.\.\.args, '--model', requestedModel\]/);
  assert.match(routes, /const chosenModelId = explicitLaunchModelId\(body\.modelId\)/);
  assert.match(routes, /recordLastUsedModel\(agentId, chosenModel\)/);
  assert.match(routes, /agentDefaultModel/);
  assert.match(routes, /defaultModelId: listed\.defaultModelId \|\| configuredDefault \|\| runnerDefaultModelId/);
  assert.doesNotMatch(routes, /prompt-routing-plan/);
  const blockStart = catalogue.indexOf('export function explicitLaunchModelId');
  const blockEnd = catalogue.indexOf('export { OPENCODE_GO_PROVIDER_ID }');
  const block = catalogue.slice(blockStart, blockEnd);
  assert.doesNotMatch(block, /prompt-routing-plan/);
  assert.doesNotMatch(block, /MODEL_TIER|modelTier|model-tier/);
});

test('the sheet states that Model Tiers do not apply, and the running chip still uses the reported model', () => {
  assert.match(dashboard, /Settings > Model Tiers applies to queued prompts, not to Agent Sessions\./);
  assert.match(dashboard, /_apolloAgentSessionEscape\('Settings > Model Tiers applies to queued prompts, not to Agent Sessions\.'\)/);
  assert.match(dashboard, /class="apollo-as-helper"/);
  assert.match(dashboard, /_apolloAgentSessionModelOptionLabel\(model\)/);
  assert.match(dashboard, /Model \$\{_apolloAgentSessionEscape\(sessionModel\.reported\)\}/);
  assert.match(dashboard, /selectedModel === '__agent_default'/);
});
