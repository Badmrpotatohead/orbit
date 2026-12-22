import { parentPort, workerData } from 'node:worker_threads';

import { inspectSessionBranchBacklog } from './session-branch-backlog.js';

try {
  parentPort?.postMessage({ ok: true, value: inspectSessionBranchBacklog(workerData) });
} catch (error) {
  parentPort?.postMessage({ ok: false, error: error?.message || String(error) });
}
