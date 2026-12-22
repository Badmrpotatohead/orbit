// #4732 — apollo_chat DeepSeek dispatch + reasoning_content preservation.
//
// BUG 1: apollo_chat resolved to Flash-Lite but dispatched to DeepSeek Pro.
//        The dispatch decision must match the resolved tier model.
// BUG 2: DeepSeek thinking-mode reasoning_content dropped on follow-up turns,
//        causing a hard 400. The message-building bridge must pass it back.

import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveApolloChatDeepseekDispatch, isDeepseekModel } from '../src/chat.js';
import { __sivantsDispatcherTest } from '../src/server.js';

const { geminiBodyToOpenAiRequest, openAiResponseToGeminiResponse } = __sivantsDispatcherTest;

// ─────────────────────────────────────────────────────────────
// BUG 1 — dispatch model must match resolved apollo_chat tier
// ─────────────────────────────────────────────────────────────

test('isDeepseekModel recognizes DeepSeek chat models only', () => {
  assert.equal(isDeepseekModel('deepseek-flash'), true);
  assert.equal(isDeepseekModel('deepseek-v4-flash'), true);
  assert.equal(isDeepseekModel('deepseek-v4-flash-vision-exp'), true);
  assert.equal(isDeepseekModel('deepseek-v4-pro'), true);
  assert.equal(isDeepseekModel('gemini-3.1-flash-lite'), false);
  assert.equal(isDeepseekModel(''), false);
  assert.equal(isDeepseekModel(null), false);
});

test('dispatcher on + resolved Flash-Lite → stays on Gemini (no DeepSeek)', () => {
  const decision = resolveApolloChatDeepseekDispatch({
    apollo: true,
    provider: 'google',
    deepseekSivantsManaged: false,
    dispatcherEnabled: true,
    resolvedApolloChatModel: 'gemini-3.1-flash-lite',
    requestedModel: 'gemini-3.1-flash-lite',
  });
  assert.equal(decision.useDeepseek, false, 'Flash-Lite resolution must NOT dispatch to DeepSeek');
  assert.equal(decision.deepseekModel, null);
});

test('dispatcher on + resolved DeepSeek Flash → DeepSeek with Flash (not Pro)', () => {
  const decision = resolveApolloChatDeepseekDispatch({
    apollo: true,
    provider: 'google',
    deepseekSivantsManaged: false,
    dispatcherEnabled: true,
    resolvedApolloChatModel: 'deepseek-v4-flash',
    requestedModel: 'gemini-3.1-flash-lite',
  });
  assert.equal(decision.useDeepseek, true);
  assert.equal(decision.deepseekModel, 'deepseek-flash', 'must use resolved tier model, never force Pro');
});

test('explicit DeepSeek pick (managed) honors the exact requested model', () => {
  const flash = resolveApolloChatDeepseekDispatch({
    apollo: true,
    provider: 'google',
    deepseekSivantsManaged: true,
    dispatcherEnabled: false,
    resolvedApolloChatModel: 'gemini-3.1-flash-lite',
    requestedModel: 'deepseek-v4-flash',
  });
  assert.equal(flash.useDeepseek, true);
  assert.equal(flash.deepseekModel, 'deepseek-flash');

  const legacyVision = resolveApolloChatDeepseekDispatch({
    apollo: true,
    provider: 'google',
    deepseekSivantsManaged: true,
    dispatcherEnabled: false,
    resolvedApolloChatModel: 'gemini-3.1-flash-lite',
    requestedModel: 'deepseek-v4-flash-vision-exp',
  });
  assert.equal(legacyVision.useDeepseek, true);
  assert.equal(legacyVision.deepseekModel, 'deepseek-flash');

  const pro = resolveApolloChatDeepseekDispatch({
    apollo: true,
    provider: 'google',
    deepseekSivantsManaged: true,
    dispatcherEnabled: false,
    resolvedApolloChatModel: 'gemini-3.1-flash-lite',
    requestedModel: 'deepseek-v4-pro',
  });
  assert.equal(pro.useDeepseek, true);
  assert.equal(pro.deepseekModel, 'deepseek-v4-pro');
});

test('non-apollo or non-google never dispatches to DeepSeek', () => {
  assert.equal(resolveApolloChatDeepseekDispatch({
    apollo: false, provider: 'google', dispatcherEnabled: true, resolvedApolloChatModel: 'deepseek-v4-pro',
  }).useDeepseek, false);
  assert.equal(resolveApolloChatDeepseekDispatch({
    apollo: true, provider: 'anthropic', dispatcherEnabled: true, resolvedApolloChatModel: 'deepseek-v4-pro',
  }).useDeepseek, false);
});

test('dispatcher off + resolved Flash-Lite → Gemini path', () => {
  const decision = resolveApolloChatDeepseekDispatch({
    apollo: true,
    provider: 'google',
    deepseekSivantsManaged: false,
    dispatcherEnabled: false,
    resolvedApolloChatModel: 'gemini-3.1-flash-lite',
    requestedModel: 'gemini-3.1-flash-lite',
  });
  assert.equal(decision.useDeepseek, false);
});

// ─────────────────────────────────────────────────────────────
// BUG 2 — reasoning_content must be passed back to DeepSeek
// ─────────────────────────────────────────────────────────────

test('multi-turn plain chat: prior assistant reasoning_content is passed back', () => {
  const geminiBody = {
    contents: [
      { role: 'user', parts: [{ text: 'hi' }] },
      { role: 'model', parts: [{ text: 'hello' }], reasoning_content: 'thought about greeting' },
      { role: 'user', parts: [{ text: 'again' }] },
    ],
  };
  const openAiBody = geminiBodyToOpenAiRequest('deepseek-v4-pro', geminiBody);
  const assistant = openAiBody.messages.find((m) => m.role === 'assistant');
  assert.ok(assistant, 'assistant message present');
  assert.equal(assistant.reasoning_content, 'thought about greeting',
    'reasoning_content from prior assistant turn must be present on the follow-up request');
});

test('tool round-trip: assistant tool_calls turn carries reasoning_content', () => {
  const geminiBody = {
    tools: [{ functionDeclarations: [{ name: 'foo', parameters: { type: 'object', properties: {} } }] }],
    contents: [
      { role: 'user', parts: [{ text: 'do X' }] },
      { role: 'model', parts: [{ functionCall: { name: 'foo', args: {} } }], reasoning_content: 'plan to call foo' },
      { role: 'user', parts: [{ functionResponse: { name: 'foo', response: { output: 'ok' } } }] },
    ],
  };
  const openAiBody = geminiBodyToOpenAiRequest('deepseek-v4-pro', geminiBody);
  const assistant = openAiBody.messages.find((m) => Array.isArray(m.tool_calls) && m.tool_calls.length > 0);
  assert.ok(assistant, 'assistant tool-call message present');
  assert.equal(assistant.reasoning_content, 'plan to call foo');
});

test('reasoning_content survives the full DeepSeek response → next-request round-trip', () => {
  const openAiResponse = {
    choices: [{ message: { content: 'the answer', reasoning_content: 'chain of thought' } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
  const gemini = openAiResponseToGeminiResponse(openAiResponse, {});
  const content = gemini.candidates[0].content;
  assert.equal(content.reasoning_content, 'chain of thought', 'response bridge must capture reasoning_content');

  // Feed the assistant content back as history for the next turn.
  const nextBody = geminiBodyToOpenAiRequest('deepseek-v4-pro', {
    contents: [
      { role: 'user', parts: [{ text: 'q' }] },
      content,
      { role: 'user', parts: [{ text: 'follow up' }] },
    ],
  });
  const assistant = nextBody.messages.find((m) => m.role === 'assistant');
  assert.equal(assistant.reasoning_content, 'chain of thought');
});
