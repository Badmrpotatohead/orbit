import assert from 'node:assert/strict';
import test from 'node:test';

import { createPtyTransportBatcher } from '../src/pty-transport-batcher.js';

function fakeClock() {
  let now = 0;
  const timers = new Map();
  let nextId = 1;
  return {
    now: () => now,
    setTimeoutFn: (fn, delay) => {
      const id = nextId++;
      timers.set(id, { fn, at: now + Math.max(0, Number(delay) || 0) });
      return id;
    },
    clearTimeoutFn: (id) => { timers.delete(id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (!next || timer.at < next.at)) next = { id, ...timer };
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.fn();
      }
      now = target;
    },
  };
}

test('per-session 50ms batches concatenate in order with no drops or duplicates', () => {
  const clock = fakeClock();
  const sent = [];
  const batcher = createPtyTransportBatcher({
    intervalMs: 50,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
  });
  const flush = (payload, info) => sent.push({ payload: payload.toString(), seq: info.seq });

  batcher.enqueue('sess', 'one', { seq: 1, flush });
  batcher.enqueue('sess', 'two', { seq: 2, flush });
  batcher.enqueue('sess', 'three', { seq: 3, flush });
  assert.equal(sent.length, 0);
  assert.equal(batcher.queuedSeq('sess'), 3);

  clock.advance(50);
  assert.deepEqual(sent, [{ payload: 'onetwothree', seq: 3 }]);

  batcher.enqueue('sess', 'four', { seq: 4, flush });
  clock.advance(50);
  assert.deepEqual(sent, [
    { payload: 'onetwothree', seq: 3 },
    { payload: 'four', seq: 4 },
  ]);
});

test('separate sessions do not mix bytes', () => {
  const clock = fakeClock();
  const sent = { a: [], b: [] };
  const batcher = createPtyTransportBatcher({
    intervalMs: 50,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
  });
  batcher.enqueue('a', 'AAA', { seq: 1, flush: (payload) => sent.a.push(payload.toString()) });
  batcher.enqueue('b', 'BBB', { seq: 1, flush: (payload) => sent.b.push(payload.toString()) });
  clock.advance(50);
  assert.deepEqual(sent.a, ['AAA']);
  assert.deepEqual(sent.b, ['BBB']);
});
