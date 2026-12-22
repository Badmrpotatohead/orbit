import { estimateRetainedBytes } from './byte-budget-lru.js';

export class BoundedTtlCache {
  constructor({ maxEntries = 256, maxBytes = 4 * 1024 * 1024, sizeOf = estimateRetainedBytes, now = Date.now } = {}) {
    this.maxEntries = Math.max(1, Number(maxEntries) || 256);
    this.maxBytes = Math.max(1, Number(maxBytes) || 1);
    this.sizeOf = sizeOf;
    this.now = now;
    this.entries = new Map();
    this.retainedBytes = 0;
    this.inflight = new Map();
    this.generations = new Map();
    this.metrics = { hits: 0, misses: 0, loads: 0, evictions: 0, invalidations: 0 };
  }

  _currentGeneration(key) {
    return this.generations.get(key) || 0;
  }

  _bumpGeneration(key) {
    this.generations.set(key, this._currentGeneration(key) + 1);
  }

  get(key, { now = this.now } = {}) {
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt > Number(now())) {
      this.metrics.hits += 1;
      this.entries.delete(key);
      this.entries.set(key, entry);
      return { hit: true, value: entry.value };
    }
    if (entry) {
      this.entries.delete(key);
      this.retainedBytes -= entry.bytes || 0;
    }
    this.metrics.misses += 1;
    return { hit: false, value: undefined };
  }

  set(key, value, { ttlMs, now = this.now } = {}) {
    const ttl = Math.max(1, Number(ttlMs) || 1);
    const prior = this.entries.get(key);
    if (prior) this.retainedBytes -= prior.bytes || 0;
    const bytes = Math.max(0, Number(this.sizeOf(key)) || 0) + Math.max(0, Number(this.sizeOf(value)) || 0);
    this.entries.delete(key);
    if (bytes > this.maxBytes) {
      this.metrics.evictions += prior ? 1 : 0;
      return value;
    }
    while (this.entries.size >= this.maxEntries || (this.entries.size > 0 && this.retainedBytes + bytes > this.maxBytes)) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) {
        this.retainedBytes -= this.entries.get(oldest.value)?.bytes || 0;
        this.entries.delete(oldest.value);
        this.metrics.evictions += 1;
      }
    }
    this.entries.set(key, { value, expiresAt: Number(now()) + ttl, bytes });
    this.retainedBytes += bytes;
    return value;
  }

  async getOrLoad(key, load, { ttlMs = 1, ttlForValue = null, now = this.now } = {}) {
    const cached = this.get(key, { now });
    if (cached.hit) return cached.value;
    if (this.inflight.has(key)) {
      this.metrics.hits += 1;
      return this.inflight.get(key);
    }
    const generation = this._currentGeneration(key);
    this.metrics.loads += 1;
    const pending = Promise.resolve()
      .then(load)
      .then(value => {
        if (this._currentGeneration(key) === generation) {
          this.set(key, value, { ttlMs: typeof ttlForValue === 'function' ? ttlForValue(value) : ttlMs, now });
        }
        return value;
      })
      .finally(() => {
        if (this.inflight.get(key) === pending) this.inflight.delete(key);
      });
    this.inflight.set(key, pending);
    return pending;
  }

  invalidate(key) {
    this._bumpGeneration(key);
    this.retainedBytes -= this.entries.get(key)?.bytes || 0;
    this.entries.delete(key);
    this.inflight.delete(key);
    this.metrics.invalidations += 1;
  }

  invalidateWhere(predicate) {
    const keys = new Set([...this.entries.keys(), ...this.inflight.keys(), ...this.generations.keys()]);
    for (const key of keys) {
      if (predicate(key)) this.invalidate(key);
    }
  }

  clear() {
    const keys = new Set([...this.entries.keys(), ...this.inflight.keys(), ...this.generations.keys()]);
    for (const key of keys) this._bumpGeneration(key);
    this.entries.clear();
    this.retainedBytes = 0;
    this.inflight.clear();
    this.metrics.invalidations += keys.size;
  }

  snapshotMetrics() {
    return { ...this.metrics, entries: this.entries.size, inflight: this.inflight.size, retainedBytes: this.retainedBytes, maxBytes: this.maxBytes };
  }

  resetMetrics() {
    this.metrics = { hits: 0, misses: 0, loads: 0, evictions: 0, invalidations: 0 };
  }
}
