import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BoundedReadCache,
  READ_CACHE_CLASSIFICATION,
  createReadCacheKey,
  createReadCachePayload,
} from '../src/bounded-read-cache.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function publicPayload(value) {
  return createReadCachePayload(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
}

const request = (overrides = {}) => ({
  domain: 'queue', routePath: '/queue/all', params: {}, query: { all: 'true' }, context: { tenantId: 'local' }, ttlMs: 1000,
  ...overrides,
});

test('generation fencing discards an in-flight result after domain invalidation', async () => {
  const cache = new BoundedReadCache();
  const first = deferred();
  const pending = cache.read(request({ load: () => first.promise }));
  cache.invalidateDomain('queue');
  first.resolve(publicPayload({ version: 1 }));
  await pending;

  let calls = 0;
  const result = await cache.read(request({ load: () => { calls += 1; return publicPayload({ version: 2 }); } }));
  assert.equal(calls, 1);
  assert.equal(result.body, '{"version":2}');
  assert.equal(cache.snapshotMetrics().discarded, 1);
});

test('single-flight shares concurrent loaders and records waiters', async () => {
  const cache = new BoundedReadCache();
  const gate = deferred();
  let calls = 0;
  const load = () => { calls += 1; return gate.promise; };
  const one = cache.read(request({ load }));
  const two = cache.read(request({ load }));
  assert.equal(calls, 0, 'loaders run in a microtask');
  gate.resolve(publicPayload({ shared: true }));
  const [first, second] = await Promise.all([one, two]);
  assert.equal(calls, 1);
  assert.strictEqual(first, second);
  assert.equal(cache.snapshotMetrics().waiters, 1);
});

test('failed shared loads evict immediately and a later caller can retry', async () => {
  const cache = new BoundedReadCache();
  const gate = deferred();
  const failed = cache.read(request({ load: () => gate.promise }));
  gate.reject(new Error('upstream failed'));
  await assert.rejects(failed, /upstream failed/);
  await new Promise(resolve => setImmediate(resolve));

  let retries = 0;
  const retry = await cache.read(request({ load: () => { retries += 1; return publicPayload({ recovered: true }); } }));
  assert.equal(retries, 1);
  assert.equal(retry.body, '{"recovered":true}');
  assert.equal(cache.snapshotMetrics().inflight, 0);
});

test('canonical keys separate route params, query params, and tenant context', () => {
  const base = { routePath: '/projects/:slug', params: { slug: 'orbit' }, query: { tab: 'active' }, context: { tenantId: 'one' } };
  assert.notEqual(createReadCacheKey(base), createReadCacheKey({ ...base, params: { slug: 'other' } }));
  assert.notEqual(createReadCacheKey(base), createReadCacheKey({ ...base, query: { tab: 'all' } }));
  assert.notEqual(createReadCacheKey(base), createReadCacheKey({ ...base, context: { tenantId: 'two' } }));
});

test('LRU bounds entries and vault payloads reject decrypted values', async () => {
  const cache = new BoundedReadCache({ maxEntries: 2 });
  for (const suffix of ['a', 'b', 'c']) {
    await cache.read(request({ routePath: `/projects/${suffix}`, load: () => publicPayload({ suffix }) }));
  }
  assert.equal(cache.snapshotMetrics().entries, 2);
  assert.equal(cache.snapshotMetrics().evictions, 1);
  assert.throws(() => createReadCachePayload({ service: 'openai', key: 'decrypted' }, {
    classification: READ_CACHE_CLASSIFICATION.VAULT_METADATA,
  }), /decrypted values are forbidden/);
  await assert.rejects(
    cache.read(request({ domain: 'vault', routePath: '/vault/openai', load: () => publicPayload({ key: 'decrypted' }) })),
    /Vault domains may cache metadata only/,
  );
});
