import assert from 'node:assert/strict';
import {
  emitCodexLiveEvents,
  flushCodexLiveEvents,
  emitGeminiLiveEvents,
} from '../src/agent-live-events.js';

function capture() {
  const events = [];
  return {
    events,
    broadcast: (evt) => events.push(evt),
  };
}

{
  const { events, broadcast } = capture();
  const state = {};
  const codexLine = JSON.stringify({
    type: 'agent_message',
    text: 'hello from codex',
  }) + '\n';
  const result = emitCodexLiveEvents(codexLine, state, { project: 'orbit', sessionId: 'orbit--q1871', queueRowId: 1871 }, broadcast);
  assert.equal(result.structured, 1);
  assert.equal(result.fallback, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'codex-event');
  assert.equal(events[0].project, 'orbit');
  assert.equal(events[0].sessionId, 'orbit--q1871');
  assert.equal(events[0].queueRowId, 1871);
  assert.equal(events[0].event.text, 'hello from codex');
}

{
  const { events, broadcast } = capture();
  const result = emitCodexLiveEvents('plain stdout\n', {}, { project: 'orbit', sessionId: 'orbit--q1871' }, broadcast);
  assert.equal(result.structured, 0);
  assert.equal(result.fallback, 2);
  assert.equal(events[0].type, 'agent-event');
  assert.equal(events[0].event.type, 'diagnostic');
  assert.equal(events[1].type, 'raw');
  assert.match(events[1].raw, /plain stdout/);
}

{
  const { events, broadcast } = capture();
  const state = {};
  const wrapped = '{"type":"agent_message","text":"hello\nworld"}\n';
  const result = emitCodexLiveEvents(wrapped, state, { project: 'orbit', sessionId: 'orbit--q1871' }, broadcast);
  assert.equal(result.structured, 1);
  assert.equal(result.fallback, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].event.text, 'helloworld');
}

{
  const { events, broadcast } = capture();
  const state = {};
  const malformed = '{"type":"agent_message","text":bad}\nplain stdout\n';
  const result = emitCodexLiveEvents(malformed, state, { project: 'orbit', sessionId: 'orbit--q1871' }, broadcast);
  assert.equal(result.structured, 1);
  assert.equal(result.fallback, 1);
  assert.equal(events.filter((evt) => evt.type === 'codex-event' && evt.event?.type === 'codex-diagnostic').length, 1);
  assert.equal(events.filter((evt) => evt.type === 'agent-event' && evt.event?.type === 'diagnostic').length, 0);
  assert.equal(events.at(-1).type, 'raw');
  assert.match(events.at(-1).raw, /plain stdout/);
}

{
  const { events, broadcast } = capture();
  const state = {};
  const malformed = '{"type":"agent_message","text":bad}\n{"type":"agent_message","text":alsoBad}\n';
  const result = emitCodexLiveEvents(malformed, state, { project: 'orbit', sessionId: 'orbit--q1871' }, broadcast);
  const diagnostics = events.filter((evt) => evt.type === 'codex-event' && evt.event?.type === 'codex-diagnostic');
  assert.equal(result.structured, 1);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].event.occurrenceCount, 2);
}

{
  const { events, broadcast } = capture();
  const state = {};
  const text = JSON.stringify({ type: 'agent_message', text: 'snowman ☃' }) + '\n';
  const bytes = Buffer.from(text, 'utf8');
  const split = bytes.indexOf(0xe2);
  assert(split > 0, 'test fixture should contain a multibyte UTF-8 character');
  emitCodexLiveEvents(bytes.subarray(0, split + 1), state, { project: 'orbit', sessionId: 'orbit--q1871' }, broadcast);
  const result = emitCodexLiveEvents(bytes.subarray(split + 1), state, { project: 'orbit', sessionId: 'orbit--q1871' }, broadcast);
  assert.equal(result.structured, 1);
  assert.equal(events.at(-1).event.text, 'snowman ☃');
}

{
  const { events, broadcast } = capture();
  const state = {};
  emitCodexLiveEvents('partial plain stdout', state, { project: 'orbit', sessionId: 'orbit--q1871' }, broadcast);
  assert.equal(events.length, 0);
  const flushed = flushCodexLiveEvents(state, { project: 'orbit', sessionId: 'orbit--q1871' }, broadcast);
  assert.equal(flushed.fallback, 2);
  assert.equal(events[0].type, 'agent-event');
  assert.equal(events[1].type, 'raw');
  assert.match(events[1].raw, /partial plain stdout/);
}

{
  const { events, broadcast } = capture();
  const state = { codexJsonState: { buffer: `${'x'.repeat(2 * 1024 * 1024)}\n` } };
  const result = emitCodexLiveEvents('y', state, { project: 'orbit', sessionId: 'orbit--q1871' }, broadcast);
  assert.equal(result.structured, 1);
  assert.equal(events.filter((evt) => evt.type === 'codex-event' && evt.event?.reason === 'buffer_overflow').length, 1);
}

{
  const { events, broadcast } = capture();
  const state = {};
  const geminiLine = JSON.stringify({
    type: 'message',
    chunk: 'hello from gemini',
  }) + '\n';
  emitGeminiLiveEvents(geminiLine.slice(0, 12), state, { project: 'orbit', sessionId: 'orbit--q1871' }, broadcast);
  assert.equal(events.length, 0, 'partial Gemini JSON should be buffered');
  const result = emitGeminiLiveEvents(geminiLine.slice(12), state, { project: 'orbit', sessionId: 'orbit--q1871' }, broadcast);
  assert.equal(result.structured, 1);
  assert.equal(result.fallback, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'gemini-event');
  assert.equal(events[0].event.chunk, 'hello from gemini');
}

{
  const { events, broadcast } = capture();
  const state = {};
  const malformed = '{"type":"message","chunk":\n';
  const result = emitGeminiLiveEvents(malformed, state, { project: 'orbit', sessionId: 'orbit--q1871' }, broadcast);
  assert.equal(result.structured, 0);
  assert.equal(result.fallback, 2);
  assert.equal(events[0].type, 'agent-event');
  assert.equal(events[0].event.type, 'diagnostic');
  assert.equal(events[1].type, 'raw');
  assert.match(events[1].raw, /\{"type":"message"/);

  const valid = JSON.stringify({ type: 'tool_use', tool_id: 'read_file_1', tool_name: 'read_file' }) + '\n';
  const later = emitGeminiLiveEvents(valid, state, { project: 'orbit', sessionId: 'orbit--q1871' }, broadcast);
  assert.equal(later.structured, 1, 'later valid Gemini chunks should still render after malformed input');
  assert.equal(events.at(-1).type, 'gemini-event');
}

console.log('agent live event routing tests passed');
