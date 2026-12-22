// #6533 — the SSE dedup watermark must not survive a reconnect.
//
// The server's event sequence is per-process: SseSequence starts at `this.seq = 0`
// on every boot (src/sse-sequence.js). The client's `_lastSeq` starts at 0 once
// (src/modules/sse-router.js:88), only ever climbs via Math.max in _dispatch, and
// connect() never resets it. So after an Orbit restart under a surviving renderer,
// the server publishes seq 1, 2, 3... while the client still holds a watermark in
// the thousands, and EVERY sequenced event fails
//
//     if (data.seq != null && data.seq <= this._lastSeq) return;
//
// and is discarded before reaching any handler. Permanently, until the page is
// reloaded. Measured live 2026-08-20: the dashboard header read `Live 0 · 15 · 0`
// while the server reported 6 live sessions, after two Orbit restarts.
//
// It was undetectable because every liveness signal still read healthy: the
// keepalive carries no `seq` so it passes the gate and keeps the reconnect pill at
// "connected"; `_sseConnected` only reflects that a socket opened; and
// `_lastSseEventAt` was stamped ABOVE the gate, so the liveness clock advanced for
// events that were then thrown away.
//
// A fresh EventSource sends no Last-Event-ID, so the server replays nothing and the
// watermark has no cross-connection meaning. These are behavioural tests against the
// real module, not source-text scans — a regex would not have caught this.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROUTER_SRC = readFileSync(join(process.cwd(), 'src', 'modules', 'sse-router.js'), 'utf8');

function loadRouter() {
  const streams = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.listeners = {};
      this.closed = false;
      streams.push(this);
    }

    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    }

    close() { this.closed = true; this.readyState = 2; }

    emit(payload) {
      for (const fn of this.listeners.message || []) fn({ data: JSON.stringify(payload) });
    }
  }

  // eslint-disable-next-line no-new-func
  const factory = new Function('EventSource', 'requestAnimationFrame', `${ROUTER_SRC}\n;return _sseRouter;`);
  const router = factory(FakeEventSource, fn => setTimeout(fn, 0));

  // Record what survives the seq gate. Keep the real bookkeeping so _lastSeq still
  // advances exactly as it does in production; only the rAF flush is stubbed out.
  const delivered = [];
  const original = router._dispatch.bind(router);
  router._scheduleReplayFlush = () => {};
  router._dispatch = event => { delivered.push(event); return original(event); };

  return { router, streams, delivered };
}

test('a reconnected stream delivers events again after the server sequence restarts', () => {
  const { router, streams, delivered } = loadRouter();

  router.connect();
  streams.at(-1).emit({ type: 'queue:changed', seq: 4211, status: 'running' });
  assert.equal(delivered.length, 1, 'the pre-restart event must be delivered');
  assert.equal(router._lastSeq, 4211, 'the watermark tracks the live stream');

  // Orbit restarts. The renderer survives and reconnects; the server's sequence is
  // per-process and begins again at 1.
  router.connect();
  streams.at(-1).emit({ type: 'queue:changed', seq: 1, status: 'launching' });
  streams.at(-1).emit({ type: 'queue:changed', seq: 2, status: 'running' });

  assert.equal(
    delivered.length,
    3,
    `every post-restart event must reach a handler; the client went deaf with _lastSeq=${router._lastSeq}`,
  );
  assert.deepEqual(delivered.slice(1).map(e => e.status), ['launching', 'running']);
});

test('the watermark still suppresses a genuine replay inside one connection', () => {
  const { router, streams, delivered } = loadRouter();

  router.connect();
  const stream = streams.at(-1);
  stream.emit({ type: 'queue:changed', seq: 10 });
  stream.emit({ type: 'queue:changed', seq: 11 });
  assert.equal(delivered.length, 2);

  // A duplicate or out-of-order redelivery on the SAME connection is still dropped.
  stream.emit({ type: 'queue:changed', seq: 10 });
  stream.emit({ type: 'queue:changed', seq: 11 });
  assert.equal(delivered.length, 2, 'in-connection dedup must survive the fix');

  stream.emit({ type: 'queue:changed', seq: 12 });
  assert.equal(delivered.length, 3, 'a genuinely new event still gets through');
});

test('a seq-less keepalive is never gated', () => {
  const { router, streams, delivered } = loadRouter();
  router.connect();
  streams.at(-1).emit({ type: 'queue:changed', seq: 500 });
  streams.at(-1).emit({ type: 'heartbeat', ts: 1 });
  assert.equal(delivered.length, 2, 'the keepalive carries no seq and must always pass');
});

test('the liveness clock is only stamped for events that survive the gate', () => {
  // Stamping _lastSseEventAt above the gate is what made the stall invisible: the
  // clock advanced for discarded events, so no staleness watchdog could ever fire.
  const messageHandler = ROUTER_SRC.slice(
    ROUTER_SRC.indexOf("es.addEventListener('message'"),
    ROUTER_SRC.indexOf('es.onopen'),
  );
  const stampIndex = messageHandler.indexOf('_lastSseEventAt = Date.now()');
  const gateIndex = messageHandler.indexOf('data.seq <= this._lastSeq');
  assert.notEqual(stampIndex, -1, 'the liveness stamp must exist');
  assert.notEqual(gateIndex, -1, 'the seq gate must exist');
  assert.ok(
    stampIndex > gateIndex,
    'the liveness clock must be stamped AFTER the seq gate, or a silent stall reads as healthy',
  );
});
