import assert from 'node:assert/strict';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  NODE_NOTE_THREAD_BUDGET,
  NodeNoteStore,
  inferAgentKind,
  parseNoteAddress,
} from '../src/node-notes.js';

const LOCAL = '11111111-1111-4111-8111-111111111111';
const REMOTE = '22222222-2222-4222-8222-222222222222';
const ACCOUNT = 'account-one';

function machine(nodeId) {
  const db = new Database(':memory:');
  return { db, nodeId, store: new NodeNoteStore(db) };
}

function agentRows(db) {
  return db.prepare('SELECT agent_id, state FROM node_note_agent_deliveries ORDER BY agent_id').all();
}

test('two agents on the same machine message each other without the relay', () => {
  const { db, store } = machine(LOCAL);
  const claude = store.registerAgent({ nodeId: LOCAL, agentKind: 'claude', label: 'docs' });
  const codex = store.registerAgent({ nodeId: LOCAL, clientName: 'codex-mcp-client' });
  assert.equal(codex.agentKind, 'codex');

  const sent = store.createOutgoing({ note_type: 'question', body: 'Are you touching relay-client.js?' }, {
    fromNodeId: LOCAL, fromAgentId: claude.agentId, accountId: ACCOUNT,
    targetAddresses: [`${LOCAL}/${codex.agentId}`],
  });
  assert.deepEqual(sent.targetNodeIds, [], 'no remote machine is involved');
  assert.deepEqual(sent.localAgentIds, [codex.agentId]);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM node_note_deliveries').get().c, 0, 'no relay delivery row');
  assert.deepEqual(store.claimDeliveries({ fromNodeId: LOCAL, connectedNodeIds: [REMOTE] }), []);

  // Unread is per agent: the sender and the machine view see nothing new.
  assert.equal(store.unreadSummary(LOCAL, { agentId: codex.agentId }).unreadNotes, 1);
  assert.equal(store.unreadSummary(LOCAL, { agentId: claude.agentId }).unreadNotes, 0);
  assert.equal(store.unreadSummary(LOCAL).unreadNotes, 0);
  const forCodex = store.list({ localNodeId: LOCAL, agentId: codex.agentId, unreadOnly: true });
  assert.equal(forCodex.length, 1);
  assert.equal(forCodex[0].fromAgentId, claude.agentId);
  assert.equal(forCodex[0].fromAddress, `${LOCAL}/${claude.agentId}`);
  assert.equal(forCodex[0].addressedTo, 'agent');
  assert.equal(store.list({ localNodeId: LOCAL, agentId: claude.agentId, unreadOnly: true }).length, 0);

  // Another agent cannot consume it.
  assert.throws(() => store.markRead(sent.noteId, LOCAL, { agentId: claude.agentId }), { code: 'NOTE_NOT_RECIPIENT' });
  assert.throws(() => store.markRead(sent.noteId, LOCAL), { code: 'NOTE_NOT_RECIPIENT' });
  const ack = store.markRead(sent.noteId, LOCAL, { agentId: codex.agentId });
  assert.equal(ack.sendAck, false, 'local delivery sends no relay receipt');
  assert.equal(store.unreadSummary(LOCAL, { agentId: codex.agentId }).unreadNotes, 0);
  assert.ok(db.prepare('SELECT expires_at FROM node_notes WHERE note_id = ?').get(sent.noteId).expires_at, 'fully read note enters retention');

  // The reply goes back to the asking agent alone via the thread participant set.
  const participants = store.participantAddressesForThread(sent.threadId);
  assert.deepEqual(participants.sort(), [`${LOCAL}/${claude.agentId}`, `${LOCAL}/${codex.agentId}`].sort());
  const reply = store.createOutgoing({ note_type: 'note', body: 'No.', thread_id: sent.threadId }, {
    fromNodeId: LOCAL, fromAgentId: codex.agentId, accountId: ACCOUNT,
    targetAddresses: participants.filter((address) => address !== `${LOCAL}/${codex.agentId}`),
  });
  assert.deepEqual(reply.localAgentIds, [claude.agentId]);
  assert.equal(store.unreadSummary(LOCAL, { agentId: claude.agentId }).unreadNotes, 1);
  assert.equal(store.unreadSummary(LOCAL, { agentId: codex.agentId }).unreadNotes, 0);
  db.close();
});

test('kind addresses reach every live agent of that kind on the machine', () => {
  const { db, store } = machine(LOCAL);
  const sender = store.registerAgent({ nodeId: LOCAL, agentKind: 'claude' });
  const codexOne = store.registerAgent({ nodeId: LOCAL, agentKind: 'codex' });
  const codexTwo = store.registerAgent({ nodeId: LOCAL, agentKind: 'codex' });
  const gemini = store.registerAgent({ nodeId: LOCAL, agentKind: 'gemini' });
  const sent = store.createOutgoing({ note_type: 'note', body: 'Codex agents: pause pushes.' }, {
    fromNodeId: LOCAL, fromAgentId: sender.agentId, accountId: ACCOUNT, targetAddresses: [`${LOCAL}/kind:codex`],
  });
  assert.deepEqual(sent.localAgentIds.sort(), [codexOne.agentId, codexTwo.agentId].sort());
  assert.equal(store.unreadSummary(LOCAL, { agentId: gemini.agentId }).unreadNotes, 0);
  store.markRead(sent.noteId, LOCAL, { agentId: codexOne.agentId });
  assert.equal(store.unreadSummary(LOCAL, { agentId: codexTwo.agentId }).unreadNotes, 1, 'one agent reading does not consume it for the other');
  assert.throws(() => store.createOutgoing({ note_type: 'note', body: 'anyone?' }, {
    fromNodeId: LOCAL, fromAgentId: sender.agentId, accountId: ACCOUNT, targetAddresses: [`${LOCAL}/kind:grok`],
  }), { code: 'AGENT_NOT_FOUND' });
  assert.equal(agentRows(db).length, 2);
  db.close();
});

test('same-machine self-send rules: bare machine is refused, unknown agent is refused', () => {
  const { db, store } = machine(LOCAL);
  const agent = store.registerAgent({ nodeId: LOCAL, agentKind: 'claude' });
  assert.throws(() => store.createOutgoing({ note_type: 'note', body: 'me' }, {
    fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [LOCAL],
  }), { code: 'SELF_SEND_FORBIDDEN' });
  assert.throws(() => store.createOutgoing({ note_type: 'note', body: 'me' }, {
    fromNodeId: LOCAL, fromAgentId: agent.agentId, accountId: ACCOUNT, targetAddresses: [`${LOCAL}/${agent.agentId}`],
  }), { code: 'NO_RECIPIENTS' });
  assert.throws(() => store.createOutgoing({ note_type: 'note', body: 'ghost' }, {
    fromNodeId: LOCAL, fromAgentId: agent.agentId, accountId: ACCOUNT,
    targetAddresses: [`${LOCAL}/99999999-9999-4999-8999-999999999999`],
  }), { code: 'AGENT_NOT_FOUND' });
  assert.throws(() => store.createOutgoing({ note_type: 'note', body: 'x' }, {
    fromNodeId: LOCAL, fromAgentId: '99999999-9999-4999-8999-999999999999', accountId: ACCOUNT, targetNodeIds: [REMOTE],
  }), { code: 'AGENT_NOT_REGISTERED' });
  db.close();
});

test('two local agents alternating keep the thread budget, not the monologue cap', () => {
  // A clock that moves a minute per note keeps the per-minute rate cap out of
  // the way, so the unattended thread budget is what pauses the exchange.
  let clock = Date.parse('2026-11-24T12:00:00Z');
  const db = new Database(':memory:');
  const store = new NodeNoteStore(db, { now: () => clock });
  const a = store.registerAgent({ nodeId: LOCAL, agentKind: 'claude' });
  const b = store.registerAgent({ nodeId: LOCAL, agentKind: 'codex' });
  let threadId = null;
  let last = null;
  let pausedError = null;
  for (let i = 0; i < NODE_NOTE_THREAD_BUDGET + 1; i += 1) {
    clock += 61_000;
    const [from, to] = i % 2 === 0 ? [a, b] : [b, a];
    try {
      last = store.createOutgoing({ note_type: 'note', body: `turn ${i}`, ...(threadId ? { thread_id: threadId } : {}) }, {
        fromNodeId: LOCAL, fromAgentId: from.agentId, accountId: ACCOUNT, targetAddresses: [`${LOCAL}/${to.agentId}`],
      });
      threadId = last.threadId;
    } catch (error) {
      pausedError = error;
      break;
    }
  }
  // Alternation between two agents on one machine is not a monologue: the
  // pause comes from the unattended budget, exactly as between machines.
  assert.equal(last.threadState.pauseReason, 'budget_exhausted');
  assert.equal(last.threadState.sessionExchangesUsed, NODE_NOTE_THREAD_BUDGET);
  assert.equal(pausedError?.code, 'THREAD_BUDGET_EXHAUSTED');
  db.close();
});

test('cross-machine agent addressing delivers to one remote agent and sends one receipt', () => {
  const local = machine(LOCAL);
  const remote = machine(REMOTE);
  const sender = local.store.registerAgent({ nodeId: LOCAL, agentKind: 'claude' });
  const target = remote.store.registerAgent({ nodeId: REMOTE, agentKind: 'gemini' });
  const bystander = remote.store.registerAgent({ nodeId: REMOTE, agentKind: 'grok' });

  const sent = local.store.createOutgoing({ note_type: 'handoff', body: 'Your turn on the relay fix.' }, {
    fromNodeId: LOCAL, fromAgentId: sender.agentId, accountId: ACCOUNT, targetAddresses: [`${REMOTE}/${target.agentId}`],
  });
  assert.deepEqual(sent.targetNodeIds, [REMOTE]);
  const [delivery] = local.store.claimDeliveries({ fromNodeId: LOCAL, connectedNodeIds: [REMOTE] });
  assert.equal(delivery.targetNodeId, REMOTE);
  assert.equal(delivery.note.fromAgentId, sender.agentId);
  assert.deepEqual(delivery.note.targetAgents, [`${REMOTE}/${target.agentId}`]);
  assert.equal(Object.hasOwn(delivery.note, 'fromNodeId'), false, 'node identity still comes from the transport');

  // Wire round trip, as the relay forwards it.
  const wire = JSON.parse(JSON.stringify(delivery.note));
  const received = remote.store.receiveIncoming(wire, { fromNodeId: LOCAL, accountId: ACCOUNT, localNodeId: REMOTE });
  assert.equal(received.inserted, true);
  assert.equal(remote.store.unreadSummary(REMOTE, { agentId: target.agentId }).unreadNotes, 1);
  assert.equal(remote.store.unreadSummary(REMOTE, { agentId: bystander.agentId }).unreadNotes, 0);
  assert.equal(remote.store.unreadSummary(REMOTE).unreadNotes, 0, 'machine view does not consume an agent note');
  const [listed] = remote.store.list({ localNodeId: REMOTE, agentId: target.agentId });
  assert.equal(listed.fromAddress, `${LOCAL}/${sender.agentId}`);
  assert.equal(listed.fromAgentKind, 'claude');

  // Idempotent redelivery creates no duplicate inbox row.
  assert.equal(remote.store.receiveIncoming(wire, { fromNodeId: LOCAL, accountId: ACCOUNT, localNodeId: REMOTE }).inserted, false);
  assert.equal(agentRows(remote.db).length, 1);

  assert.throws(() => remote.store.markRead(sent.noteId, REMOTE, { agentId: bystander.agentId }), { code: 'NOTE_NOT_RECIPIENT' });
  const ack = remote.store.markRead(sent.noteId, REMOTE, { agentId: target.agentId });
  assert.equal(ack.sendAck, true);
  assert.equal(ack.fromNodeId, LOCAL);
  assert.equal(local.store.applyDeliveryAck(sent.noteId, REMOTE, 'read'), true);
  assert.equal(local.db.prepare('SELECT state FROM node_note_deliveries WHERE note_id = ?').get(sent.noteId).state, 'read');

  // The reply from the remote agent to the original agent crosses back.
  const participants = remote.store.participantAddressesForThread(sent.threadId);
  assert.ok(participants.includes(`${LOCAL}/${sender.agentId}`));
  local.db.close();
  remote.db.close();
});

test('an agent address the remote machine does not know falls back to a machine note', () => {
  const local = machine(LOCAL);
  const remote = machine(REMOTE);
  const sent = local.store.createOutgoing({ note_type: 'note', body: 'hello' }, {
    fromNodeId: LOCAL, accountId: ACCOUNT, targetAddresses: [`${REMOTE}/kind:codex`],
  });
  const [delivery] = local.store.claimDeliveries({ fromNodeId: LOCAL, connectedNodeIds: [REMOTE] });
  remote.store.receiveIncoming(delivery.note, { fromNodeId: LOCAL, accountId: ACCOUNT, localNodeId: REMOTE });
  assert.equal(remote.store.unreadSummary(REMOTE).unreadNotes, 1, 'never silently dropped');
  assert.equal(remote.store.markRead(sent.noteId, REMOTE).sendAck, true);
  local.db.close();
  remote.db.close();
});

test('machine-to-machine notes keep their original behavior', () => {
  const local = machine(LOCAL);
  const remote = machine(REMOTE);
  const remoteAgent = remote.store.registerAgent({ nodeId: REMOTE, agentKind: 'claude' });
  const sent = local.store.createOutgoing({ note_type: 'note', body: 'machine note' }, {
    fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [REMOTE],
  });
  assert.deepEqual(sent.targetAgents, []);
  const [delivery] = local.store.claimDeliveries({ fromNodeId: LOCAL, connectedNodeIds: [REMOTE] });
  assert.equal(Object.hasOwn(delivery.note, 'targetAgents'), false);
  assert.equal(Object.hasOwn(delivery.note, 'fromAgentId'), false);
  remote.store.receiveIncoming(delivery.note, { fromNodeId: LOCAL, accountId: ACCOUNT, localNodeId: REMOTE });
  assert.equal(remote.store.unreadSummary(REMOTE).unreadNotes, 1);
  // Any agent on the machine sees a machine note as unread, as it did before.
  assert.equal(remote.store.unreadSummary(REMOTE, { agentId: remoteAgent.agentId }).unreadNotes, 1);
  const [listed] = remote.store.list({ localNodeId: REMOTE, unreadOnly: true });
  assert.equal(listed.addressedTo, 'node');
  assert.equal(listed.fromAddress, LOCAL);
  const ack = remote.store.markRead(sent.noteId, REMOTE);
  assert.equal(ack.sendAck, true);
  assert.equal(remote.store.unreadSummary(REMOTE).unreadNotes, 0);
  local.db.close();
  remote.db.close();
});

test('agent identity is stable across reconnects and bound to its machine', () => {
  const { db, store } = machine(LOCAL);
  const first = store.registerAgent({ nodeId: LOCAL, agentKind: 'codex', label: 'release' });
  const again = store.registerAgent({ nodeId: LOCAL, agentId: first.agentId });
  assert.equal(again.agentId, first.agentId);
  assert.equal(again.resumed, true);
  assert.equal(again.label, 'release');
  assert.throws(() => store.registerAgent({ nodeId: REMOTE, agentId: first.agentId }), { code: 'AGENT_NODE_MISMATCH' });
  assert.deepEqual(store.listAgents({ nodeId: LOCAL }).map((agent) => agent.agentId), [first.agentId]);
  assert.equal(inferAgentKind('claude-code'), 'claude');
  assert.equal(inferAgentKind('Gemini CLI'), 'gemini');
  assert.equal(inferAgentKind('grok-cli'), 'grok');
  assert.deepEqual(parseNoteAddress(`${REMOTE}/kind:Codex`), { nodeId: REMOTE, agentId: null, agentKind: 'codex' });
  db.close();
});

test('schema upgrade is additive on an existing node-notes database', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE node_notes (
    note_id TEXT PRIMARY KEY, thread_id TEXT, from_node_id TEXT NOT NULL, account_id TEXT NOT NULL,
    note_type TEXT NOT NULL, body TEXT NOT NULL, evidence_json TEXT NOT NULL DEFAULT '[]',
    participant_node_ids_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, expires_at TEXT)`);
  db.prepare(`INSERT INTO node_notes (note_id, thread_id, from_node_id, account_id, note_type, body, created_at)
    VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ?, ?, 'note', 'old', ?)`)
    .run(REMOTE, ACCOUNT, new Date().toISOString());
  const store = new NodeNoteStore(db);
  const [old] = store.list({ localNodeId: LOCAL });
  assert.equal(old.body, 'old');
  assert.equal(old.fromAgentId, null);
  assert.deepEqual(store.participantAddressesForThread(old.threadId), []);
  new NodeNoteStore(db); // second open is a no-op
  db.close();
});
