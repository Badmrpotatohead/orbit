import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createJsonRouteCache,
  invalidateRouteCachesForEvent,
  registerJsonRouteCacheInvalidator,
} from '../src/route-response-cache.js';

function responseRecorder() {
  return {
    contentType: null,
    body: null,
    type(value) { this.contentType = value; return this; },
    send(value) { this.body = value; return this; },
  };
}

test('JSON route cache reuses exact serialized bytes without rerunning its loader', async () => {
  const cache = createJsonRouteCache('test-serialized-poll-6862', { ttlMs: 1_000 });
  let loads = 0;
  const load = async () => {
    loads += 1;
    return { rows: [{ id: loads, report: 'full report text' }] };
  };
  const first = responseRecorder();
  const second = responseRecorder();

  await cache.send(first, 'orbit', load);
  await cache.send(second, 'orbit', load);

  assert.equal(loads, 1);
  assert.equal(second.body, first.body);
  assert.equal(second.body, '{"rows":[{"id":1,"report":"full report text"}]}');
  assert.equal(second.contentType, 'application/json; charset=utf-8');
});

test('queue-updated broadcast invalidates specialized poll-route caches before the next request', () => {
  let invalidations = 0;
  const unregister = registerJsonRouteCacheInvalidator('queue-all', () => { invalidations += 1; });
  try {
    invalidateRouteCachesForEvent({ type: 'queue-updated', project: 'orbit' });
    assert.equal(invalidations, 1);
  } finally {
    unregister();
  }
});

test('queue-updated broadcast evicts a JSON response so the next poll rebuilds it', async () => {
  const cache = createJsonRouteCache('queue-all', { ttlMs: 1_000 });
  let loads = 0;
  const serve = async () => {
    const response = responseRecorder();
    await cache.send(response, 'all', async () => ({ generation: ++loads }));
    return response.body;
  };

  assert.equal(await serve(), '{"generation":1}');
  assert.equal(await serve(), '{"generation":1}');
  invalidateRouteCachesForEvent({ type: 'queue-updated', project: 'orbit' });
  assert.equal(await serve(), '{"generation":2}');
  assert.equal(loads, 2);
});
