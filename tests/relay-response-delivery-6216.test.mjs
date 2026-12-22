import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const repoRoot = resolve(import.meta.dirname, '..');
const source = readFileSync(resolve(repoRoot, 'src/relay-client.js'), 'utf8');

function extractFunction(name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `missing ${name}`);
  const start = match.index;
  const open = source.indexOf('{', source.indexOf(')', start));
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

const handlers = [
  {
    name: '_handleProjectRoutingRequest',
    type: 'project:routing:response',
    target: 'routing-requester',
    requestId: 'transaction-1:save:controller',
    message: { sourceNodeId: 'routing-requester', request: { transactionId: 'transaction-1', action: 'save', role: 'controller', controllerNodeId: 'routing-requester' } },
    dependencies: ['routingCorrelationKey'],
    context: { validateProjectRoutingRequestV1: () => {}, _onProjectRouting: null },
  },
  {
    name: '_handleNodeUpdateRequest',
    type: 'node:update:response',
    target: 'update-requester',
    requestId: 'update-1',
    message: { sourceNodeId: 'update-requester', request: { requestId: 'update-1', controllerNodeId: 'update-requester', intendedNodeId: 'local-node' } },
    context: { _onNodeUpdate: null },
  },
  {
    name: '_handleEditorAuthorityRequest',
    type: 'project:editor-authority:response',
    target: 'editor-requester',
    requestId: 'editor-1',
    message: { sourceNodeId: 'editor-requester', correlationId: 'editor-1', request: {} },
    context: { isStableRelayNodeId: () => true, _onEditorAuthority: null, editorFailure: () => ({ status: 'failed' }) },
  },
  {
    name: '_handlePromptNumberBlockRequest',
    type: 'prompt-number:block:response',
    target: 'block-requester',
    requestId: 'block-1',
    message: { sourceNodeId: 'block-requester', request: { requestId: 'block-1' } },
    context: {},
  },
  {
    name: '_handlePromptNumberAssignmentRequest',
    type: 'prompt-number:assignment:response',
    target: 'assignment-requester',
    requestId: 'assignment-1',
    message: { sourceNodeId: 'assignment-requester', request: { requestId: 'assignment-1', nodeId: 'assignment-requester' } },
    context: { isStableRelayNodeId: () => true, issuePromptNumberAssignment: () => ({ number: 6216 }) },
  },
  {
    name: '_handlePromptNumberAuthorityLedgerRequest',
    type: 'prompt-number:ledger:response',
    target: 'ledger-requester',
    requestId: 'ledger-1',
    message: { sourceNodeId: 'ledger-requester', requestId: 'ledger-1' },
    context: { isStableRelayNodeId: () => true, exportPromptNumberAuthorityLedger: () => ({ version: 1 }) },
  },
  {
    name: '_handleProjectsGitInfoRequest',
    type: 'projects:gitinfo:result',
    target: 'gitinfo-requester',
    requestId: 'gitinfo-1',
    message: { sourceNodeId: 'gitinfo-requester', correlationId: 'gitinfo-1', slugs: [] },
    context: { _gitInfoForSlug: async () => ({}) },
  },
];

function loadHandler(definition, sendResult) {
  const logs = [];
  const context = {
    ...definition.context,
    _currentRelayNodeId: () => 'local-node',
    sendRelayMessage: () => sendResult,
    log: entry => logs.push(entry),
  };
  const code = [
    extractFunction('logDroppedRelayResponse'),
    ...(definition.dependencies || []).map(extractFunction),
    extractFunction(definition.name),
    `({ handler: ${definition.name} });`,
  ].join('\n');
  const { handler } = vm.runInNewContext(code, context);
  return { handler, logs };
}

test('all relay responders log dropped response deliveries with their correlation identifiers', async () => {
  for (const definition of handlers) {
    const harness = loadHandler(definition, false);
    await harness.handler(definition.message);
    assert.deepEqual(harness.logs.filter(entry => entry.includes('delivery dropped')), [
      `[relay] ${definition.type} delivery dropped: target=${definition.target} requestId=${definition.requestId}`,
    ], definition.type);
  }
});

test('successful relay response sends add no dropped-delivery log or retry', async () => {
  for (const definition of handlers) {
    let sends = 0;
    const harness = loadHandler(definition, true);
    // Replace the VM result with a fresh handler that counts the send, preserving the success stub.
    const context = {
      ...definition.context,
      _currentRelayNodeId: () => 'local-node',
      sendRelayMessage: () => { sends += 1; return true; },
      log: entry => harness.logs.push(entry),
    };
    const code = [
      extractFunction('logDroppedRelayResponse'),
      ...(definition.dependencies || []).map(extractFunction),
      extractFunction(definition.name),
      `({ handler: ${definition.name} });`,
    ].join('\n');
    const { handler } = vm.runInNewContext(code, context);
    await handler(definition.message);
    assert.equal(sends, 1, `${definition.type} must not retry`);
    assert.equal(harness.logs.some(entry => entry.includes('delivery dropped')), false, definition.type);
  }
});
