import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// #8566 — approval cards can be answered in the agent's own window through MCP
// elicitation. The dashboard card stays the fallback and the first answer wins.
const configDir = mkdtempSync(join(tmpdir(), 'orbit-client-approval-8566-'));
process.env.ORBIT_CONFIG_DIR = configDir;

const gate = await import('../src/destructive-op-gate.js');
const broker = await import('../src/mcp-client-approval.js');
const {
  initDestructiveOpGate,
  listPendingDestructiveOps,
  rejectAllPendingDestructiveOps,
  requireDestructiveOpApproval,
  respondToDestructiveOp,
  runWithClientApprovalChannel,
} = gate;
const {
  clientSupportsFormElicitation,
  createClientApprovalBroker,
  isApprovalClientAllowed,
  isClientApprovalResponse,
  CLIENT_APPROVAL_ID_PREFIX,
} = broker;

const events = [];
initDestructiveOpGate({ broadcastDeployEvent: (event) => events.push(event) });
let sequence = 0;
const details = (label) => ({ label, n: ++sequence });
const flush = () => new Promise((resolve) => setImmediate(resolve));

// A fake client channel: records the question and lets the test answer it.
function fakeChannel() {
  const asked = [];
  const channel = {
    clientName: 'claude-code',
    ask: ({ message, requestedSchema, signal }) => new Promise((resolve, reject) => {
      const entry = { message, requestedSchema, signal, resolve, aborted: false };
      signal.addEventListener('abort', () => { entry.aborted = true; reject(new Error('aborted')); }, { once: true });
      asked.push(entry);
    }),
  };
  return { channel, asked };
}

test.afterEach(() => rejectAllPendingDestructiveOps('server_restart'));

test('a yes in the client approves and runs the operation; the dashboard card closes', async () => {
  const { channel, asked } = fakeChannel();
  let ran = 0;
  const outcome = runWithClientApprovalChannel(channel, () => requireDestructiveOpApproval({
    operation: 'vercel_set_env',
    description: 'Set STRIPE_MODE on project web (production)',
    details: details('accept'),
    source: { mcpSessionId: 's1', project: 'web' },
    onApproved: () => { ran++; return 'done'; },
  }));
  await flush();
  assert.equal(asked.length, 1);
  assert.match(asked[0].message, /Set Vercel environment variable/);
  assert.match(asked[0].message, /Project: web/);
  assert.match(asked[0].message, /cannot be undone/);
  assert.equal(asked[0].requestedSchema.properties.approve.type, 'boolean');
  assert.equal(listPendingDestructiveOps().length, 1);
  asked[0].resolve({ action: 'accept', content: { approve: true } });
  const result = await outcome;
  assert.equal(result.approved, true);
  assert.equal(result.reason, 'approved_in_client');
  assert.equal(result.result, 'done');
  assert.equal(ran, 1);
  assert.equal(listPendingDestructiveOps().length, 0);
  assert.ok(events.some((event) => event.type === 'destructive-op-settled' && event.reason === 'approved_in_client'));
});

// A client refusal is not reliably a person's answer: Claude Code declined in
// under a second without showing the form. It must neither close the card nor
// remember a denial; the dashboard still decides.
test('accept with the box left unticked leaves the card up and is never approved', async () => {
  const { channel, asked } = fakeChannel();
  let ran = 0;
  const outcome = runWithClientApprovalChannel(channel, () => requireDestructiveOpApproval({
    operation: 'railway_deploy', description: 'Redeploy api', details: details('unticked'),
    source: { mcpSessionId: 's1' }, onApproved: () => { ran++; },
  }));
  await flush();
  asked[0].resolve({ action: 'accept', content: { approve: false } });
  await flush();
  const [card] = listPendingDestructiveOps();
  assert.ok(card, 'card still pending after an unticked accept');
  assert.equal(ran, 0);
  respondToDestructiveOp(card.requestId, false);
  const result = await outcome;
  assert.equal(result.approved, false);
  assert.equal(result.reason, 'rejected');
});

test('decline in the client keeps the card pending and stores no denial', async () => {
  const { channel, asked } = fakeChannel();
  const d = details('decline');
  const before = gate.listRememberedDestructiveOpDenials().length;
  const outcome = runWithClientApprovalChannel(channel, () => requireDestructiveOpApproval({
    operation: 'railway_delete_env', description: 'Delete X', details: d, source: {},
  }));
  await flush();
  asked[0].resolve({ action: 'decline' });
  await flush();
  const [card] = listPendingDestructiveOps();
  assert.ok(card, 'card still pending after a client decline');
  assert.equal(gate.listRememberedDestructiveOpDenials().length, before, 'no remembered denial');
  assert.equal(respondToDestructiveOp(card.requestId, true).status, 'ok');
  const result = await outcome;
  assert.equal(result.approved, true);
  assert.equal(result.reason, 'approved');
});

test('operator can clear remembered denials so a retry asks again', async () => {
  const d = details('clear');
  const first = requireDestructiveOpApproval({ operation: 'railway_delete_env', description: 'Delete Y', details: d, source: {} });
  await flush();
  respondToDestructiveOp(listPendingDestructiveOps()[0].requestId, false);
  assert.equal((await first).approved, false);
  const replay = await requireDestructiveOpApproval({ operation: 'railway_delete_env', description: 'Delete Y', details: d, source: {} });
  assert.equal(replay.durable, true, 'dashboard rejection is remembered');
  const { cleared } = gate.clearRememberedDestructiveOpDenials();
  assert.ok(cleared >= 1);
  assert.equal(gate.listRememberedDestructiveOpDenials().length, 0);
  const retry = requireDestructiveOpApproval({ operation: 'railway_delete_env', description: 'Delete Y', details: d, source: {} });
  await flush();
  const card = listPendingDestructiveOps().find((c) => c.description === 'Delete Y');
  assert.ok(card, 'retry raised a fresh card');
  respondToDestructiveOp(card.requestId, true);
  assert.equal((await retry).approved, true);
});

test('cancel in the client leaves the card up for the dashboard, which still works', async () => {
  const { channel, asked } = fakeChannel();
  const outcome = runWithClientApprovalChannel(channel, () => requireDestructiveOpApproval({
    operation: 'vercel_deploy', description: 'Deploy web', details: details('cancel'), source: {},
  }));
  await flush();
  asked[0].resolve({ action: 'cancel' });
  await flush();
  const [card] = listPendingDestructiveOps();
  assert.ok(card, 'card still pending after cancel');
  assert.equal(respondToDestructiveOp(card.requestId, true).status, 'ok');
  const result = await outcome;
  assert.equal(result.approved, true);
  assert.equal(result.reason, 'approved');
});

test('a dashboard answer withdraws the client question', async () => {
  const { channel, asked } = fakeChannel();
  const outcome = runWithClientApprovalChannel(channel, () => requireDestructiveOpApproval({
    operation: 'vercel_deploy', description: 'Deploy web', details: details('dash-first'), source: {},
  }));
  await flush();
  const [card] = listPendingDestructiveOps();
  respondToDestructiveOp(card.requestId, false);
  const result = await outcome;
  assert.equal(result.approved, false);
  assert.equal(asked[0].aborted, true);
  // A late client yes changes nothing.
  asked[0].resolve({ action: 'accept', content: { approve: true } });
  await flush();
  assert.equal(listPendingDestructiveOps().length, 0);
});

test('operator-only operations never ask in the client', async () => {
  const { channel, asked } = fakeChannel();
  const outcome = runWithClientApprovalChannel(channel, () => requireDestructiveOpApproval({
    operation: 'is_topup_credits', description: 'Add $20', details: details('money'), source: {},
  }));
  await flush();
  assert.equal(asked.length, 0);
  const [card] = listPendingDestructiveOps();
  respondToDestructiveOp(card.requestId, false);
  await outcome;
});

test('no channel means the dashboard card alone, as before', async () => {
  const outcome = requireDestructiveOpApproval({
    operation: 'vercel_deploy', description: 'Deploy web', details: details('none'), source: {},
  });
  await flush();
  const [card] = listPendingDestructiveOps();
  assert.ok(card);
  respondToDestructiveOp(card.requestId, true);
  assert.equal((await outcome).approved, true);
});

test('a failing client question leaves the card for the dashboard', async () => {
  const channel = { clientName: 'claude-code', ask: () => Promise.reject(new Error('stream closed')) };
  const outcome = runWithClientApprovalChannel(channel, () => requireDestructiveOpApproval({
    operation: 'vercel_deploy', description: 'Deploy web', details: details('fail'), source: {},
  }));
  await flush(); await flush();
  const [card] = listPendingDestructiveOps();
  assert.ok(card);
  respondToDestructiveOp(card.requestId, true);
  assert.equal((await outcome).approved, true);
});

test('capability check: bare elicitation means form; a mode list must include form', () => {
  assert.equal(clientSupportsFormElicitation({ elicitation: {} }), true);
  assert.equal(clientSupportsFormElicitation({ elicitation: { form: {}, url: {} } }), true);
  assert.equal(clientSupportsFormElicitation({ elicitation: { url: {} } }), false);
  assert.equal(clientSupportsFormElicitation({}), false);
  assert.equal(clientSupportsFormElicitation(null), false);
});

test('client allow-list: Claude clients by default, others only when named', () => {
  assert.equal(isApprovalClientAllowed({ name: 'claude-code' }), true);
  assert.equal(isApprovalClientAllowed({ name: 'claude-ai' }), true);
  assert.equal(isApprovalClientAllowed({ name: 'my-agent-sdk-bot' }), false);
  assert.equal(isApprovalClientAllowed({ name: 'Cursor' }, 'cursor, zed'), true);
  assert.equal(isApprovalClientAllowed({}), false);
});

test('broker sends elicitation/create and resolves only from the same session', async () => {
  const sent = [];
  const logs = [];
  const b = createClientApprovalBroker({ log: (line) => logs.push(line) });
  const answer = b.ask({ sessionId: 'sess-A', send: (m) => sent.push(m), message: 'ok?', requestedSchema: { type: 'object', properties: {} } });
  await flush();
  assert.equal(sent.length, 1);
  const question = sent[0];
  assert.equal(question.method, 'elicitation/create');
  assert.ok(question.id.startsWith(CLIENT_APPROVAL_ID_PREFIX));
  const reply = { jsonrpc: '2.0', id: question.id, result: { action: 'accept', content: { approve: true } } };
  assert.equal(isClientApprovalResponse(reply), true);
  assert.equal(isClientApprovalResponse({ jsonrpc: '2.0', id: 3, result: {} }), false);
  assert.equal(isClientApprovalResponse({ jsonrpc: '2.0', id: question.id, method: 'x' }), false);
  // Another session cannot answer it.
  assert.equal(b.handleResponse('sess-B', reply), true);
  assert.equal(b.pendingCount(), 1);
  assert.equal(b.handleResponse('sess-A', reply), true);
  assert.deepEqual(await answer, { action: 'accept', content: { approve: true } });
  assert.equal(b.pendingCount(), 0);
  assert.ok(logs.some((line) => /another session/.test(line)));
});

test('broker abort sends notifications/cancelled and rejects', async () => {
  const sent = [];
  const b = createClientApprovalBroker();
  const controller = new AbortController();
  const answer = b.ask({ sessionId: 's', send: (m) => sent.push(m), message: 'm', requestedSchema: {}, signal: controller.signal });
  await flush();
  controller.abort();
  await assert.rejects(answer, /aborted/);
  assert.equal(sent[1].method, 'notifications/cancelled');
  assert.equal(sent[1].params.requestId, sent[0].id);
  assert.equal(b.pendingCount(), 0);
});

test('mcp-server wires the channel into tool calls and routes answers before the SDK', () => {
  const source = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  assert.match(source, /runWithClientApprovalChannel\(\s*_clientApprovalChannelFor\(mcpSessionId, mcpRequestContext, extra\?\.requestId\)/);
  assert.match(source, /if \(isClientApprovalResponse\(req\.body\)\) \{\s*clientApprovalBroker\.handleResponse/);
  assert.match(source, /session\.clientCapabilities = /);
  assert.match(source, /if \(useSse\) mcpRequestContext\.clientStreamTransport = transport;/);
  assert.match(source, /session\.isInternal === true\) return null;/);
});
