import { ByteBudgetLruCache } from './byte-budget-lru.js';

export function createQueueDataRevisionCache({ maxEntries = 32, maxBytes = 8 * 1024 * 1024 } = {}) {
  const entries = new ByteBudgetLruCache({ maxEntries, maxBytes });

  const get = (key, dataVersion) => {
    const normalizedKey = String(key);
    const entry = entries.get(normalizedKey);
    if (!entry || entry.dataVersion !== dataVersion) return { hit: false, value: undefined };
    entries.delete(normalizedKey);
    entries.set(normalizedKey, entry);
    return { hit: true, value: entry.value };
  };

  const set = (key, dataVersion, value) => {
    const normalizedKey = String(key);
    entries.delete(normalizedKey);
    entries.set(normalizedKey, { dataVersion, value });
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    return value;
  };

  const clear = () => entries.clear();

  return Object.freeze({ get, set, clear, size: () => entries.size });
}
