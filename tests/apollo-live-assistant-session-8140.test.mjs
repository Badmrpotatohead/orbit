import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { PrivateAssistantSession, restoreAssistantState } = require('../defaults/plugins/orbit-apollo-live/private-assistant-session.js');
const final = (id, text = 'Discuss the launch plan', endMs = 1000) => ({ id, text, isFinal: true, endMs });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function fixture(ask, save = async () => {}) {
  const record = { id: 'meeting', segments: [] };
  let now = 0;
  const session = new PrivateAssistantSession({ record, ask, save, active: () => true, clock: () => now, model: 'private' });
  return { record, session, advance: () => { now += 20000; } };
}
const reply = { kind: 'message', text: 'A private response', sourceSegmentIds: [] };

test('#8390 incremental proactive input preserves memory, corrections and full direct-question context', async () => {
  const calls = []; const { session, record, advance } = fixture(async input => {
    calls.push(input); return { kind: 'none', text: '', sourceSegmentIds: [], issueUpdates: [] };
  });
  record.segments = Array.from({ length: 60 }, (_, i) => final('s' + i, 'Detailed planning context '.repeat(10), i * 1000));
  record.assistant.memory.issues = [{ topicKey: 'launch', title: 'Launch owner', summary: 'Dana owns launch', status: 'resolved',
    sourceSegmentIds: ['s1'], revision: 1, deliveredRevision: 1 }];
  session.observe(); await session.pending;
  const baseline = JSON.stringify(calls[0]).length;
  record.segments.push(final('new', 'Dana has withdrawn; we need a replacement owner.', 61000));
  advance(); session.observe(); await session.pending;
  const incremental = calls.at(-1);
  assert.deepEqual(incremental.segments.map(s => s.id), ['s58', 's59', 'new']);
  assert.deepEqual(incremental.freshSegmentIds, ['new']);
  assert.equal(incremental.meetingMemory[0].status, 'resolved');
  assert.ok(JSON.stringify(incremental).length < baseline / 4, 'repeated transcript payload should shrink by at least 75%');
  assert.equal(session.job('spoken').segments.length, 61, 'spoken questions retain full recent context');
  record.segments[10].text = 'Corrected: Dana is still available.';
  advance(); session.observe(); await session.pending;
  assert.ok(calls.at(-1).freshSegmentIds.includes('s10'));
  assert.ok(calls.at(-1).segments.some(s => s.id === 's10' && s.text.startsWith('Corrected:')));
  const count = calls.length; advance(); session.observe(); await session.pending;
  assert.equal(calls.length, count, 'unchanged transcript never makes another paid request');
});
test('persists a manual message before inference; duplicate IDs cannot charge again', async () => {
  const saved = deferred(); let calls = 0;
  const { session, record } = fixture(async () => { calls++; return reply; }, () => saved.promise);
  const accepted = session.send({ text: 'Help', clientMessageId: '1' });
  assert.equal(record.assistant.messages.length, 1);
  assert.equal(calls, 0);
  await session.send({ text: 'Help', clientMessageId: '1' });
  await assert.rejects(session.send({ text: 'Changed', clientMessageId: '1' }), /different/);
  saved.resolve(); await accepted; await session.pending;
  assert.equal(calls, 1);
  assert.equal(record.assistant.messages.filter(m => m.role === 'user').length, 1);
});
test('proactive requests need fresh final content and obey cooldown without wake words', async () => {
  const calls = []; const { session, record, advance } = fixture(async input => { calls.push(input); return reply; });
  session.observe(); assert.equal(calls.length, 0);
  record.segments.push({ ...final('partial'), isFinal: false }); session.observe(); assert.equal(calls.length, 0);
  record.segments.push(final('a')); session.observe(); await session.pending; assert.equal(calls.length, 1);
  session.observe(); await session.pending; assert.equal(calls.length, 1);
  record.segments.push(final('b')); session.observe(); assert.equal(calls.length, 1);
  advance(); session.observe(); await session.pending; assert.equal(calls.length, 2);
  assert.equal(calls[0].kind, 'proactive');
});
test('correction discards in-flight inference and retracts grounded history', async () => {
  const response = deferred(); const { session, record } = fixture(() => response.promise);
  record.segments.push(final('a')); session.observe();
  record.assistant.messages.push({ role: 'assistant', text: 'Old fact', sourceSegmentIds: ['a'] });
  record.segments[0].text = 'Corrected fact'; session.observe();
  response.resolve({ ...reply, sourceSegmentIds: ['a'] }); await session.pending;
  assert.equal(record.assistant.messages.length, 1);
  assert.equal(record.assistant.messages[0].retracted, true);
});
test('pausing suggestions aborts proactive output but retains manual replies', async () => {
  const response = deferred(); const calls = []; const { session, record } = fixture(input => {
    calls.push(input); return input.kind === 'proactive' ? response.promise : Promise.resolve(reply);
  });
  record.segments.push(final('a')); session.observe();
  await new Promise(resolve => setImmediate(resolve));
  await session.setSuggestions(false);
  assert.equal(calls[0].signal.aborted, true);
  await session.send({ text: 'Question', clientMessageId: 'manual' });
  response.resolve(reply); await session.pending; await session.pending;
  assert.deepEqual(calls.map(c => c.kind), ['proactive', 'reply']);
  assert.equal(record.assistant.messages.filter(m => m.role === 'assistant').length, 1);
});
test('uncertain failures are safe and idempotent; stop prevents late callbacks', async () => {
  let count = 0; const { session, record } = fixture(async () => { count++; throw new Error('secret provider token'); });
  await session.send({ text: 'Help', clientMessageId: 'failed' }); await session.pending;
  await session.send({ text: 'Help', clientMessageId: 'failed' });
  assert.equal(count, 1); assert.equal(record.assistant.messages[0].status, 'response-unknown');
  assert.equal(JSON.stringify(record.assistant).includes('secret'), false);
  const response = deferred(); const next = fixture(() => response.promise);
  await next.session.send({ text: 'Help', clientMessageId: 'stop' }); next.session.stop();
  response.resolve(reply); await next.session.pending;
  assert.equal(next.record.assistant.enabled, false);
  assert.equal(next.record.assistant.messages.length, 1);
  assert.equal(next.record.assistant.pending, 0);
});
test('context is bounded and restored history cannot resume inference', async () => {
  let input; const { session, record } = fixture(async value => { input = value; return reply; });
  record.segments = Array.from({ length: 120 }, (_, i) => final(String(i), 'x'.repeat(600), i * 10000));
  session.observe(); await session.pending;
  assert.ok(input.segments.length <= 100);
  assert.ok(input.segments.reduce((size, item) => size + JSON.stringify(item).length, 0) <= 32000);
  assert.ok(input.segments.every(item => 1190000 - item.endMs <= 300000));
  const state = restoreAssistantState({ enabled: true, pending: 2, messages: [{ role: 'user', text: 'Pending', status: 'processing' }] });
  assert.equal(state.enabled, false); assert.equal(state.pending, 0); assert.equal(state.messages[0].status, 'interrupted');
});
test('queued replies refresh prior assistant history and omit later queued users', async () => {
  const first = deferred(); const requests = [];
  const { session } = fixture(input => { requests.push(input); return requests.length === 1 ? first.promise : Promise.resolve(reply); });
  await session.send({ text: 'First', clientMessageId: 'first' });
  await session.send({ text: 'Second', clientMessageId: 'second' });
  await session.send({ text: 'Third', clientMessageId: 'third' });
  first.resolve(reply); await session.pending; await session.pending; await session.pending;
  assert.ok(requests[1].history.some(item => item.role === 'assistant'));
  assert.equal(requests[1].history.some(item => item.text === 'Third'), false);
});
test('fresh transcript while busy remains eligible and deleted records tolerate late completion', async () => {
  const response = deferred(); let count = 0;
  const { session, record, advance } = fixture(() => { count++; return count === 1 ? response.promise : Promise.resolve(reply); });
  record.segments.push(final('first')); session.observe(); advance();
  record.segments.push(final('second')); session.observe(); response.resolve(reply); await session.pending;
  session.observe(); await session.pending; assert.equal(count, 2);
  const late = deferred(); const next = fixture(() => late.promise);
  await next.session.send({ text: 'Pending', clientMessageId: 'pending' });
  next.session.stop(); delete next.record.assistant; late.resolve(reply); await next.session.pending;
  assert.equal(next.record.assistant, undefined);
});
test('combined inference payload stays below host limit with large history', async () => {
  let input; const { session, record } = fixture(async value => { input = value; return reply; });
  record.assistant.messages = Array.from({ length: 20 }, (_, i) => ({ id: String(i), role: 'user', text: 'h'.repeat(4000) }));
  record.segments = Array.from({ length: 100 }, (_, i) => final(String(i), 't'.repeat(4000)));
  await session.send({ text: 'm'.repeat(4000), clientMessageId: 'large' }); await session.pending;
  assert.ok(JSON.stringify(input).length <= 32000);
  assert.ok(input.segments.length <= 80);
});
test('exhausted inference cap gives a clear paused status and blocks unsent retries', async () => {
  let calls = 0; let failSave = true;
  const { session, record } = fixture(async () => { calls++; return reply; }, async () => {
    if (failSave) throw new Error('Storage failure');
  });
  await assert.rejects(session.send({ text: 'Saved later', clientMessageId: 'unsent' }), /could not be saved/);
  failSave = false;
  session.calls = 200;
  record.segments.push(final('fresh')); session.observe();
  assert.match(record.assistant.error, /paused for this meeting/);
  await assert.rejects(session.send({ text: 'Saved later', clientMessageId: 'unsent' }), /request limit/);
  assert.equal(calls, 0);
  assert.equal(record.assistant.messages.length, 1);
});
test('new answer notification occurs once after durable save and notification failures do not retry', async () => {
  const saved = deferred(); let notified = 0; let saves = 0;
  const { session } = fixture(async () => reply, async () => { if (++saves === 2) await saved.promise; });
  session.onMessage = async () => { notified++; throw new Error('Notification unavailable'); };
  await session.send({ text: 'Help', clientMessageId: 'notify' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(notified, 0);
  saved.resolve(); await session.pending;
  assert.equal(notified, 1);
  await session.send({ text: 'Help', clientMessageId: 'notify' });
  assert.equal(notified, 1);
  assert.equal(session.record.assistant.error, null);
});
test('none and stopped responses never notify', async () => {
  let notified = 0;
  const none = fixture(async () => ({ kind: 'none' })); none.session.onMessage = () => { notified++; };
  none.record.segments.push(final('none')); none.session.observe(); await none.session.pending;
  const response = deferred(); const stopped = fixture(() => response.promise);
  stopped.session.onMessage = () => { notified++; };
  await stopped.session.send({ text: 'Help', clientMessageId: 'cancel-notify' });
  stopped.session.stop(); response.resolve(reply); await stopped.session.pending;
  assert.equal(notified, 0);
});
test('explicit predispatch host rejections allow same-ID retry without duplicating the user', async () => {
  for (const code of ['MEETING_ASSISTANT_UNAVAILABLE', 'MEETING_ASSISTANT_INPUT']) {
    let attempts = 0;
    const { session, record } = fixture(async () => {
      if (++attempts === 1) throw Object.assign(new Error('Private host details'), { code });
      return reply;
    });
    await session.send({ text: 'Retry safely', clientMessageId: 'retry' }); await session.pending;
    assert.equal(record.assistant.messages[0].status, 'not-sent');
    assert.equal(record.assistant.error.includes('Private host details'), false);
    await session.send({ text: 'Retry safely', clientMessageId: 'retry' }); await session.pending;
    assert.equal(attempts, 2);
    assert.equal(record.assistant.messages.filter(item => item.role === 'user').length, 1);
    assert.equal(record.assistant.messages[0].status, 'complete');
  }
});
test('ambiguous host failure remains response-unknown and cannot dispatch a retry', async () => {
  let calls = 0;
  const { session, record } = fixture(async () => {
    calls++; throw Object.assign(new Error('Transport interrupted'), { code: 'MEETING_ASSISTANT_FAILED' });
  });
  await session.send({ text: 'Question', clientMessageId: 'ambiguous' }); await session.pending;
  await session.send({ text: 'Question', clientMessageId: 'ambiguous' });
  assert.equal(calls, 1); assert.equal(record.assistant.messages[0].status, 'response-unknown');
});
test('queued proactive inference sees the newly completed manual answer', async () => {
  const first = deferred(); const requests = [];
  const { session, record } = fixture(input => { requests.push(input); return requests.length === 1 ? first.promise : Promise.resolve(reply); });
  await session.send({ text: 'Manual question', clientMessageId: 'manual-first' });
  record.segments.push(final('fresh')); session.observe();
  first.resolve(reply); await session.pending; await session.pending;
  assert.equal(requests[1].kind, 'proactive');
  assert.ok(requests[1].history.some(item => item.role === 'assistant' && item.text === reply.text));
});
