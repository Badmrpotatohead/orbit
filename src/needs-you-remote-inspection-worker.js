import { parentPort, workerData } from 'node:worker_threads';
import { inspectProjectRemoteBackup } from './needs-you-remote-inspection.js';

try { parentPort?.postMessage({ ok: true, value: inspectProjectRemoteBackup(workerData) }); }
catch (error) { parentPort?.postMessage({ ok: false, error: error?.message || String(error) }); }
