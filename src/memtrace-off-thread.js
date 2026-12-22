// #8596 — run a synchronous, possibly slow function off Orbit's main thread.
//
// detectInstalledCodingAgents() resolves every agent CLI synchronously; on a
// loaded machine that held the main process for ~10 s per Memtrace start retry
// ("[event-loop] MAIN process stalled ~10000ms"). The worker absorbs the block.
import { Worker } from 'node:worker_threads';

const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
import(workerData.moduleUrl)
  .then((mod) => mod[workerData.exportName](...workerData.args))
  .then((result) => parentPort.postMessage({ ok: true, result }),
        (err) => parentPort.postMessage({ ok: false, error: String(err && err.message || err) }));
`;

export function runOffThread(moduleUrl, exportName, args = [], { timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { moduleUrl, exportName, args } });
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      fn(value);
    };
    timer = setTimeout(() => finish(reject, new Error(`off-thread ${exportName} timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    worker.once('message', (msg) => (msg.ok ? finish(resolve, msg.result) : finish(reject, new Error(msg.error))));
    worker.once('error', (err) => finish(reject, err));
    worker.once('exit', (code) => finish(reject, new Error(`off-thread ${exportName} exited ${code}`)));
  });
}

// TTL cache with in-flight de-duplication. Failures are not cached.
export function createCachedAsync(fn, { ttlMs, now = Date.now } = {}) {
  let value;
  let at = -Infinity;
  let inflight = null;
  return function cached() {
    if (now() - at < ttlMs) return Promise.resolve(value);
    if (!inflight) {
      inflight = Promise.resolve().then(fn).then((result) => {
        value = result;
        at = now();
        return result;
      }).finally(() => { inflight = null; });
    }
    return inflight;
  };
}
