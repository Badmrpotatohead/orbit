import { parentPort, workerData } from 'node:worker_threads';

import { completeParkedHeldCommit, parkHeldCommit } from './commit-held-retry.js';

try {
  const operation = String(workerData?.operation || '');
  const payload = workerData?.payload || {};
  const result = operation === 'park'
    ? parkHeldCommit(payload)
    : operation === 'complete'
      ? completeParkedHeldCommit(payload)
      : (() => { throw new Error(`unknown commit-held worker operation: ${operation}`); })();
  parentPort?.postMessage({ ok: true, result });
} catch (error) {
  parentPort?.postMessage({ ok: false, error: String(error?.stack || error?.message || error) });
}
