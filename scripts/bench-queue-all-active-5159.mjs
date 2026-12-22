import { performance } from 'node:perf_hooks';

import { queueDb } from '../src/paths.js';
import {
  readLegacyQueueAllRowsOffThread,
  resetQueueAllBuildWorkerForTests,
} from '../src/queue-all-build-worker-client.js';
import { openQueueAllReadOnlyDb } from '../src/queue-all-worker-db.js';

const db = openQueueAllReadOnlyDb(queueDb);
const beforeRows = db.prepare(`
  SELECT COUNT(*) AS count FROM prompts
   WHERE status NOT IN ('completed', 'failed', 'failed_setup', 'launch_failed', 'cancelled', 'archived')
`).get()?.count || 0;
const projectCount = db.prepare('SELECT COUNT(DISTINCT project) AS count FROM prompts').get()?.count || 0;
db.close();

const durations = [];
let rowCount = 0;
let previousTick = performance.now();
let maxMainBlock = 0;
const ticker = setInterval(() => {
  const current = performance.now();
  maxMainBlock = Math.max(maxMainBlock, current - previousTick - 2);
  previousTick = current;
}, 2);

try {
  for (let pass = 0; pass < 25; pass += 1) {
    const started = performance.now();
    const snapshot = await readLegacyQueueAllRowsOffThread(
      { activeOnly: true, showAll: false, days: 1 },
      { requestKey: `bench-5159-${pass}` },
    );
    durations.push(performance.now() - started);
    rowCount = snapshot.queueRows.length;
  }
} finally {
  clearInterval(ticker);
  await resetQueueAllBuildWorkerForTests();
}

durations.sort((a, b) => a - b);
const p95 = durations[Math.ceil(durations.length * 0.95) - 1];
console.log(
  `[queue/all] phase-breakdown fixture=production-db projects=${projectCount} beforeRows=${beforeRows} `
  + `rows=${rowCount} activeQueueRows=${p95.toFixed(2)}ms maxMainBlock=${maxMainBlock.toFixed(2)}ms`,
);

if (p95 >= 500 || maxMainBlock >= 500) process.exitCode = 1;
