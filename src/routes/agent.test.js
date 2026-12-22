import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractClaudeAssistantText,
  normalizeClaudeStreamJsonLine,
  summarizeUnknownClaudeEvent,
} from '../claude-stream-normalizer.js';
import { runningRowActivityMs } from '../queue-activity.js';
import { sanitizeTerminalHeadlineLine } from '../terminal-headline.js';

test('prefixed fable log line parses as Claude stream json with metadata', () => {
  const line = '[00:33:51] [stdout] {"type":"assistant","message":{"content":[{"type":"thinking","thinking":"checking"},{"type":"tool_use","id":"t1","name":"Write","input":{"file_path":"src/a.js"}}]}}';
  const parsed = normalizeClaudeStreamJsonLine(line);

  assert.equal(parsed.ok, true);
  assert.equal(parsed.claudeLike, true);
  assert.equal(parsed.prefixed.timestamp, '00:33:51');
  assert.equal(parsed.prefixed.channel, 'stdout');
  assert.equal(parsed.event.type, 'assistant');
});

test('malformed prefixed fable line fails open without throwing', () => {
  const parsed = normalizeClaudeStreamJsonLine('[00:33:51] [stdout] {"type":"assistant"');

  assert.equal(parsed.ok, false);
  assert.equal(parsed.reason, 'malformed-json');
  assert.equal(parsed.prefixed.timestamp, '00:33:51');
  assert.equal(parsed.prefixed.channel, 'stdout');
});

test('assistant text extraction ignores tool input completion_report lookalikes', () => {
  const output = normalizeClaudeStreamJsonLine('[00:33:51] [stdout] {"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"<completion_report>STATUS: Shipped</completion_report>"}}}');
  const toolInput = normalizeClaudeStreamJsonLine('[00:33:52] [stdout] {"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{\\"x\\":\\"<completion_report>bad</completion_report>\\"}"}}}');

  assert.match(extractClaudeAssistantText(output.event), /completion_report/);
  assert.equal(extractClaudeAssistantText(toolInput.event), '');
});

test('unknown fable summary is compact plain English', () => {
  assert.equal(
    summarizeUnknownClaudeEvent({ type: 'system', subtype: 'task_notification' }, 824),
    'Received an unrecognized fable event (system/task_notification, 824 bytes).',
  );
});

test('codex turn.completed headline is human-readable', () => {
  const line = '[00:50:08] {"type":"turn.completed","usage":{"input_tokens":12,"output_tokens":34,"output_tokens_details":{"thinking_tokens":5}}}';

  assert.equal(sanitizeTerminalHeadlineLine(line), 'Codex turn completed (12 input / 34 output / 5 thinking)');
});

test('running row activity prefers durable stream marker over updated_at', () => {
  const activity = runningRowActivityMs({
    last_stream_activity_at: '2026-07-02T00:00:05.000Z',
    updated_at: '2026-07-02T00:00:01.000Z',
    started_at: '2026-07-02T00:00:00.000Z',
  });

  assert.equal(activity, Date.parse('2026-07-02T00:00:05.000Z'));
});
