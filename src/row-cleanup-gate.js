// One process-local record of cleanup and salvage that outlive a released
// queue row. Return and retirement mark the lifecycle cleaned, then a pool
// rebuild or salvage keeps running. The claim CAS only sees claimed/settling
// attempts, so the watchdog and the queue-runner could each take the row.
// This registry is that missing predicate. It replaces the hole. It is not a
// second sweeper, timer, or settler: callers pin the async work they already
// do, and the claim waits here before the existing compare-and-set.

const inflight = new Map();

export const ROW_CLEANUP_IN_FLIGHT = 'row-cleanup-in-flight';

export function beginRowCleanup(rowId) {
  const id = Number(rowId);
  if (!Number.isSafeInteger(id) || id <= 0) return () => {};
  let entry = inflight.get(id);
  if (!entry) {
    entry = { count: 0, waiters: [] };
    inflight.set(id, entry);
  }
  entry.count += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = inflight.get(id);
    if (!current) return;
    current.count -= 1;
    if (current.count > 0) return;
    inflight.delete(id);
    const waiters = current.waiters.splice(0);
    for (const resolve of waiters) resolve();
  };
}

export function beginRowCleanups(rowIds) {
  const seen = new Set();
  const ends = [];
  for (const value of rowIds || []) {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    ends.push(beginRowCleanup(id));
  }
  return () => {
    for (const end of ends) end();
  };
}

export function rowCleanupPending(rowId) {
  const entry = inflight.get(Number(rowId));
  return Boolean(entry && entry.count > 0);
}

export function waitForRowCleanup(rowId) {
  const id = Number(rowId);
  const entry = inflight.get(id);
  if (!entry || entry.count <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const current = inflight.get(id);
    if (!current || current.count <= 0) {
      resolve();
      return;
    }
    current.waiters.push(resolve);
  });
}
