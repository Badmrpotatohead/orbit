import { parentPort, workerData } from 'node:worker_threads';

import { listSalvageRefsSummary } from './run-branch-reconciler.js';

try {
  const value = listSalvageRefsSummary(workerData);
  parentPort?.postMessage({ ok: true, value });
} catch (error) {
  parentPort?.postMessage({ ok: false, error: error?.message || String(error) });
}
