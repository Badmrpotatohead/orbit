import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const serverSource = readFileSync(resolve('src/server.js'), 'utf8');
const mcpServerSource = readFileSync(resolve('src/mcp-server.js'), 'utf8');

test('MCP setup guide generation records an attempt without completing MCP setup', () => {
  const endpointStart = serverSource.indexOf("app.post('/api/apollo/generate-mcp-setup-doc'");
  const endpointEnd = serverSource.indexOf("app.post('/api/apollo/open-file'", endpointStart);
  const endpoint = serverSource.slice(endpointStart, endpointEnd);
  const actionStart = serverSource.indexOf("case 'generate_mcp_setup_doc':");
  const actionEnd = serverSource.indexOf("case 'open_file':", actionStart);
  const action = serverSource.slice(actionStart, actionEnd);

  assert.match(endpoint, /recordOnboardingStepAttempt/);
  assert.match(action, /recordOnboardingStepAttempt/);
  assert.doesNotMatch(endpoint, /mcpSetupComplete\s*=/);
  assert.doesNotMatch(action, /mcpSetupComplete\s*=/);
});

test('only a fresh non-internal MCP initialize invokes the onboarding connection signal', () => {
  assert.match(serverSource, /onExternalMcpSession:\s*_recordExternalMcpConnection/);
  assert.match(serverSource, /_fireOnboardingBooleanMilestone\('mcpSetupComplete', 'external MCP session', \{/);
  assert.match(mcpServerSource, /if \(isInitRequest && !session\.isInternal && typeof onExternalMcpSession === 'function'\)/);
  assert.match(mcpServerSource, /onExternalMcpSession\(\{[\s\S]*?sessionId: trackId/);
});

test('an MCP client that connects before the MCP step does not complete it', () => {
  // 2026-09-13: an already-configured client reconnected seven seconds after boot, ticked
  // MCP setup before Qubic existed, and the step (and its "where do you plan?" question)
  // was skipped. The signal now carries a guard that only counts it at or after the step.
  assert.match(serverSource, /guard: \(diskConfig\) => _externalMcpCountsForOnboarding\(diskConfig, info\)/);
  const set = serverSource.match(/_ONBOARDING_STEPS_ACCEPTING_MCP_EVIDENCE = new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(set, 'the accepting-steps set must exist');
  for (const early of ['icons_embed', 'foundation_agent', 'qubic_create', 'opening']) {
    assert.ok(!set[1].includes(`'${early}'`), `${early} must not accept MCP evidence`);
  }
  assert.ok(set[1].includes("'foundation_mcp'"), 'the MCP step itself must accept it');
  assert.match(serverSource, /if \(typeof guard === 'function' && guard\(diskConfig\) === false\) return \{ changed: false \};/,
    'the guard must run inside the persisted mutation');
});

test('an MCP client that connects before any onboarding exists does not complete the MCP step', () => {
  // A fresh install has no guided state until a path is chosen. "No tour yet" used to be read
  // as "no tour at all", so a client reconnecting at boot ticked mcpSetupComplete early.
  const gate = serverSource.slice(
    serverSource.indexOf('function _externalMcpCountsForOnboarding('),
    serverSource.indexOf('function _recordExternalMcpConnection('),
  );
  assert.match(gate, /if \(!gs\) \{[\s\S]*?return false;/, 'no guided state yet must not count');
  assert.doesNotMatch(gate, /if \(!gs \|\|/, 'missing guided state must not share the completed branch');
  assert.match(gate, /completedOnboarding === true/, 'a finished onboarding still records it');
});
