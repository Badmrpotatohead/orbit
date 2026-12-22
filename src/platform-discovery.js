// ============================================================
// Orbit — Platform Discovery Cache
// ============================================================
// Shared session cache and project-matching utilities for
// Neon, Vercel, and Railway auto-discovery.
// Cache is module-level (process/session lifetime).

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

const _cache = new Map(); // key → { data, expiresAt }

export function cacheGet(key) {
  const entry = _cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) { _cache.delete(key); return null; }
  return entry.data;
}

export function cacheSet(key, data, ttlMs = CACHE_TTL_MS) {
  _cache.set(key, { data, expiresAt: Date.now() + ttlMs });
}

export function clearDiscoveryCache() {
  _cache.clear();
}

/**
 * Match projects against a slug using a priority ladder:
 *   1. Exact name match
 *   2. Case-insensitive match
 *   3. Slug contains project name OR project name contains slug
 * Returns the array of matches (may be 0, 1, or many).
 * Callers must check length and throw on 0 or >1.
 */
export function matchProjectsForSlug(projects, slug) {
  if (!slug || !projects?.length) return [];
  const lower = slug.toLowerCase();

  const exact = projects.filter(p => p.name === slug);
  if (exact.length) return exact;

  const ci = projects.filter(p => p.name.toLowerCase() === lower);
  if (ci.length) return ci;

  return projects.filter(p => {
    const pn = p.name.toLowerCase();
    return pn.includes(lower) || lower.includes(pn);
  });
}
