import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

import { buildProjectionOffThread } from '../src/completion-projection-worker-client.js';

test('#5209 production /queue/all defaults to canonical worker bytes with no request-thread seams', async () => {
  const source = await readFile(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  const registration = source.slice(source.indexOf('// #5209 — the worker now owns'), source.indexOf('// POST /queue/unblock'));
  assert.match(registration, /requireLocalhostOrToken,\s*_queueAllWorkerHandler/);
  assert.doesNotMatch(registration, /ORBIT_QUEUE_ALL_WORKER_V2/);

  const handler = source.slice(source.indexOf('const _queueAllWorkerHandler'), source.indexOf('// #5209 — the worker now owns'));
  assert.match(handler, /res\.end\(bodyBuffer\)/);
  assert.match(handler, /Content-Length/);
  assert.doesNotMatch(handler, /syncProjectsFromDisk\(\)|getQaBatchResults\(|getQaEnabledDate\(|_countOrbitReferenceDeltaEntries\(|_readVerdictIntegrityCount\(|JSON\.stringify\(|\.toString\(['"]utf8['"]\)/);
});

test('#5081 projection builds stay off the main thread and expose no markdown regeneration job', async () => {
  const cache = await readFile(new URL('../src/completion-projection-cache.js', import.meta.url), 'utf8');
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const client = await readFile(new URL('../src/completion-projection-worker-client.js', import.meta.url), 'utf8');
  const buildSlice = cache.slice(cache.indexOf('async function projectionBuildSlice'), cache.indexOf('function mergeProjectionEntries'));
  const rebuild = server.slice(server.indexOf('async function _rebuildProjectionCache'), server.indexOf('async function _projectionScheduleStateKey'));
  const postIntegration = server.slice(server.indexOf('function scheduleTargetedCompletionLogReconcile'), server.indexOf('async function reconcileCompletionLog'));
  assert.doesNotMatch(buildSlice, /withHeavyOp/);
  assert.doesNotMatch(rebuild, /withHeavyOpAsync|buildProjection:/);
  assert.doesNotMatch(client, /regenerateCompletionMarkdown|runWorker\(['"]markdown['"]/);
  assert.match(client, /projection build was not run on the main thread/);
  assert.match(postIntegration, /enqueueBackgroundRepositoryMaintenance/);
  assert.doesNotMatch(postIntegration, /regenerateCompletionMarkdownPostIntegrationOffThread/);
});

test('#5209 queue-all worker owns finalization and persisted overlay reads', async () => {
  const builder = await readFile(new URL('../src/queue-all-builder.js', import.meta.url), 'utf8');
  const worker = await readFile(new URL('../src/queue-all-build-worker.js', import.meta.url), 'utf8');
  const snapshots = await readFile(new URL('../src/queue-all-worker-snapshots.js', import.meta.url), 'utf8');
  assert.match(builder, /resolveQueueFinalizationEvidence/);
  assert.match(builder, /reconcileExposedStatusTriple/);
  assert.match(builder, /resolveCompletionSummary/);
  assert.match(worker, /readQueueAllWorkerSnapshots/);
  assert.match(snapshots, /completion-projection/);
  assert.match(snapshots, /qa_runs/);
  assert.match(snapshots, /verdict-integrity-status\.json/);
});

test('#5081 900-row projection build remains below the Phase-1 main-loop threshold', async () => {
  const args = {
    slug: 'orbit',
    commits: Array.from({ length: 120 }, (_, index) => ({
      hash: String(index + 1).padStart(40, 'a'),
      shortHash: String(index + 1).padStart(7, 'a'),
      committedAt: new Date(Date.UTC(2026, 6, 12, 12, 0, 0) - index * 1000).toISOString(),
      author: 'Orbit',
      message: `[Orbit] Prompt #${7000 - index} — substantive worker build`,
    })),
    promptRows: Array.from({ length: 950 }, (_, index) => ({
      id: index + 1,
      prompt_number: String(7000 - index),
      status: index < 120 ? 'partial' : 'completed',
      content: `[Orbit] Prompt #${7000 - index} — substantive worker build`,
      terminal_reason: index < 120 ? JSON.stringify({ state: 'SHIPPED', headline: 'persisted evidence' }) : null,
      completed_at: new Date(Date.UTC(2026, 6, 12, 12, 0, 0) - index * 1000).toISOString(),
    })),
  };
  let previous = performance.now();
  let maxGap = 0;
  const ticker = setInterval(() => {
    const current = performance.now();
    maxGap = Math.max(maxGap, current - previous);
    previous = current;
  }, 2);
  const entries = await buildProjectionOffThread(args).finally(() => clearInterval(ticker));
  assert.ok(entries.length >= 120);
  assert.ok(maxGap < 200, `main event loop gap ${maxGap.toFixed(1)}ms exceeded Phase-1 200ms threshold`);
});
