import { resolve } from 'node:path';
import { normalizeImportGitRemote } from './import-existing-clone.js';

export const RELAY_MOVE_PROJECT_REMOTE_TTL_MS = 10 * 60 * 1000;

export function createRelayMoveProjectRemoteCache({
  lookup,
  ttlMs = RELAY_MOVE_PROJECT_REMOTE_TTL_MS,
  now = () => Date.now(),
} = {}) {
  if (typeof lookup !== 'function') throw new TypeError('lookup must be a function');
  const cache = new Map();
  const inFlight = new Map();

  return {
    async get(projectPath) {
      if (!projectPath) return null;
      const absolutePath = resolve(projectPath);
      const key = process.platform === 'win32' ? absolutePath.toLowerCase() : absolutePath;
      const cached = cache.get(key);
      if (cached && cached.expiresAt > now()) return cached.remote;
      if (cached) cache.delete(key);

      const pending = inFlight.get(key);
      if (pending) return pending;

      const lookupPromise = (async () => {
        let remote = null;
        try {
          remote = normalizeImportGitRemote(await lookup(key));
        } catch { /* no origin or unavailable git keeps the exact-slug fallback */ }
        cache.set(key, { remote, expiresAt: now() + ttlMs });
        return remote;
      })();
      inFlight.set(key, lookupPromise);
      try {
        return await lookupPromise;
      } finally {
        if (inFlight.get(key) === lookupPromise) inFlight.delete(key);
      }
    },
  };
}
