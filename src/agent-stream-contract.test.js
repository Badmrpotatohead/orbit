import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyRawEnvelope, makeRawEnvelope, processExitEnvelope } from './agent-stream-contract.js';

test('Claude protocol JSON is not reclassified into a semantic event', () => {
  const scope = { project: 'orbit', sessionId: 'sess-1', queueRowId: 42 };
  const payload = JSON.stringify({
    type: 'system',
    subtype: 'init',
    session_id: 'sess-1',
    tools: [{ name: 'Read' }],
  }, null, 2);

  const pair = classifyRawEnvelope('claude', payload, scope, { rawType: 'stdout' });

  assert.ok(pair.raw, 'raw envelope should still be emitted');
  assert.equal(pair.semantic, null, 'protocol JSON should not become a semantic error/warning card');
  assert.equal(pair.raw.raw, payload.trimEnd());
});

test('shell commands that emit JSON are not forced through the protocol filter', () => {
  const scope = { project: 'orbit', sessionId: 'sess-2', queueRowId: 7 };
  const payload = JSON.stringify({
    type: 'system',
    subtype: 'init',
    session_id: 'sess-2',
    tools: [],
    message: 'error details from a shell command',
  }, null, 2);

  const pair = classifyRawEnvelope('claude', payload, scope, { rawType: 'stdout', command: 'cat package.json' });

  assert.ok(pair.raw, 'raw envelope should still be emitted');
  assert.notEqual(pair.semantic, null, 'JSON-producing shell output should not be dropped by the protocol filter');
});

test('raw envelope truncates by UTF-8 byte size instead of string length', () => {
  const raw = '😀'.repeat(6000);
  const envelope = makeRawEnvelope('claude', raw, { project: 'orbit' }, {});

  assert.ok(envelope);
  assert.ok(Buffer.byteLength(envelope.raw, 'utf8') <= 16 * 1024 + 128, 'raw payload should stay near the byte cap');
  assert.match(envelope.raw, /\[Orbit truncated raw transport detail\.\]/);
});

test('process exit titles honor explicit agent labels from object-shaped context', () => {
  const envelope = processExitEnvelope({ label: 'Claude Code' }, { code: 0 }, { project: 'orbit' }, {});

  assert.ok(envelope);
  assert.equal(envelope.event.title, 'Claude Code process completed');
});
