// Heap-pressure helpers for in-memory caches. Keep these cheap: they must be
// safe to call from hot ingest paths (SSE attach, PTY enqueue, git facts).

import v8 from 'node:v8';

export const HEAP_PRESSURE_SOFT = 0.75;
export const HEAP_PRESSURE_HARD = 0.9;

export function heapPressureRatio() {
  try {
    const { used_heap_size: used, heap_size_limit: limit } = v8.getHeapStatistics();
    if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return 0;
    return used / limit;
  } catch {
    return 0;
  }
}

/**
 * Shrink a configured cache ceiling as V8 old-space fills so ingest backs off
 * before the process starts GC-thrashing.
 */
export function memoryPressureMaxEntries(baseMax, { nowRatio = heapPressureRatio } = {}) {
  const base = Math.max(1, Number(baseMax) || 1);
  const ratio = Number(nowRatio()) || 0;
  if (ratio >= HEAP_PRESSURE_HARD) return Math.max(1, Math.floor(base * 0.25));
  if (ratio >= HEAP_PRESSURE_SOFT) return Math.max(2, Math.floor(base * 0.5));
  return base;
}

export function evictMapToSize(map, maxEntries) {
  const max = Math.max(0, Number(maxEntries) || 0);
  if (!(map instanceof Map) || map.size <= max) return 0;
  let evicted = 0;
  for (const key of map.keys()) {
    if (map.size <= max) break;
    map.delete(key);
    evicted += 1;
  }
  return evicted;
}

export function touchMapEntry(map, key, value) {
  map.delete(key);
  map.set(key, value);
  return value;
}
