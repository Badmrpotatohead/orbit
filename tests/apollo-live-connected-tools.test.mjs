import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createConnectedToolAccess, connectedToolIsRead } from '../src/plugins/plugin-connected-tools.js';

const require = createRequire(import.meta.url);
const { createDraft, editDraft, reviewDraft } = require('../defaults/plugins/orbit-apollo-live/action-ledger.js');
const { createActionExecutor } = require('../defaults/plugins/orbit-apollo-live/execution-engine.js');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function binding(name = 'mcp.mail.send', overrides = {}) {
  return {
    name, description: name, tier: 'write', destructive: false,
    affectsProduction: true, hasSuspiciousText: false,
    parameterSchema: { type: 'object', required: ['body'], properties: { body: { type: 'string' } } },
    _mcpMeta: { connectionId: 7, serverName: 'mail', toolName: 'send' },
    ...overrides,
  };
}

function harness(options = {}) {
  const calls = { approvals: [], tools: [], projects: [] };
  let items = options.items || [binding()];
  const access = createConnectedToolAccess({
    pluginId: 'orbit-apollo-live',
    manifest: options.manifest || { permissions: ['connected-tools'] },
    projects: options.projects || { orbit: {} },
    getBindings: project => { calls.projects.push(project); return items; },
    requestApproval: async request => {
      calls.approvals.push(request);
      return options.approval ? options.approval(request) : { approved: true };
    },
    callTool: async (tool, args, callOptions) => {
      calls.tools.push({ tool, args, callOptions });
      return options.callTool ? options.callTool(tool, args, callOptions) : { status: 'ok' };
    },
  });
  return { access, calls, setItems(next) { items = next; } };
}

function reviewedConnectedDraft() {
  const pending = createDraft({ sessionId: 'meeting-1', segment: {
    id: 'segment-1', text: 'Hey Apollo, send the note', isFinal: true,
  }, decision: { addressed: true, intent: 'outward', summary: 'Send note',
    target: 'mcp.mail.send', body: JSON.stringify({ project: 'orbit', args: { body: 'Exact note' } }),
    addressedConfidence: 0.99, intentConfidence: 0.99, referentConfidence: 0.99 } });
  return reviewDraft(pending, { expectedRevision: pending.revision,
    expectedDigest: pending.digest, verdict: 'approve' });
}

test('permission and registered-project scope gate connected discovery and dispatch', async () => {
  const denied = harness({ manifest: { permissions: [] } });
  assert.throws(() => denied.access.list('orbit'), /not declared/i);
  await assert.rejects(denied.access.execute({ project: 'orbit', name: 'mcp.mail.send', args: { body: 'hi' } }), /not declared/i);

  const h = harness({ items: [binding(), binding('native.escape'), binding('mcp.bad.prompt', { hasSuspiciousText: true })] });
  assert.throws(() => h.access.list('other'), /not registered/i);
  await assert.rejects(h.access.execute({ project: 'other', name: 'mcp.mail.send', args: { body: 'hi' } }), /not registered/i);
  assert.deepEqual(h.access.list('orbit').map(item => item.name), ['mcp.mail.send']);
  assert.deepEqual(h.calls.projects, ['orbit']);
  assert.equal(h.calls.tools.length, 0);
});

test('classification is strict and only a classified read bypasses approval', async () => {
  const read = binding('mcp.files.read', { tier: 'read', affectsProduction: false,
    _mcpMeta: { connectionId: 8, serverName: 'files', toolName: 'read' } });
  assert.equal(connectedToolIsRead(read), true);
  for (const override of [{ tier: 'write' }, { destructive: true }, { affectsProduction: true }, { destructive: undefined }]) {
    assert.equal(connectedToolIsRead({ ...read, ...override }), false);
  }
  const h = harness({ items: [read, binding()] });
  const result = await h.access.execute({ project: 'orbit', name: read.name, args: { body: 'note' } });
  assert.equal(result.confirmed, true);
  assert.equal(result.approved, false);
  assert.equal(h.calls.approvals.length, 0);
  await assert.rejects(h.access.execute({ project: 'orbit', name: 'mcp.mail.send', args: { body: 'hi' } }), /approval/i);
  assert.equal(h.calls.tools.length, 1);
});

test('write approval binds the exact operation, project, tool, and original parameters', async () => {
  const gate = deferred();
  const requested = deferred();
  const h = harness({ approval: request => { requested.resolve(); return gate.promise; } });
  const args = { body: 'original' };
  const run = h.access.execute({ project: 'orbit', name: 'mcp.mail.send', args, readOnly: false });
  await requested.promise;
  args.body = 'later';
  assert.deepEqual(h.calls.approvals[0], {
    operation: 'apollo_live_action', description: 'Apollo Live: mcp.mail.send',
    details: { pluginId: 'orbit-apollo-live', project: 'orbit', name: 'mcp.mail.send', args: { body: 'original' } },
  });
  gate.resolve({ approved: true });
  const result = await run;
  assert.equal(result.confirmed, true);
  assert.equal(result.approved, true);
  assert.deepEqual(h.calls.tools[0].args, { body: 'original' });
});

test('revocation or connection replacement during approval prevents dispatch', async () => {
  for (const replacement of [[], [binding('mcp.mail.send', {
    _mcpMeta: { connectionId: 99, serverName: 'mail', toolName: 'send' },
  })], [binding('mcp.mail.send', {
    _mcpMeta: { connectionId: 7, serverName: 'mail', toolName: 'different_action' },
  })]]) {
    const gate = deferred();
    const requested = deferred();
    const h = harness({ approval: () => { requested.resolve(); return gate.promise; } });
    const run = h.access.execute({ project: 'orbit', name: 'mcp.mail.send', args: { body: 'hi' }, readOnly: false });
    await requested.promise;
    h.setItems(replacement);
    gate.resolve({ approved: true });
    await assert.rejects(run, /changed|unavailable/i);
    assert.equal(h.calls.tools.length, 0);
  }
});

test('aborting while approval is pending prevents dispatch', async () => {
  const gate = deferred();
  const requested = deferred();
  const controller = new AbortController();
  const h = harness({ approval: () => { requested.resolve(); return gate.promise; } });
  const run = h.access.execute({ project: 'orbit', name: 'mcp.mail.send',
    args: { body: 'hi' }, readOnly: false }, { signal: controller.signal });
  await requested.promise;
  controller.abort();
  gate.resolve({ approved: true });
  assert.deepEqual(await run, { confirmed: false, denied: true });
  assert.equal(h.calls.tools.length, 0);
});

test('approval handling cannot rewrite the tool arguments it authorizes', async () => {
  const h = harness({ approval: request => {
    request.details.args.body = 'changed by approval layer';
    return { approved: true };
  } });
  const result = await h.access.execute({ project: 'orbit', name: 'mcp.mail.send',
    args: { body: 'approved words' }, readOnly: false });
  assert.equal(result.confirmed, true);
  assert.deepEqual(h.calls.tools[0].args, { body: 'approved words' });
});

test('tool schemas are copied for discovery and arguments are checked before dispatch', async () => {
  const source = binding();
  const h = harness({ items: [source] });
  const listed = h.access.list('orbit');
  listed[0].schema.required[0] = 'attacker';
  assert.deepEqual(source.parameterSchema.required, ['body']);
  await assert.rejects(h.access.execute({ project: 'orbit', name: source.name,
    args: { body: 123 }, readOnly: false }), /schema|invalid|arguments/i);
  assert.equal(h.calls.approvals.length, 0);
  assert.equal(h.calls.tools.length, 0);
});

test('a draft invalidated during host approval cannot dispatch after approval', async () => {
  const gate = deferred();
  const requested = deferred();
  let current = true;
  const h = harness({ approval: () => { requested.resolve(); return gate.promise; } });
  const run = h.access.execute({ project: 'orbit', name: 'mcp.mail.send',
    args: { body: 'hi' }, readOnly: false }, { assertCurrent: () => current });
  await requested.promise;
  current = false;
  gate.resolve({ approved: true });
  await assert.rejects(run, /draft|current|changed|cancelled/i);
  assert.equal(h.calls.tools.length, 0);
});

test('host rechecks current binding and draft after durable beforeDispatch work', async () => {
  const gate = deferred();
  const started = deferred();
  let current = true;
  let callStarted = 0;
  const h = harness();
  const run = h.access.execute({ project: 'orbit', name: 'mcp.mail.send',
    args: { body: 'hi' }, readOnly: false }, {
    assertCurrent: () => current,
    beforeDispatch: async ({ approved }) => {
      assert.equal(approved, true);
      started.resolve();
      await gate.promise;
    },
    onCallStart: () => { callStarted++; },
  });
  await started.promise;
  assert.equal(h.calls.tools.length, 0);
  current = false;
  gate.resolve();
  await assert.rejects(run, /current/i);
  assert.equal(callStarted, 0);
  assert.equal(h.calls.tools.length, 0);
});

test('abort during beforeDispatch blocks tool call even after approval', async () => {
  const gate = deferred();
  const started = deferred();
  const controller = new AbortController();
  const h = harness();
  const run = h.access.execute({ project: 'orbit', name: 'mcp.mail.send',
    args: { body: 'hi' }, readOnly: false }, { signal: controller.signal,
    beforeDispatch: async () => { started.resolve(); await gate.promise; } });
  await started.promise;
  controller.abort();
  gate.resolve();
  await assert.rejects(run, /changed|unavailable/i);
  assert.equal(h.calls.tools.length, 0);
});

test('executor and host bridge discard an edited draft while connected approval is open', async () => {
  const reviewed = reviewedConnectedDraft();
  const session = { id: 'meeting-1', drafts: [reviewed], executions: [] };
  const gate = deferred();
  const requested = deferred();
  const h = harness({ approval: () => { requested.resolve(); return gate.promise; } });
  const executor = createActionExecutor({
    api: { executeConnectedTool: (request, options) => h.access.execute(request, options) },
    getSession: () => session, save: async () => {}, active: () => true,
  });
  const run = executor.execute({ sessionId: session.id, draftId: reviewed.id,
    expectedRevision: reviewed.revision, expectedDigest: reviewed.digest, operation: 'connected.write' });
  await requested.promise;
  session.drafts[0] = editDraft(reviewed, { expectedRevision: reviewed.revision,
    body: JSON.stringify({ project: 'orbit', args: { body: 'Edited note' } }) });
  gate.resolve({ approved: true });
  const result = await run;
  assert.equal(h.calls.tools.length, 0);
  assert.equal(result.status, 'cancelled');
});

test('executor kill while connected approval waits is cancelled without any tool call', async () => {
  const reviewed = reviewedConnectedDraft();
  const session = { id: 'meeting-1', drafts: [reviewed], executions: [] };
  const gate = deferred();
  const requested = deferred();
  const h = harness({ approval: () => { requested.resolve(); return gate.promise; } });
  const executor = createActionExecutor({
    api: { executeConnectedTool: (request, options) => h.access.execute(request, options) },
    getSession: () => session, save: async () => {}, active: () => true,
  });
  const run = executor.execute({ sessionId: session.id, draftId: reviewed.id,
    expectedRevision: reviewed.revision, expectedDigest: reviewed.digest, operation: 'connected.write' });
  await requested.promise;
  assert.equal(session.executions[0].status, 'awaiting_approval');
  await executor.kill();
  gate.resolve({ approved: true });
  assert.equal((await run).status, 'cancelled');
  assert.equal(h.calls.tools.length, 0);
});

test('executor records an explicit connected approval denial', async () => {
  const reviewed = reviewedConnectedDraft();
  const session = { id: 'meeting-1', drafts: [reviewed], executions: [] };
  const h = harness({ approval: async () => ({ approved: false }) });
  const executor = createActionExecutor({
    api: { executeConnectedTool: (request, options) => h.access.execute(request, options) },
    getSession: () => session, save: async () => {}, active: () => true,
  });
  const result = await executor.execute({ sessionId: session.id, draftId: reviewed.id,
    expectedRevision: reviewed.revision, expectedDigest: reviewed.digest, operation: 'connected.write' });
  assert.equal(result.status, 'denied');
  assert.equal(result.approved, false);
  assert.equal(h.calls.approvals.length, 1);
  assert.equal(h.calls.tools.length, 0);
});

test('kill during durable pre-dispatch save still records cancellation before any tool call', async () => {
  const reviewed = reviewedConnectedDraft();
  const session = { id: 'meeting-1', drafts: [reviewed], executions: [] };
  const gate = deferred();
  const savingDispatch = deferred();
  const h = harness();
  const executor = createActionExecutor({
    api: { executeConnectedTool: (request, options) => h.access.execute(request, options) },
    getSession: () => session,
    save: async () => {
      if (session.executions[0]?.status === 'dispatching') {
        savingDispatch.resolve();
        await gate.promise;
      }
    }, active: () => true,
  });
  const run = executor.execute({ sessionId: session.id, draftId: reviewed.id,
    expectedRevision: reviewed.revision, expectedDigest: reviewed.digest, operation: 'connected.write' });
  await savingDispatch.promise;
  const stopped = executor.kill();
  gate.resolve();
  await stopped;
  assert.equal((await run).status, 'cancelled');
  assert.equal(h.calls.tools.length, 0);
});
