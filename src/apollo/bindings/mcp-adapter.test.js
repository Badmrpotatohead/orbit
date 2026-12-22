// ============================================================
// Orbit — Apollo MCP Envelope Adapter tests (Phase 8b, #2310)
// ============================================================
// Run via: node --test src/apollo/bindings/mcp-adapter.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyTransportError,
  logApolloMcp,
  processMCPContentBlocks,
  callMCPTool,
} from './mcp-adapter.js';

// ── classifyTransportError ───────────────────────────────────────────────────

test('classifyTransportError maps node error codes', () => {
  assert.equal(classifyTransportError({ code: 'ECONNREFUSED' }), 'transport_refused');
  assert.equal(classifyTransportError({ code: 'ENOTFOUND' }), 'transport_dns');
  assert.equal(classifyTransportError({ code: 'EAI_AGAIN' }), 'transport_dns');
  assert.equal(classifyTransportError({ code: 'ETIMEDOUT' }), 'transport_timeout');
  assert.equal(classifyTransportError({ name: 'AbortError' }), 'transport_timeout');
  assert.equal(classifyTransportError({ message: 'weird' }), 'transport_unknown');
  assert.equal(classifyTransportError(null), 'transport_unknown');
});

// ── processMCPContentBlocks ──────────────────────────────────────────────────

test('binary blocks are replaced with an omission placeholder', () => {
  const { data } = processMCPContentBlocks(
    [{ type: 'image', data: 'BASE64...' }, { type: 'text', text: 'hi' }], 10 * 1024);
  assert.equal(data[0]._omitted, true);
  assert.equal(data[0].type, 'image');
  assert.ok(!('data' in data[0]), 'binary payload must not pass through');
  assert.equal(data[1].text, 'hi');
});

test('a single oversized text block is capped', () => {
  const big = 'z'.repeat(9000);
  const { data } = processMCPContentBlocks([{ type: 'text', text: big }], 100 * 1024);
  assert.ok(data[0].text.endsWith(' [truncated]'));
  assert.ok(data[0].text.length < big.length);
});

test('aggregate truncation fires when the byte budget is exceeded', () => {
  const blocks = Array.from({ length: 5 }, () => ({ type: 'text', text: 'a'.repeat(500) }));
  const { data, wasTruncated } = processMCPContentBlocks(blocks, 1024); // 1KB budget
  assert.equal(wasTruncated, true);
  assert.equal(data[data.length - 1]._truncated, true);
});

test('within-budget content is not flagged truncated', () => {
  const { wasTruncated } = processMCPContentBlocks([{ type: 'text', text: 'small' }], 10 * 1024);
  assert.equal(wasTruncated, false);
});

// ── logApolloMcp ─────────────────────────────────────────────────────────────

test('logApolloMcp emits the [apollo-mcp] prefix and spec fields', () => {
  let line = '';
  logApolloMcp('mcp.gmail.readInbox', 'ok', { tier: 'read', duration: 1200 }, (m) => { line = m; });
  assert.ok(line.startsWith('[apollo-mcp] mcp.gmail.readInbox'));
  assert.ok(line.includes('tier=read'));
  assert.ok(line.includes('status=ok'));
  assert.ok(line.includes('duration=1.2s'));
});

test('logApolloMcp distinguishes transport from tool failures', () => {
  let transportLine = '';
  let toolLine = '';
  logApolloMcp('mcp.x.y', 'failed_recoverable',
    { tier: 'read', failureKind: 'transport', reason: 'transport_timeout' }, (m) => { transportLine = m; });
  logApolloMcp('mcp.x.y', 'failed_recoverable',
    { tier: 'read', failureKind: 'tool', reason: 'card_declined' }, (m) => { toolLine = m; });
  assert.ok(transportLine.includes('failure_kind=transport'));
  assert.ok(toolLine.includes('failure_kind=tool'));
  assert.notEqual(transportLine, toolLine);
});

test('logApolloMcp truncates server-controlled reason strings to 200 chars', () => {
  let line = '';
  logApolloMcp('mcp.x.y', 'failed_recoverable',
    { tier: 'read', failureKind: 'tool', reason: 'E'.repeat(900) }, (m) => { line = m; });
  const reasonPart = line.split('reason=')[1].split(' truncated=')[0].split(' duration=')[0];
  assert.ok(reasonPart.length <= 200, `reason was ${reasonPart.length} chars`);
});

// ── callMCPTool ──────────────────────────────────────────────────────────────

const BINDING = {
  name: 'mcp.gmail.readInbox', tier: 'read', affectsProduction: false,
  destructive: false, batchable: true, maxResultKb: 10, hasSuspiciousText: false,
  _mcpMeta: { connectionId: 'c1', serverName: 'gmail', toolName: 'readInbox' },
};

test('callMCPTool ok path returns raw data and a NULL summary', async () => {
  const fakeManager = {
    async callTool() { return { content: [{ type: 'text', text: '3 unread' }] }; },
  };
  const out = await callMCPTool(BINDING, {}, fakeManager);
  assert.equal(out.status, 'ok');
  assert.equal(out.summary, null, 'adapter must never pre-generate a summary');
  assert.equal(out.data[0].text, '3 unread');
  assert.equal(out._truncated, false);
});

test('callMCPTool forwards the abort signal to the MCP connection manager', async () => {
  const ac = new AbortController();
  let receivedSignal = null;
  const fakeManager = {
    async callTool(_connectionId, _toolName, _params, _timeoutMs, options) {
      receivedSignal = options?.signal || null;
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  };

  const out = await callMCPTool(BINDING, {}, fakeManager, { signal: ac.signal });
  assert.equal(out.status, 'ok');
  assert.equal(receivedSignal, ac.signal);
});

test('callMCPTool surfaces a tool-level error as failed_recoverable', async () => {
  const fakeManager = {
    async callTool() { return { isError: true, content: [{ type: 'text', text: 'card_declined' }] }; },
  };
  const out = await callMCPTool(BINDING, {}, fakeManager);
  assert.equal(out.status, 'failed_recoverable');
  assert.equal(out.reason, 'card_declined');
  assert.ok(out.summary.includes('gmail'));
});

test('callMCPTool surfaces a transport error as failed_recoverable', async () => {
  const fakeManager = {
    async callTool() { const e = new Error('refused'); e.code = 'ECONNREFUSED'; throw e; },
  };
  const out = await callMCPTool(BINDING, {}, fakeManager);
  assert.equal(out.status, 'failed_recoverable');
  assert.ok(out.reason.startsWith('Transport error:'));
  assert.ok(out.summary.includes('connection failed'));
});

test('callMCPTool truncates results past the per-tool max_result_kb', async () => {
  const tiny = { ...BINDING, maxResultKb: 1 }; // 1KB budget
  const fakeManager = {
    async callTool() {
      return { content: Array.from({ length: 4 }, () => ({ type: 'text', text: 'q'.repeat(500) })) };
    },
  };
  const out = await callMCPTool(tiny, {}, fakeManager);
  assert.equal(out.status, 'ok');
  assert.equal(out._truncated, true);
});
