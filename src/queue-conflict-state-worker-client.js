import { Worker } from 'node:worker_threads';

const WORKER_URL = new URL('./queue-conflict-state-worker.js', import.meta.url);
let nextId = 1;

// The tracked-file marker scan reads every tracked file. Keeping that work and
// its git children in a dedicated worker ensures a slow disk cannot delay the
// HTTP/event-loop thread.
export function evaluateTrackedWorkingTreeConflictStateOffThread(projectRoot, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolveResult) => {
    const id = nextId++;
    const worker = new Worker(WORKER_URL, { execArgv: [] });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      resolveResult(result);
    };
    const timer = setTimeout(() => finish({
      ok: false,
      hasConflict: false,
      reason: 'worker_timeout',
      error: `queue conflict scan timed out after ${timeoutMs}ms`,
    }), Math.max(100, Number(timeoutMs) || 60_000));
    timer.unref?.();
    worker.once('message', message => finish(message?.result || {
      ok: false, hasConflict: false, reason: 'worker_protocol_error',
    }));
    worker.once('error', error => finish({
      ok: false, hasConflict: false, reason: 'worker_error', error: error.message,
    }));
    worker.once('exit', code => {
      if (code !== 0) finish({
        ok: false, hasConflict: false, reason: 'worker_exit', error: `queue conflict worker exited (${code})`,
      });
    });
    worker.postMessage({ id, projectRoot });
  });
}
