const STRING_OVERHEAD_BYTES = 24;
const OBJECT_OVERHEAD_BYTES = 48;

export function estimateRetainedBytes(value, seen = new WeakSet()) {
  if (value == null) return 0;
  if (typeof value === 'string') return STRING_OVERHEAD_BYTES + Buffer.byteLength(value, 'utf8');
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return 8;
  if (typeof value !== 'object') return 0;
  if (Buffer.isBuffer(value)) return OBJECT_OVERHEAD_BYTES + value.byteLength;
  if (ArrayBuffer.isView(value)) return OBJECT_OVERHEAD_BYTES + value.byteLength;
  if (value instanceof ArrayBuffer) return OBJECT_OVERHEAD_BYTES + value.byteLength;
  if (seen.has(value)) return 0;
  seen.add(value);
  let bytes = OBJECT_OVERHEAD_BYTES;
  if (value instanceof Map) {
    for (const [key, entry] of value) bytes += estimateRetainedBytes(key, seen) + estimateRetainedBytes(entry, seen);
    return bytes;
  }
  if (value instanceof Set) {
    for (const entry of value) bytes += estimateRetainedBytes(entry, seen);
    return bytes;
  }
  if (Array.isArray(value)) {
    for (const entry of value) bytes += estimateRetainedBytes(entry, seen);
    return bytes;
  }
  for (const [key, entry] of Object.entries(value)) {
    bytes += Buffer.byteLength(key, 'utf8') + estimateRetainedBytes(entry, seen);
  }
  return bytes;
}

/** Map-compatible LRU with a hard aggregate byte ceiling. */
export class ByteBudgetLruCache {
  constructor({ maxBytes, maxEntries = Number.MAX_SAFE_INTEGER, sizeOf = estimateRetainedBytes } = {}) {
    this.maxBytes = Math.max(1, Number(maxBytes) || 1);
    this.maxEntries = Math.max(1, Number(maxEntries) || 1);
    this.sizeOf = sizeOf;
    this.map = new Map();
    this.retainedBytes = 0;
    this.evictions = 0;
    this.rejections = 0;
  }

  get size() { return this.map.size; }

  has(key) { return this.map.has(key); }

  get(key) {
    const record = this.map.get(key);
    if (!record) return undefined;
    this.map.delete(key);
    this.map.set(key, record);
    return record.value;
  }

  set(key, value) {
    const prior = this.map.get(key);
    if (prior) {
      this.retainedBytes -= prior.bytes;
      this.map.delete(key);
    }
    const bytes = Math.max(0, Number(this.sizeOf(key)) || 0) + Math.max(0, Number(this.sizeOf(value)) || 0);
    if (bytes > this.maxBytes) {
      this.rejections += 1;
      return this;
    }
    this.map.set(key, { value, bytes });
    this.retainedBytes += bytes;
    while (this.map.size > this.maxEntries || this.retainedBytes > this.maxBytes) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.delete(oldest.value);
      this.evictions += 1;
    }
    return this;
  }

  delete(key) {
    const record = this.map.get(key);
    if (!record) return false;
    this.retainedBytes -= record.bytes;
    return this.map.delete(key);
  }

  clear() {
    this.map.clear();
    this.retainedBytes = 0;
  }

  *keys() { yield* this.map.keys(); }
  *values() { for (const record of this.map.values()) yield record.value; }
  *entries() { for (const [key, record] of this.map) yield [key, record.value]; }
  [Symbol.iterator]() { return this.entries(); }

  diagnostics() {
    return {
      entries: this.map.size,
      retainedBytes: this.retainedBytes,
      maxBytes: this.maxBytes,
      maxEntries: this.maxEntries,
      evictions: this.evictions,
      rejections: this.rejections,
    };
  }
}
