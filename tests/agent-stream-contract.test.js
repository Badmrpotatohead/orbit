import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyRawEnvelope,
  processExitEnvelope,
} from '../src/agent-stream-contract.js';

test('Codex parser leftovers produce diagnostic semantic event plus raw-only payload', () => {
  const pair = classifyRawEnvelope('codex', 'plain leftover text\n', { project: 'orbit', sessionId: 's1' }, {
    reason: 'codex-replay-leftover',
    replay: true,
    replayOffset: 42,
    replayBytes: 20,
  });

  assert.equal(pair.semantic.type, 'agent-event');
  assert.equal(pair.semantic.event.type, 'diagnostic');
  assert.equal(pair.semantic.replay, true);
  assert.equal(pair.semantic.replayOffset, 42);
  assert.equal(pair.raw.type, 'raw');
  assert.match(pair.raw.raw, /plain leftover text/);
});

test('Codex parser recovery leftovers can suppress duplicate semantic diagnostics', () => {
  const pair = classifyRawEnvelope('codex', 'plain leftover text\n', { project: 'orbit', sessionId: 's1' }, {
    reason: 'codex-parser-leftover',
    diagnosticKey: '12:1',
    suppressSemantic: true,
  });

  assert.equal(pair.semantic, null);
  assert.equal(pair.raw.type, 'raw');
  assert.equal(pair.raw.reason, 'codex-parser-leftover');
});

test('Gemini warning fallback is normalized before display', () => {
  const pair = classifyRawEnvelope('gemini', 'WARNING: retrying after transport parse issue', { project: 'orbit', sessionId: 's1' }, {
    reason: 'gemini-parser-leftover',
  });

  assert.equal(pair.semantic.event.type, 'warning');
  assert.match(pair.semantic.event.title, /Gemini stream warning/);
  assert.equal(pair.raw.type, 'raw');
});

test('Patch failure fallback maps to patch-failure card', () => {
  const pair = classifyRawEnvelope('codex', 'apply_patch failed: invalid patch', { project: 'orbit', sessionId: 's1' }, {
    reason: 'codex-parser-leftover',
  });

  assert.equal(pair.semantic.event.type, 'patch-failure');
  assert.equal(pair.semantic.event.failed, true);
});

test('Unimportant cleanup output remains raw-only', () => {
  const pair = classifyRawEnvelope('codex', 'SUCCESS: The process with PID 1234 has been terminated.', { project: 'orbit', sessionId: 's1' });

  assert.equal(pair.semantic, null);
  assert.equal(pair.raw.type, 'raw');
});

test('Signal exits produce semantic error cards with signal metadata', () => {
  const evt = processExitEnvelope('codex', { code: 0, signal: 'SIGTERM' }, { project: 'orbit', sessionId: 's1' });

  assert.equal(evt.type, 'agent-event');
  assert.equal(evt.event.type, 'error');
  assert.equal(evt.event.signal, 'SIGTERM');
  assert.match(evt.event.text, /SIGTERM/);
});
