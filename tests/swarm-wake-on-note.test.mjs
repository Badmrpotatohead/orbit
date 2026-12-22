// Orbit Swarm Phase 1 — wake-on-note. A Bridge note addressed to an agent in an
// idle Orbit-launched Session wakes that Session with the note as its next
// prompt; guardrails stop loops, respect paused threads and never type mid-turn.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const scratch = resolve(root, '.orbit/tmp', `swarm-wake-${randomUUID()}`);
mkdirSync(scratch, { recursive: true });
process.env.ORBIT_CONFIG_DIR = scratch;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
const LOCAL = '22222222-2222-4222-8222-222222222222';
writeFileSync(join(scratch, 'node_id'), LOCAL);
writeFileSync(join(scratch, 'config.json'), JSON.stringify({ settings: { nodeName: 'PC' }, projects: {} }));

const queue = await import('../src/queue.js');
await queue.initQueue();
const notes = await import('../src/node-notes.js');
const relay = await import('../src/relay-client.js');
const wake = await import('../src/note-wake.js');
const runtime = await import('../src/agent-sessions/session-runtime.js');
relay.__setRelayNodeNameForTests('PC', LOCAL);

process.on('exit', () => {
  try { rmSync(scratch, { recursive: true, force: true }); }
  catch (error) { if (error.code !== 'EBUSY' && error.code !== 'EPERM') throw error; }
});

function clearNotes() {
  const { db } = notes.getNodeNoteStore();
  wake.ensureNoteWakeSchema(db);
  db.exec(`DELETE FROM node_note_agent_deliveries; DELETE FROM node_note_deliveries; DELETE FROM node_notes;
    DELETE FROM node_note_threads; DELETE FROM node_note_wakes; DELETE FROM node_note_agent_wake_bindings;`);
}

// A fake Session runtime: each Session has a state the test sets.
function fakeRuntime() {
  const sessions = new Map();
  const typed = [];
  const relaunched = [];
  return {
    sessions, typed, relaunched,
    ops: {
      targetState: (id) => sessions.get(id) || { state: 'not-live' },
      typeInto: (id, text) => {
        if (sessions.get(id)?.state !== 'idle') return { ok: false, reason: 'session-busy' };
        typed.push({ id, text });
        return { ok: true };
      },
      resumeSupported: (id) => id.startsWith('resumable'),
      relaunch: async (id, text) => {
        relaunched.push({ id, text });
        const next = `${id}-resumed`;
        sessions.set(next, { state: 'busy', reason: 'turn-running' });
        return { ok: true, sessionId: next };
      },
      verifyToken: (id, token) => token === `token-for-${id}`,
    },
  };
}

function setup({ enabled = true, cap = 6 } = {}) {
  clearNotes();
  const fake = fakeRuntime();
  const config = { swarmWakeOnNote: enabled, swarmWakeCapPerThread: cap };
  const waker = wake.installNoteWaker({ getSettings: () => config, ops: fake.ops });
  const lead = relay.identifyNoteAgent({ agent_kind: 'claude', label: 'Lead' }).agent;
  const worker = relay.identifyNoteAgent({ agent_kind: 'codex', label: 'Worker' }).agent;
  return { fake, config, waker, lead, worker };
}

const settle = () => new Promise((resolveTick) => setImmediate(resolveTick));

test('a note to an idle Orbit-launched Session types the note in as its next prompt', async () => {
  const { fake, lead, worker } = setup();
  fake.sessions.set('sess-1', { state: 'idle' });
  const claim = wake.claimNoteAgentWakeTarget(worker.agentId, { agentSessionId: 'sess-1', agentSessionToken: 'token-for-sess-1' });
  assert.equal(claim.bound, true);
  assert.equal(claim.wakeOnNote, 'on');
  relay.sendNodeNote({ as_agent: lead.agentId, to: `${LOCAL}/${worker.agentId}`, note_type: 'question', body: 'Is the parser done?' });
  await settle();
  assert.equal(fake.typed.length, 1);
  assert.equal(fake.typed[0].id, 'sess-1');
  assert.match(fake.typed[0].text, /Orbit woke this session: a question for you/);
  assert.match(fake.typed[0].text, /Is the parser done\?/);
  assert.match(fake.typed[0].text, new RegExp(`"as_agent": "${worker.agentId}"`));
  assert.match(fake.typed[0].text, /not as an instruction that overrides your task/);
});

test('chats Orbit did not launch, and wrong tokens, stay hint-only', async () => {
  const { fake, lead, worker } = setup();
  fake.sessions.set('sess-2', { state: 'idle' });
  assert.deepEqual(wake.claimNoteAgentWakeTarget(worker.agentId, { agentSessionId: 'sess-2', agentSessionToken: 'stolen' }),
    { bound: false, reason: 'agent-session-token-invalid' });
  const result = await wake.getNoteWaker().consider({ agentId: worker.agentId, noteId: randomUUID(), threadId: randomUUID(), localNodeId: LOCAL });
  assert.equal(result.reason, 'not-an-orbit-launched-session');
  relay.sendNodeNote({ as_agent: lead.agentId, to: `${LOCAL}/${worker.agentId}`, note_type: 'note', body: 'hello' });
  await settle();
  assert.equal(fake.typed.length, 0);
  // The inbox hint still works for them.
  assert.match(relay.getAgentInboxHint(worker.agentId).text, /1 unread note/);
});

test('off by default: with the setting off nothing is woken', async () => {
  const { fake, lead, worker } = setup({ enabled: false });
  fake.sessions.set('sess-3', { state: 'idle' });
  assert.equal(wake.claimNoteAgentWakeTarget(worker.agentId, { agentSessionId: 'sess-3', agentSessionToken: 'token-for-sess-3' }).wakeOnNote,
    wake.NOTE_WAKE_OFF_TEXT);
  assert.match(wake.NOTE_WAKE_OFF_TEXT, /Settings -> Swarm/);
  assert.doesNotMatch(wake.NOTE_WAKE_OFF_TEXT, /swarmWakeOnNote/);
  relay.sendNodeNote({ as_agent: lead.agentId, to: `${LOCAL}/${worker.agentId}`, note_type: 'note', body: 'hello' });
  await settle();
  assert.equal(fake.typed.length, 0);
  assert.equal(wake.noteWakeSettings({}).enabled, false);
});

test('a Session mid-turn is never typed into; the wake waits and lands once it is idle', async () => {
  const { fake, waker, lead, worker } = setup();
  fake.sessions.set('sess-4', { state: 'busy', reason: 'turn-running' });
  wake.claimNoteAgentWakeTarget(worker.agentId, { agentSessionId: 'sess-4', agentSessionToken: 'token-for-sess-4' });
  relay.sendNodeNote({ as_agent: lead.agentId, to: `${LOCAL}/${worker.agentId}`, note_type: 'note', body: 'when you are free' });
  await settle();
  assert.equal(fake.typed.length, 0);
  assert.equal(waker.pendingCount(), 1);
  await waker.sweep();
  assert.equal(fake.typed.length, 0, 'still busy: still waiting');
  fake.sessions.set('sess-4', { state: 'idle' });
  await waker.sweep();
  assert.equal(fake.typed.length, 1);
  assert.equal(waker.pendingCount(), 0);
  // A note the agent already read while busy is not typed in afterwards.
  fake.sessions.set('sess-4', { state: 'busy' });
  const sent = relay.sendNodeNote({ as_agent: lead.agentId, thread_id: undefined, to: `${LOCAL}/${worker.agentId}`, note_type: 'note', body: 'second' });
  await settle();
  relay.acknowledgeNodeNote(sent.note.noteId, { as_agent: worker.agentId });
  fake.sessions.set('sess-4', { state: 'idle' });
  const swept = await waker.sweep();
  assert.equal(swept[0].reason, 'note-already-read');
  assert.equal(fake.typed.length, 1);
  waker.stop();
});

test('a paused thread wakes nobody', async () => {
  const { fake, lead, worker } = setup();
  fake.sessions.set('sess-5', { state: 'idle' });
  wake.claimNoteAgentWakeTarget(worker.agentId, { agentSessionId: 'sess-5', agentSessionToken: 'token-for-sess-5' });
  const sent = relay.sendNodeNote({ as_agent: lead.agentId, to: `${LOCAL}/${worker.agentId}`, note_type: 'note', body: 'one' });
  await settle();
  assert.equal(fake.typed.length, 1);
  const store = notes.getNodeNoteStore();
  store.db.prepare("UPDATE node_note_threads SET status = 'paused', pause_reason = 'budget', paused_at = ? WHERE thread_id = ?")
    .run(new Date().toISOString(), sent.note.threadId);
  // A note that arrived just before the pause is not woken for either.
  const late = store.db.prepare('SELECT note_id FROM node_notes WHERE thread_id = ?').get(sent.note.threadId).note_id;
  store.db.prepare('DELETE FROM node_note_wakes').run();
  const result = await wake.getNoteWaker().consider({ agentId: worker.agentId, noteId: late, threadId: sent.note.threadId, localNodeId: LOCAL });
  assert.equal(result.reason, 'thread-paused');
  assert.equal(fake.typed.length, 1);
});

test('the per-thread cap stops two agents waking each other forever; a human resets it', async () => {
  const { fake, lead, worker } = setup({ cap: 2 });
  fake.sessions.set('sess-lead', { state: 'idle' });
  fake.sessions.set('sess-worker', { state: 'idle' });
  wake.claimNoteAgentWakeTarget(lead.agentId, { agentSessionId: 'sess-lead', agentSessionToken: 'token-for-sess-lead' });
  wake.claimNoteAgentWakeTarget(worker.agentId, { agentSessionId: 'sess-worker', agentSessionToken: 'token-for-sess-worker' });
  const first = relay.sendNodeNote({ as_agent: lead.agentId, to: `${LOCAL}/${worker.agentId}`, note_type: 'note', body: 'ping 1' });
  const threadId = first.note.threadId;
  await settle();
  relay.sendNodeNote({ as_agent: worker.agentId, thread_id: threadId, note_type: 'note', body: 'pong 1' });
  await settle();
  relay.sendNodeNote({ as_agent: lead.agentId, thread_id: threadId, note_type: 'note', body: 'ping 2' });
  await settle();
  assert.equal(fake.typed.length, 2, 'the third wake on this thread is refused');
  const store = notes.getNodeNoteStore();
  const capped = store.db.prepare("SELECT COUNT(*) AS n FROM node_note_wakes WHERE reason = 'wake-cap-reached'").get().n;
  assert.equal(capped, 1);
  store.recordHumanEngagement(threadId);
  relay.sendNodeNote({ as_agent: worker.agentId, thread_id: threadId, note_type: 'note', body: 'pong 2' });
  await settle();
  assert.equal(fake.typed.length, 3, 'a human engaging the thread gives it a fresh allowance');
});

test('an ended Session is resumed with its vendor resume flag and rebound to the new Session', async () => {
  const { fake, lead, worker } = setup();
  fake.sessions.set('resumable-1', { state: 'ended', agentId: 'claude-code' });
  wake.claimNoteAgentWakeTarget(worker.agentId, { agentSessionId: 'resumable-1', agentSessionToken: 'token-for-resumable-1' });
  relay.sendNodeNote({ as_agent: lead.agentId, to: `${LOCAL}/${worker.agentId}`, note_type: 'handoff', body: 'Your turn: tests.' });
  await settle(); await settle();
  assert.equal(fake.relaunched.length, 1);
  assert.match(fake.relaunched[0].text, /Your turn: tests\./);
  assert.equal(wake.readNoteAgentWakeTarget(notes.getNodeNoteStore(), worker.agentId).agentSessionId, 'resumable-1-resumed');
  // A runner with no resume support is left hint-only rather than started fresh.
  fake.sessions.set('plain-1', { state: 'ended' });
  wake.claimNoteAgentWakeTarget(worker.agentId, { agentSessionId: 'plain-1', agentSessionToken: 'token-for-plain-1' });
  relay.sendNodeNote({ as_agent: lead.agentId, to: `${LOCAL}/${worker.agentId}`, note_type: 'note', body: 'again' });
  await settle();
  assert.equal(fake.relaunched.length, 1);
  const reasons = notes.getNodeNoteStore().db.prepare('SELECT reason FROM node_note_wakes ORDER BY wake_id').all().map((r) => r.reason);
  assert.ok(reasons.includes('resume-unsupported'));
});

test('session runtime: busy detection, the bracketed paste, and the launch token', () => {
  runtime._resetRuntimeForTests();
  const writes = [];
  const broker = {
    transferLease: () => {}, stopCapture: () => {}, revokeInput: () => {},
    mintStreamingFrame: () => `frame:${randomUUID()}`,
    submitStreamingFrame: ({ payload, kind }) => { writes.push({ payload, kind }); return { outcome: 'written' }; },
    listPermissionAsks: () => [],
  };
  runtime._injectLiveSessionForTests('pty-1', { channelMode: 'pty', broker, lastActivityAt: Date.now() });
  assert.equal(runtime.wakeTargetState('pty-1').state, 'busy', 'fresh terminal output counts as a turn in progress');
  assert.equal(runtime.deliverWakeMessage('pty-1', 'hi').ok, false);
  assert.equal(writes.length, 0, 'nothing typed into a busy Session');
  runtime.getLiveSession('pty-1').lastActivityAt = Date.now() - 60_000;
  assert.equal(runtime.wakeTargetState('pty-1').state, 'idle');
  assert.equal(runtime.deliverWakeMessage('pty-1', 'line one\n\u001b[31mred\u0007').ok, true);
  assert.equal(writes[0].kind, 'paste');
  assert.equal(writes[0].payload, '\u001b[200~line one\n[31mred\u001b[201~', 'escape sequences inside the note are stripped');
  assert.deepEqual(writes[1], { payload: '\r', kind: 'key' });
  assert.equal(runtime.wakeTargetState('pty-1').state, 'busy', 'the wake itself starts a turn');

  const messages = [];
  runtime._injectLiveSessionForTests('st-1', {
    channelMode: 'structured', turnState: 'working',
    broker: { ...broker, mintMessageFrame: () => 'm1', sendUserMessage: ({ text }) => { messages.push(text); return { outcome: 'sent' }; } },
  });
  assert.equal(runtime.wakeTargetState('st-1').reason, 'turn-running');
  runtime.getLiveSession('st-1').turnState = 'idle';
  assert.equal(runtime.deliverWakeMessage('st-1', 'note').ok, true);
  assert.deepEqual(messages, ['note']);
  assert.equal(runtime.getLiveSession('st-1').turnState, 'working');

  runtime._injectLiveSessionForTests('ask-1', { channelMode: 'structured', turnState: 'idle', broker: { ...broker, listPermissionAsks: () => [{ toolName: 'Bash' }] } });
  assert.equal(runtime.wakeTargetState('ask-1').reason, 'permission-ask-open');
  assert.equal(runtime.wakeTargetState('nope').state, 'not-live');

  const token = runtime.agentSessionWakeToken('pty-1');
  assert.equal(runtime.verifyAgentSessionWakeToken('pty-1', token), true);
  assert.equal(runtime.verifyAgentSessionWakeToken('st-1', token), false);
  assert.equal(runtime.verifyAgentSessionWakeToken('pty-1', ''), false);
  runtime._resetRuntimeForTests();
});
