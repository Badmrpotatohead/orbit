import assert from 'node:assert/strict';
import test from 'node:test';

import { buildOpenAiChatCompletionsBody, shouldRequireApolloToolCall } from '../src/chat.js';

const messages = [{ role: 'user', content: 'Inspect the Orbit repository.' }];
const tools = [{
  type: 'function',
  function: {
    name: 'orbit_status',
    description: 'Read project status.',
    parameters: { type: 'object', properties: {} },
  },
}];

test('GPT-5.6 Luna tool calls use the Chat Completions compatibility effort', () => {
  const body = buildOpenAiChatCompletionsBody({
    messages,
    tools,
    model: 'gpt-5.6-luna',
    systemPrompt: 'You are Apollo.',
  });

  assert.equal(body.reasoning_effort, 'none');
  assert.equal(body.tool_choice, 'auto');
  assert.equal(body.parallel_tool_calls, false);
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'You are Apollo.' },
    ...messages,
  ]);
});

test('text-only GPT-5.6 Luna requests keep the model reasoning default', () => {
  const body = buildOpenAiChatCompletionsBody({
    messages,
    tools: [],
    model: 'gpt-5.6-luna',
  });

  assert.equal(body.reasoning_effort, undefined);
  assert.equal(body.tools, undefined);
});

test('local OpenAI-compatible endpoints do not receive an OpenAI-only compatibility option', () => {
  const body = buildOpenAiChatCompletionsBody({
    messages,
    tools,
    model: 'gpt-5.6-luna',
    apiFlavor: 'local',
  });

  assert.equal(body.reasoning_effort, undefined);
  assert.deepEqual(body.tools, tools);
});

test('Apollo retries an announced or live-state check with a required tool call', () => {
  assert.equal(shouldRequireApolloToolCall({
    apollo: true,
    userText: 'Did my latest Reach deployment fail?',
    responseText: "I'll check the latest Reach deployment status.",
  }), true);
  assert.equal(shouldRequireApolloToolCall({
    apollo: true,
    userText: 'What is in the queue?',
    responseText: 'The queue looks fine.',
  }), true);
  assert.equal(shouldRequireApolloToolCall({
    apollo: true,
    userText: 'Did my latest Reach deployment fail?',
    responseText: "I'll check it.",
    alreadyRequired: true,
  }), false, 'the retry is bounded to one corrective call');

  const body = buildOpenAiChatCompletionsBody({
    messages,
    tools,
    model: 'gpt-5.6-luna',
    toolChoice: 'required',
  });
  assert.equal(body.tool_choice, 'required');
});
