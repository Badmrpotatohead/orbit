import { BoundedTtlCache } from './bounded-ttl-cache.js';

const cachesByDomain = new Map();
const externalInvalidatorsByDomain = new Map();

/**
 * Small, generation-fenced JSON cache for polling endpoints. Values are stored
 * as final response bytes so a cache hit does not repeat JSON serialization.
 */
export function createJsonRouteCache(domain, { ttlMs, maxEntries = 8 } = {}) {
  const cache = new BoundedTtlCache({ maxEntries });
  const key = String(domain);
  if (!cachesByDomain.has(key)) cachesByDomain.set(key, new Set());
  cachesByDomain.get(key).add(cache);

  return {
    async send(res, cacheKey, load) {
      const body = await cache.getOrLoad(String(cacheKey), async () => JSON.stringify(await load()), { ttlMs });
      res.type('application/json; charset=utf-8').send(body);
    },
    invalidate() { cache.clear(); },
    snapshotMetrics() { return cache.snapshotMetrics(); },
  };
}

/**
 * Per-domain retention snapshot for /health resourceInventory.
 *
 * #6998: the leak that grew the server to 2.8GB lived in a route aggregate
 * whose retention no owner category reported, so every owner in the inventory
 * read tiny while a gigabyte accumulated. Route response caches are now a
 * first-class owner: entry counts, retained bytes, and in-flight builds are
 * visible per domain, so the next time one of them grows it is attributable
 * from /health instead of only from an allocation profile.
 */
export function snapshotRouteCacheInventory() {
  const owners = {};
  let totalRetainedBytes = 0;
  let totalEntries = 0;
  let totalInflight = 0;
  for (const [domain, caches] of cachesByDomain) {
    const merged = { entries: 0, inflight: 0, retainedBytes: 0, maxBytes: 0, hits: 0, misses: 0, loads: 0, evictions: 0 };
    for (const cache of caches) {
      let metrics;
      try { metrics = cache.snapshotMetrics(); } catch { continue; }
      merged.entries += Number(metrics.entries || 0);
      merged.inflight += Number(metrics.inflight || 0);
      merged.retainedBytes += Number(metrics.retainedBytes || 0);
      merged.maxBytes += Number(metrics.maxBytes || 0);
      merged.hits += Number(metrics.hits || 0);
      merged.misses += Number(metrics.misses || 0);
      merged.loads += Number(metrics.loads || 0);
      merged.evictions += Number(metrics.evictions || 0);
    }
    owners[domain] = merged;
    totalRetainedBytes += merged.retainedBytes;
    totalEntries += merged.entries;
    totalInflight += merged.inflight;
  }
  return { domains: owners, totalEntries, totalInflight, totalRetainedBytes };
}

export function invalidateRouteCacheDomain(domain, event = undefined) {
  for (const cache of cachesByDomain.get(String(domain)) || []) cache.clear();
  for (const invalidate of externalInvalidatorsByDomain.get(String(domain)) || []) {
    try { invalidate(event); } catch { /* cache invalidation must never block an event broadcast */ }
  }
}

/**
 * Register a route cache that owns pre-serialized bytes or worker results
 * instead of using createJsonRouteCache.send(). This keeps those specialized
 * hot-path caches on the same broadcast invalidation seam as normal JSON
 * route caches without forcing them to reserialize a cached response.
 */
export function registerJsonRouteCacheInvalidator(domain, invalidate) {
  if (typeof invalidate !== 'function') return () => {};
  const key = String(domain);
  if (!externalInvalidatorsByDomain.has(key)) externalInvalidatorsByDomain.set(key, new Set());
  const invalidators = externalInvalidatorsByDomain.get(key);
  invalidators.add(invalidate);
  return () => {
    invalidators.delete(invalidate);
    if (invalidators.size === 0) externalInvalidatorsByDomain.delete(key);
  };
}

// Internal event fan-out is the canonical invalidation seam. HTTP writers emit
// these events too, but route caches never rely on a particular HTTP handler.
export function invalidateRouteCachesForEvent(event = {}) {
  const type = String(event?.type || '').toLowerCase();
  if (type.includes('credit') || type.startsWith('stripe-')) invalidateRouteCacheDomain('credits', event);
  if (type.startsWith('project') || type.includes('project-')) invalidateRouteCacheDomain('projects', event);
  if (type.startsWith('vault')) invalidateRouteCacheDomain('vault-metadata', event);
  if (type.startsWith('image-studio') || type.startsWith('image_studio')) invalidateRouteCacheDomain('image-studio', event);

  // Both endpoints keep their final response bytes in specialized caches:
  // completions has per-project semantic keys, while queue/all receives a
  // pre-serialized worker Buffer. Route every queue/deploy publication through
  // their registered invalidators so the next poll rebuilds immediately.
  // A typed queue event stamped with a dataVersion was published by the queue
  // mutation listener, which already invalidated queue-all and bumped that
  // version. Invalidating again made one mutation cost two full rebuilds.
  const alreadyInvalidated = type.startsWith('queue:') && Number.isSafeInteger(event?.dataVersion);
  // #8736 — the queue runner publishes each project's scheduler snapshot as a
  // 'queue-updated' event carrying projectQueueHealth. It reports counts it read
  // from rows; it changes nothing these caches hold, and row writes already
  // invalidate through the mutation listener. Measured 2026-12-15 on an idle
  // node: 215 such events in 65 s (two phase flips per project per 30 s poll,
  // ~50 projects), each forcing a 1.6-3.3 s queue-all rebuild of an identical
  // 238,644-byte payload.
  if (event?.projectQueueHealth != null) return;
  if (type.includes('queue') || type === 'deploy' || type === 'deploy:event' || type === 'prompt-completed') {
    if (!alreadyInvalidated) invalidateRouteCacheDomain('queue-all', event);
    invalidateRouteCacheDomain('completions', event);
    invalidateRouteCacheDomain('shipping-health', event);
  }
}
