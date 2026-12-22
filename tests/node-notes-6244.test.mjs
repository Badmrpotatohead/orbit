import assert from 'node:assert/strict';
import test from 'node:test';

import Database from 'better-sqlite3';
import { buildNeedsYouInventory } from '../src/needs-you.js';

import {
  NODE_NOTE_ALTERNATION_CAP,
  NODE_NOTE_NO_PROGRESS_LIMIT,
  NODE_NOTE_RATE_LIMIT_PER_MINUTE,
  NODE_NOTE_READ_RETENTION_MS,
  NODE_NOTE_THREAD_BUDGET,
  NodeNoteStore,
  normalizeNodeNoteInput,
} from '../src/node-notes.js';

const LOCAL = '11111111-1111-4111-8111-111111111111';
const NODE_A = '22222222-2222-4222-8222-222222222222';
const NODE_B = '33333333-3333-4333-8333-333333333333';
const NODE_C = '44444444-4444-4444-8444-444444444444';
const ACCOUNT = 'account-one';

function store(options = {}) {
  const db = new Database(':memory:');
  return { db, store: new NodeNoteStore(db, options) };
}

test('broadcast recipients are materialized once and later nodes are not added', () => {
  const { db, store: notes } = store();
  const created = notes.createOutgoing({ note_type: 'note', body: 'snapshot' }, {
    fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [NODE_A, NODE_B],
  });
  assert.deepEqual(created.targetNodeIds, [NODE_A, NODE_B]);
  assert.deepEqual(
    db.prepare('SELECT target_node_id FROM node_note_deliveries ORDER BY target_node_id').all().map((row) => row.target_node_id),
    [NODE_A, NODE_B],
  );

  const claimed = notes.claimDeliveries({ fromNodeId: LOCAL, connectedNodeIds: [NODE_A, NODE_C] });
  assert.deepEqual(claimed.map((delivery) => delivery.targetNodeId), [NODE_A]);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM node_note_deliveries WHERE target_node_id = ?').get(NODE_C).count, 0);
  db.close();
});

test('two sender processes cannot claim the same delivery lease', () => {
  const db = new Database(':memory:');
  const first = new NodeNoteStore(db, { ownerId: 'sender-one' });
  const second = new NodeNoteStore(db, { ownerId: 'sender-two' });
  first.createOutgoing({ note_type: 'note', body: 'once' }, {
    fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [NODE_A],
  });
  assert.equal(first.claimDeliveries({ fromNodeId: LOCAL, connectedNodeIds: [NODE_A] }).length, 1);
  assert.equal(second.claimDeliveries({ fromNodeId: LOCAL, connectedNodeIds: [NODE_A] }).length, 0);
  db.close();
});

test('receiving the same note is idempotent and conflicting content is rejected', () => {
  const { db, store: notes } = store();
  const note = normalizeNodeNoteInput({ note_type: 'question', body: 'What changed?' });
  assert.equal(notes.receiveIncoming(note, { fromNodeId: NODE_A, accountId: ACCOUNT, localNodeId: LOCAL }).inserted, true);
  assert.equal(notes.receiveIncoming(note, { fromNodeId: NODE_A, accountId: ACCOUNT, localNodeId: LOCAL }).inserted, false);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM node_notes').get().count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM node_note_deliveries').get().count, 1);
  assert.throws(() => notes.receiveIncoming({ ...note, body: 'Different' }, {
    fromNodeId: NODE_A, accountId: ACCOUNT, localNodeId: LOCAL,
  }), { code: 'NOTE_ID_CONFLICT' });
  db.close();
});

test('finding is a schema-level type that requires structured evidence', () => {
  assert.throws(() => normalizeNodeNoteInput({ note_type: 'finding', body: 'Certain conclusion' }), { code: 'EVIDENCE_REQUIRED' });
  const finding = normalizeNodeNoteInput({
    note_type: 'finding', body: 'Observed result', evidence: [{
      kind: 'query', source_node_id: NODE_A, source_tool: 'sqlite',
      source_ref: { table: 'prompts' }, value: 'count=1', observed_at: '2026-08-11T13:06:54Z',
    }],
  });
  assert.equal(finding.evidence.length, 1);
});

test('per-recipient delivery states remain independent', () => {
  const { db, store: notes } = store();
  const created = notes.createOutgoing({ note_type: 'note', body: 'status' }, {
    fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [NODE_A, NODE_B],
  });
  notes.applyDeliveryAck(created.noteId, NODE_A, 'read');
  notes.applyDeliveryAck(created.noteId, NODE_B, 'failed', 'offline');
  const rows = db.prepare('SELECT target_node_id, state FROM node_note_deliveries ORDER BY target_node_id').all();
  assert.deepEqual(rows, [
    { target_node_id: NODE_A, state: 'read' },
    { target_node_id: NODE_B, state: 'failed' },
  ]);
  assert.equal(db.prepare('SELECT expires_at FROM node_notes WHERE note_id = ?').get(created.noteId).expires_at, null);
  db.close();
});

test('unread notes never expire; fully read notes retain for 30 days', () => {
  let now = Date.parse('2026-08-11T12:00:00Z');
  const { db, store: notes } = store({ now: () => now });
  const incoming = normalizeNodeNoteInput({ note_type: 'handoff', body: 'Read me', created_at: new Date(now).toISOString() });
  notes.receiveIncoming(incoming, { fromNodeId: NODE_A, accountId: ACCOUNT, localNodeId: LOCAL });
  now += 60 * 24 * 60 * 60 * 1000;
  assert.equal(notes.cleanupExpired(), 0, 'unread note expired');
  notes.markRead(incoming.noteId, LOCAL);
  const expiresAt = db.prepare('SELECT expires_at FROM node_notes WHERE note_id = ?').get(incoming.noteId).expires_at;
  assert.equal(Date.parse(expiresAt), now + NODE_NOTE_READ_RETENTION_MS);
  now += NODE_NOTE_READ_RETENTION_MS + 1;
  assert.equal(notes.cleanupExpired(), 1);
  db.close();
});

test('unattended thread budget pauses loudly and human engagement refills it', () => {
  let now = Date.parse('2026-08-11T12:00:00Z');
  const { db, store: notes } = store({ now: () => now });
  const first = notes.createOutgoing({ note_type: 'note', body: 'start' }, {
    fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [NODE_A],
  });
  let finalState = first.threadState;
  for (let index = 1; index < NODE_NOTE_THREAD_BUDGET; index++) {
    now += 61_000;
    if (index % 2 === 1) {
      const incoming = normalizeNodeNoteInput({
        note_type: 'note', body: `remote ${index}`, thread_id: first.threadId,
      });
      finalState = notes.receiveIncoming(incoming, {
        fromNodeId: NODE_A, accountId: ACCOUNT, localNodeId: LOCAL,
      }).threadState;
    } else {
      finalState = notes.createOutgoing({
        note_type: 'note', body: `local ${index}`, thread_id: first.threadId,
      }, { fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [NODE_A] }).threadState;
    }
  }
  assert.equal(finalState.paused, true);
  assert.equal(finalState.pauseReason, 'budget_exhausted');
  assert.equal(finalState.exchangesRemaining, 0);
  assert.throws(() => notes.createOutgoing({
    note_type: 'note', body: 'one too many', thread_id: first.threadId,
  }, { fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [NODE_A] }), {
    code: 'THREAD_BUDGET_EXHAUSTED', error: 'thread_budget_exhausted',
  });
  const resumed = notes.recordHumanEngagement(first.threadId, { reason: 'open' });
  assert.equal(resumed.paused, false);
  assert.equal(resumed.exchangesRemaining, NODE_NOTE_THREAD_BUDGET);
  assert.equal(notes.pausedThreadWarnings().length, 0);
  db.close();
});

test('a monologue waits for a reply without pausing the thread; the rate cap still stops runaway senders', () => {
  let now = Date.parse('2026-08-11T12:00:00Z');
  const { db, store: notes } = store({ now: () => now });
  const first = notes.createOutgoing({ note_type: 'note', body: 'monologue 0' }, {
    fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [NODE_A],
  });
  let state = first.threadState;
  for (let index = 1; index < NODE_NOTE_ALTERNATION_CAP; index++) {
    state = notes.createOutgoing({
      note_type: 'note', body: `monologue ${index}`, thread_id: first.threadId,
    }, { fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [NODE_A] }).threadState;
  }
  assert.equal(state.paused, false);
  assert.equal(state.awaitingReply, true);
  assert.throws(() => notes.createOutgoing({
    note_type: 'note', body: 'blocked monologue', thread_id: first.threadId,
  }, { fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [NODE_A] }), { code: 'AWAITING_REPLY' });
  assert.equal(notes.threadState(first.threadId).paused, false);
  assert.equal(notes.threadState(first.threadId).sessionExchangesUsed, NODE_NOTE_ALTERNATION_CAP);
  assert.equal(notes.pausedThreadWarnings().length, 0, 'no human is asked to step in');

  // The other side replies: the first sender may send again.
  notes.receiveIncoming(normalizeNodeNoteInput({ thread_id: first.threadId, note_type: 'note', body: 'reply' }), {
    fromNodeId: NODE_A, accountId: ACCOUNT, localNodeId: LOCAL,
  });
  const after = notes.createOutgoing({ note_type: 'note', body: 'after reply', thread_id: first.threadId }, {
    fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [NODE_A],
  });
  assert.equal(after.threadState.awaitingReply, false);
  assert.equal(after.threadState.paused, false);

  now += 61_000;
  let rateState;
  for (let index = 0; index < NODE_NOTE_RATE_LIMIT_PER_MINUTE; index++) {
    rateState = notes.createOutgoing({ note_type: 'note', body: `rate ${index}` }, {
      fromNodeId: NODE_B, accountId: ACCOUNT, targetNodeIds: [LOCAL],
    }).threadState;
  }
  assert.equal(rateState.pauseReason, 'rate_limit');
  assert.throws(() => notes.createOutgoing({ note_type: 'note', body: 'rate overflow' }, {
    fromNodeId: NODE_B, accountId: ACCOUNT, targetNodeIds: [LOCAL],
  }), { code: 'THREAD_BUDGET_EXHAUSTED' });
  db.close();
});

test('repeated evidence subsets trigger a soft no-progress pause and Needs You warning', () => {
  let now = Date.parse('2026-08-11T12:00:00Z');
  const { db, store: notes } = store({ now: () => now });
  const evidence = [{
    kind: 'query', source_node_id: NODE_A, source_tool: 'sqlite',
    source_ref: { queue_row_id: 42, table: 'prompts' }, value: 'count=1', observed_at: new Date(now).toISOString(),
  }];
  const first = notes.createOutgoing({ note_type: 'finding', body: 'new evidence', evidence }, {
    fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [NODE_A],
  });
  let state = first.threadState;
  for (let index = 0; index < NODE_NOTE_NO_PROGRESS_LIMIT; index++) {
    now += 61_000;
    const input = {
      note_type: 'finding', body: `duplicate ${index}`,
      evidence: evidence.map(item => ({ ...item, observed_at: new Date(now).toISOString() })),
      thread_id: first.threadId,
    };
    if (index % 2 === 0) {
      state = notes.receiveIncoming(normalizeNodeNoteInput(input), {
        fromNodeId: NODE_A, accountId: ACCOUNT, localNodeId: LOCAL,
      }).threadState;
    } else {
      state = notes.createOutgoing(input, {
        fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [NODE_A],
      }).threadState;
    }
  }
  assert.equal(state.pauseReason, 'no_progress');
  assert.equal(state.noProgressStreak, NODE_NOTE_NO_PROGRESS_LIMIT);
  assert.deepEqual(notes.threadIdsForPrompt(42), [first.threadId]);
  const [warning] = notes.pausedThreadWarnings();
  assert.equal(warning.policyKey, 'node-thread-paused');
  assert.equal(warning.threadState.error, 'thread_budget_exhausted');
  const inventory = buildNeedsYouInventory({ operatorWarnings: [warning] });
  assert.equal(inventory.needsYou[0].kind, 'node_thread_paused');
  db.close();
});

test('a thread an older version paused for a monologue reopens on start-up, keeping its counters', () => {
  const db = new Database(':memory:');
  const first = new NodeNoteStore(db);
  const created = first.createOutgoing({ note_type: 'note', body: 'one' }, {
    fromNodeId: LOCAL, accountId: ACCOUNT, targetNodeIds: [NODE_A],
  });
  db.prepare(`UPDATE node_note_threads SET status = 'paused', pause_reason = 'alternation_cap',
    paused_at = updated_at, consecutive_sender_notes = ? WHERE thread_id = ?`).run(NODE_NOTE_ALTERNATION_CAP, created.threadId);
  db.prepare(`INSERT INTO node_note_threads (thread_id, status, pause_reason, paused_at, updated_at)
    VALUES ('55555555-5555-4555-8555-555555555555', 'paused', 'budget_exhausted', '2026-08-11T12:00:00Z', '2026-08-11T12:00:00Z')`).run();

  const reopened = new NodeNoteStore(db);
  const state = reopened.threadState(created.threadId);
  assert.equal(state.paused, false);
  assert.equal(state.pauseReason, null);
  assert.equal(state.awaitingReply, true, 'the same sender still waits for a reply');
  assert.equal(state.sessionExchangesUsed, 1);
  assert.equal(reopened.threadState('55555555-5555-4555-8555-555555555555').paused, true, 'other pauses are untouched');
  db.close();
});
