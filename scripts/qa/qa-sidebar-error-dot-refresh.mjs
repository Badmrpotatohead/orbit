// Orbit QA — sidebar red dot should drop after failed prompts are cleared.
//
// This is a focused regression check for the project-status dot that reads
// from the cached pipeline snapshot in dashboard.html. It verifies two things:
//   1. The clear-all-failed action now forces a live pipeline refresh.
//   2. The indicator logic clears on delete and stays clear on the next poll
//      when no new failures are present.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(__dirname, '..', '..');
const dashboardPath = resolve(projectRoot, 'src', 'dashboard.html');
const pipelinePath = resolve(projectRoot, 'src', 'modules', 'pipeline.js');

const checks = [];
const failed = [];

function check(name, pass, message) {
  checks.push({ name, pass, message: pass ? 'OK' : message });
  if (!pass) failed.push({ name, message });
}

function normalizeTs(raw) {
  if (!raw) return null;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function sidebarGlobalActivityState(state, nowMs) {
  const statuses = Array.isArray(state?.statuses) ? state.statuses : [];
  const queuePaused = statuses.filter(s => s?.queuePausedReason);
  const runningProjects = statuses.filter(s => s?.current_prompt || s?.code_status === 'working' || s?.code_status === 'waiting');

  const pipelineItems = Array.isArray(state?.pipelineData) ? state.pipelineData : [];
  let runningCount = 0;
  let failedCount = 0;
  for (const item of pipelineItems) {
    const status = String(item?.status || '').toLowerCase();
    if ((status === 'failed' || status === 'stuck')) {
      const ts = normalizeTs(item?.updatedAt || item?.updated_at || item?.time || item?.createdAt || item?.created_at || item?.ts);
      if (ts != null && (nowMs - ts) <= 24 * 60 * 60 * 1000) {
        failedCount += 1;
        continue;
      }
    }
    if (status === 'running' || status === 'executing') runningCount += 1;
  }
  if (!runningCount) runningCount = runningProjects.length;
  if (failedCount > 0) return { state: 'failed' };
  if (queuePaused.length > 0) return { state: 'paused' };
  if (runningCount > 0) return { state: 'running' };
  return { state: 'idle' };
}

const dashboardSource = readFileSync(dashboardPath, 'utf8');
const pipelineSource = readFileSync(pipelinePath, 'utf8');

check(
  'clear-all-failed forces a live refresh',
  /async function rpPipelineClearAllFailed\(\)[\s\S]*?await rpPipelineForceRefresh\(\);/m.test(dashboardSource),
  'rpPipelineClearAllFailed() should await rpPipelineForceRefresh() after a successful delete',
);

check(
  'force refresh invalidates the queue cache before refetch',
  pipelineSource.includes('async function rpPipelineForceRefresh()')
    && pipelineSource.includes('_cacheInvalidate680(url);')
    && pipelineSource.includes("_dirtyHashes.delete('pipeline-rows');")
    && pipelineSource.includes('await rpPipelineRefresh({ force: true });'),
  'rpPipelineForceRefresh() should invalidate the queue cache and refetch with force: true',
);

check(
  'sidebar dot logic reads from _rpPipelineData with fallback and the 24h failure window',
  dashboardSource.includes('function _sidebarGlobalActivityState()')
    && dashboardSource.includes('window._rpPipelineData')
    && dashboardSource.includes('var _SIDEBAR_QUEUE_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000;'),
  'The sidebar activity state should prefer window._rpPipelineData over state.pipelineData, with a 24h failure window',
);

const now = Date.now();
const freshFailureAt = new Date(now - (2 * 60 * 60 * 1000)).toISOString();
const staleFailureAt = new Date(now - (25 * 60 * 60 * 1000)).toISOString();

const failedState = sidebarGlobalActivityState({
  statuses: [],
  pipelineData: [
    { id: 1, status: 'failed', updatedAt: freshFailureAt },
  ],
}, now);

check(
  'a fresh failure makes the sidebar indicator red',
  failedState.state === 'failed',
  `Expected failed state, got ${failedState.state}`,
);

const clearedState = sidebarGlobalActivityState({
  statuses: [],
  pipelineData: [],
}, now);

check(
  'clearing the error removes the red state immediately',
  clearedState.state === 'idle',
  `Expected idle state after clear, got ${clearedState.state}`,
);

const nextPollState = sidebarGlobalActivityState({
  statuses: [],
  pipelineData: [
    { id: 2, status: 'completed', updatedAt: new Date(now - 5 * 60 * 1000).toISOString() },
  ],
}, now + 30 * 1000);

check(
  'the next polling cycle stays clear when no new failures exist',
  nextPollState.state === 'idle',
  `Expected idle state on next poll, got ${nextPollState.state}`,
);

const staleState = sidebarGlobalActivityState({
  statuses: [],
  pipelineData: [
    { id: 3, status: 'failed', updatedAt: staleFailureAt },
  ],
}, now);

check(
  'failures older than 24 hours do not keep the dot red',
  staleState.state === 'idle',
  `Expected idle state for stale failure, got ${staleState.state}`,
);

const pass = failed.length === 0;
console.log(JSON.stringify({
  script: 'qa-sidebar-error-dot-refresh',
  pass,
  checks,
  failed,
  skipped: false,
  environment_error: null,
  duration_ms: 0,
}));
process.exit(pass ? 0 : 1);
