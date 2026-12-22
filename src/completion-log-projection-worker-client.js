import { Worker } from 'node:worker_threads';
import { handleCompletionParseTelemetry, recordCompletionParseWorker } from './completion-parse-telemetry.js';

const WORKER_URL = new URL('./completion-log-projection-worker.js', import.meta.url);
export const DEFAULT_COMPLETION_LOG_PREPARE_TIMEOUT_MS = 30_000;

/**
 * Completion-log healing and archive reconstruction are synchronous by design,
 * so source-mode Electron must never run them on its shared main/server thread.
 * A projection owns the integration mutex and performs exactly one preparation,
 * making a short-lived worker the smallest isolation boundary for this path.
 */
function runCompletionLogProjectionWorker(op, args, {
  timeoutMs = DEFAULT_COMPLETION_LOG_PREPARE_TIMEOUT_MS,
} = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_URL, { execArgv: [] });
    recordCompletionParseWorker(worker, { name: 'completion-log-publication' });
    const started = performance.now();
    let settled = false;
    let timer = null;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      recordCompletionParseWorker(worker, { name: 'completion-log-publication', stopped: true });
      worker.removeAllListeners();
      void worker.terminate().catch(() => {});
      callback(value);
    };
    timer = setTimeout(() => {
      finish(reject, new Error(`completion-log projection worker timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    worker.on('message', message => {
      if (handleCompletionParseTelemetry(message)) return;
      if (message?.error) {
        finish(reject, new Error(`completion-log projection worker failed: ${message.error.message}`));
        return;
      }
      finish(resolve, {
        ...(message?.result || {}),
        workerMs: Number(message?.workerMs || 0),
        totalMs: Math.max(1, Math.round(performance.now() - started)),
      });
    });
    worker.once('error', error => finish(reject, error));
    worker.once('exit', code => {
      if (code !== 0) finish(reject, new Error(`completion-log projection worker exited (code ${code})`));
    });
    worker.postMessage({ op, args });
  });
}

export function prepareCompletionLogProjectionOffThread(args, options = {}) {
  return runCompletionLogProjectionWorker('prepare', args, options);
}

export function prepareCompletionLogBatchOffThread(args, options = {}) {
  return runCompletionLogProjectionWorker('prepare-batch', args, options);
}

export function replayCompletionLogProjectionOffThread(args, options = {}) {
  return runCompletionLogProjectionWorker('replay', args, options);
}
