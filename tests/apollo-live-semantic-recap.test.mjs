import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { generateRecap } = require('../defaults/plugins/orbit-apollo-live/semantic-recap.js');

const segment = (id, text) => ({ id, text, isFinal: true, speakerLabel: 'Jane' });
const recap = (overrides = {}) => ({ summary: 'The group discussed the launch plan.',
  decisions: [{ text: 'They chose a shorter outline.', sourceSegmentIds: ['s1'] }],
  actionItems: [{ text: 'Prepare the outline for review.', sourceSegmentIds: ['s2'] }],
  openQuestions: [{ text: 'Which date works?', sourceSegmentIds: ['s2'] }], ...overrides });
const response = (value, usage = { input_tokens: 40, output_tokens: 10, total_tokens: 50 }) => ({ status: 200, headers: { get: () => null },
  text: async () => JSON.stringify({ status: 'completed', output: [{ type: 'message',
    status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(value) }] }], usage }) });

test('semantic recap sends bounded final transcript and validates cited sources', async () => {
  const calls = [];
  const result = await generateRecap({
    segments: [segment('s1', 'First version'), { id: 's1', text: 'partial', isFinal: false },
      segment('s1', 'Revised version'), segment('s2', 'Date is open')],
    drafts: [{ segmentId: 's2', summary: 'Prepare outline', status: 'pending' }],
  }, { apiKey: 'secret-key', fetchImpl: async (url, init) => {
    calls.push({ url, init }); return response(recap());
  } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/responses');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.store, false);
  assert.deepEqual(body.tools, []);
  const input = JSON.parse(body.input[0].content);
  assert.deepEqual(input.segments.map(item => item.id), ['s1', 's2']);
  assert.equal(input.segments[0].text, 'Revised version');
  assert.equal(result.actionItems[0].sourceSegmentIds[0], 's2');
  assert.deepEqual(result.usage, { inputTokens: 40, outputTokens: 10, totalTokens: 50 });
  assert.equal(JSON.stringify(result).includes('secret-key'), false);
});

test('unknown citations and unsupported completion claims fail closed', async () => {
  const input = { segments: [segment('s1', 'We discussed email')] };
  await assert.rejects(generateRecap(input, { apiKey: 'key',
    fetchImpl: async () => response(recap({ decisions: [
      { text: 'A decision', sourceSegmentIds: ['invented'] }] })) }), /unknown source/i);
  await assert.rejects(generateRecap(input, { apiKey: 'key',
    fetchImpl: async () => response(recap({ summary: 'Apollo emailed everyone.' })) }), /invalid semantic recap/i);
  await assert.rejects(generateRecap(input, { apiKey: 'key',
    fetchImpl: async () => response(recap({ actionItems: [
      { text: 'The message was sent.', sourceSegmentIds: ['s1'] }] })) }), /unconfirmed action/i);
});

test('empty final transcript produces a truthful local result without a model call', async () => {
  let calls = 0;
  const result = await generateRecap({ segments: [{ id: 'p', text: 'partial', isFinal: false }], drafts: [] },
    { apiKey: 'key', fetchImpl: async () => { calls++; throw new Error('should not call'); } });
  assert.equal(calls, 0);
  assert.match(result.summary, /No final transcript/i);
  assert.deepEqual(result.decisions, []);
  assert.deepEqual(result.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
});

test('recap refuses absent or inconsistent metering', async () => {
  const input = { segments: [segment('s1', 'A decision was discussed')] };
  await assert.rejects(generateRecap(input, { apiKey: 'key',
    fetchImpl: async () => response(recap(), null) }), /usage/i);
  await assert.rejects(generateRecap(input, { apiKey: 'key',
    fetchImpl: async () => response(recap(), { input_tokens: 4, output_tokens: 3, total_tokens: 8 }) }), /usage/i);
});

test('pre-aborted request makes no network call', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(generateRecap({ segments: [segment('s1', 'Hello')] },
    { apiKey: 'key', signal: controller.signal, fetchImpl: async () => { calls++; } }), /cancelled/i);
  assert.equal(calls, 0);
});
