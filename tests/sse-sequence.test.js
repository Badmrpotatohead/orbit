import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SseSequenceHub, parseLastEventId } from '../src/sse-sequence.js';

function fakeReq(lastEventId) {
  const req = new EventEmitter();
  req.headers = {};
  if (lastEventId !== undefined) req.headers['last-event-id'] = lastEventId;
  return req;
}

function fakeRes() {
  const res = new EventEmitter();
  res.writes = [];
  res.writableEnded = false;
  res.destroyed = false;
  res.write = (chunk) => { res.writes.push(String(chunk)); return true; };
  return res;
}

function parsedEvents(res) {
  return res.writes
    .join('')
    .split('\n\n')
    .filter(Boolean)
    .map((frame) => {
      const data = frame.split('\n').find((line) => line.startsWith('data: '));
      return data ? JSON.parse(data.slice(6)) : null;
    })
    .filter(Boolean);
}

test('SseSequenceHub assigns strictly increasing sequence ids', () => {
  const hub = new SseSequenceHub({ maxBufferSize: 5, instanceId: 'test-process' });
  const a = hub.publish({ type: 'queue:changed', project: 'orbit' });
  const b = hub.publish({ type: 'queue:changed', project: 'orbit' });
  assert.equal(a.seq, 1);
  assert.equal(b.seq, 2);
  assert.equal(a.eventId, 'sse:test-process:1');
  assert.equal(b.eventId, 'sse:test-process:2');
  assert.equal(hub.status.seq, 2);
});

test('SseSequenceHub never reuses caller-supplied event ids', () => {
  const hub = new SseSequenceHub({ maxBufferSize: 5, instanceId: 'test-process' });
  const first = hub.publish({ type: 'queue:changed', eventId: 'queue:mutation:7' });
  const second = hub.publish({ type: 'queue:changed', eventId: 'queue:mutation:7' });

  assert.equal(first.eventId, 'sse:test-process:1');
  assert.equal(second.eventId, 'sse:test-process:2');
  assert.notEqual(first.eventId, second.eventId);
  assert.equal(first.upstreamEventId, 'queue:mutation:7');
  assert.equal(second.upstreamEventId, 'queue:mutation:7');
  assert.equal(first.causalId, 'queue:mutation:7');
  assert.equal(second.causalId, 'queue:mutation:7');
});

test('SseSequenceHub preserves unique transport ids through replay ordering', () => {
  const hub = new SseSequenceHub({ maxBufferSize: 5, instanceId: 'replay-process' });
  hub.publish({ type: 'one', eventId: 'shared-upstream' });
  hub.publish({ type: 'two', eventId: 'shared-upstream' });
  hub.publish({ type: 'three', eventId: 'shared-upstream' });

  const res = fakeRes();
  const replayed = hub.replayAfter(res, 1);
  assert.deepEqual(replayed.map((event) => event.seq), [2, 3]);
  assert.deepEqual(
    parsedEvents(res).map((event) => event.eventId),
    ['sse:replay-process:2', 'sse:replay-process:3'],
  );
  assert.deepEqual(replayed.map((event) => event.upstreamEventId), ['shared-upstream', 'shared-upstream']);
});

test('SseSequenceHub replays buffered events newer than Last-Event-ID', () => {
  const hub = new SseSequenceHub({ maxBufferSize: 5 });
  hub.publish({ type: 'one' });
  hub.publish({ type: 'two' });
  hub.publish({ type: 'three' });
  const req = fakeReq('1');
  const res = fakeRes();
  const result = hub.attachClient(req, res);
  assert.equal(result.parsed.kind, 'valid');
  assert.deepEqual(parsedEvents(res).map((event) => event.type), ['two', 'three']);
});

test('SseSequenceHub sends resync for too-old Last-Event-ID without partial replay', () => {
  const hub = new SseSequenceHub({ maxBufferSize: 2 });
  hub.publish({ type: 'one' });
  hub.publish({ type: 'two' });
  hub.publish({ type: 'three' });
  const req = fakeReq('1');
  const res = fakeRes();
  hub.attachClient(req, res);
  const events = parsedEvents(res);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'reconcile:full');
  assert.equal(events[0].reason, 'too_old');
});

test('SseSequenceHub handles malformed and future Last-Event-ID without advancing sequence', () => {
  const hub = new SseSequenceHub({ maxBufferSize: 5 });
  hub.publish({ type: 'one' });
  const before = hub.status.seq;
  const malformedRes = fakeRes();
  hub.attachClient(fakeReq('nope'), malformedRes);
  const futureRes = fakeRes();
  hub.attachClient(fakeReq('999'), futureRes);
  assert.equal(hub.status.seq, before);
  assert.equal(parsedEvents(malformedRes)[0].reason, 'malformed_last_event_id');
  assert.equal(parsedEvents(futureRes)[0].reason, 'future_last_event_id');
});

test('SseSequenceHub ring buffer remains bounded', () => {
  const hub = new SseSequenceHub({ maxBufferSize: 3 });
  for (let i = 0; i < 10; i++) hub.publish({ type: 'event', index: i });
  assert.equal(hub.status.bufferSize, 3);
  assert.equal(hub.floorSeq, 8);
});

test('SseSequenceHub removes closed clients', () => {
  const hub = new SseSequenceHub();
  const req = fakeReq();
  const res = fakeRes();
  hub.attachClient(req, res);
  assert.equal(hub.status.clients, 1);
  req.emit('close');
  assert.equal(hub.status.clients, 0);
});

test('Last-Event-ID parser validates missing, malformed, future, and valid ids', () => {
  assert.equal(parseLastEventId(undefined, 10).kind, 'missing');
  assert.equal(parseLastEventId('abc', 10).kind, 'malformed');
  assert.equal(parseLastEventId('11', 10).kind, 'future');
  assert.deepEqual(parseLastEventId('10', 10), { kind: 'valid', id: 10 });
});

test('SSE router replaces existing EventSource instances and dashboard handles resync', () => {
  const html = readFileSync(join(process.cwd(), 'src', 'dashboard.html'), 'utf8');
  const router = readFileSync(join(process.cwd(), 'src', 'modules', 'sse-router.js'), 'utf8');
  assert.match(router, /if \(this\._source\) \{ try \{ this\._source\.close\(\); \} catch \{\} this\._source = null; \}/);
  assert.match(router, /this\._reconnectTimer = setTimeout/);
  assert.match(html, /_sseRouter\.on\('reconcile:full', async function\(evt\) \{/);
});

test('dashboard fingerprint endpoint is scalar-only', () => {
  const server = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
  const endpointStart = server.indexOf("app.get('/dashboard/fingerprint'");
  assert.notEqual(endpointStart, -1);
  const endpointEnd = server.indexOf("\n  app.get('/deploys'", endpointStart);
  assert.notEqual(endpointEnd, -1, 'fingerprint endpoint must be followed by deploys route');
  const endpoint = server.slice(endpointStart, endpointEnd);
  assert.match(endpoint, /fingerprint/);
  assert.match(endpoint, /activeCount/);
  assert.match(endpoint, /lastMutated/);
  assert.doesNotMatch(endpoint, /getQueueAll\(/);
  assert.doesNotMatch(endpoint, /getQueue\(/);
  assert.doesNotMatch(endpoint, /JSON\.stringify/);
});
