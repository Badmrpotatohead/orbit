// Tests for src/modules/agent-transcript.js
// Covers: heuristic mapper, safe truncation, model isolation, failed-event visibility, args metadata.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeHtml } from '../src/utils/html.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Load the browser-side IIFE into a fake window so window.AgentTranscript is populated.
function loadModule() {
  const src = readFileSync(resolve(__dirname, '../src/modules/agent-transcript.js'), 'utf8')
    .replace(/^import \{ escapeHtml \} from '\.\.\/utils\/html\.js';\s*/, '');
  const fakeWindow = {};
  // eslint-disable-next-line no-new-func
  new Function('window', 'escapeHtml', src)(fakeWindow, escapeHtml);
  return fakeWindow.AgentTranscript;
}

const AT = loadModule();

test('#6297 unknown Claude events surface the raw diagnostic that was computed for them', () => {
  const event = AT.claudeToAgentEvent({ type: 'future_protocol_event', detail: 'keep me' }, 123);
  assert.equal(event.title, 'Claude stream diagnostic');
  assert.match(event.text, /future_protocol_event/);
  assert.match(event.text, /keep me/);
});

// ---------------------------------------------------------------------------
// 1. Heuristic mapper — semantic label extraction
// ---------------------------------------------------------------------------
function renderTool(name, input, agent = 'claude') {
  const evt = AT.makeEvent({ agent, type: 'tool', status: 'Succeeded', name, input });
  return AT.renderAgentEventHtml(evt);
}

test('ctx_read with path only shows "Read src/server.js"', () => {
  const html = renderTool('mcp__lean-ctx__ctx_read', { path: '/proj/src/server.js' });
  assert.match(html, /Read src\/server\.js/);
});

test('ctx_read with lines mode shows range in title', () => {
  const html = renderTool('mcp__lean-ctx__ctx_read', { path: '/proj/src/server.js', mode: 'lines:78-100' });
  assert.match(html, /Read src\/server\.js: 78-100/);
});

test('ctx_search with pattern and path', () => {
  const html = renderTool('mcp__lean-ctx__ctx_search', { pattern: 'mountAgentRoutes', path: '/proj/src' });
  // shortPath('/proj/src') → 'proj/src' (last 2 segments); quotes are HTML-escaped to &quot;
  assert.match(html, /Search &quot;mountAgentRoutes&quot; in proj\/src/);
});

test('ctx_search long pattern is capped at 35 chars with ellipsis', () => {
  const longPat = 'a'.repeat(50);
  const html = renderTool('mcp__lean-ctx__ctx_search', { pattern: longPat });
  // 35 a's followed by ellipsis; quotes HTML-escaped
  assert.match(html, /Search &quot;a{35}…&quot;/);
});

test('orbit_read_file with path shows filename', () => {
  const html = renderTool('mcp__claude_ai_Orbit__orbit_read_file', { path: '/proj/CLAUDE.md' });
  assert.match(html, /Read .*CLAUDE\.md/);
});

test('orbit_git_diff without path falls back to "Git Diff"', () => {
  const html = renderTool('mcp__claude_ai_Orbit__orbit_git_diff', {});
  assert.match(html, /Git Diff/);
});

test('orbit_get_completions with project and count', () => {
  const html = renderTool('mcp__claude_ai_Orbit__orbit_get_completions', { project: 'orbit', count: 5 });
  assert.match(html, /Get Completions.*orbit/);
});

test('JSON-stringified input is parsed for heuristic extraction', () => {
  const input = JSON.stringify({ path: '/proj/src/queue.js', mode: 'lines:10-50' });
  const html = renderTool('mcp__lean-ctx__ctx_read', input);
  assert.match(html, /Read .*queue\.js/);
  assert.match(html, /10-50/);
});

// ---------------------------------------------------------------------------
// 2. Model isolation — Codex/Gemini tools not affected by heuristic mapper
// ---------------------------------------------------------------------------
test('Codex tool preserves raw name, not heuristic path', () => {
  const evt = AT.makeEvent({
    agent: 'codex', type: 'tool', status: 'Succeeded',
    name: 'mcp__lean-ctx__ctx_read', input: { path: '/proj/src/server.js' },
  });
  const html = AT.renderAgentEventHtml(evt);
  // Must render a block, and the title must NOT be the heuristic "Read src/server.js"
  assert.ok(html.includes('agent-transcript-block'), 'renders a block');
  assert.doesNotMatch(html, /agent-transcript-title[^>]*>Read src\/server\.js/);
});

test('Gemini tool preserves raw name in rendered output', () => {
  const evt = AT.makeEvent({
    agent: 'gemini', type: 'tool', status: 'Succeeded',
    name: 'orbit_read_file', input: { path: '/proj/context/roadmap.md' },
  });
  const html = AT.renderAgentEventHtml(evt);
  assert.ok(html.includes('agent-transcript-block'), 'renders a block');
  assert.match(html, /orbit_read_file/);
});

// ---------------------------------------------------------------------------
// 3. Safe truncation — multi-byte / surrogate pair boundary safety
// ---------------------------------------------------------------------------
test('safeStringify does not split a UTF-16 surrogate pair at the truncation boundary', () => {
  const emoji = '😀'; // U+1F600 — two JS chars (high + low surrogate)
  const limit = 128 * 1024;
  // Place the emoji so the high surrogate is exactly at the boundary
  const base = 'x'.repeat(limit - 1); // 131071 chars
  const input = base + emoji;         // high surrogate at limit-1, low at limit
  const result = AT.safeStringify(input);
  const truncMarker = '\n[Orbit truncated';
  const truncIdx = result.indexOf(truncMarker);
  assert.ok(truncIdx >= 0, 'truncation marker present');
  const lastChar = result.charCodeAt(truncIdx - 1);
  assert.ok(
    !(lastChar >= 0xD800 && lastChar <= 0xDBFF),
    `dangling high surrogate at truncation point (got 0x${lastChar.toString(16)})`
  );
});

test('safeStringify preserves strings well under the limit', () => {
  const s = 'hello world 🌍';
  assert.equal(AT.safeStringify(s), s);
});

// ---------------------------------------------------------------------------
// 4. Failed tool calls remain visible (never auto-collapsed)
// ---------------------------------------------------------------------------
test('failed tool with large output renders as open <details>', () => {
  const bigOutput = 'error line\n'.repeat(200); // > 30 lines & > 4096 chars
  const evt = AT.makeEvent({
    agent: 'claude', type: 'tool', status: 'Failed', failed: true,
    name: 'mcp__lean-ctx__ctx_read', output: bigOutput,
  });
  const html = AT.renderAgentEventHtml(evt);
  assert.match(html, /<details[^>]*\bopen\b/, 'failed event must be open (not collapsed)');
});

test('succeeded tool with large output is collapsed by default', () => {
  const bigOutput = 'ok line\n'.repeat(200);
  const evt = AT.makeEvent({
    agent: 'claude', type: 'tool', status: 'Succeeded', failed: false,
    name: 'mcp__lean-ctx__ctx_read', output: bigOutput,
  });
  const html = AT.renderAgentEventHtml(evt);
  assert.doesNotMatch(
    html, /<details[^>]*agent-transcript-block[^>]*\bopen\b/,
    'large succeeded output must be collapsed'
  );
});

test('failed status text is present in summary regardless of collapse state', () => {
  const bigOutput = 'error\n'.repeat(200);
  const evt = AT.makeEvent({
    agent: 'claude', type: 'tool', status: 'Failed', failed: true,
    name: 'mcp__lean-ctx__ctx_read', output: bigOutput,
  });
  const html = AT.renderAgentEventHtml(evt);
  assert.match(html, /agent-transcript-status[^>]*>Failed</);
});

// ---------------------------------------------------------------------------
// 5. JSON args are moved to metadata block and escaped
// ---------------------------------------------------------------------------
test('tool input renders an Args collapsible block', () => {
  const evt = AT.makeEvent({
    agent: 'claude', type: 'tool', status: 'Succeeded',
    name: 'mcp__lean-ctx__ctx_read',
    input: { path: '/proj/src/server.js', mode: 'full' },
    output: 'file contents here',
  });
  const html = AT.renderAgentEventHtml(evt);
  assert.match(html, /agent-transcript-args-meta/, 'args metadata block present');
  assert.match(html, />Args</, 'Args label present');
});

test('Args block is absent when input is empty', () => {
  const evt = AT.makeEvent({
    agent: 'claude', type: 'tool', status: 'Succeeded',
    name: 'mcp__lean-ctx__ctx_read', input: '', output: 'some output',
  });
  const html = AT.renderAgentEventHtml(evt);
  assert.doesNotMatch(html, /agent-transcript-args-meta/);
});

test('raw JSON in args with XSS payload is HTML-escaped', () => {
  const evt = AT.makeEvent({
    agent: 'claude', type: 'tool', status: 'Succeeded',
    name: 'mcp__lean-ctx__ctx_search',
    input: { pattern: '<script>alert(1)</script>' },
    output: '',
  });
  const html = AT.renderAgentEventHtml(evt);
  assert.doesNotMatch(html, /<script>/, 'raw <script> must not appear in output');
  assert.match(html, /&lt;script&gt;/, 'angle brackets must be HTML-escaped');
});
