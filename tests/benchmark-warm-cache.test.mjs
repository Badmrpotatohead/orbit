// Anthropic prompt caching for warm-context benchmark runs (#3862 follow-up).
//
// Nothing set Anthropic `cache_control` before this: every run of a warm
// fan-out paid full input price for the identical preload prefix. This file
// proves:
//   • the Anthropic wire body carries `cache_control` on the preload block
//     only, with the task text in a separate block after it;
//   • non-Anthropic conversions (OpenAI, Gemini, an OpenAI-compatible
//     provider) never see `cache_control` and stay valid, byte-identical
//     bodies to what they sent before the marker existed;
//   • a cold run (no preload) is completely unaffected;
//   • chat.js's Anthropic streaming path passes cache_read/cache_creation
//     usage through, and folds them into `usage.input` so the full-prompt
//     token count — and therefore imputed cost, tokens × public rate — never
//     shrinks just because a call happened to hit the cache.
import './helpers/ai-access-test-gate.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { withWarmContext } from '../src/benchmark-warm-context.js';
import { convertProviderMessages, buildProviderRequestBody } from '../src/provider-message-format.js';
import { callModel } from '../src/benchmark-egress.js';
import { chatOnce } from '../src/chat.js';

const preload = { text: 'PRELOAD-TEXT\n', estimatedTokens: 3, targetTokens: 50_000, fileCount: 2, digest: 'd1' };

function warmMessages(taskContent = 'Fix the bug.') {
  return withWarmContext([{ role: 'user', content: taskContent }], preload);
}

// ── 1. Anthropic: cache_control on the preload block only ──────────────────

test('Anthropic conversion places cache_control on the preload block only', () => {
  const [apiMessage] = convertProviderMessages('anthropic', warmMessages());
  assert.equal(apiMessage.role, 'user');
  assert.equal(apiMessage.content.length, 2, 'preload block + task block');

  const [preloadBlock, taskBlock] = apiMessage.content;
  assert.equal(preloadBlock.type, 'text');
  assert.equal(preloadBlock.text, 'PRELOAD-TEXT\n');
  assert.deepEqual(preloadBlock.cache_control, { type: 'ephemeral' });
  assert.equal(Object.hasOwn(preloadBlock, 'cacheBreakpoint'), false, 'the internal marker never reaches the wire body');

  assert.equal(taskBlock.type, 'text');
  assert.equal(taskBlock.text, 'Fix the bug.');
  assert.equal(Object.hasOwn(taskBlock, 'cache_control'), false, 'only the preload block is a cache breakpoint');
});

test('Anthropic request body built from a warm run carries exactly one cache breakpoint', () => {
  const body = buildProviderRequestBody('anthropic', {
    model: 'claude-sonnet-5',
    providerMessages: convertProviderMessages('anthropic', warmMessages()),
    systemPrompt: 'You are a helpful assistant.',
    stream: false,
  });
  const cacheBreakpoints = body.messages
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((part) => part.cache_control);
  assert.equal(cacheBreakpoints.length, 1);
  assert.deepEqual(cacheBreakpoints[0].cache_control, { type: 'ephemeral' });
  assert.equal(cacheBreakpoints[0].text, 'PRELOAD-TEXT\n');
});

// ── 2. Non-Anthropic: marker dropped, body stays plain text ────────────────

test('OpenAI conversion drops the marker and flattens back to a plain string, unchanged from a cold body', () => {
  const warmApi = convertProviderMessages('openai', warmMessages());
  assert.equal(warmApi[0].content, 'PRELOAD-TEXT\nFix the bug.', 'same concatenation as before the marker existed');
  assert.equal(typeof warmApi[0].content, 'string');

  const coldApi = convertProviderMessages('openai', [{ role: 'user', content: 'Fix the bug.' }]);
  assert.equal(coldApi[0].content, 'Fix the bug.');

  const body = buildProviderRequestBody('openai', {
    model: 'gpt-5', providerMessages: warmApi, systemPrompt: 'sys', stream: false,
  });
  assert.equal(JSON.stringify(body).includes('cache_control'), false);
  assert.equal(JSON.stringify(body).includes('cacheBreakpoint'), false);
});

test('Gemini conversion drops the marker; multi-part text collapses to one part, unchanged from a cold body', () => {
  const warmApi = convertProviderMessages('google', warmMessages());
  assert.equal(warmApi[0].parts.length, 1);
  assert.equal(warmApi[0].parts[0].text, 'PRELOAD-TEXT\nFix the bug.');
  assert.equal(JSON.stringify(warmApi).includes('cache_control'), false);
  assert.equal(JSON.stringify(warmApi).includes('cacheBreakpoint'), false);
});

test('an OpenAI-compatible provider (deepseek) drops the marker and stays a valid, plain-text body', () => {
  const warmApi = convertProviderMessages('deepseek', warmMessages());
  assert.equal(warmApi[0].content, 'PRELOAD-TEXT\nFix the bug.');
  const body = buildProviderRequestBody('deepseek', {
    model: 'deepseek-chat', providerMessages: warmApi, systemPrompt: 'sys', stream: false,
  });
  assert.equal(JSON.stringify(body).includes('cache_control'), false);
});

test('a message with an attached image still carries the preload marker through per-part mapping', () => {
  const messages = withWarmContext(
    [{ role: 'user', content: [{ type: 'text', text: 'Fix the bug.' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] }],
    preload,
  );
  const anthropicParts = convertProviderMessages('anthropic', messages)[0].content;
  assert.equal(anthropicParts[0].cache_control?.type, 'ephemeral');
  assert.equal(anthropicParts[1].cache_control, undefined);
  assert.equal(anthropicParts[2].type, 'image');

  // Non-anthropic: an image in the message means it is NOT text-only, so it
  // still maps per-part (unaffected by the flatten path) and the marker is
  // still dropped.
  const openaiParts = convertProviderMessages('openai', messages)[0].content;
  assert.equal(JSON.stringify(openaiParts).includes('cacheBreakpoint'), false);
  assert.ok(openaiParts.some((p) => p.type === 'image_url'));
});

// ── 3. A cold run is unchanged ──────────────────────────────────────────────

test('withWarmContext with no preload leaves messages untouched (cold run)', () => {
  const messages = [{ role: 'user', content: 'Fix the bug.' }];
  // Same object reference back out — no needless clone, and definitely no marker.
  assert.equal(withWarmContext(messages, null), messages);
  assert.equal(withWarmContext(messages, undefined), messages);
});

// ── 4. Cache usage reported end to end, without inflating or shrinking `input` ──

function anthropicSSE({ inputTokens, cacheRead, cacheCreation, outputTokens, text }) {
  const lines = [
    `data: ${JSON.stringify({ type: 'message_start', message: { usage: {
      input_tokens: inputTokens, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheCreation,
    } } })}`,
    '',
    `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text } })}`,
    '',
    `data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: outputTokens } })}`,
    '',
    `data: ${JSON.stringify({ type: 'message_stop' })}`,
    '',
  ];
  return lines.join('\n');
}

async function withAnthropicStream(sseBody, callback) {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return new Response(sseBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  try {
    return await callback(requests);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('chatOnce sums input_tokens + cache_read + cache_creation into usage.input and passes the raw cache fields through', async () => {
  const sse = anthropicSSE({ inputTokens: 50, cacheRead: 100_000, cacheCreation: 248, outputTokens: 12, text: 'ok' });
  await withAnthropicStream(sse, async (requests) => {
    const result = await chatOnce({
      provider: 'anthropic', model: 'claude-sonnet-5', apiKey: 'test-anthropic-key',
      messages: warmMessages(),
    });
    assert.equal(result.text, 'ok');
    // 50 (post-breakpoint) + 100000 (served from cache) + 248 (written to cache)
    // = the full prompt, same as an uncached run would have reported as input_tokens alone.
    assert.deepEqual(result.usage, {
      input: 100_298, output: 12, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 248,
    });

    const body = JSON.parse(requests[0].options.body);
    const cacheBreakpoints = body.messages
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((part) => part.cache_control);
    assert.equal(cacheBreakpoints.length, 1);
  });
});

test('a cold chatOnce call (no cache fields on the wire) reports the same usage.input as before caching existed', async () => {
  const sse = anthropicSSE({ inputTokens: 42, cacheRead: 0, cacheCreation: 0, outputTokens: 7, text: 'ok' });
  await withAnthropicStream(sse, async () => {
    const result = await chatOnce({
      provider: 'anthropic', model: 'claude-sonnet-5', apiKey: 'test-anthropic-key',
      messages: [{ role: 'user', content: 'Fix the bug.' }],
    });
    assert.deepEqual(result.usage, {
      input: 42, output: 7, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
    });
  });
});

test('benchmark egress reports cached tokens and keeps `input` as the full uncached-equivalent prompt size', async () => {
  const sse = anthropicSSE({ inputTokens: 50, cacheRead: 100_000, cacheCreation: 248, outputTokens: 12, text: 'ok' });
  await withAnthropicStream(sse, async () => {
    const result = await callModel({
      provider: 'anthropic', model: 'claude-sonnet-5', apiKey: 'test-anthropic-key',
      messages: warmMessages(),
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.usage.input, 100_298, 'imputed cost (tokens × public rate) must see the full prompt, not the cache-discounted remainder');
    assert.equal(result.usage.output, 12);
    assert.equal(result.usage.cached, 100_000, 'cache_read_input_tokens surfaces as the normalized `cached` field');
  });
});
