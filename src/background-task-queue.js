function normalizeContext(context = {}) {
  const taskType = String(context.taskType || context.type || 'unknown').trim() || 'unknown';
  const project = String(context.project || '').trim() || null;
  const promptNumber = String(context.promptNumber ?? context.prompt_number ?? '').trim().replace(/^#/, '') || null;
  const queueRowId = String(context.queueRowId ?? context.queue_row_id ?? '').trim().replace(/^q/i, '') || null;
  return { taskType, project, promptNumber, queueRowId };
}

function contextLabel(context) {
  const parts = [`type=${context.taskType}`];
  if (context.project) parts.push(`project=${context.project}`);
  if (context.promptNumber) parts.push(`prompt=#${context.promptNumber}`);
  if (context.queueRowId) parts.push(`queueRow=q${context.queueRowId}`);
  return parts.join(' ');
}

function errorDetail(err) {
  if (err?.stack) return String(err.stack);
  if (err?.message) return `${err?.name || 'Error'}: ${err.message}`;
  return String(err);
}

/**
 * FIFO task queue with per-task failure isolation and observable state.
 * A rejected task is logged with its durable context, then the next task runs.
 */
export function createSerialBackgroundQueue({
  name = 'background-task',
  minIntervalMs = 0,
  maxTickMs = 0,
  log = console.error,
  now = Date.now,
  sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve)),
} = {}) {
  const queue = [];
  const idleWaiters = new Set();
  let running = false;
  let current = null;
  let completed = 0;
  let failed = 0;

  function resolveIdleWaiters() {
    if (running || queue.length > 0) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  }

  async function drain() {
    if (running) return;
    running = true;
    let tickStartedAtMs = now();
    try {
      while (queue.length > 0) {
        current = queue.shift();
        try {
          await current.run();
          completed++;
        } catch (err) {
          failed++;
          try {
            log(`[${name}] task failed ${contextLabel(current.context)}: ${errorDetail(err)}`);
          } catch (logErr) {
            console.error(`[${name}] task failed and logger threw: ${errorDetail(logErr)}; original=${errorDetail(err)}`);
          }
        } finally {
          current = null;
        }
        if (queue.length > 0 && minIntervalMs > 0) await sleep(minIntervalMs);
        if (queue.length > 0 && maxTickMs > 0 && now() - tickStartedAtMs >= maxTickMs) {
          await yieldToEventLoop();
          tickStartedAtMs = now();
        }
      }
    } finally {
      running = false;
      if (queue.length > 0) void drain();
      else resolveIdleWaiters();
    }
  }

  function enqueue(run, context = {}) {
    if (typeof run !== 'function') throw new TypeError(`${name} task must be a function`);
    queue.push({ run, context: normalizeContext(context), enqueuedAtMs: now() });
    void drain();
    return true;
  }

  function snapshot() {
    const pendingByType = {};
    for (const entry of queue) {
      pendingByType[entry.context.taskType] = (pendingByType[entry.context.taskType] || 0) + 1;
    }
    const oldest = queue[0] || current;
    return {
      depth: queue.length,
      running,
      inFlight: current?.context || null,
      pendingByType,
      oldestAgeMs: oldest ? Math.max(0, now() - oldest.enqueuedAtMs) : 0,
      completed,
      failed,
      minIntervalMs,
    };
  }

  function waitForIdle() {
    if (!running && queue.length === 0) return Promise.resolve();
    return new Promise(resolve => idleWaiters.add(resolve));
  }

  return { enqueue, drain, snapshot, waitForIdle };
}
