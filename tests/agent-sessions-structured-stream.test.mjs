// Agent Sessions — structured stream decoder fixtures.
//
// The decoder is the one place a hostile or merely broken agent stream reaches Orbit,
// so these tests are written from the attacker's side as much as the happy path: an
// unterminated megabyte, a truncated object that would parse, a `control_request` that
// is not a permission ask, a stream that dies mid-line.
//
// The event shapes are taken from the real captured stream in
// context/audits/audit-017-agent-sessions-structured-stream-spike.md.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STRUCTURED_KINDS,
  carriesRenderableContent,
  classifyStructuredEvent,
  createStructuredStreamDecoder,
  readBillingPosture,
  readMessageBlocks,
  readRateLimitFacts,
} from '../src/agent-sessions/structured-stream.js';

const ASK = {
  type: 'control_request',
  request_id: '51409ad7-aaaa-bbbb-cccc-000000000001',
  request: {
    subtype: 'can_use_tool',
    tool_name: 'Write',
    display_name: 'Write',
    description: 'probe.txt',
    input: { file_path: 'C:/tmp/probe.txt', content: 'hello\n' },
    permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
    tool_use_id: 'toolu_01163',
  },
};

test('the measured event inventory classifies into the closed vocabulary', () => {
  const cases = [
    [{ type: 'system', subtype: 'init', apiKeySource: 'none' }, STRUCTURED_KINDS.INIT],
    [{ type: 'system', subtype: 'post_turn_summary' }, STRUCTURED_KINDS.STATUS],
    [{ type: 'rate_limit_event', rate_limit_info: {} }, STRUCTURED_KINDS.RATE_LIMIT],
    [{ type: 'stream_event', event: { type: 'content_block_delta' } }, STRUCTURED_KINDS.DELTA],
    [{ type: 'assistant' }, STRUCTURED_KINDS.ASSISTANT],
    [{ type: 'user' }, STRUCTURED_KINDS.USER],
    [ASK, STRUCTURED_KINDS.PERMISSION_ASK],
    [{ type: 'result', subtype: 'success' }, STRUCTURED_KINDS.RESULT],
  ];
  for (const [event, kind] of cases) {
    assert.equal(classifyStructuredEvent(event).kind, kind, `expected ${kind}`);
  }
});

test('a control_request that is not can_use_tool is never flagged as a permission ask', () => {
  // The whole point of `permissionAsk` being a separate boolean rather than a type
  // check at the call site: an `interrupt` must not reach the permission register,
  // where it would be refused as malformed but only after being treated as an ask.
  const interrupt = { type: 'control_request', request_id: 'r2', request: { subtype: 'interrupt' } };
  const classified = classifyStructuredEvent(interrupt);
  assert.equal(classified.kind, STRUCTURED_KINDS.CONTROL);
  assert.equal(classified.permissionAsk, false);
  assert.equal(classifyStructuredEvent(ASK).permissionAsk, true);
});

test('non-objects and unknown types are classified, never thrown on', () => {
  for (const value of [null, undefined, 42, 'text', [1, 2, 3], true]) {
    assert.equal(classifyStructuredEvent(value).kind, STRUCTURED_KINDS.MALFORMED);
  }
  assert.equal(classifyStructuredEvent({ type: 'something_new' }).kind, STRUCTURED_KINDS.UNKNOWN);
});

test('lines split across chunk boundaries reassemble into one event', () => {
  const decoder = createStructuredStreamDecoder();
  const line = `${JSON.stringify(ASK)}\n`;
  const half = Math.floor(line.length / 2);
  assert.deepEqual(decoder.push(line.slice(0, half)), []);
  const events = decoder.push(line.slice(half));
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, STRUCTURED_KINDS.PERMISSION_ASK);
  assert.equal(events[0].event.request.input.file_path, 'C:/tmp/probe.txt');
});

test('malformed JSON is reported without a payload and does not stop the stream', () => {
  const decoder = createStructuredStreamDecoder();
  const events = decoder.push(`{not json\n${JSON.stringify({ type: 'assistant' })}\n`);
  assert.equal(events.length, 2);
  assert.equal(events[0].kind, STRUCTURED_KINDS.MALFORMED);
  // No agent-chosen bytes ride out with a malformed line — a caller that logged the
  // event would otherwise be logging attacker-controlled text into Orbit diagnostics.
  assert.equal(events[0].event, null);
  assert.equal(events[1].kind, STRUCTURED_KINDS.ASSISTANT);
});

test('an oversized line is dropped whole, and the decoder resynchronises after it', () => {
  const decoder = createStructuredStreamDecoder({ maxLineBytes: 512 });
  // An unterminated line past the cap. Nothing may be parsed out of it — in
  // particular, a truncated prefix that happened to be valid JSON would be an event
  // the agent never actually sent.
  const overflow = decoder.push(`{"type":"assistant","text":"${'a'.repeat(1024)}`);
  assert.equal(overflow.length, 1);
  assert.equal(overflow[0].kind, STRUCTURED_KINDS.OVERSIZED);
  assert.equal(decoder.state.buffered, 0);

  // The remainder of the abandoned line, then a real event. Only the real one survives.
  const after = decoder.push(`more junk that was part of the giant line\n${JSON.stringify({ type: 'result', subtype: 'success' })}\n`);
  assert.equal(after.length, 1);
  assert.equal(after[0].kind, STRUCTURED_KINDS.RESULT);
});

test('a truncated object at end of stream is dropped, never parsed', () => {
  const decoder = createStructuredStreamDecoder();
  // `{"type":"result"` alone is not valid JSON, but the danger this guards is the
  // general case: a partial line is incomplete by definition, so nothing is derived
  // from it and no event is fabricated.
  decoder.push('{"type":"result","subtype":"suc');
  const flushed = decoder.end();
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].kind, STRUCTURED_KINDS.MALFORMED);
  assert.equal(flushed[0].event, null);
  assert.equal(flushed[0].reason, 'stream-ended-mid-line');
});

test('blank lines and a clean end produce nothing', () => {
  const decoder = createStructuredStreamDecoder();
  assert.deepEqual(decoder.push('\n\n   \n'), []);
  assert.deepEqual(decoder.end(), []);
  assert.equal(decoder.state.counters.lines, 0);
});

test('the rate-limit facts a Session must be able to explain are lifted out', () => {
  // audit-017 section 2.2: overageStatus "rejected" means a hit limit REFUSES rather
  // than silently spending money, which is a Session state the UI has to explain.
  const facts = readRateLimitFacts({
    type: 'rate_limit_event',
    rate_limit_info: { rateLimitType: 'five_hour', status: 'allowed', overageStatus: 'rejected' },
  });
  assert.equal(facts.rateLimitType, 'five_hour');
  assert.equal(facts.refusesRatherThanSpends, true);
  assert.equal(readRateLimitFacts({ type: 'rate_limit_event' }), null);
});

test('the subscription claim requires both signals, not either one', () => {
  const init = { type: 'system', subtype: 'init', apiKeySource: 'none' };
  const limit = { type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour' } };
  assert.equal(readBillingPosture(init, limit).readsAsSubscription, true);
  // One signal alone is a guess, and this is a claim the product makes to the user.
  assert.equal(readBillingPosture(init, null).readsAsSubscription, false);
  assert.equal(readBillingPosture({ apiKeySource: 'env' }, limit).readsAsSubscription, false);
});

// ── Per-tool-call structure (what the conversation surface's tool cards need) ──

const ASSISTANT_WITH_TOOL = {
  type: 'assistant',
  message: {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Let me look at that file.' },
      { type: 'tool_use', id: 'toolu_01163', name: 'Read', input: { file_path: 'C:/tmp/a.txt' } },
      { type: 'tool_use', id: 'toolu_01164', name: 'Write', input: { file_path: 'C:/tmp/b.txt', content: 'x' } },
    ],
  },
};

test('prose and tool calls are separated, and arguments are handed back unread', () => {
  const blocks = readMessageBlocks(ASSISTANT_WITH_TOOL);
  assert.equal(blocks.role, 'assistant');
  assert.deepEqual([...blocks.text], ['Let me look at that file.']);
  assert.equal(blocks.toolUses.length, 2);
  assert.equal(blocks.toolUses[0].name, 'Read');
  // Verbatim. A decoder that summarised a tool's arguments would be one step from a
  // decoder that summarised them wrong.
  assert.deepEqual(blocks.toolUses[0].input, { file_path: 'C:/tmp/a.txt' });
});

test('a tool result correlates to its call by the id all three surfaces share', () => {
  // The same value appears as a tool_use `id`, a tool_result `tool_use_id`, and a
  // permission ask's `toolUseId` — which is how an approval card, a tool card and its
  // output line up without anything guessing.
  const result = readMessageBlocks({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_01163', is_error: false, content: 'file contents' }],
    },
  });
  assert.equal(result.toolResults.length, 1);
  assert.equal(result.toolResults[0].toolUseId, 'toolu_01163');
  assert.equal(result.toolResults[0].toolUseId, ASSISTANT_WITH_TOOL.message.content[1].id);
  assert.equal(result.toolResults[0].isError, false);
});

test("whether a tool failed is the agent's flag, never Orbit's inference", () => {
  const failed = readMessageBlocks({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'boom' }] },
  });
  assert.equal(failed.toolResults[0].isError, true);
  // Absent is not true. Anything other than an explicit `true` is not an error.
  const unmarked = readMessageBlocks({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'fine' }] },
  });
  assert.equal(unmarked.toolResults[0].isError, false);
});

test('malformed or absent content never throws and never invents blocks', () => {
  for (const event of [null, {}, { message: null }, { message: { content: 'not an array' } },
    { message: { content: [null, 42, 'text', { type: 'unknown_block' }] } }]) {
    const blocks = readMessageBlocks(event);
    assert.equal(blocks.text.length, 0);
    assert.equal(blocks.toolUses.length, 0);
    assert.equal(blocks.toolResults.length, 0);
  }
});

test('renderability is answered once here, not re-decided by every consumer', () => {
  assert.equal(carriesRenderableContent(classifyStructuredEvent(ASSISTANT_WITH_TOOL)), true);
  assert.equal(carriesRenderableContent(classifyStructuredEvent(ASK)), true);
  // Protocol bookkeeping a person has no use for.
  assert.equal(carriesRenderableContent(classifyStructuredEvent({ type: 'system', subtype: 'init' })), false);
  assert.equal(carriesRenderableContent(classifyStructuredEvent({ type: 'assistant', message: { role: 'assistant', content: [] } })), false);
  assert.equal(carriesRenderableContent(null), false);
});

test('the decoder does not name a tool card — that is rendering', () => {
  // The design's labels ("Read 2 files", "Changed 2 files +8 -15") are product copy.
  // Composing them here would put copy in a decoder, the same mistake as inventing
  // rate-limit prose in the runtime.
  const blocks = readMessageBlocks(ASSISTANT_WITH_TOOL);
  const serialised = JSON.stringify(blocks);
  assert.equal(/Read 2 files|Changed \d+ files/.test(serialised), false);
  for (const use of blocks.toolUses) {
    assert.deepEqual(Object.keys(use).sort(), ['input', 'name', 'toolUseId']);
  }
});
