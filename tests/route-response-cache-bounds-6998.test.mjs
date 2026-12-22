// #6998 — bounds on the route response caches that now front the shipping
// health aggregate. The leak this fences was a cache-less aggregate route
// whose in-flight builds each held a full history row set; the replacement is
// only safe if it (a) collapses concurrent builds onto one, (b) actually
// deletes evicted and expired entries rather than growing, and (c) reports its
// own retention so it is visible from /health.
import test from 'node:test';
import assert from 'node:assert/strict';

import { BoundedTtlCache } from '../src/bounded-ttl-cache.js';
import {
  createJsonRouteCache,
  invalidateRouteCacheDomain,
  invalidateRouteCachesForEvent,
  snapshotRouteCacheInventory,
} from '../src/route-response-cache.js';

function fakeRes() {
  const sent = [];
  return {
    sent,
    type() { return this; },
    send(body) { sent.push(body); return this; },
  };
}

test('bounded cache evicts by entry count and never exceeds its cap', () => {
  const cache = new BoundedTtlCache({ maxEntries: 3, maxBytes: 1024 * 1024 });
  for (let i = 0; i < 50; i += 1) cache.set(`key-${i}`, `value-${i}`, { ttlMs: 60_000 });
  assert.equal(cache.entries.size, 3);
  assert.equal(cache.get('key-0').hit, false, 'the oldest key must be gone, not merely stale');
  assert.equal(cache.get('key-49').hit, true);
  assert.equal(cache.snapshotMetrics().evictions > 0, true);
});

test('expired entries are deleted on read and stop counting toward retention', () => {
  let clock = 1_000;
  const cache = new BoundedTtlCache({ maxEntries: 8, now: () => clock });
  cache.set('a', 'x'.repeat(500), { ttlMs: 100 });
  assert.equal(cache.entries.size, 1);
  assert.equal(cache.retainedBytes > 0, true);

  clock += 1_000;
  assert.equal(cache.get('a').hit, false);
  assert.equal(cache.entries.size, 0, 'an expired entry must be deleted, not left in the map');
  assert.equal(cache.retainedBytes, 0);
});

test('a byte budget bounds retention even when the entry count does not', () => {
  const cache = new BoundedTtlCache({ maxEntries: 1_000, maxBytes: 8 * 1024 });
  for (let i = 0; i < 200; i += 1) cache.set(`key-${i}`, 'v'.repeat(512), { ttlMs: 60_000 });
  assert.equal(cache.retainedBytes <= cache.maxBytes, true);
  assert.equal(cache.entries.size < 200, true);
});

test('concurrent misses collapse onto one build — the shipping-health pile-up fix', async () => {
  const cache = createJsonRouteCache('test-shipping-health-coalesce', { ttlMs: 60_000, maxEntries: 2 });
  let builds = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const load = async () => { builds += 1; await gate; return { ok: true, builds }; };

  const responses = [fakeRes(), fakeRes(), fakeRes(), fakeRes(), fakeRes()];
  const pending = responses.map(res => cache.send(res, 'default', load));
  release();
  await Promise.all(pending);

  assert.equal(builds, 1, 'five overlapping polls must not start five history reads');
  for (const res of responses) assert.equal(res.sent[0], JSON.stringify({ ok: true, builds: 1 }));

  // A later poll is served from stored bytes, not a rebuilt row graph.
  const later = fakeRes();
  await cache.send(later, 'default', load);
  assert.equal(builds, 1);
  assert.equal(typeof later.sent[0], 'string');
});

test('the shipping-health cache is bounded and invalidated by queue events', async () => {
  const cache = createJsonRouteCache('test-shipping-health-bounds', { ttlMs: 60_000, maxEntries: 2 });
  let builds = 0;
  const load = async () => { builds += 1; return { builds }; };
  for (let i = 0; i < 25; i += 1) await cache.send(fakeRes(), `key-${i}`, load);
  assert.equal(cache.snapshotMetrics().entries <= 2, true);

  invalidateRouteCacheDomain('test-shipping-health-bounds');
  assert.equal(cache.snapshotMetrics().entries, 0);

  await cache.send(fakeRes(), 'default', load);
  const beforeEventBuilds = builds;
  invalidateRouteCachesForEvent({ type: 'prompt-completed' });
  await cache.send(fakeRes(), 'default', load);
  assert.equal(builds, beforeEventBuilds, 'domain is scoped: an unrelated domain must not rebuild');
});

test('queue publication invalidates the real shipping-health domain', async () => {
  const cache = createJsonRouteCache('shipping-health', { ttlMs: 60_000, maxEntries: 2 });
  let builds = 0;
  const load = async () => { builds += 1; return { builds }; };
  await cache.send(fakeRes(), 'default', load);
  assert.equal(builds, 1);
  await cache.send(fakeRes(), 'default', load);
  assert.equal(builds, 1, 'within the TTL the response comes from stored bytes');

  invalidateRouteCachesForEvent({ type: 'prompt-completed' });
  await cache.send(fakeRes(), 'default', load);
  assert.equal(builds, 2, 'a queue publication must make the next poll rebuild');
});

test('route cache retention is reported for /health resourceInventory', async () => {
  const cache = createJsonRouteCache('test-inventory-domain', { ttlMs: 60_000, maxEntries: 2 });
  await cache.send(fakeRes(), 'default', async () => ({ payload: 'y'.repeat(400) }));

  const inventory = snapshotRouteCacheInventory();
  const domain = inventory.domains['test-inventory-domain'];
  assert.ok(domain, 'every registered domain must appear in the inventory');
  assert.equal(domain.entries, 1);
  assert.equal(domain.retainedBytes > 0, true);
  assert.equal(inventory.totalRetainedBytes >= domain.retainedBytes, true);
  assert.equal(typeof inventory.totalInflight, 'number');
});
