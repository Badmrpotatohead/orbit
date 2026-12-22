import { monitorEventLoopDelay } from 'node:perf_hooks';

import { loadConfig } from '../src/config.js';
import {
  buildQueueAllOffThread,
  canonicalQueueAllRequestKey,
  resetQueueAllBuildWorkerForTests,
} from '../src/queue-all-build-worker-client.js';

const RUNS = Math.max(3, Number(process.argv[2]) || 7);
const params = { activeOnly: true, showAll: false, days: 1, tab: null, limit: 100 };
const rawProjects = loadConfig().projects || {};
const projects = Object.fromEntries(Object.entries(rawProjects).map(([slug, project]) => [slug, {
  path: project?.path || null,
  completionLog: project?.completion_log || 'COMPLETION_LOG.md',
  display_name: project?.display_name || slug,
}]));

function percentile(values, pct) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * pct))] || 0;
}

function stats(values) {
  return {
    p50: Number(percentile(values, 0.50).toFixed(2)),
    p95: Number(percentile(values, 0.95).toFixed(2)),
    max: Number(Math.max(...values).toFixed(2)),
  };
}

async function run(index) {
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  histogram.enable();
  let previous = performance.now();
  let tickerMax = 0;
  const ticker = setInterval(() => {
    const now = performance.now();
    tickerMax = Math.max(tickerMax, now - previous - 2);
    previous = now;
  }, 2);
  const started = performance.now();
  try {
    const result = await buildQueueAllOffThread({
      params,
      nowMs: Date.now(),
      config: { projects },
      expectedProjectionHeads: {},
      activeProcesses: [],
      dismissedIds: [],
    }, { requestKey: `${canonicalQueueAllRequestKey(params, 'benchmark')}:${index}` });
    return {
      totalMs: performance.now() - started,
      workerMs: result.workerMs,
      mainLoopGapMs: Math.max(tickerMax, histogram.max / 1e6),
      payloadBytes: result.payloadBytes,
      itemCount: result.itemCount,
      stages: result.phaseTimings || {},
    };
  } finally {
    clearInterval(ticker);
    histogram.disable();
  }
}

try {
  await run('warmup');
  const samples = [];
  for (let index = 0; index < RUNS; index += 1) samples.push(await run(index));
  const stageNames = [...new Set(samples.flatMap(sample => Object.keys(sample.stages)))];
  const stageStats = Object.fromEntries(stageNames.map(name => [name, stats(samples.map(sample => Number(sample.stages[name]) || 0))]));
  process.stdout.write(`${JSON.stringify({
    runs: RUNS,
    mainLoopGapMs: stats(samples.map(sample => sample.mainLoopGapMs)),
    totalMs: stats(samples.map(sample => sample.totalMs)),
    workerMs: stats(samples.map(sample => sample.workerMs)),
    payloadBytes: stats(samples.map(sample => sample.payloadBytes)),
    itemCount: stats(samples.map(sample => sample.itemCount)),
    stages: stageStats,
  }, null, 2)}\n`);
} finally {
  await resetQueueAllBuildWorkerForTests();
}
