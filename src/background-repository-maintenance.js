import { createSerialBackgroundQueue } from './background-task-queue.js';

// Repository maintenance is deliberately slower than foreground Git. One task
// owns the worker globally, every repository gets its own queue entry, and a
// fresh event-loop turn separates bounded batches of work.
export const BACKGROUND_REPOSITORY_MIN_GAP_MS = 500;
export const BACKGROUND_REPOSITORY_TICK_BUDGET_MS = 25;

export function createBackgroundRepositoryMaintenanceGovernor({
  name = 'background-repository-maintenance',
  minIntervalMs = BACKGROUND_REPOSITORY_MIN_GAP_MS,
  maxTickMs = BACKGROUND_REPOSITORY_TICK_BUDGET_MS,
  log = console.error,
  now = Date.now,
  sleep,
  yieldToEventLoop,
} = {}) {
  const pendingKeys = new Set();
  const queue = createSerialBackgroundQueue({
    name,
    minIntervalMs,
    maxTickMs,
    log,
    now,
    ...(sleep ? { sleep } : {}),
    ...(yieldToEventLoop ? { yieldToEventLoop } : {}),
  });

  function enqueue(key, run, context = {}) {
    const normalizedKey = String(key || '').trim();
    if (!normalizedKey) throw new TypeError(`${name} task key is required`);
    if (typeof run !== 'function') throw new TypeError(`${name} task must be a function`);
    if (pendingKeys.has(normalizedKey)) return false;

    pendingKeys.add(normalizedKey);
    queue.enqueue(async () => {
      try {
        await run();
      } finally {
        pendingKeys.delete(normalizedKey);
      }
    }, context);
    return true;
  }

  function snapshot() {
    return {
      ...queue.snapshot(),
      concurrencyLimit: 1,
      pendingKeys: [...pendingKeys],
    };
  }

  return {
    enqueue,
    snapshot,
    waitForIdle: queue.waitForIdle,
  };
}

let sharedGovernor = null;

export function getBackgroundRepositoryMaintenanceGovernor(options = {}) {
  if (!sharedGovernor) sharedGovernor = createBackgroundRepositoryMaintenanceGovernor(options);
  return sharedGovernor;
}
