import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { NodeNoteStore } from '../src/node-notes.js';
import { SwarmStore, bindSwarmThread, swarmPlanDigest, normalizeSwarmPlan } from '../src/swarm-store.js';
import { createSwarmService } from '../src/swarm-service.js';
import { createSwarmNode } from '../src/swarm-node.js';
import { createNoteWaker, readNoteAgentWakeTarget } from '../src/note-wake.js';
import { recordSessionResultUsage, recordSwarmPaidUsage } from '../src/swarm-meter.js';
import { createAgentSessionNodeHost } from '../src/agent-sessions/node-host.js';
import { nodeLinkRequest, NODE_LINK_REQUESTS } from '../src/agent-sessions/node-link.js';
import { createWorkspaceDesktopProof, createWorkspaceDesktopProofVerifier } from '../src/workspace-desktop-proof.js';
import { createSwarmConfirmation } from '../electron/swarm-confirmation.js';
import { issueSwarmQueueCapability, swarmQueueCapabilityContext, hasSwarmQueueReceipt } from '../src/swarm-queue-authority.js';

const A = '22222222-2222-4222-8222-222222222222';
const B = '33333333-3333-4333-8333-333333333333';
function plan(overrides = {}) {
  return { goal: 'Implement a parser and review it', members: [A, B].map((nodeId, i) => ({
    agentId: i ? 'codex' : 'claude-code', modelId: 'fixture-model', nodeId, project: 'fixture', workspaceRoot: '/fixture', role: i ? 'review' : 'implement',
  })), guardrails: { wallClockMs: 600000, totalTokens: 1000, spendUsd: 10 }, queueMembers: ['member-1'], ...overrides };
}
function fixture(t, { failNode = null, beforeLaunch = async () => {} } = {}) {
  let clock = 1000000;
  const nodes = new Map(); const ended = []; const delivered = []; const summaries = []; const commands = [];
  for (const nodeId of [A, B]) {
    const db = new Database(':memory:'); const notes = new NodeNoteStore(db, { now: () => clock });
    const sessions = new Map();
    const node = createSwarmNode({ db, notes, nodeId, accountId: 'fixture', now: () => clock,
      launch: async m => {
        await beforeLaunch(m);
        if (m.nodeId === failNode) return { ok: false, reason: 'fixture CLI unavailable' };
        const sessionId = randomUUID(); sessions.set(sessionId, true); return { ok: true, sessionId };
      },
      deliver: async (id, text) => { delivered.push({ nodeId, id, text }); return { ok: true }; },
      end: async (id, reason) => { ended.push({ id, reason }); sessions.delete(id); return { ok: true }; },
      live: id => sessions.has(id),
    });
    // The same node host and envelope used by the existing WSL node harness.
    const host = createAgentSessionNodeHost({ swarm: async p => ({ statusCode: 200, body: await node.command(p.action, p) }) });
    nodes.set(nodeId, { db, notes, node, host, sessions });
    t.after(() => { node.dispose(); db.close(); });
  }
  const left = nodes.get(A); const store = new SwarmStore(left.db);
  const service = createSwarmService({ store, notes: left.notes, localNodeId: A, now: () => clock, schedule: () => () => {}, ops: {
    uuid: randomUUID, tokenCapability: m => m.agentId === 'claude-code',
    command: async (nodeId, action, payload) => {
      commands.push({ nodeId, action });
      const result = await nodes.get(nodeId).host.onRequest(nodeLinkRequest({ kind: NODE_LINK_REQUESTS.SWARM, ownerNodeId: nodeId, requestId: randomUUID(), payload: { action, ...payload } }));
      if (result.status !== 'completed') throw new Error(result.error?.message); return result.data;
    },
    artifacts: () => ({ notesExchanged: 2, commits: [], pullRequests: [], queuedPrompts: [] }),
    summary: async s => summaries.push(s.runtime.summary),
  } });
  t.after(() => service.dispose());
  return { nodes, store, service, ended, delivered, summaries, commands, advance: ms => { clock += ms; }, now: () => clock };
}
const start = async (f, input = plan()) => { const s = f.service.propose(input); await f.service.start(s.id, swarmPlanDigest(s.plan)); return f.store.get(s.id); };

test('approved swarm survives 25 same-sender exchanges; ordinary budgets remain unchanged; repeated evidence alerts', t => {
  const db = new Database(':memory:'); t.after(() => db.close());
  let tick = 1000000; const notes = new NodeNoteStore(db, { now: () => tick });
  const threadId = randomUUID();
  bindSwarmThread(db, { id: randomUUID(), threadId, state: 'running', deadline: tick + 10000000, members: [] });
  const evidence = [{ kind: 'commit', value: 'abcd' }];
  for (let i = 0; i < 25; i++) { assert.equal(notes._recordThreadNote(threadId, A, evidence).accepted, true); tick += 61000; }
  assert.equal(notes.threadState(threadId).paused, false);
  assert.equal(notes.threadState(threadId).noProgressAlert, true);
  assert.equal(notes.threadState(threadId).awaitingReply, false);
  const ordinary = randomUUID();
  for (let i = 0; i < 20; i++) { assert.equal(notes._recordThreadNote(ordinary, i % 2 ? A : B, []).accepted, true); tick += 61000; }
  assert.equal(notes.threadState(ordinary).pauseReason, 'budget_exhausted');
  const burst = randomUUID();
  for (let i = 0; i < 4; i++) notes._recordThreadNote(burst, A, []);
  assert.equal(notes._recordThreadNote(burst, A, []).awaitingReply, true);
});

test('swarm rate limit rejects excess traffic and recovers without human engagement', t => {
  const db = new Database(':memory:'); t.after(() => db.close()); let tick = 1000000;
  const notes = new NodeNoteStore(db, { now: () => tick }); const threadId = randomUUID();
  bindSwarmThread(db, { id: randomUUID(), threadId, state: 'running', deadline: tick + 1000000, members: [] });
  for (let i = 0; i < 10; i++) assert.equal(notes._recordThreadNote(threadId, A, []).accepted, true);
  assert.equal(notes._recordThreadNote(threadId, A, []).accepted, false);
  assert.equal(notes.threadState(threadId).paused, false);
  tick += 61000; assert.equal(notes._recordThreadNote(threadId, A, []).accepted, true);
});

test('two-node launch uses node host, binds both with global wake off, remote note wakes remote session', async t => {
  const f = fixture(t); const s = await start(f);
  assert.equal(s.state, 'running'); assert.equal(f.delivered.length, 2);
  assert.ok(f.delivered.every(x => x.text.includes('cannot start additional Orbit sessions')));
  for (const m of s.runtime.members) assert.equal(readNoteAgentWakeTarget(f.nodes.get(m.nodeId).notes, m.noteAgentId).agentSessionId, m.sessionId);
  const remote = f.nodes.get(B); const member = s.runtime.members[1]; let wakes = 0;
  const waker = createNoteWaker({ getStore: () => remote.notes, getSettings: () => ({ swarmWakeOnNote: false }), now: f.now,
    ops: { targetState: () => ({ state: 'idle' }), typeInto: () => { wakes++; return { ok: true }; } } }); t.after(() => waker.stop());
  const received = remote.notes.receiveIncoming({ noteId: randomUUID(), threadId: s.threadId, noteType: 'note', body: 'Review the parser',
    fromAgentId: s.runtime.members[0].noteAgentId, targetAgents: [`${B}/${member.noteAgentId}`], evidence: [],
    participantAddresses: s.runtime.members.map(m => `${m.nodeId}/${m.noteAgentId}`) }, { fromNodeId: A, localNodeId: B, accountId: 'fixture' });
  const result = await waker.consider({ noteId: received.noteId, threadId: s.threadId, agentId: member.noteAgentId, localNodeId: B });
  assert.equal(result.outcome, 'woken'); assert.equal(wakes, 1);
  await f.service.stop(s.id);
  const after = await waker.consider({ noteId: randomUUID(), threadId: s.threadId, agentId: member.noteAgentId, localNodeId: B });
  assert.equal(after.reason, 'swarm-not-active-member'); assert.equal(f.ended.length, 2); assert.equal(f.summaries.length, 1);
});

test('partial launch accurately retains failure while another member runs', async t => {
  const f = fixture(t, { failNode: B }); const s = await start(f);
  assert.equal(s.state, 'running'); assert.equal(s.runtime.members[0].state, 'running');
  assert.equal(s.runtime.members[1].state, 'failed'); assert.match(s.runtime.members[1].error, /CLI unavailable/);
  assert.equal(f.delivered.length, 1);
  const view = await f.service.view(s.id); assert.equal(view.disclosures[1].tokens, false); assert.match(view.disclosures[1].text, /Unmetered/);
});

test('owner stop during launch never resurrects the swarm or delivers a late brief', async t => {
  let release; let entered;
  const wait = new Promise(resolve => { release = resolve; });
  const launching = new Promise(resolve => { entered = resolve; });
  const f = fixture(t, { beforeLaunch: async () => { entered(); await wait; } });
  const s = f.service.propose(plan());
  const starting = f.service.start(s.id, swarmPlanDigest(s.plan));
  await launching;
  await Promise.all([f.service.stop(s.id), f.service.stop(s.id)]);
  release(); await starting;
  assert.equal(f.store.get(s.id).state, 'stopped');
  assert.equal(f.delivered.length, 0); assert.equal(f.ended.length, 1);
  assert.equal(f.summaries.length, 1);
  for (const n of f.nodes.values()) assert.equal(n.sessions.size, 0);
});

test('confirmed extension reaches both node deadlines; owner stop collects unsampled spend', async t => {
  const f = fixture(t); const s = await start(f);
  const limits = { ...s.plan.guardrails, wallClockMs: 1200000, spendUsd: 20 };
  await f.service.extend(s.id, limits, swarmPlanDigest(s.plan));
  for (const n of f.nodes.values()) assert.equal(n.node.get(s.id).plan.guardrails.wallClockMs, 1200000);
  await assert.rejects(f.service.extend(s.id, limits, swarmPlanDigest(s.plan)), /changed/);
  recordSwarmPaidUsage({ cost_usd: 2, billing_source: 'byok', call_type: 'image_generation' });
  f.advance(600001); await f.service.sample(s.id);
  assert.equal(f.store.get(s.id).state, 'running');
  await f.service.stop(s.id);
  // Both isolated nodes subscribe to the synthetic global provider event.
  assert.equal(f.store.get(s.id).runtime.summary.unattributedSpendUsd, 4);
});

for (const limit of ['wall-clock limit', 'total token cap', 'per-member token cap', 'paid-spend cap']) {
  test(`${limit} ends both nodes and persists measured summary`, async t => {
    const f = fixture(t); const input = plan(); input.guardrails.perMemberTokens = limit === 'per-member token cap' ? 50 : null;
    const s = await start(f, input);
    if (limit === 'wall-clock limit') f.advance(600001);
    else if (limit === 'paid-spend cap') recordSwarmPaidUsage({ session_id: s.runtime.members[0].sessionId, cost_usd: 11, billing_source: 'byok', call_type: 'image_generation' });
    else recordSessionResultUsage(s.runtime.members[0].sessionId, { uuid: randomUUID(), usage: { input_tokens: limit === 'per-member token cap' ? 60 : 1001, output_tokens: 0 } });
    await new Promise(resolve => setImmediate(resolve));
    await f.service.sample(s.id);
    const ended = f.store.get(s.id); assert.equal(ended.state, 'stopped');
    assert.equal(ended.runtime.stopReason, limit); assert.equal(f.ended.length, 2);
    assert.equal(ended.runtime.summary.members.length, 2); assert.equal(ended.runtime.summary.notesExchanged, 2);
  });
}

test('plan cannot inject approval; exact-plan digest and one-time desktop proof reject forged and replayed receipts', async t => {
  assert.throws(() => normalizeSwarmPlan({ ...plan(), confirmationReceiptId: 'agent-supplied' }), /approval cannot be supplied/);
  const f = fixture(t); const s = f.service.propose(plan());
  await assert.rejects(f.service.start(s.id, 'forged'), /Plan changed/); assert.equal(f.delivered.length, 0);
  const readOwnership = () => ({ nodeId: A, accountId: 'account' }); const readSecret = () => 'fixture-secret';
  const verify = createWorkspaceDesktopProofVerifier({ readOwnership, readSecret });
  const request = { nodeId: A, method: 'POST', path: `/api/swarms/${s.id}/start`, body: { digest: swarmPlanDigest(s.plan) } };
  assert.equal(verify('agent-supplied', request, 'swarm-owner'), false);
  const proof = createWorkspaceDesktopProof(request, { readOwnership, readSecret, scope: 'swarm-owner' });
  assert.equal(verify(proof, { ...request, body: { digest: 'changed' } }, 'swarm-owner'), false);
  assert.equal(verify(proof, request, 'swarm-owner'), true); assert.equal(verify(proof, request, 'swarm-owner'), false);
});

test('native owner action confirms fetched roster, refuses receipts, and sends only exact digest after approval', async () => {
  const frame = { url: 'http://localhost:3000/' }; const contents = { mainFrame: frame, isDestroyed: () => false };
  const window = { webContents: contents, isDestroyed: () => false, isVisible: () => true, isFocused: () => true };
  const event = { sender: contents, senderFrame: frame }; const id = randomUUID(); let confirmations = 0; let sends = 0;
  const request = createSwarmConfirmation({ getWindow: () => window, getOrigin: () => 'http://localhost:3000',
    read: async () => ({ plan: normalizeSwarmPlan(plan()), digest: 'actual-plan', disclosures: [], spendDisclosure: 'metered' }),
    showMessageBox: async (_window, options) => { confirmations++; assert.match(options.detail, /fixture-model/); assert.match(options.detail, new RegExp(B)); return { response: 1 }; },
    send: async (_path, body) => { sends++; assert.deepEqual(body, { digest: 'actual-plan' }); return { state: 'running' }; },
  });
  await assert.rejects(request(event, { id, action: 'start', receipt: 'forged' }), /identities/);
  assert.equal((await request(event, { id, action: 'start' })).state, 'running'); assert.equal(confirmations, 1); assert.equal(sends, 1);
  await assert.rejects(request({ ...event, sender: {} }, { id, action: 'start' }), /focused/);
});

test('queue grants bind the selected member and project; stop revokes pending dispatch authority', async t => {
  t.mock.method(Date, 'now', () => 1000000);
  const f = fixture(t); const s = await start(f); const db = f.nodes.get(A).db; const member = s.runtime.members[0];
  assert.equal(issueSwarmQueueCapability(db, member.sessionId, 'another-project'), null);
  assert.equal(issueSwarmQueueCapability(f.nodes.get(B).db, s.runtime.members[1].sessionId, 'fixture'), null);
  const capability = issueSwarmQueueCapability(db, member.sessionId, 'fixture'); assert.ok(capability);
  assert.equal(swarmQueueCapabilityContext({}, db, 'fixture'), null);
  const context = swarmQueueCapabilityContext(capability, db, 'fixture');
  const receipt = { surface: 'swarm', approval_context: JSON.stringify(context) };
  assert.equal(hasSwarmQueueReceipt(db, receipt, { project: 'fixture' }), true);
  await f.service.stop(s.id);
  assert.equal(hasSwarmQueueReceipt(db, receipt, { project: 'fixture' }), false);
  assert.equal(swarmQueueCapabilityContext(capability, db, 'fixture'), null);
});
