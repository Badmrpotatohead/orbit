// #7942 — a moved prompt's terminal completion settles even when replay sync
// never answers, and the sync request carries a reply address.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const testRoot = join(repoRoot, '.orbit', 'tmp', `relay-terminal-sync-7942-${randomUUID()}`);
const orbitDir = join(testRoot, 'orbit-config');
const projectRoot = join(testRoot, 'project');
const project = `sync-${randomUUID().slice(0, 8)}`;

mkdirSync(orbitDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(orbitDir, 'node_id'), 'origin-node-id');
writeFileSync(join(orbitDir, 'config.json'), JSON.stringify({
  settings: { nodeName: 'OriginNode' },
  projects: {
    [project]: {
      path: projectRoot,
      display_name: 'Sync Test',
      completion_log: 'COMPLETION_LOG.md',
      settings: { dispatchWithoutHumanApproval: false },
    },
  },
}, null, 2));
process.on('exit', () => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

const queue = await import('../src/queue.js');
await queue.initQueue();
const relay = await import('../src/relay-client.js');
const { createRelayPromptMoveCoordinator } = await import('../src/relay-prompt-move.js');
const { planRelayPromptSyncReply } = await import('../src/relay-sync-reply.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
const { nativeConfigAuthority } = await import('../src/config.js');
const native = createNativeApprovalService({ db: queue.getDb(), configAuthority: nativeConfigAuthority, confirmNative: async () => true });

relay.__setRelayNodeNameForTests('OriginNode', 'origin-node-id');
test.after(() => {
  relay.__setRelayNodeNameForTests(null, null);
});

const sent = [];
relay.__setPromptNumberBlockRelayTestHooks({ send: (frame) => { sent.push(frame); return true; } });

let nextNumber = 794200;
function promptContent(number) {
  return [`[Orbit] Prompt #${number} — Settle the move`, 'complexity: low', '', 'Do the bounded task.'].join('\n');
}

function originRow() {
  const number = String(nextNumber++);
  const id = Number(queue.enqueue(project, promptContent(number), { source: 'test' }, 'pending_approval'));
  queue.getDb().prepare('UPDATE prompts SET prompt_number = ? WHERE id = ?').run(number, id);
  return { id, number };
}

function metaOf(row) {
  const raw = row?.metadata;
  if (raw && typeof raw === 'object') return raw;
  return JSON.parse(raw || '{}');
}

function relayStatus(promptId) {
  return queue.getDb().prepare('SELECT status FROM relay_sessions WHERE prompt_id = ?').get(promptId)?.status || null;
}

function makeCoordinator(overrides = {}) {
  const events = [];
  const coordinator = createRelayPromptMoveCoordinator({
    getRow: (id) => queue.getById(id),
    reserve: queue.reservePromptForRelayMove,
    settleAck: queue.settleRelayMoveAck,
    acceptLate: queue.acceptLateRelayMove,
    updateProgress: queue.updateRelayMoveProgress,
    findByRelayPromptId: queue.findRelayMovedPrompt,
    sendPrompt: (targetNodeId, proj, content, options) => relay.sendPromptToNode(targetNodeId, proj, content, { ...options, targetNodeId }),
    broadcast: (event) => events.push(event),
    localNodeLabel: () => 'OriginNode',
    localNodeId: () => 'origin-node-id',
    commitReachableFromPublication: () => true,
    ...overrides,
  });
  return { coordinator, events };
}

async function movedOrigin(overrides = {}) {
  const origin = originRow();
  await native.execute(native.prepare({ action: 'approve', project, rowIds: [origin.id] }));
  const { coordinator, events } = makeCoordinator({
    sendPrompt: (_target, _proj, _content, options) => {
      queueMicrotask(() => coordinator.handleRelayEvent('prompt:ack', {
        promptId: options.id, status: 'queued', queueRowId: 45, moveAccepted: true,
      }));
      return options.id;
    },
    ...overrides,
  });
  const result = await coordinator.startMove({ rowId: origin.id, targetNodeId: 'mac-node-id', targetNodeLabel: 'Mac' });
  assert.equal(result.ok, true);
  return { origin, coordinator, events, relayPromptId: result.relayPromptId };
}

function terminalFrame(promptId, extra = {}) {
  return {
    type: 'prompt:complete',
    promptId,
    final: true,
    status: 'completed',
    verdict: 'partial',
    nodeLabel: 'Mac',
    ...extra,
  };
}

test('sendSyncRequest includes the source node id, label, and target node', () => {
  sent.length = 0;
  const ok = relay.__sendSyncRequestForTests('reply-address-7942', 'mac-node-id', 4);
  assert.equal(ok, true);
  const frame = sent.find(item => item.type === 'prompt:sync:request' && item.promptId === 'reply-address-7942');
  assert.ok(frame, 'a sync request was sent');
  assert.equal(frame.sourceNodeId, 'origin-node-id');
  assert.equal(frame.sourceNode, 'OriginNode');
  assert.equal(frame.target, 'mac-node-id');
  assert.equal(frame.targetNode, 'mac-node-id');
  assert.equal(frame.seq_start, 4);
  relay.__resetRelaySyncStateForTests();
});

test('the executing node addresses sync complete and sync miss to the request origin', () => {
  const buffer = {
    chunks: [{ seq: 1, chunk: 'replayed line', timestamp: '2026-10-03T00:00:00.000Z' }],
    exitCode: 0,
  };
  const replay = planRelayPromptSyncReply({
    promptId: 'p-complete',
    seqStart: 1,
    sourceNodeId: 'origin-node-id',
    sourceNode: 'OriginNode',
    buffer,
    currentSeq: 1,
    nodeLabel: 'Mac',
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.target, 'origin-node-id');
  const complete = replay.messages.find(message => message.type === 'prompt:sync:complete');
  assert.equal(complete.target, 'origin-node-id');
  assert.ok(replay.messages.every(message => message.target === 'origin-node-id'));

  const legacy = planRelayPromptSyncReply({
    promptId: 'p-legacy',
    sourceNode: 'OriginNode',
    buffer: null,
  });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.messages[0].type, 'prompt:sync:miss');
  assert.equal(legacy.messages[0].target, 'OriginNode');

  const byId = planRelayPromptSyncReply({
    promptId: 'p-id',
    sourceNodeId: 'origin-node-id',
    sourceNode: 'OriginNode',
    buffer: null,
  });
  assert.equal(byId.messages[0].target, 'origin-node-id');

  const malformed = planRelayPromptSyncReply({
    promptId: 'p-bad',
    buffer: { chunks: [{ seq: 0, chunk: 'x' }], exitCode: null, sourceNodeId: 'stored-origin' },
  });
  assert.equal(malformed.ok, false);
  assert.match(malformed.protocolError, /sourceNodeId or sourceNode/);
  assert.equal(malformed.messages, undefined);

  const server = readFileSync(join(repoRoot, 'src/server.js'), 'utf8');
  assert.match(server, /planRelayPromptSyncReply\(/);
  assert.match(server, /if \(!_planned\.ok\)/);
  assert.match(server, /protocol error/);
  assert.doesNotMatch(server, /type: 'prompt:sync:complete'/);
  assert.doesNotMatch(server, /type: 'prompt:sync:miss'/);
});

test('prompt:complete during an active sync drains buffered output, persists a terminal session, and settles the origin once', async () => {
  relay.__resetRelaySyncStateForTests();
  const { origin, coordinator, relayPromptId } = await movedOrigin();
  const applied = [];
  const unsubscribe = relay.addRelayPromptEventListener((kind, payload) => {
    if (payload.promptId !== relayPromptId) return;
    if (kind === 'output:chunk') applied.push(payload.seq);
    coordinator.handleRelayEvent(kind, payload);
  });
  queue.insertRelaySession(relayPromptId, 'self', 'mac-node-id', new Date().toISOString());
  assert.equal(relay.__sendSyncRequestForTests(relayPromptId, 'mac-node-id', 0), true);
  assert.equal(relay.__relaySyncStateForTests(relayPromptId).active, true);

  relay.__handleRelayPromptMessageForTests({ type: 'output:chunk', promptId: relayPromptId, seq: 2, chunk: 'c', nodeLabel: 'Mac' });
  relay.__handleRelayPromptMessageForTests({ type: 'output:chunk', promptId: relayPromptId, seq: 0, chunk: 'a', nodeLabel: 'Mac' });
  relay.__handleRelayPromptMessageForTests({ type: 'output:chunk', promptId: relayPromptId, seq: 1, chunk: 'b', nodeLabel: 'Mac' });
  assert.deepEqual(applied, [], 'chunks stay buffered until the terminal completion');

  relay.__handleRelayPromptMessageForTests(terminalFrame(relayPromptId));
  assert.deepEqual(applied, [0, 1, 2]);
  assert.equal(relayStatus(relayPromptId), 'complete');
  assert.equal(relay.__relaySyncStateForTests(relayPromptId).active, false);
  assert.deepEqual(relay.__relaySyncStateForTests(relayPromptId).pending, []);
  const settled = metaOf(queue.getById(origin.id)).relayMove;
  assert.equal(settled.state, 'partial');
  assert.equal(settled.verdict, 'partial');
  assert.equal(settled.resultSource, 'remote-terminal');

  const before = applied.length;
  relay.__handleRelayPromptMessageForTests({ type: 'output:chunk', promptId: relayPromptId, seq: 0, chunk: 'a', nodeLabel: 'Mac' });
  relay.__handleRelayPromptMessageForTests({ type: 'output:chunk', promptId: relayPromptId, seq: 1, chunk: 'b', nodeLabel: 'Mac' });
  relay.__handleRelayPromptMessageForTests({ type: 'output:chunk', promptId: relayPromptId, seq: 2, chunk: 'c', nodeLabel: 'Mac' });
  assert.equal(applied.length, before, 'replayed chunks are deduplicated');
  unsubscribe();
});

test('a later sync complete or sync miss cannot regress, reopen, or duplicate a terminal result', async () => {
  relay.__resetRelaySyncStateForTests();
  const { origin, coordinator, relayPromptId } = await movedOrigin();
  let completions = 0;
  const unsubscribe = relay.addRelayPromptEventListener((kind, payload) => {
    if (payload.promptId !== relayPromptId) return;
    if (kind === 'prompt:complete') completions += 1;
    coordinator.handleRelayEvent(kind, payload);
  });
  queue.insertRelaySession(relayPromptId, 'self', 'mac-node-id', new Date().toISOString());
  relay.__sendSyncRequestForTests(relayPromptId, 'mac-node-id', 0);
  relay.__handleRelayPromptMessageForTests({ type: 'output:chunk', promptId: relayPromptId, seq: 0, chunk: 'only', nodeLabel: 'Mac' });
  relay.__handleRelayPromptMessageForTests(terminalFrame(relayPromptId, { verdict: 'failed', status: 'failed' }));
  assert.equal(completions, 1);
  assert.equal(metaOf(queue.getById(origin.id)).relayMove.state, 'failed');
  assert.equal(metaOf(queue.getById(origin.id)).relayMove.verdict, 'failed');

  relay.__handleRelayPromptMessageForTests({ type: 'prompt:sync:complete', promptId: relayPromptId, replayed: 1, current_seq: 0 });
  relay.__handleRelayPromptMessageForTests({ type: 'prompt:sync:miss', promptId: relayPromptId, reason: 'buffer_expired' });
  relay.__handleRelayPromptMessageForTests(terminalFrame(relayPromptId, { verdict: 'shipped', status: 'completed', commit: 'abc1234def' }));
  assert.equal(completions, 1);
  assert.equal(relayStatus(relayPromptId), 'complete');
  assert.equal(relay.__relaySyncStateForTests(relayPromptId).active, false);
  const after = metaOf(queue.getById(origin.id)).relayMove;
  assert.equal(after.state, 'failed');
  assert.equal(after.verdict, 'failed');
  assert.notEqual(relayStatus(relayPromptId), 'in_flight');
  unsubscribe();
});

test('restart recovery followed by terminal completion leaves no in-flight session', () => {
  relay.__resetRelaySyncStateForTests();
  const promptId = `restart-${randomUUID()}`;
  queue.insertRelaySession(promptId, 'self', 'mac-node-id', new Date().toISOString());
  assert.equal(relayStatus(promptId), 'in_flight');
  sent.length = 0;
  relay.__recoverInFlightRelaySessionsForTests();
  const request = sent.find(frame => frame.type === 'prompt:sync:request' && frame.promptId === promptId);
  assert.ok(request, 'recovery asks the executing node for a replay');
  assert.equal(request.sourceNodeId, 'origin-node-id');
  assert.equal(request.target, 'mac-node-id');
  assert.equal(relay.__relaySyncStateForTests(promptId).active, true);

  relay.__handleRelayPromptMessageForTests(terminalFrame(promptId, { verdict: 'partial', status: 'completed' }));
  assert.equal(relayStatus(promptId), 'complete');
  assert.equal(queue.getInFlightRelaySessions().some(row => row.prompt_id === promptId), false);
  assert.equal(relay.__relaySyncStateForTests(promptId).active, false);
});

test('shipped, partial, and failed remote outcomes keep their own verdicts and git requirements', async () => {
  async function settle(verdict, commit, reachable) {
    const { origin, coordinator, relayPromptId } = await movedOrigin({
      commitReachableFromPublication: async () => reachable,
    });
    await coordinator.handleRelayEvent('prompt:complete', terminalFrame(relayPromptId, {
      verdict,
      status: verdict === 'failed' ? 'failed' : 'completed',
      commit,
    }));
    const move = metaOf(queue.getById(origin.id)).relayMove;
    assert.notEqual(move.state, 'queued');
    assert.notEqual(move.state, 'running');
    assert.notEqual(move.state, 'finalizing');
    return move;
  }

  const shipped = await settle('shipped', '9fdc36c36c20d2d72b4ab5e9c5d27522da5dfdac', true);
  assert.equal(shipped.state, 'completed');
  assert.equal(shipped.verdict, 'shipped');
  assert.equal(shipped.commit, '9fdc36c36c20d2d72b4ab5e9c5d27522da5dfdac');

  const unpublished = await settle('shipped', '9fdc36c36c20d2d72b4ab5e9c5d27522da5dfdac', false);
  assert.equal(unpublished.state, 'partial');
  assert.equal(unpublished.verdict, 'evidence_incomplete');
  assert.equal(unpublished.commit, '9fdc36c36c20d2d72b4ab5e9c5d27522da5dfdac');

  const noCommit = await settle('shipped', '', false);
  assert.equal(noCommit.verdict, 'evidence_incomplete');
  assert.equal(noCommit.state, 'partial');

  const partial = await settle('partial', '9fdc36c36c20d2d72b4ab5e9c5d27522da5dfdac', true);
  assert.equal(partial.state, 'partial');
  assert.equal(partial.verdict, 'partial');

  const failed = await settle('failed', '9fdc36c36c20d2d72b4ab5e9c5d27522da5dfdac', true);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.verdict, 'failed');

  const server = readFileSync(join(repoRoot, 'src/server.js'), 'utf8');
  assert.match(server, /commitReachableFromPublication: _remoteCommitReachableFromPublication/);
  assert.match(server, /runGitInWorker\(project\.path, \[\s*'fetch'/);
  assert.match(server, /relay-move-publication-refresh/);
  assert.match(server, /destination\.publicationRefs/);
});

test('a remote Shipped claim stays retryable after a publication refresh failure and settles only after a later sync proves reachability', async () => {
  let observation = { reachable: false, retryable: true, reason: 'remote unavailable' };
  const { origin, coordinator, relayPromptId } = await movedOrigin({
    commitReachableFromPublication: async () => observation,
  });
  const frame = terminalFrame(relayPromptId, {
    verdict: 'shipped',
    commit: '9fdc36c36c20d2d72b4ab5e9c5d27522da5dfdac',
  });
  queue.insertRelaySession(relayPromptId, 'self', 'mac-node-id', new Date().toISOString());
  await coordinator.handleRelayEvent('prompt:complete', frame);
  const pending = metaOf(queue.getById(origin.id)).relayMove;
  assert.equal(pending.state, 'finalizing');
  assert.equal(pending.verdict, 'publication_pending');
  assert.equal(pending.reportedVerdict, 'shipped');
  assert.match(pending.reason, /^Shipped on Mac, not yet confirmed here:/);
  assert.equal(relayStatus(relayPromptId), 'in_flight');

  observation = true;
  await coordinator.handleRelayEvent('prompt:complete', frame);
  const settled = metaOf(queue.getById(origin.id)).relayMove;
  assert.equal(settled.verdict, 'shipped');
  assert.equal(relayStatus(relayPromptId), 'complete');
});

test('startup recovery rechecks only remote-reported Shipped evidence and never upgrades a remote negative verdict', async () => {
  let reachable = false;
  const recovered = await movedOrigin({ commitReachableFromPublication: async () => reachable });
  const shippedFrame = terminalFrame(recovered.relayPromptId, {
    verdict: 'shipped',
    commit: '9fdc36c36c20d2d72b4ab5e9c5d27522da5dfdac',
  });
  await recovered.coordinator.handleRelayEvent('prompt:complete', shippedFrame);
  assert.equal(metaOf(queue.getById(recovered.origin.id)).relayMove.verdict, 'evidence_incomplete');
  reachable = true;
  const stuck = queue.listUnconfirmedShippedRelayMoves().filter(row => row.id === recovered.origin.id);
  assert.ok(stuck.some(row => row.id === recovered.origin.id));
  assert.equal(await recovered.coordinator.recheckUnconfirmedShippedMoves(stuck), 1);
  assert.equal(metaOf(queue.getById(recovered.origin.id)).relayMove.verdict, 'shipped');

  const negative = await movedOrigin({ commitReachableFromPublication: async () => true });
  await negative.coordinator.handleRelayEvent('prompt:complete', terminalFrame(negative.relayPromptId, { verdict: 'partial' }));
  assert.equal(metaOf(queue.getById(negative.origin.id)).relayMove.verdict, 'partial');
  assert.equal(await negative.coordinator.recheckUnconfirmedShippedMoves([queue.getById(negative.origin.id)]), 0);
  assert.equal(metaOf(queue.getById(negative.origin.id)).relayMove.verdict, 'partial');
});

test('an expired replay with no terminal completion still reconciles through the sync-miss path', async () => {
  relay.__resetRelaySyncStateForTests();
  const seen = [];
  const { origin, coordinator, relayPromptId } = await movedOrigin({
    resolveCanonicalCompletion: async () => null,
  });
  const unsubscribe = relay.addRelayPromptEventListener((kind, payload) => {
    if (payload.promptId !== relayPromptId) return;
    seen.push(kind);
    return coordinator.handleRelayEvent(kind, payload);
  });
  queue.insertRelaySession(relayPromptId, 'self', 'mac-node-id', new Date().toISOString());
  relay.__sendSyncRequestForTests(relayPromptId, 'mac-node-id', 0);
  relay.__handleRelayPromptMessageForTests({ type: 'prompt:sync:miss', promptId: relayPromptId, reason: 'buffer_expired' });
  await new Promise(resolve => setImmediate(resolve));
  unsubscribe();
  assert.deepEqual(seen, ['sync:miss']);
  const move = metaOf(queue.getById(origin.id)).relayMove;
  assert.equal(move.state, 'partial');
  assert.equal(move.verdict, 'evidence_incomplete');
  assert.equal(move.reconciliationSource, 'relay-sync-miss');
  assert.equal(relayStatus(relayPromptId), 'in_flight', 'unresolved move can request durable evidence on reconnect');
  assert.equal(queue.getInFlightRelaySessions().some(row => row.prompt_id === relayPromptId), true);
  assert.equal(relay.__relaySyncStateForTests(relayPromptId).active, false);

  const canonical = await movedOrigin({
    resolveCanonicalCompletion: async () => ({
      verdict: 'shipped',
      commit: '9fdc36c36c20d2d72b4ab5e9c5d27522da5dfdac',
      branch: 'master',
    }),
  });
  assert.equal(await canonical.coordinator.handleRelayEvent('sync:miss', {
    promptId: canonical.relayPromptId,
    reason: 'buffer_expired',
  }), true);
  const recovered = metaOf(queue.getById(canonical.origin.id)).relayMove;
  assert.equal(recovered.state, 'partial');
  assert.equal(recovered.verdict, 'evidence_incomplete');
  assert.equal(recovered.reconciliationSource, 'relay-sync-miss');
});

test('every ordering of output, sync response, and terminal completion converges once', async () => {
  function permutations(items) {
    if (items.length === 0) return [[]];
    if (items.length === 1) return [items.slice()];
    const out = [];
    for (let index = 0; index < items.length; index += 1) {
      const rest = items.slice(0, index).concat(items.slice(index + 1));
      for (const tail of permutations(rest)) out.push([items[index], ...tail]);
    }
    return out;
  }

  const orders = [];
  for (const syncKind of ['complete', 'miss']) {
    for (const order of permutations(['c0', 'c1', 'sync', 'terminal'])) orders.push({ syncKind, order });
  }
  assert.equal(orders.length, 48);

  for (const { syncKind, order } of orders) {
    relay.__resetRelaySyncStateForTests();
    const { origin, coordinator, relayPromptId } = await movedOrigin();
    const applied = [];
    let completions = 0;
    const pending = [];
    const unsubscribe = relay.addRelayPromptEventListener((kind, payload) => {
      if (payload?.promptId !== relayPromptId) return;
      if (kind === 'output:chunk') applied.push(payload.seq);
      if (kind === 'prompt:complete') completions += 1;
      const result = coordinator.handleRelayEvent(kind, payload);
      if (result && typeof result.then === 'function') pending.push(result);
    });
    queue.insertRelaySession(relayPromptId, 'self', 'mac-node-id', new Date().toISOString());
    relay.__sendSyncRequestForTests(relayPromptId, 'mac-node-id', 0);

    for (const step of order) {
      if (step === 'c0') relay.__handleRelayPromptMessageForTests({ type: 'output:chunk', promptId: relayPromptId, seq: 0, chunk: 'a', nodeLabel: 'Mac' });
      else if (step === 'c1') relay.__handleRelayPromptMessageForTests({ type: 'output:chunk', promptId: relayPromptId, seq: 1, chunk: 'b', nodeLabel: 'Mac' });
      else if (step === 'terminal') relay.__handleRelayPromptMessageForTests(terminalFrame(relayPromptId));
      else if (syncKind === 'complete') relay.__handleRelayPromptMessageForTests({ type: 'prompt:sync:complete', promptId: relayPromptId, replayed: 2, current_seq: 1 });
      else relay.__handleRelayPromptMessageForTests({ type: 'prompt:sync:miss', promptId: relayPromptId, reason: 'buffer_expired' });
    }
    await Promise.all(pending);

    assert.equal(completions, 1, `order ${syncKind} ${order.join(',')}`);
    assert.equal(new Set(applied).size, applied.length, `duplicate output ${syncKind} ${order.join(',')}`);
    assert.equal(relay.__relaySyncStateForTests(relayPromptId).active, false, order.join(','));
    assert.deepEqual(relay.__relaySyncStateForTests(relayPromptId).pending, []);
    assert.equal(relayStatus(relayPromptId), 'complete', `session ${syncKind} ${order.join(',')}`);
    const move = metaOf(queue.getById(origin.id)).relayMove;
    assert.equal(move.state, 'partial', `state ${syncKind} ${order.join(',')}`);
    assert.equal(move.verdict, 'partial', `verdict ${syncKind} ${order.join(',')}`);
    assert.equal(move.resultSource, 'remote-terminal');

    const again = coordinator.handleRelayEvent('sync:miss', { promptId: relayPromptId, reason: 'buffer_expired' });
    if (again && typeof again.then === 'function') await again;
    relay.__handleRelayPromptMessageForTests({ type: 'prompt:sync:complete', promptId: relayPromptId, replayed: 0, current_seq: 1 });
    relay.__handleRelayPromptMessageForTests(terminalFrame(relayPromptId, { verdict: 'shipped', commit: '9fdc36c36c20d2d72b4ab5e9c5d27522da5dfdac' }));
    assert.equal(completions, 1, `late duplicate ${order.join(',')}`);
    const late = metaOf(queue.getById(origin.id)).relayMove;
    assert.equal(late.state, 'partial');
    assert.equal(late.verdict, 'partial');
    assert.equal(relay.__relaySyncStateForTests(relayPromptId).active, false);
    unsubscribe();
  }
});
