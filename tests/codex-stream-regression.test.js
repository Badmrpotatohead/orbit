import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitCodexLiveEvents } from '../src/agent-live-events.js';
import { _extractCodexJsonEvents, _filterCodexPlaintextFallback } from '../src/codex-stream.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

function loadTranscriptModule() {
  const src = readFileSync(resolve(__dirname, '../src/modules/agent-transcript.js'), 'utf8');
  const fakeWindow = {};
  // eslint-disable-next-line no-new-func
  new Function('window', src)(fakeWindow);
  return fakeWindow.AgentTranscript;
}

function collectCodex(raw, state = {}, scope = { project: 'orbit', sessionId: 's1', queueRowId: 1 }) {
  const events = [];
  const result = emitCodexLiveEvents(raw, state, scope, (event) => events.push(event));
  return { events, result, state };
}

function buildOversizeUtf8Payload() {
  const totalBytes = (8 * 1024 * 1024) + (4 * 1024);
  const prefix = Buffer.from('{"type":"agent_message","message":"', 'utf8');
  const emoji = Buffer.from('\u{1F642}', 'utf8');

  const head = Buffer.concat([
    prefix,
    Buffer.alloc((100 * 1024) - prefix.length - 1, 0x61),
    emoji,
  ]);
  const tail = Buffer.concat([
    emoji,
    Buffer.alloc((100 * 1024) - 1, 0x63),
  ]);
  const middle = Buffer.alloc(totalBytes - head.length - tail.length, 0x62);

  assert.ok(middle.length > 0);

  return {
    raw: Buffer.concat([head, middle, tail]).toString('utf8'),
    totalBytes,
  };
}

test('PTY hard-wrap inside JSON strings is repaired without diagnostic fan-out', () => {
  const state = {};
  const raw = '{"type":"agent_message","message":"hello\nworld"}';

  const parsed = _extractCodexJsonEvents(raw, state);

  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0].message, 'helloworld');
  assert.equal(parsed.stdout.length, 0);
});

test('oversize Codex fragments truncate in a warning path without UTF-8 corruption', () => {
  const state = {};
  const { raw, totalBytes } = buildOversizeUtf8Payload();
  const { events } = collectCodex(raw, state);
  const diagnostics = events.filter((event) => event.type === 'codex-event' && event.event?.type === 'codex-diagnostic');
  const omittedKb = Math.round((totalBytes - (200 * 1024)) / 1024);

  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].event.reason, 'buffer_overflow');
  assert.equal(diagnostics[0].event.level, 'warning');
  assert.equal(diagnostics[0].event.classification, 'Warning');
  assert.equal(diagnostics[0].event.bufferSize, totalBytes);
  assert.equal(diagnostics[0].event.message, `Large event truncated (${omittedKb} KB) \u2014 showing first and last 100KB`);
  assert.equal(diagnostics[0].event.details.includes('--- [truncated: '), true);
  assert.equal(diagnostics[0].event.details.includes('\uFFFD'), false);
  assert.match(diagnostics[0].event.mergeKey, /codex:diagnostic:orbit:s1:1:buffer_overflow/);

  const AT = loadTranscriptModule();
  const rendered = AT.codexToAgentEvent(diagnostics[0].event, 1);
  assert.equal(rendered.details.includes('--- [truncated: '), true);
});

test('mixed JSON plus repeated malformed chunks produce one diagnostic and one raw fallback per failure segment', () => {
  const state = {};
  const malformed = '{"type":"agent_message","message":"bad\\q"}';
  const raw = [
    '{"type":"thread.started","thread_id":"abc123"}',
    'plain stdout line\n',
    malformed,
    malformed,
  ].join('');
  const { events } = collectCodex(raw, state);
  const codexDiagnostics = events.filter((event) => event.type === 'codex-event' && event.event?.type === 'codex-diagnostic');
  const rawFallbacks = events.filter((event) => event.type === 'raw');
  const infoEvents = events.filter((event) => event.type === 'agent-event' && event.event?.status === 'Info');

  assert.equal(codexDiagnostics.length, 1);
  assert.equal(codexDiagnostics[0].event.reason, 'malformed_event');
  assert.equal(codexDiagnostics[0].event.occurrenceCount, 2);
  assert.equal(rawFallbacks.length, 2);
  assert.equal(rawFallbacks.filter((event) => event.reason === 'codex-parser-leftover').length, 1);
  assert.equal(rawFallbacks.filter((event) => event.reason === 'malformed_event').length, 1);
  assert.equal(infoEvents.length, 1);
});

test('UTF-8 split chunks decode non-ASCII text without diagnostics', () => {
  const state = {};
  const payload = Buffer.from('plain cafe\u0301\n', 'utf8');
  const first = payload.subarray(0, payload.length - 2);
  const second = payload.subarray(payload.length - 2);

  collectCodex(first, state);
  const { events } = collectCodex(second, state);

  assert.equal(events.some((event) => event.type === 'codex-event' && event.event?.type === 'codex-diagnostic'), false);
  assert.equal(events.some((event) => event.type === 'agent-event' && event.event?.status === 'Info'), true);
  assert.equal(events.some((event) => event.type === 'raw' && /cafe/.test(event.raw)), true);
});

test('diagnostic card counts do not fan out for one failure mode', () => {
  const AT = loadTranscriptModule();
  const diagnostic = {
    type: 'codex-diagnostic',
    level: 'error',
    reason: 'malformed_event',
    streamKey: 'orbit:s1:1',
    diagnosticKey: 'orbit:s1:1:malformed_event:0:1',
    mergeKey: 'codex:diagnostic:orbit:s1:1:malformed_event:0',
    message: 'bad stream',
    occurrenceCount: 1,
  };
  const first = AT.codexToAgentEvent(diagnostic, 1);
  const second = AT.codexToAgentEvent({ ...diagnostic, occurrenceCount: 2 }, 2);

  const merged = AT.mergeAgentRenderEvents([], [first, second]);

  assert.equal(merged.length, 1);
  assert.equal(merged[0].type, 'error');
  assert.equal(merged[0].count, 2);
});

test('stdout classification is immediate and does not delay raw token visibility', () => {
  const started = performance.now();
  const { events, result } = collectCodex('hello from stdout\n', {});
  const elapsed = performance.now() - started;

  assert.ok(elapsed < 50, `stdout classification took ${elapsed}ms`);
  assert.equal(result.fallback, 2);
  assert.equal(events[0].type, 'raw');
  assert.equal(events[1].type, 'agent-event');
  assert.equal(events[1].event.status, 'Info');
});

test('Codex TUI chrome is omitted while substantive plaintext fallback remains dense', () => {
  const raw = [
    '·',
    'Working (13m 53s • esc to interrupt)',
    'Use /skills to list available skills',
    '',
    'Ran Get-ChildItem -Force -Directory | Select-Object Name',
    'Called orbit.orbit_code_search({"query":"codex"})',
  ].join('\n');

  assert.equal(_filterCodexPlaintextFallback(raw), [
    'Ran Get-ChildItem -Force -Directory | Select-Object Name',
    'Called orbit.orbit_code_search({"query":"codex"})',
  ].join('\n'));

  const { events } = collectCodex(raw, {});
  const rawText = events.filter((event) => event.type === 'raw').map((event) => event.raw).join('\n');
  assert.match(rawText, /Ran Get-ChildItem/);
  assert.match(rawText, /Called orbit\.orbit_code_search/);
  assert.doesNotMatch(rawText, /esc to interrupt|\/skills|^·$/m);
});
