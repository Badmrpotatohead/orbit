import { Worker } from 'node:worker_threads';

const WORKER_URL = new URL('./commit-held-worker.js', import.meta.url);

export function runCommitHeldWorker(operation, payload, { timeoutMs = 300_000 } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_URL, { workerData: { operation, payload } });
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    const timer = setTimeout(() => {
      void worker.terminate();
      finish(reject, new Error(`commit-held ${operation} worker timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    worker.once('message', message => {
      void worker.terminate();
      if (message?.ok) finish(resolve, message.result);
      else finish(reject, new Error(message?.error || `commit-held ${operation} worker failed`));
    });
    worker.once('error', error => finish(reject, error));
    worker.once('exit', code => {
      if (code !== 0) finish(reject, new Error(`commit-held ${operation} worker exited ${code}`));
    });
  });
}
