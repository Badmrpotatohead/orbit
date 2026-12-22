import test from 'node:test';
import assert from 'node:assert/strict';
import { createMeetingAssistant } from '../src/plugins/meeting-assistant.js';

const request = () => ({ sessionId: 'meeting-8148', kind: 'proactive', message: '', goal: 'Agree on a feasible launch date and owner',
  project: 'orbit', projectContextConsentConfirmed: true,
  segments: [{ id: 's1', text: 'We could ship Friday. Does anyone own migration?', isFinal: true }], history: [] });
const envelope = value => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }],
  usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 12 } });
const source = { id: 'project-evidence', path: 'context/core/orbit-reference-v2.md', excerpt: 'Migration must complete before launch. The owner is undecided.' };
const answer = { kind: 'suggestion', text: 'The project requires migration before launch. Ask for an owner before committing to Friday.',
  sourceSegmentIds: ['s1'], sourceKnowledgeIds: ['project-evidence'],
  proposal: { operation: 'queue.create', project: 'orbit', title: 'Investigate migration readiness', body: 'Check migration blockers and report a feasible date with evidence. Verify the current migration tests.' } };
function make({ outputs = [{ kind: 'lookup', query: 'migration launch owner' }, answer], read, call, ...overrides } = {}) {
  const calls = [], reads = [], usage = [];
  const service = createMeetingAssistant({ resolveModel: () => 'claude-haiku-5-5', provider: 'anthropic', hasSession: () => true,
    readProjectKnowledge: async input => { reads.push(input); return read ? read(input) : { status: 'ok', sources: [source] }; },
    call: async (model, body, options) => { calls.push({ model, body, options }); return call ? call(model, body, options) : envelope(outputs.shift()); },
    recordUsage: value => usage.push(value), ...overrides });
  return { service, calls, reads, usage };
}

test('proactive turn checks selected project evidence, cites it, and offers work without execution', async () => {
  const h = make();
  const result = await h.service.ask(request());
  assert.equal(h.reads.length, 1);
  assert.equal(h.reads[0].project, 'orbit');
  assert.equal(h.reads[0].query, 'migration launch owner');
  assert.equal(h.calls.length, 2);
  const first = JSON.parse(h.calls[0].body.contents[0].parts[0].text);
  const second = JSON.parse(h.calls[1].body.contents[0].parts[0].text);
  assert.equal(first.goal, request().goal);
  assert.equal(first.projectLookupAvailable, true);
  assert.equal(second.projectLookupAvailable, false);
  assert.equal(second.knowledge.sources[0].excerpt, source.excerpt);
  assert.deepEqual(result.proposal, answer.proposal);
  assert.deepEqual(result.knowledgeSources, [source]);
  assert.equal(result.lookups[0].status, 'ok');
  assert.equal(h.usage.length, 2);
  assert.ok(h.usage.every(item => item.provider === 'anthropic' && item.promptTokens === 31));
  assert.ok(h.calls.every(item => item.body.tools.length === 0 && item.options.thinking.type === 'disabled'));
});

test('project consent is required before any model or knowledge access; transcript-only cannot acquire scope', async () => {
  const h = make();
  await assert.rejects(h.service.ask({ ...request(), projectContextConsentConfirmed: false }), { code: 'MEETING_ASSISTANT_INPUT' });
  assert.equal(h.calls.length, 0); assert.equal(h.reads.length, 0);
  await assert.rejects(h.service.ask({ ...request(), project: '', projectContextConsentConfirmed: false }), { code: 'MEETING_ASSISTANT_FAILED' });
  assert.equal(h.calls.length, 1); assert.equal(h.reads.length, 0);
  const oldHost = make({ readProjectKnowledge: undefined });
  await assert.rejects(oldHost.service.ask(request()), { code: 'MEETING_ASSISTANT_UNAVAILABLE' });
  assert.equal(oldHost.calls.length, 0);
});

test('a model cannot select another project, arbitrary paths, or repeat lookups indefinitely', async () => {
  for (const lookup of [{ kind: 'lookup', query: 'roadmap', project: 'other' }, { kind: 'lookup', query: 'roadmap', path: '../secrets' }]) {
    const h = make({ outputs: [lookup] });
    await assert.rejects(h.service.ask(request()), { code: 'MEETING_ASSISTANT_FAILED' });
    assert.equal(h.reads.length, 0);
  }
  const h = make({ outputs: [{ kind: 'lookup', query: 'one' }, { kind: 'lookup', query: 'two' }] });
  await assert.rejects(h.service.ask(request()), { code: 'MEETING_ASSISTANT_FAILED' });
  assert.equal(h.calls.length, 2); assert.equal(h.reads.length, 1);
});

test('unavailable knowledge is explicit and cannot support invented citations', async () => {
  const h = make({ read: () => { throw new Error('private filesystem details'); }, outputs: [{ kind: 'lookup', query: 'roadmap' },
    { kind: 'message', text: 'I could not verify the project roadmap.', sourceSegmentIds: [] }] });
  const result = await h.service.ask(request());
  assert.equal(result.lookups[0].status, 'unavailable');
  assert.deepEqual(result.knowledgeSources, []);
  assert.equal(JSON.stringify(h.calls).includes('private filesystem details'), false);
  const forged = make({ outputs: [{ kind: 'lookup', query: 'roadmap' }, { ...answer, sourceKnowledgeIds: ['fabricated'] }] });
  await assert.rejects(forged.service.ask(request()), { code: 'MEETING_ASSISTANT_FAILED' });
});

test('work proposals require a real meeting source, supported operation and exact selected project', async () => {
  for (const value of [
    { ...answer, sourceSegmentIds: [] },
    { ...answer, proposal: { ...answer.proposal, project: 'other' } },
    { ...answer, proposal: { ...answer.proposal, operation: 'send_message' } },
    { ...answer, proposal: { ...answer.proposal, title: 'Two\nlines' } },
  ]) {
    const h = make({ outputs: [{ kind: 'lookup', query: 'readiness' }, value] });
    await assert.rejects(h.service.ask(request()), { code: 'MEETING_ASSISTANT_FAILED' });
  }
});

test('cancellation during project lookup suppresses the second model call', async () => {
  const controller = new AbortController();
  const h = make({ read: () => { controller.abort(); return { status: 'ok', sources: [source] }; } });
  await assert.rejects(h.service.ask({ ...request(), signal: controller.signal }), { code: 'MEETING_ASSISTANT_CANCELLED' });
  assert.equal(h.calls.length, 1); assert.equal(h.usage.length, 1);
});

test('adding knowledge preserves the total model-input bound', async () => {
  const h = make({ read: () => ({ status: 'ok', sources: [{ ...source, excerpt: 'x'.repeat(9000) }] }) });
  const req = request();
  req.history = Array.from({ length: 6 }, () => ({ role: 'user', text: 'h'.repeat(4000) }));
  await h.service.ask(req);
  assert.ok(h.calls.every(item => item.body.contents[0].parts[0].text.length <= 32000));
  assert.equal(h.calls.length, 2);
});

test('final reply cannot cite transcript text removed to make room for project evidence', async () => {
  const h = make({ read: () => ({ status: 'ok', sources: Array.from({ length: 4 }, (_, index) =>
    ({ ...source, id: index ? `evidence-${index}` : source.id, excerpt: 'k'.repeat(2000) })) }) });
  const req = request();
  req.segments = Array.from({ length: 7 }, (_, index) =>
    ({ id: `s${index + 1}`, text: 't'.repeat(3900), isFinal: true }));
  await assert.rejects(h.service.ask(req), { code: 'MEETING_ASSISTANT_FAILED' });
  const first = JSON.parse(h.calls[0].body.contents[0].parts[0].text);
  const last = JSON.parse(h.calls[1].body.contents[0].parts[0].text);
  assert.ok(first.segments.some(segment => segment.id === 's1'));
  assert.equal(last.segments.some(segment => segment.id === 's1'), false);
  assert.ok(last.segments.some(segment => segment.id === 's7'));
});
