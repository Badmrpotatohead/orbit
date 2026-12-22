// Worker-thread entry for the linked-dependency hardlink mirror.
// The mirror walks the entire canonical node_modules tree with synchronous
// fs calls (tens of thousands of lstat/link syscalls). Run on the server main
// thread it held the event loop for 51 seconds during a production agent
// launch (heavy op agent-spawn:orbit:queue, 2026-08-25); in here the identical
// synchronous walk blocks only this worker.
import { parentPort, workerData } from 'node:worker_threads';
import { linkCanonicalDependencies } from './worktree-linked-dependencies.js';

try {
  const result = linkCanonicalDependencies(workerData.projectRoot, workerData.worktreePath);
  // postMessage structured-clones the frozen result into plain objects — the
  // caller re-validates status, so losing Object.freeze across the boundary
  // is acceptable.
  parentPort.postMessage({ ok: true, result });
} catch (error) {
  parentPort.postMessage({ ok: false, error: String(error?.message || error || 'dependency link worker failed') });
}
