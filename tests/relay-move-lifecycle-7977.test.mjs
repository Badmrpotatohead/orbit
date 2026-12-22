import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { readMovedPromptLineage, readMovedPromptLineageForRow, relayMetadata } from '../src/relay-move-result.js';
import { buildMovedPromptFinalCompletion, createRelayPromptMoveCoordinator } from '../src/relay-prompt-move.js';
import { planRelayPromptSyncReply } from '../src/relay-sync-reply.js';
import { completionVerdictForRow } from '../src/completion-verdict-authority.js';
import { resolveDependencySatisfaction } from '../src/dependency-satisfaction.js';
import { canonicalDismissKeyForRow, isPipelineItemDismissed, resolveDismissRequest } from '../src/pipeline-dismissal.js';
import policy from '../src/modules/pipeline-action-policy.cjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const scratch = resolve(root, '.orbit/tmp', `relay-lifecycle-7977-${randomUUID()}`);
mkdirSync(scratch, { recursive: true });
process.env.ORBIT_CONFIG_DIR = scratch;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(scratch, 'node_id'), 'origin-node');
writeFileSync(join(scratch, 'config.json'), JSON.stringify({
  settings: { nodeName: 'Origin' },
  projects: Object.fromEntries(['origin', 'destination'].map(project => [project, {
    path: scratch, settings: { dispatchWithoutHumanApproval: true },
  }])),
}));
const queue = await import('../src/queue.js');
await queue.initQueue();
const relay = await import('../src/relay-client.js');
const { rowToItem } = await import('../src/queue-all-builder.js');
const sent = [];
relay.__setRelayNodeNameForTests('Origin', 'origin-node');
relay.__setPromptNumberBlockRelayTestHooks({ send: frame => { sent.push(frame); return true; } });
test.after(() => { queue.setTerminalTransitionListener(null); relay.__resetRelaySyncStateForTests(); });
process.on('exit', () => {
  try { rmSync(scratch, { recursive: true, force: true }); }
  catch (error) { if (error.code !== 'EBUSY' && error.code !== 'EPERM') throw error; }
});

let number = 797700;
function coordinator(overrides = {}) {
  return createRelayPromptMoveCoordinator({
    getRow: queue.getById, reserve: queue.reservePromptForRelayMove,
    settleAck: queue.settleRelayMoveAck, acceptLate: queue.acceptLateRelayMove,
    updateProgress: queue.updateRelayMoveProgress, findByRelayPromptId: queue.findRelayMovedPrompt,
    commitReachableFromPublication: () => true, ...overrides,
  });
}
function moveOf(id) { return relayMetadata(queue.getById(id)).relayMove; }
function session(id) { return queue.getDb().prepare('SELECT * FROM relay_sessions WHERE prompt_id = ?').get(id); }

function fixture({ ack = true, transfer = `move-${randomUUID()}` } = {}) {
  const n = String(number++);
  const content = `[Fixture] Prompt #${n} — Transfer identity\ncomplexity: low\nDo the work.`;
  const originId = Number(queue.enqueue('origin', content, {}, 'pending_approval'));
  const metadata = { relay: true, relayPromptId: transfer, sourceNodeId: 'origin-node', sourceNode: 'Origin',
    relayMove: { originQueueRowId: originId, promptNumber: n, numberingProject: 'origin' } };
  const receiver = queue.enqueueRelayMovedPrompt('destination', content, metadata, {
    promptNumber: n, relayPromptId: transfer, sourceNodeLabel: 'Origin', numberingProject: 'origin',
  });
  const receiverId = Number(receiver.id);
  assert.ok(receiverId > 0);
  assert.equal(queue.reservePromptForRelayMove(originId, {
    relayPromptId: transfer, targetNodeId: 'mac-node', targetProject: 'destination',
  }).ok, true);
  if (ack) queue.settleRelayMoveAck(transfer, { accepted: true, remoteQueueRowId: receiverId });
  queue.insertRelaySession(transfer, 'account', 'mac-node', 'fixture');
  return { originId, receiverId, transfer };
}
function settle(id, verdict = 'partial') {
  const report = { status: verdict, implementationCompleteness: 'incomplete', missingScope: 'One endpoint still missing',
    verificationStatus: 'failed', summary: 'Retain this negative report' };
  queue.applyCanonicalVerdict(id, { verdict, source: 'agent_report', report,
    rawReport: JSON.stringify(report), evidence: { writer: 'lifecycle-fixture', agentReportedSettlementVerdict: verdict } });
  assert.equal(queue.getById(id).verdict, verdict);
}
function resultFor(f) {
  const rows = readMovedPromptLineage(queue.getDb(), f.transfer, { sourceNodeId: 'origin-node', sourceNode: 'Origin' });
  assert.ok(rows);
  return buildMovedPromptFinalCompletion(rows.at(-1), { nodeLabel: 'Mac', nodeId: 'mac-node', lineage: rows });
}
function replay(frame) { relay.__handleRelayPromptMessageForTests(frame); }
function bind(f, owner) {
  return relay.addRelayPromptEventListener((kind, payload) => payload.promptId === f.transfer && owner.handleRelayEvent(kind, payload));
}

test('lost replay and restart recover the exact successor through destination decision, source write and common projections', () => {
  const f = fixture();
  settle(f.receiverId);
  const retry = queue.createRetrySuccessor(f.receiverId, { project: 'destination' });
  assert.equal(retry.ok, true);
  assert.equal(resultFor(f), null, 'a queued successor is not a terminal predecessor');
  settle(retry.newId);
  const beforeHistory = queue.getVerdictHistoryForRow(retry.newId).length;
  const frame = resultFor(f);
  assert.equal(frame.resultIdentity.receiverQueueRowId, f.receiverId);
  assert.equal(frame.resultIdentity.queueRowId, retry.newId);
  assert.deepEqual(frame.resultLineage.map(row => row.queueRowId), [f.receiverId, retry.newId]);
  assert.ok(frame.resultEvidence.originalReport);
  let releases = 0;
  queue.setTerminalTransitionListener(({ afterRow }) => { if (afterRow.id === f.originId) releases++; });
  let owner = coordinator();
  let unbind = bind(f, owner);
  relay.__resetRelaySyncStateForTests();
  relay.__recoverInFlightRelaySessionsForTests();
  assert.ok(sent.some(message => message.promptId === f.transfer && message.type === 'prompt:sync:request'));
  const reply = planRelayPromptSyncReply({ promptId: f.transfer, sourceNodeId: 'origin-node', durableResult: frame });
  assert.equal(reply.kind, 'result');
  assert.equal(reply.messages.length, 1, 'no transcript required');
  for (const message of reply.messages) replay(message);
  const saved = queue.getById(f.originId).metadata;
  unbind();
  owner = coordinator(); // cold coordinator/transport still deduplicate from DB
  relay.__resetRelaySyncStateForTests();
  unbind = bind(f, owner);
  replay(frame);
  replay({ type: 'prompt:status', promptId: f.transfer, status: 'running' });
  replay({ type: 'prompt:sync:miss', promptId: f.transfer });
  queue.insertRelaySession(f.transfer, 'account', 'mac-node', 'late-ack');
  assert.deepEqual(queue.getById(f.originId).metadata, saved);
  assert.equal(releases, 1, 'one notification into the existing dependency owner');
  assert.equal(queue.getVerdictHistoryForRow(retry.newId).length, beforeHistory);
  assert.equal(session(f.transfer).status, 'complete');
  const row = queue.getById(f.originId);
  const outcome = completionVerdictForRow(row);
  assert.equal(outcome.verdict, 'partial');
  assert.equal(outcome.source, 'relay_move');
  assert.equal(outcome.implementationCompleteness, 'incomplete');
  assert.equal(outcome.missingScope, 'One endpoint still missing');
  assert.equal(outcome.verificationStatus, 'failed');
  assert.equal(rowToItem(row, null, {}, 0).verdict, 'partial');
  assert.equal(resolveDependencySatisfaction({ dependency: String(row.prompt_number), queueRows: [row] }).satisfied, false);
  unbind();
});

test('same-number work, broken successor edges and a different origin cannot supply a result', () => {
  const f = fixture();
  settle(f.receiverId);
  assert.equal(readMovedPromptLineage(queue.getDb(), 'unrelated-transfer', { sourceNodeId: 'origin-node' }), null);
  assert.equal(readMovedPromptLineage(queue.getDb(), f.transfer, { sourceNodeId: 'wrong-node', sourceNode: 'Origin' }), null);
  const frame = resultFor(f);
  const owner = coordinator();
  for (const identity of [
    { receiverQueueRowId: f.receiverId + 1 }, { originQueueRowId: f.originId + 1 },
    { nodeId: 'other-mac' }, { project: 'unrelated' }, { transferId: 'other-transfer' },
    { queueRowId: f.receiverId + 1 },
  ]) assert.equal(owner.handleComplete({ ...frame, resultIdentity: { ...frame.resultIdentity, ...identity } }), false);
  assert.equal(moveOf(f.originId).state, 'queued');
  const other = fixture();
  settle(other.receiverId);
  queue.getDb().prepare("UPDATE prompts SET project = 'unrelated', prompt_number = ? WHERE id = ?")
    .run(queue.getById(f.receiverId).prompt_number, other.receiverId);
  assert.equal(owner.handleComplete({ ...resultFor(other), promptId: f.transfer }), false);
  assert.deepEqual(readMovedPromptLineage(queue.getDb(), f.transfer, { sourceNodeId: 'origin-node' }).map(row => row.id), [f.receiverId]);
  queue.getDb().prepare('UPDATE prompts SET replaced_by_queue_id = ? WHERE id = ?').run(other.receiverId, f.receiverId);
  assert.equal(readMovedPromptLineage(queue.getDb(), f.transfer, { sourceNodeId: 'origin-node' }), null);
});

test('a terminal result arriving before its acknowledgement is retained and the acknowledgement cannot reopen it', () => {
  const f = fixture({ ack: false });
  settle(f.receiverId);
  const owner = coordinator();
  owner.handleComplete(resultFor(f));
  assert.equal(moveOf(f.originId).state, 'partial');
  const saved = queue.getById(f.originId).metadata;
  owner.handleAck({ promptId: f.transfer, status: 'queued', queueRowId: f.receiverId });
  queue.insertRelaySession(f.transfer, 'account', 'mac-node', 'late');
  assert.deepEqual(queue.getById(f.originId).metadata, saved);
  assert.equal(session(f.transfer).status, 'complete');
});

test('a proven successor can replace an accepted control result once, retaining prior result and failed verification', () => {
  const f = fixture();
  settle(f.receiverId, 'cancelled');
  const owner = coordinator();
  const cancelled = resultFor(f);
  owner.handleComplete(cancelled);
  const retry = queue.createRetrySuccessor(f.receiverId, { project: 'destination' });
  assert.equal(retry.ok, true);
  settle(retry.newId);
  const partial = resultFor(f);
  owner.handleComplete(partial);
  const saved = queue.getById(f.originId).metadata;
  owner.handleComplete(cancelled);
  owner.handleComplete(partial);
  assert.deepEqual(queue.getById(f.originId).metadata, saved);
  assert.equal(moveOf(f.originId).verdict, 'partial');
  assert.equal(moveOf(f.originId).resultHistory.length, 1);
  assert.equal(moveOf(f.originId).resultHistory[0].verdict, 'cancelled');
  assert.equal(moveOf(f.originId).resultEvidence.verificationStatus, 'failed');
});

test('concurrent rechecks cannot overwrite a Partial accepted while publication lookup was pending', async () => {
  const f = fixture();
  settle(f.receiverId);
  const partial = resultFor(f);
  let finish;
  const owner = coordinator({ commitReachableFromPublication: () => new Promise(resolve => { finish = resolve; }) });
  const pending = owner.handleComplete({ ...partial, verdict: 'shipped', commit: 'a'.repeat(40) });
  owner.handleComplete(partial);
  const before = queue.getById(f.originId).metadata;
  finish(true);
  await pending;
  assert.deepEqual(queue.getById(f.originId).metadata, before);
});

test('outbound polling projects the durable result after stale acknowledgments, status and output', () => {
  const f = fixture();
  relay.sendPromptToNode('mac-node', 'destination', 'outbound fixture', {
    id: f.transfer, metadata: { relayMove: { originQueueRowId: f.originId } },
  });
  const owner = coordinator();
  const unbind = bind(f, owner);
  settle(f.receiverId);
  replay(resultFor(f));
  const saved = queue.getById(f.originId).metadata;
  replay({ type: 'prompt:ack', messageId: f.transfer, status: 'queued', queueRowId: f.receiverId });
  replay({ type: 'prompt:status', promptId: f.transfer, status: 'running' });
  replay({ type: 'output:chunk', promptId: f.transfer, seq: 0, chunk: 'late transcript' });
  const outbound = relay.getOutboundPrompts().find(row => row.id === f.transfer);
  assert.equal(outbound.status, 'completed');
  assert.equal(outbound.verdict, 'partial');
  assert.equal(Number.isFinite(outbound.completedAt), true);
  assert.deepEqual(queue.getById(f.originId).metadata, saved);
  unbind();
});

test('Reach #598 accepted Partial remains immutable under old acknowledgments, replay and unrelated successful work', () => {
  const f = fixture({ transfer: 'move-1790828237979-05441d38' });
  const owner = coordinator();
  const frame = { promptId: f.transfer, final: true, verdict: 'partial', status: 'completed',
    commit: '27cfd7e1fedee06e604088b9e343b01629ff05fd' };
  owner.handleComplete(frame);
  const original = queue.getById(f.originId).metadata;
  owner.handleAck({ promptId: f.transfer, status: 'queued', queueRowId: f.receiverId });
  owner.handleStatus({ promptId: f.transfer, status: 'running' });
  owner.handleComplete({ ...frame, verdict: 'shipped', commit: 'b'.repeat(40) });
  owner.handleSyncMiss({ promptId: f.transfer });
  assert.deepEqual(queue.getById(f.originId).metadata, original);
  assert.equal(completionVerdictForRow(queue.getById(f.originId)).verdict, 'partial');
});

test('legacy accepted evidence can acquire exact lineage once without a second dependency release', () => {
  const f = fixture();
  settle(f.receiverId);
  const owner = coordinator();
  const full = resultFor(f);
  let releases = 0;
  queue.setTerminalTransitionListener(({ afterRow }) => { if (afterRow.id === f.originId) releases++; });
  owner.handleComplete({ ...full, resultIdentity: undefined, resultLineage: undefined, resultEvidence: undefined });
  assert.ok(queue.getInFlightRelaySessions().some(row => row.prompt_id === f.transfer));
  owner.handleComplete(full);
  const accepted = queue.getById(f.originId).metadata;
  owner.handleComplete(full);
  assert.deepEqual(queue.getById(f.originId).metadata, accepted);
  assert.equal(moveOf(f.originId).resultIdentity.receiverQueueRowId, f.receiverId);
  assert.equal(moveOf(f.originId).resultHistory.length, 1);
  assert.equal(releases, 1);
  assert.equal(session(f.transfer).status, 'complete');
});

test('a successor without a copied envelope echoes through reciprocal lineage and reconnect rechecks completed transfers', () => {
  const f = fixture();
  settle(f.receiverId, 'cancelled');
  const owner = coordinator();
  owner.handleComplete(resultFor(f));
  const retry = queue.createRetrySuccessor(f.receiverId, { project: 'destination' });
  assert.equal(retry.ok, true);
  queue.getDb().prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run('{}', retry.newId);
  settle(retry.newId);
  const source = readFileSync(join(root, 'src/server.js'), 'utf8');
  const start = source.indexOf('        const lineage = readMovedPromptLineageForRow(');
  const end = source.indexOf('      } catch (err)', start);
  const replies = [];
  vm.runInNewContext(source.slice(start, end), {
    afterRow: queue.getById(retry.newId), getDb: queue.getDb, readMovedPromptLineageForRow,
    buildMovedPromptFinalCompletion, getRelayNodeLabel: () => 'Mac', getSivantsNodeId: () => 'mac-node',
    isRelayConnected: () => true, sendRelayMessage: frame => replies.push(frame),
  });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].resultIdentity.queueRowId, retry.newId);
  assert.ok(queue.getInFlightRelaySessions().some(row => row.prompt_id === f.transfer));
  relay.__resetRelaySyncStateForTests();
  sent.length = 0;
  relay.__recoverInFlightRelaySessionsForTests();
  assert.ok(sent.some(frame => frame.type === 'prompt:sync:request' && frame.promptId === f.transfer));
  owner.handleComplete(replies[0]);
  assert.equal(moveOf(f.originId).verdict, 'partial');
  assert.equal(moveOf(f.originId).resultHistory.length, 1);
});

test('superseded control outcome is terminal, while an active successor with no replay remains active', () => {
  const f = fixture();
  settle(f.receiverId, 'superseded');
  coordinator().handleComplete(resultFor(f));
  assert.equal(completionVerdictForRow(queue.getById(f.originId)).verdict, 'superseded');
  const active = fixture();
  const reply = planRelayPromptSyncReply({ promptId: active.transfer, sourceNodeId: 'origin-node', durableStatus: 'queued' });
  assert.equal(reply.kind, 'status');
  assert.equal(reply.messages.some(frame => frame.type === 'prompt:sync:miss' || frame.final), false);
});

test('the actual server sync callback sends the accepted queue revision without a replay buffer', () => {
  const f = fixture();
  settle(f.receiverId);
  const server = readFileSync(join(root, 'src/server.js'), 'utf8');
  const start = server.indexOf('  function _handleRelaySyncRequest(');
  const end = server.indexOf('  // Phase 3c-2', start);
  const replies = [];
  const context = {
    relayRingBuffers: new Map(), relaySeqCounters: new Map(), getDb: queue.getDb,
    readMovedPromptLineage, buildMovedPromptFinalCompletion, planRelayPromptSyncReply,
    getRelayNodeLabel: () => 'Mac', getSivantsNodeId: () => 'mac-node',
    sendRelayMessage: frame => replies.push(frame), log() {},
  };
  vm.createContext(context);
  vm.runInContext(server.slice(start, end), context);
  context._handleRelaySyncRequest({ promptId: f.transfer, sourceNodeId: 'origin-node', sourceNode: 'Origin' });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].final, true);
  assert.equal(replies[0].resultIdentity.verdictWriteSeq, queue.getById(f.receiverId).verdict_write_seq);
  assert.equal(replies[0].resultIdentity.queueRowId, f.receiverId);
  const owner = coordinator();
  const unbind = bind(f, owner);
  replay({ ...replies[0], resultIdentity: { ...replies[0].resultIdentity, receiverQueueRowId: 1448 } });
  assert.equal(session(f.transfer).status, 'in_flight', 'a rejected result never seals transport');
  replay(replies[0]);
  assert.equal(session(f.transfer).status, 'complete');
  unbind();
});

test('newer accepted revisions of the same attempt supersede once and retain older negative evidence', () => {
  const f = fixture();
  settle(f.receiverId);
  const first = resultFor(f);
  const owner = coordinator();
  owner.handleComplete(first);
  const corrected = queue.applyCanonicalVerdict(f.receiverId, { verdict: 'cancelled', source: 'manual', correctionReason: 'manual_override',
    evidence: { writer: 'lifecycle-fixture', reason: 'accepted control outcome' } });
  assert.equal(corrected.changed, true, corrected.reason);
  const next = resultFor(f);
  assert.ok(next.resultIdentity.verdictWriteSeq > first.resultIdentity.verdictWriteSeq);
  owner.handleComplete(next);
  owner.handleComplete(first);
  owner.handleComplete(next);
  assert.equal(moveOf(f.originId).verdict, 'cancelled');
  assert.equal(moveOf(f.originId).resultHistory.length, 1);
  assert.equal(moveOf(f.originId).resultHistory[0].verdict, 'partial');
});

test('publication evidence can be rechecked without sealing an unverified Shipped claim or overriding a real Partial', async () => {
  const f = fixture();
  settle(f.receiverId);
  const shipped = { ...resultFor(f), verdict: 'shipped', commit: 'c'.repeat(40) };
  let reachable = false;
  const owner = coordinator({ commitReachableFromPublication: async () => reachable });
  await owner.handleComplete(shipped);
  assert.equal(moveOf(f.originId).verdict, 'evidence_incomplete');
  assert.equal(moveOf(f.originId).reportedVerdict, 'shipped');
  assert.equal(session(f.transfer).status, 'in_flight');
  reachable = true;
  await owner.handleComplete(shipped);
  assert.equal(moveOf(f.originId).verdict, 'shipped');
  assert.equal(session(f.transfer).status, 'complete');
});

function permutations(values) {
  return values.length ? values.flatMap((value, i) => permutations(values.filter((_, n) => n !== i)).map(rest => [value, ...rest])) : [[]];
}
test('lifecycle stress: every ordering of terminal, stale progress, ack and miss converges once', async () => {
  for (const order of permutations(['terminal', 'status', 'ack', 'miss'])) {
    const f = fixture();
    settle(f.receiverId);
    const frame = resultFor(f);
    const owner = coordinator();
    const unbind = bind(f, owner);
    let releases = 0;
    queue.setTerminalTransitionListener(({ afterRow }) => { if (afterRow.id === f.originId) releases++; });
    for (const event of order) {
      if (event === 'terminal') replay(frame);
      if (event === 'status') replay({ type: 'prompt:status', promptId: f.transfer, status: 'running' });
      if (event === 'ack') { owner.handleAck({ promptId: f.transfer, status: 'queued', queueRowId: f.receiverId }); queue.insertRelaySession(f.transfer, 'account', 'mac-node', 'ack'); }
      if (event === 'miss') replay({ type: 'prompt:sync:miss', promptId: f.transfer });
    }
    await Promise.resolve();
    assert.equal(moveOf(f.originId).verdict, 'partial', order.join(','));
    assert.equal(moveOf(f.originId).resultIdentity.queueRowId, f.receiverId);
    assert.equal(session(f.transfer).status, 'complete');
    assert.equal(releases, 1);
    unbind();
  }
});

test('dismiss before/after late results uses the real HTTP handler and survives persistence without queue writes', () => {
  const server = readFileSync(join(root, 'src/server.js'), 'utf8');
  for (const when of ['before', 'after']) {
    const f = fixture();
    settle(f.receiverId);
    let handler;
    const dismissed = new Set();
    const persistence = join(scratch, `dismiss-${when}.json`);
    vm.runInNewContext(server.slice(server.indexOf("  app.post('/api/queue/dismiss/:id'"), server.indexOf("  app.post('/api/queue/:id/confirm'")), {
      app: { post: (_path, _auth, route) => { handler = route; } }, requireLocalhostOrToken() {},
      config: { projects: {} }, queueGetById: queue.getById, resolveDismissRequest,
      evaluatePipelineAction: policy.evaluatePipelineAction, _pipelineDismissedIds: dismissed,
      _savePipelineDismissed: () => writeFileSync(persistence, JSON.stringify([...dismissed])),
      notifyQueueMutation() {}, _completionsResponseCache: { bump() {} }, broadcastDeployEvent() {}, log() {},
    });
    function dismiss() {
      const before = queue.getById(f.originId);
      handler({ params: { id: String(f.originId) } }, { json: result => assert.equal(result.success, true) });
      assert.deepEqual(queue.getById(f.originId), before);
    }
    if (when === 'before') dismiss();
    coordinator().handleComplete(resultFor(f));
    if (when === 'after') dismiss();
    const loaded = new Set(JSON.parse(readFileSync(persistence, 'utf8')));
    assert.equal(isPipelineItemDismissed(`done-origin-${f.originId}`, loaded), true);
    assert.equal(loaded.has(canonicalDismissKeyForRow('origin', f.originId)), true);
    assert.equal(moveOf(f.originId).verdict, 'partial');
    assert.equal(queue.getById(f.receiverId).verdict, 'partial');
  }
});

test('moved active and terminal cards expose canonical dismissal ahead of remote/running action branches', () => {
  const source = readFileSync(join(root, 'src/modules/pipeline.js'), 'utf8');
  const start = source.indexOf('    if (_coordinatorSpawnerId) {', source.indexOf("let actionBtns = ''"));
  const end = source.indexOf('    } else if (isUsageBlocked', start);
  for (const state of ['queued', 'running', 'partial', 'completed']) {
    const item = { id: 'queued-origin-12595', queueRowId: 12595, project: 'origin', status: state,
      relayMoveOrigin: true, renderKey: 'queue:12595' };
    const context = { item, _coordinatorSpawnerId: null, isCompleted: state === 'completed', isRemote: true,
      esc: String, _rpActionPolicy: action => policy.evaluatePipelineAction(action, item), actionBtns: '' };
    vm.runInNewContext(source.slice(start, end) + '\n}', context);
    assert.match(context.actionBtns, /rpPipelineDismissFailed\(12595\)/);
    assert.match(context.actionBtns, />Dismiss</);
    assert.doesNotMatch(context.actionBtns, /Cancel|Retry|Mark shipped/);
  }
});
