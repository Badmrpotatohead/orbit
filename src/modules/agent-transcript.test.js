import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { escapeHtml as sharedEscapeHtml } from '../utils/html.js';

function loadTranscript() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
  const source = readFileSync(join(process.cwd(), 'src/modules/agent-transcript.js'), 'utf8')
    .replace(/^import \{ escapeHtml \} from '\.\.\/utils\/html\.js';\s*/, '');
  dom.window.escapeHtml = sharedEscapeHtml;
  dom.window.eval(source);
  return dom.window.AgentTranscript;
}

test('fable assistant thinking and tool_use render compact semantic events', () => {
  const transcript = loadTranscript();
  const semantic = transcript.claudeToAgentEvent({
    type: 'assistant',
    message: {
      content: [
        { type: 'thinking', thinking: 'considering the edit' },
        { type: 'tool_use', id: 'toolu_1', name: 'Write', input: { file_path: 'src/example.js', content: 'x' } },
      ],
    },
  }, '2026-07-02T00:00:00.000Z');

  assert.equal(Array.isArray(semantic), true);
  assert.equal(semantic.some((event) => event.type === 'reasoning' && /considering/.test(event.text)), true);
  assert.equal(semantic.some((event) => event.type === 'tool' && event.name === 'Write'), true);
  assert.equal(semantic.some((event) => event.type === 'patch' && event.paths.includes('src/example.js')), true);
});

test('input_json_delta is bounded metadata, not raw JSON flood', () => {
  const transcript = loadTranscript();
  const semantic = transcript.claudeToAgentEvent({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: 'x'.repeat(6000) },
    },
  }, '2026-07-02T00:00:00.000Z');

  assert.equal(semantic.type, 'meta');
  assert.match(semantic.text, /Tool input streamed/);
  assert.ok(semantic.details.length < 1400);
});

test('unknown fable events render one compact diagnostic line', () => {
  const transcript = loadTranscript();
  const semantic = transcript.claudeToAgentEvent({ type: 'future_fable_event', payload: { huge: 'x'.repeat(2000) } }, '2026-07-02T00:00:00.000Z');

  assert.equal(semantic.type, 'diagnostic');
  assert.match(semantic.text, /Received an unrecognized fable event/);
  assert.doesNotMatch(semantic.text, /\{"type"/);
});

test('task notification closes or updates a tool event semantically', () => {
  const transcript = loadTranscript();
  const semantic = transcript.claudeToAgentEvent({
    type: 'system',
    subtype: 'task_notification',
    tool_name: 'Write',
    message: 'Write completed',
  }, '2026-07-02T00:00:00.000Z');

  assert.equal(semantic.type, 'tool');
  assert.equal(semantic.status, 'Succeeded');
  assert.equal(semantic.name, 'Write');
});
