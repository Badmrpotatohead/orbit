import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'orbit-relay-approval-'));
const cfg = join(root, 'config'); mkdirSync(cfg);
process.env.ORBIT_CONFIG_DIR = cfg;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(cfg, 'config.json'), JSON.stringify({ settings: {}, projects: {
  manual: { path: root, settings: { dispatchWithoutHumanApproval: false } },
  policy: { path: root, settings: { dispatchWithoutHumanApproval: false } },
} }));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch {} });
const relay = await import('../src/relay-client.js');
const {
  __getPendingApprovalCountForTests,
  onRelayEvents,
  requestUserApproval,
  resolveUserApproval,
} = relay;
const queue = await import('../src/queue.js');
await queue.initQueue();
const authority = await import('../src/dispatch-approval-authority.js');
const config = await import('../src/config.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
const native = createNativeApprovalService({ db: queue.getDb(), configAuthority: config.nativeConfigAuthority, confirmNative: async () => true });
const frames = [];
relay.__setPromptNumberBlockRelayTestHooks({ send: frame => { frames.push(frame); return true; } });
await relay.__handleRelayPromptMessageForTests({ type: 'nodes:update', nodes: [{ nodeId: 'sender-node' }] });
let nextMove = 0;
async function receiveMove({ project = 'manual', receipt, sourceNodeId = 'sender-node', authenticated = true } = {}) {
  const id = `approval-move-${++nextMove}`;
  await relay.__handleRelayPromptMessageForTests({ type: 'prompt:incoming', id, project, content: 'Bound moved work',
    sourceNodeId, sourceNode: 'Operator label', relayAuthenticated: authenticated,
    metadata: { relayMove: { approvalReceipt: receipt, approvedBy: 'operator', originNodeLabel: 'Trusted label' } } });
  return frames.findLast(frame => frame.type === 'prompt:ack' && frame.messageId === id);
}
const senderReceipt = { receiptId: 'sender-native-receipt', eventType: 'approved', nodeId: 'sender-node', approvedAt: '2026-01-01T00:00:00.000Z' };

test('human move into policy-disabled project records a usable relay_move human receipt', async () => {
  const ack = await receiveMove({ receipt: senderReceipt });
  assert.equal(ack.status, 'queued', ack.error);
  const row = queue.getDb().prepare('SELECT * FROM prompts WHERE id = ?').get(ack.queueRowId);
  const resolution = authority.resolveDispatchApproval(row, { db: queue.getDb() });
  assert.equal(resolution.authority, 'human_approved');
  assert.equal(resolution.receipt.surface, 'relay_move');
  assert.equal(resolution.receipt.event_type, 'approved');
  assert.equal(resolution.receipt.node_identity, 'sender-node');
  assert.deepEqual(JSON.parse(resolution.receipt.approval_context).senderReceipt, senderReceipt);
  assert.match(resolution.receipt.actor, /sender-native-receipt/);
  assert.equal(queue.claimPromptForRunner(row.id).ok, true);
});

test('receiver refuses missing receipt, unknown or unauthenticated node, and mismatched receipt node without insert', async () => {
  const count = () => queue.getDb().prepare('SELECT COUNT(*) AS n FROM prompts').get().n;
  for (const options of [{}, { receipt: senderReceipt, sourceNodeId: 'unknown-node' },
    { receipt: senderReceipt, authenticated: false }, { receipt: { ...senderReceipt, nodeId: 'other-node' } },
    { receipt: { ...senderReceipt, eventType: 'revoked' } }]) {
    const before = count(), ack = await receiveMove(options);
    assert.equal(ack.status, 'rejected'); assert.equal(count(), before);
  }
});

test('policy path remains automatic and cannot relabel a human move', async () => {
  await native.execute(native.prepare({ action: 'enable-policy', project: 'policy' }));
  const ack = await receiveMove({ project: 'policy' });
  assert.equal(ack.status, 'queued', ack.error);
  const row = queue.getDb().prepare('SELECT * FROM prompts WHERE id = ?').get(ack.queueRowId);
  assert.equal(authority.resolveDispatchApproval(row, { db: queue.getDb() }).authority, 'policy_auto_approved');
  const human = await receiveMove({ project: 'policy', receipt: senderReceipt });
  assert.equal(human.status, 'queued', human.error);
  const humanRow = queue.getDb().prepare('SELECT * FROM prompts WHERE id = ?').get(human.queueRowId);
  assert.equal(authority.resolveDispatchApproval(humanRow, { db: queue.getDb() }).authority, 'human_approved');
});

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function assertStillPending(promise) {
  const sentinel = Symbol('pending');
  const result = await Promise.race([
    promise,
    delay(20).then(() => sentinel),
  ]);
  assert.equal(result, sentinel);
}

async function awaitApprovalTimeout(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Approval did not time out')), 1000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('resolveUserApproval(corr, true) resolves true and clears pending approval', async () => {
  onRelayEvents({ onApprovalRequest: () => undefined });

  const promise = requestUserApproval({ correlationId: 'approval-true' });
  assert.equal(__getPendingApprovalCountForTests(), 1);

  assert.equal(resolveUserApproval('approval-true', true), true);
  assert.equal(await promise, true);
  assert.equal(__getPendingApprovalCountForTests(), 0);
});

test('resolveUserApproval(corr, false) resolves false and clears pending approval', async () => {
  onRelayEvents({ onApprovalRequest: () => undefined });

  const promise = requestUserApproval({ correlationId: 'approval-false' });
  assert.equal(__getPendingApprovalCountForTests(), 1);

  assert.equal(resolveUserApproval('approval-false', false), true);
  assert.equal(await promise, false);
  assert.equal(__getPendingApprovalCountForTests(), 0);
});

test('resolveUserApproval only approves strict true values', async () => {
  onRelayEvents({ onApprovalRequest: () => undefined });

  for (const approved of ['yes', 1, {}]) {
    const correlationId = `approval-strict-${typeof approved}`;
    const promise = requestUserApproval({ correlationId });

    assert.equal(resolveUserApproval(correlationId, approved), true);
    assert.equal(await promise, false);
    assert.equal(__getPendingApprovalCountForTests(), 0);
  }
});

test('onApprovalRequest return value is notification-only and services are display metadata only', async () => {
  let notification;
  onRelayEvents({
    onApprovalRequest: payload => {
      notification = payload;
      return true;
    },
  });

  const promise = requestUserApproval({
    correlationId: 'approval-return-truthy',
    requesterNode: 'node-a',
    services: [
      {
        service: 'openai',
        label: 'OpenAI',
        scope: 'orbit',
        value: 'secret-value',
        secret: 'secret-value',
        token: 'secret-value',
        key: 'secret-value',
        data: 'secret-value',
        sealed: 'secret-value',
        iv: 'secret-value',
        tag: 'secret-value',
      },
    ],
    code: 'abc123',
  });

  assert.deepEqual(notification, {
    correlationId: 'approval-return-truthy',
    requesterNode: 'node-a',
    services: [{ service: 'openai', label: 'OpenAI', scope: 'orbit' }],
    code: 'abc123',
  });
  assert.equal(__getPendingApprovalCountForTests(), 1);
  await assertStillPending(promise);

  assert.equal(resolveUserApproval('approval-return-truthy', true), true);
  assert.equal(await promise, true);
  assert.equal(__getPendingApprovalCountForTests(), 0);
});

test('onApprovalRequest thrown errors never approve and the request times out false', async () => {
  onRelayEvents({
    onApprovalRequest: () => {
      throw new Error('renderer unavailable');
    },
  });

  const promise = requestUserApproval({ correlationId: 'approval-throws' }, 25);
  assert.equal(__getPendingApprovalCountForTests(), 1);
  await assertStillPending(promise);

  assert.equal(await awaitApprovalTimeout(promise), false);
  assert.equal(__getPendingApprovalCountForTests(), 0);
});

test('missing approval UI resolves false immediately', async () => {
  onRelayEvents({ onApprovalRequest: null });

  const promise = requestUserApproval({ correlationId: 'approval-no-ui' }, 10_000);

  assert.equal(await promise, false);
  assert.equal(__getPendingApprovalCountForTests(), 0);
});

test('timeout resolves false and clears pending approval', async () => {
  onRelayEvents({ onApprovalRequest: () => undefined });

  const promise = requestUserApproval({ correlationId: 'approval-timeout' }, 10);
  assert.equal(__getPendingApprovalCountForTests(), 1);

  assert.equal(await awaitApprovalTimeout(promise), false);
  assert.equal(__getPendingApprovalCountForTests(), 0);
});

test('duplicate in-flight correlation resolves false while original remains pending', async () => {
  onRelayEvents({ onApprovalRequest: () => undefined });

  const original = requestUserApproval({ correlationId: 'approval-duplicate' });
  const duplicate = requestUserApproval({ correlationId: 'approval-duplicate' });

  assert.equal(await duplicate, false);
  assert.equal(__getPendingApprovalCountForTests(), 1);
  await assertStillPending(original);

  assert.equal(resolveUserApproval('approval-duplicate', false), true);
  assert.equal(await original, false);
  assert.equal(__getPendingApprovalCountForTests(), 0);
});

test('partial onRelayEvents registration does not clear prior approval callback', async () => {
  let calls = 0;
  onRelayEvents({
    onApprovalRequest: () => {
      calls += 1;
    },
  });
  onRelayEvents({ onIncomingPrompt: () => undefined });

  const promise = requestUserApproval({ correlationId: 'approval-guarded-registration' });
  assert.equal(calls, 1);
  assert.equal(__getPendingApprovalCountForTests(), 1);

  assert.equal(resolveUserApproval('approval-guarded-registration', true), true);
  assert.equal(await promise, true);
  assert.equal(__getPendingApprovalCountForTests(), 0);
});
