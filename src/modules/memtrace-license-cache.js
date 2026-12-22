export const MEMTRACE_LICENSE_SOURCE_CACHE_TTL_MS = 20_000;

export function createMemtraceLicenseCache({
  ttlMs = MEMTRACE_LICENSE_SOURCE_CACHE_TTL_MS,
  now = () => Date.now(),
  resolve,
  onRefresh = () => {},
} = {}) {
  if (typeof resolve !== 'function') throw new TypeError('resolve must be a function');

  let cachedValue;
  let cachedAt = 0;
  let hasCachedValue = false;

  const read = () => {
    const nowMs = now();
    if (hasCachedValue && (nowMs - cachedAt) < ttlMs) return cachedValue;

    cachedValue = resolve();
    cachedAt = nowMs;
    hasCachedValue = true;
    onRefresh(cachedValue);
    return cachedValue;
  };

  read.invalidate = () => {
    cachedValue = undefined;
    cachedAt = 0;
    hasCachedValue = false;
  };

  return read;
}
