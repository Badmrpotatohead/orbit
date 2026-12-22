const VAULT_FORBIDDEN_FIELD = /(?:^|_)(?:secret|key|value|token|credential|password)(?:$|_)/i;

export const READ_CACHE_CLASSIFICATION = Object.freeze({
  PUBLIC: 'public',
  TENANT: 'tenant',
  VAULT_METADATA: 'vault-metadata',
});

function stableValue(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableValue(value[key])}`).join(',')}}`;
}

function normalizedQuery(query) {
  if (query instanceof URLSearchParams) {
    return [...query.entries()].sort(([leftKey, leftValue], [rightKey, rightValue]) => (
      leftKey.localeCompare(rightKey) || leftValue.localeCompare(rightValue)
    ));
  }
  return query || {};
}

function containsVaultSecret(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  return Object.entries(value).some(([key, child]) => (
    VAULT_FORBIDDEN_FIELD.test(key) || containsVaultSecret(child, seen)
  ));
}

/**
 * Creates a collision-resistant key from every request dimension that can change
 * a read response. `context` must contain stable identity information such as a
 * tenant id, account id, or permission scope -- never a raw bearer token.
 */
export function createReadCacheKey({ routePath, params = {}, query = {}, context = {} } = {}) {
  if (typeof routePath !== 'string' || !routePath.startsWith('/')) {
    throw new TypeError('routePath must be an absolute route path');
  }
  return stableValue({ routePath, params, query: normalizedQuery(query), context });
}

/**
 * Builds an immutable HTTP-ready payload. The body can be a JSON string or a
 * Buffer, so callers can skip JSON.stringify on cache hits. Vault metadata must
 * be supplied as an object: this lets the primitive inspect it before serializing.
 */
export function createReadCachePayload(body, {
  headers = {},
  status = 200,
  classification = READ_CACHE_CLASSIFICATION.PUBLIC,
} = {}) {
  if (!Object.values(READ_CACHE_CLASSIFICATION).includes(classification)) {
    throw new TypeError(`Unknown read-cache classification: ${classification}`);
  }
  if (classification === READ_CACHE_CLASSIFICATION.VAULT_METADATA) {
    if (typeof body === 'string' || Buffer.isBuffer(body) || containsVaultSecret(body)) {
      throw new TypeError('Vault cache payloads may contain metadata only; decrypted values are forbidden');
    }
    body = JSON.stringify(body);
  } else if (typeof body !== 'string' && !Buffer.isBuffer(body)) {
    throw new TypeError('Read cache payload body must be a pre-serialized string or Buffer');
  }
  return Object.freeze({
    body,
    headers: Object.freeze({ ...headers }),
    status: Number.isInteger(status) ? status : 200,
    classification,
  });
}

function assertPayloadForDomain(domain, payload) {
  if (!payload || typeof payload !== 'object' || !Object.values(READ_CACHE_CLASSIFICATION).includes(payload.classification)) {
    throw new TypeError('Loaders must return a payload created by createReadCachePayload');
  }
  // The secret-bearing /vault/:service endpoint is never eligible. The list
  // endpoint may opt in only with inspected vault metadata.
  if (String(domain).startsWith('vault') && payload.classification !== READ_CACHE_CLASSIFICATION.VAULT_METADATA) {
    throw new TypeError('Vault domains may cache metadata only; decrypted values are forbidden');
  }
}

/**
 * Process-local, bounded cache for polling reads. It deliberately has no abort
 * signal support: a disconnect must not cancel a shared loader still serving
 * other waiters. Entries vanish on process restart.
 */
export class BoundedReadCache {
  constructor({ maxEntries = 256, now = Date.now } = {}) {
    this.maxEntries = Math.max(1, Math.floor(Number(maxEntries) || 256));
    this.now = now;
    this.entries = new Map();
    this.inflight = new Map();
    this.generations = new Map();
    this.metrics = this._emptyMetrics();
  }

  _emptyMetrics() {
    return { hits: 0, misses: 0, waiters: 0, loads: 0, errors: 0, evictions: 0, invalidations: 0, discarded: 0, loadLatencyMs: 0 };
  }

  _generation(domain) { return this.generations.get(domain) || 0; }

  _touch(key, entry) {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  _set(key, entry) {
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value);
      this.metrics.evictions += 1;
    }
  }

  read({ domain, routePath, params, query, context, ttlMs = 1, load }) {
    if (!domain) throw new TypeError('domain is required');
    if (typeof load !== 'function') throw new TypeError('load must be a function');
    // Keep invalidation domains isolated even if a caller accidentally reuses a
    // route template for two independently-versioned read models.
    const key = `${String(domain)}\u001e${createReadCacheKey({ routePath, params, query, context })}`;
    const now = Number(this.now());
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt > now) {
      this.metrics.hits += 1;
      this._touch(key, entry);
      return Promise.resolve(entry.payload);
    }
    if (entry) this.entries.delete(key);

    const shared = this.inflight.get(key);
    if (shared) {
      this.metrics.waiters += 1;
      return shared.promise;
    }

    this.metrics.misses += 1;
    this.metrics.loads += 1;
    const generation = this._generation(domain);
    const startedAt = Number(this.now());
    const pending = Promise.resolve()
      // Do not pass a request AbortSignal to the loader; it is shared work.
      .then(() => load())
      .then(payload => {
        assertPayloadForDomain(domain, payload);
        if (this._generation(domain) === generation) {
          const safeTtl = Math.max(1, Number(ttlMs) || 1);
          this._set(key, { domain, payload, expiresAt: Number(this.now()) + safeTtl });
        } else {
          this.metrics.discarded += 1;
        }
        return payload;
      })
      .catch(error => {
        // A rejected shared promise must never become a poisoned cache entry.
        this.metrics.errors += 1;
        throw error;
      })
      .finally(() => {
        this.metrics.loadLatencyMs += Math.max(0, Number(this.now()) - startedAt);
        if (this.inflight.get(key)?.promise === pending) this.inflight.delete(key);
      });
    this.inflight.set(key, { domain, promise: pending });
    return pending;
  }

  invalidateDomain(domain) {
    const normalized = String(domain);
    this.generations.set(normalized, this._generation(normalized) + 1);
    for (const [key, entry] of this.entries) {
      if (entry.domain === normalized) this.entries.delete(key);
    }
    // Keep in-flight work available to its existing and later waiters. Its
    // captured generation prevents it from repopulating the cache on completion.
    this.metrics.invalidations += 1;
  }

  clear() {
    for (const domain of new Set([...this.generations.keys(), ...[...this.entries.values()].map(entry => entry.domain), ...[...this.inflight.values()].map(entry => entry.domain)])) {
      this.generations.set(domain, this._generation(domain) + 1);
    }
    this.entries.clear();
    this.metrics.invalidations += 1;
  }

  snapshotMetrics() {
    return { ...this.metrics, entries: this.entries.size, inflight: this.inflight.size };
  }

  resetMetrics() { this.metrics = this._emptyMetrics(); }
}
