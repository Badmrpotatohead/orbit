const DEFAULT_TTL_MS = 30_000;
import { BoundedTtlCache } from './bounded-ttl-cache.js';

const cache = new BoundedTtlCache({ maxEntries: 512 });

function cacheKey(projectSlug, queryShape) {
  return `${String(projectSlug || '').trim()}\0${String(queryShape || '').trim()}`;
}

/**
 * Cache launch-time repository facts for one queue-dispatch interval. Orbit's
 * dispatcher runs roughly every 30 seconds, so a 30-second TTL coalesces the
 * repeated tick without allowing repository state to linger across multiple
 * dispatch cycles. Terminal queue transitions invalidate the project eagerly.
 */
export async function getCachedLaunchGitQuery(projectSlug, queryShape, load, {
  ttlMs = DEFAULT_TTL_MS,
  now = Date.now,
} = {}) {
  const key = cacheKey(projectSlug, queryShape);
  return cache.getOrLoad(key, load, { ttlMs: Math.max(1, Number(ttlMs) || DEFAULT_TTL_MS), now });
}

export function invalidateLaunchGitQueryCache(projectSlug) {
  const project = String(projectSlug || '').trim();
  const prefix = `${project}\0`;
  cache.invalidateWhere(key => key.startsWith(prefix));
}

export function resetLaunchGitQueryCacheForTests() {
  cache.clear();
  cache.resetMetrics();
}

export { DEFAULT_TTL_MS as LAUNCH_GIT_QUERY_TTL_MS };
