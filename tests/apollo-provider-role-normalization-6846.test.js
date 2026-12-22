// #6846 — Apollo stores desktop conversation history in Google's
// `{ role, parts }` shape. Every non-Google wire format must preserve that
// content and normalize Google's `model` role before sending it upstream.

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildProviderRequestBody, convertProviderMessages } from '../src/provider-message-format.js';

const crossProviderHistory = [
  { role: 'user', parts: [{ text: 'hi apollo' }] },
  { role: 'model', parts: [{ text: 'How can I help?' }] },
  { role: 'user', parts: [{ text: 'show me the latest shipped prompts' }] },
];

test('OpenAI chat payload normalizes a persisted Google model turn to assistant', () => {
  const providerMessages = convertProviderMessages('openai', crossProviderHistory);
  const body = buildProviderRequestBody('openai', {
    model: 'gpt-5.6-luna',
    providerMessages,
    systemPrompt: 'You are Apollo.',
    stream: false,
  });

  assert.deepEqual(body.messages.map((message) => message.role), [
    'system',
    'user',
    'assistant',
    'user',
  ]);
  assert.equal(body.messages.some((message) => message.role === 'model'), false);
  assert.equal(body.messages[1].content, 'hi apollo');
  assert.equal(body.messages[2].content, 'How can I help?');
  assert.equal(body.messages[3].content, 'show me the latest shipped prompts');
});

test('local OpenAI-compatible chat also normalizes persisted model turns', () => {
  const messages = convertProviderMessages('local', crossProviderHistory);

  assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant', 'user']);
  assert.deepEqual(messages.map((message) => message.content), [
    'hi apollo',
    'How can I help?',
    'show me the latest shipped prompts',
  ]);
});

test('OpenAI multimodal conversion normalizes the role without losing content', () => {
  const [message] = convertProviderMessages('openai', [{
    role: 'model',
    parts: [
      { text: 'Here is the image.' },
      { inlineData: { data: 'aGVsbG8=', mimeType: 'image/png' } },
    ],
  }]);

  assert.equal(message.role, 'assistant');
  assert.deepEqual(message.content, [
    { type: 'text', text: 'Here is the image.' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
  ]);
});

test('Google retains model while Anthropic normalizes it to assistant', () => {
  const [googleMessage] = convertProviderMessages('google', [
    { role: 'model', parts: [{ text: 'Google history' }] },
  ]);
  const [anthropicMessage] = convertProviderMessages('anthropic', [
    { role: 'model', parts: [{ text: 'Portable history' }] },
  ]);

  assert.equal(googleMessage.role, 'model');
  assert.deepEqual(googleMessage.parts, [{ text: 'Google history' }]);
  assert.equal(anthropicMessage.role, 'assistant');
  assert.equal(anthropicMessage.content, 'Portable history');
});
