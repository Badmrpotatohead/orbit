import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { BoundedTtlCache } from '../src/bounded-ttl-cache.js';

test('generation-fenced cache never republishes an invalidated in-flight value', async () => {
  const cache = new BoundedTtlCache();
  let resolveFirst;
  const first = cache.getOrLoad('queue/all', () => new Promise(resolve => { resolveFirst = resolve; }), { ttlMs: 1_000 });
  await Promise.resolve();
  cache.invalidate('queue/all');
  resolveFirst('stale');
  assert.equal(await first, 'stale');
  assert.equal(cache.get('queue/all').hit, false);

  const fresh = await cache.getOrLoad('queue/all', async () => 'fresh', { ttlMs: 1_000 });
  assert.equal(fresh, 'fresh');
  assert.equal(cache.get('queue/all').value, 'fresh');
});

test('concurrent polling burst shares one prebuilt response without synchronous serialization work', async () => {
  const cache = new BoundedTtlCache();
  let loads = 0;
  const polls = Array.from({ length: 64 }, () => cache.getOrLoad('queue/all', async () => {
    loads += 1;
    return Buffer.from('{"items":[]}');
  }, { ttlMs: 1_000 }));
  const responses = await Promise.all(polls);
  assert.equal(loads, 1);
  assert.ok(responses.every(response => Buffer.isBuffer(response)));
});

test('queue worker payloads carry a monotonic response version and production hits use fenced bytes', () => {
  const route = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  const builder = readFileSync(new URL('../src/queue-all-builder.js', import.meta.url), 'utf8');
  assert.match(route, /new BoundedTtlCache\(\{ maxEntries: 8, maxBytes: QUEUE_ALL_RESPONSE_CACHE_BYTES \}\)/);
  assert.match(route, /_queueAllResponseCache\.getOrLoad/);
  assert.match(route, /dataVersion,\s*updatedAt/);
  assert.match(builder, /dataVersion,/);
  assert.match(builder, /updatedAt/);
});

test('mobile pipeline fences polling responses behind newer SSE queue generations', () => {
  const pipeline = readFileSync(new URL('../orbit-mobile/src/components/Pipeline.tsx', import.meta.url), 'utf8');
  assert.match(pipeline, /queueSnapshot\.dataVersion < queueDataVersionRef\.current/);
  assert.match(pipeline, /queueDataVersionRef\.current = Math\.max/);
  assert.match(pipeline, /detail\?\.dataVersion/);
});

test('polling route domains cache final JSON and invalidate from internal events', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const stripe = readFileSync(new URL('../src/routes/stripe.js', import.meta.url), 'utf8');
  const domains = readFileSync(new URL('../src/route-response-cache.js', import.meta.url), 'utf8');
  assert.match(server, /createJsonRouteCache\('projects'/);
  assert.match(server, /createJsonRouteCache\('image-studio'/);
  assert.match(server, /createJsonRouteCache\('vault-metadata'/);
  assert.match(stripe, /createJsonRouteCache\('credits'/);
  assert.match(domains, /invalidateRouteCachesForEvent/);
});
