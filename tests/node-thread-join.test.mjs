import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

const root = fileURLToPath(new URL('..', import.meta.url));
const scratch = resolve(root, '.orbit/tmp', `node-thread-join-${randomUUID()}`);
mkdirSync(scratch, { recursive: true });
process.env.ORBIT_CONFIG_DIR = scratch;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
const LOCAL = '11111111-1111-4111-8111-111111111111';
writeFileSync(join(scratch, 'node_id'), LOCAL);
writeFileSync(join(scratch, 'config.json'), JSON.stringify({ settings: { nodeName: 'PC' }, projects: {} }));

const queue = await import('../src/queue.js');
await queue.initQueue();
const notes = await import('../src/node-notes.js');
const relay = await import('../src/relay-client.js');
relay.__setRelayNodeNameForTests('PC', LOCAL);

process.on('exit', () => {
  try { rmSync(scratch, { recursive: true, force: true }); }
  catch (error) { if (error.code !== 'EBUSY' && error.code !== 'EPERM') throw error; }
});

function agents() {
  const a = relay.identifyNoteAgent({ agent_kind: 'claude', label: 'Claude fixing the engine' }).agent;
  const b = relay.identifyNoteAgent({ agent_kind: 'codex', label: 'Codex on the post' }).agent;
  const c = relay.identifyNoteAgent({ agent_kind: 'claude', label: 'New chat' }).agent;
  return { a, b, c };
}

function clearNotes() {
  const { db } = notes.getNodeNoteStore();
  db.exec('DELETE FROM node_note_agent_deliveries; DELETE FROM node_note_deliveries; DELETE FROM node_notes; DELETE FROM node_note_threads;');
}

test('thread codes are 4 digits, the same everywhere, and parse from what people say', () => {
  const id = '9f3c2a10-1234-4abc-8def-0123456789ab';
  const code = notes.nodeThreadCode(id);
  assert.match(code, /^\d{4}$/);
  assert.equal(notes.nodeThreadCode(id), code);
  assert.deepEqual(notes.parseNodeThreadRef('2786'), { code: '2786' });
  assert.deepEqual(notes.parseNodeThreadRef('join bridge 2786'), { code: '2786' });
  assert.deepEqual(notes.parseNodeThreadRef('#2786'), { code: '2786' });
  assert.deepEqual(notes.parseNodeThreadRef(id.toUpperCase()), { threadId: id });
  assert.equal(notes.parseNodeThreadRef('the bridge'), null);
  assert.equal(notes.parseNodeThreadRef(''), null);
});

test('threadState carries the code and threadHistory returns every note oldest first', () => {
  const db = new Database(':memory:');
  const clock = { now: Date.parse('2026-11-26T10:00:00Z') };
  const store = new notes.NodeNoteStore(db, { now: () => clock.now });
  const a = store.registerAgent({ nodeId: LOCAL, agentKind: 'claude' });
  const b = store.registerAgent({ nodeId: LOCAL, agentKind: 'codex' });
  const first = store.createOutgoing({ note_type: 'note', body: 'one', created_at: '2026-11-26T10:00:00Z' }, {
    fromNodeId: LOCAL, fromAgentId: a.agentId, accountId: 'acct', targetAddresses: [`${LOCAL}/${b.agentId}`],
  });
  store.createOutgoing({ note_type: 'note', body: 'two', thread_id: first.threadId, created_at: '2026-11-26T10:01:00Z' }, {
    fromNodeId: LOCAL, fromAgentId: b.agentId, accountId: 'acct', targetAddresses: [`${LOCAL}/${a.agentId}`],
  });
  assert.equal(store.threadState(first.threadId).threadCode, notes.nodeThreadCode(first.threadId));
  assert.deepEqual(store.threadHistory(first.threadId).map((note) => note.body), ['one', 'two']);
  const [recent] = store.recentThreads();
  assert.equal(recent.threadId, first.threadId);
  assert.equal(recent.noteCount, 2);
  db.close();
});

test('a new chat joins by code, gets the history, and is in the thread from then on', async () => {
  clearNotes();
  const { a, b, c } = agents();
  const sent = relay.sendNodeNote({ as_agent: a.agentId, to: `${LOCAL}/${b.agentId}`, note_type: 'note', body: 'Engine is down, hold the publish.' });
  const threadId = sent.note.threadId;
  relay.sendNodeNote({ as_agent: b.agentId, thread_id: threadId, note_type: 'note', body: 'Holding the Threads post.' });
  const code = notes.nodeThreadCode(threadId);

  const joined = await relay.joinNodeThread({ thread: `bridge ${code}`, as_agent: c.agentId });
  assert.equal(joined.joined, true);
  assert.equal(joined.alreadyMember, false);
  assert.equal(joined.bridge, `Bridge ${code}`);
  assert.deepEqual(joined.history.map((note) => note.body), ['Engine is down, hold the publish.', 'Holding the Threads post.']);
  assert.ok(joined.joinNote?.noteId);
  assert.match(joined.next, /orbit_note_send/);

  // Both existing agents were told, and the newcomer's own note is not unread for it.
  for (const agent of [a, b]) {
    const unread = relay.listNodeNotes({ as_agent: agent.agentId, unread: true }).notes;
    assert.ok(unread.some((note) => /joined Bridge/.test(note.body)), `${agent.agentKind} was told`);
  }
  // A plain reply from an existing member now reaches the newcomer.
  relay.sendNodeNote({ as_agent: a.agentId, thread_id: threadId, note_type: 'note', body: 'Engine back.' });
  const inbox = relay.listNodeNotes({ as_agent: c.agentId, unread: true }).notes;
  assert.deepEqual(inbox.map((note) => note.body), ['Engine back.']);

  // Joining again is a catch-up only.
  const again = await relay.joinNodeThread({ thread: code, as_agent: c.agentId });
  assert.equal(again.alreadyMember, true);
  assert.equal(again.joinNote, undefined);
  assert.equal(again.history.length, 4);
});

test('with nothing named it joins the one recent thread, and asks when there are several', async () => {
  clearNotes();
  const { a, b, c } = agents();
  const first = relay.sendNodeNote({ as_agent: a.agentId, to: `${LOCAL}/${b.agentId}`, note_type: 'note', body: 'first thread' });
  const only = await relay.joinNodeThread({ as_agent: c.agentId });
  assert.equal(only.threadId, first.note.threadId);

  relay.sendNodeNote({ as_agent: b.agentId, to: `${LOCAL}/${a.agentId}`, note_type: 'question', body: 'second thread' });
  const d = relay.identifyNoteAgent({ agent_kind: 'gemini' }).agent;
  await assert.rejects(relay.joinNodeThread({ as_agent: d.agentId }), (error) => {
    assert.equal(error.code, 'THREAD_CHOICE_REQUIRED');
    assert.equal(error.candidates.length, 2);
    for (const candidate of error.candidates) assert.match(candidate.bridge, /^Bridge \d{4}$/);
    return true;
  });
});

test('unknown codes, bad references and unidentified callers are refused', async () => {
  clearNotes();
  const { a, b, c } = agents();
  const sent = relay.sendNodeNote({ as_agent: a.agentId, to: `${LOCAL}/${b.agentId}`, note_type: 'note', body: 'hi' });
  const code = notes.nodeThreadCode(sent.note.threadId);
  const other = String((Number(code) - 1000 + 1) % 9000 + 1000);
  await assert.rejects(relay.joinNodeThread({ thread: other, as_agent: c.agentId }), { code: 'THREAD_NOT_FOUND' });
  await assert.rejects(relay.joinNodeThread({ thread: 'the bridge please', as_agent: c.agentId }), { code: 'THREAD_REF_INVALID' });
  await assert.rejects(relay.joinNodeThread({ thread: code }), { code: 'AGENT_NOT_REGISTERED' });
});

test('another machine is answered with matches only, and nothing is joined', () => {
  clearNotes();
  const { a, b } = agents();
  const sent = relay.sendNodeNote({ as_agent: a.agentId, to: `${LOCAL}/${b.agentId}`, note_type: 'note', body: 'hello' });
  const before = relay.listNodeNotes({}).notes.length;
  const { threads } = relay.lookupNodeThreadsForJoin({ thread: notes.nodeThreadCode(sent.note.threadId) });
  assert.equal(threads.length, 1);
  assert.deepEqual(threads[0].history.map((note) => note.body), ['hello']);
  assert.equal(relay.listNodeNotes({}).notes.length, before);
});

test('the MCP tool is listed, auto-identifies, and says external channels are not joinable', () => {
  const source = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  const start = source.indexOf("name: 'orbit_note_join'");
  assert.notEqual(start, -1);
  const definition = source.slice(start, source.indexOf("name: 'orbit_note_ack'", start));
  assert.match(definition, /join bridge 2786/);
  assert.match(definition, /relay_\*\) cannot be joined/);
  const handler = source.slice(source.indexOf("if (name === 'orbit_note_join')"), source.indexOf("if (name === 'orbit_note_ack')"));
  assert.match(handler, /identifyNoteAgent/);
  assert.match(handler, /lookup_only/);
  const profile = readFileSync(new URL('../src/mcp-agent-tool-profile.js', import.meta.url), 'utf8');
  assert.equal(profile.split("'orbit_note_join'").length - 1, 2);
});
