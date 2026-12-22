import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const routerSrc = readFileSync(join(process.cwd(), 'src', 'modules', 'sse-router.js'), 'utf8');
const dashboardSrc = readFileSync(join(process.cwd(), 'src', 'dashboard.html'), 'utf8');

test('SSE router batches replay bursts into one flush', () => {
  assert.match(routerSrc, /_replayBatch:\s*\[\]/);
  assert.match(routerSrc, /_replayBatchTimer:\s*null/);
  // #6509 replaced the unconditional per-frame flush with a burst-aware
  // scheduler: still one flush per frame at rest, a debounce window under load.
  assert.match(routerSrc, /requestAnimationFrame\(run\)/);
  assert.match(routerSrc, /setTimeout\(run, delay\)/);
  assert.match(routerSrc, /const batch = _sseCoalesceBatch\(this\._replayBatch\.splice\(0\)\)/);
  assert.match(routerSrc, /queueMutations\.normalizeBatch\(batch\)/);
  assert.match(routerSrc, /OrbitRendererPerformanceRecovery\.tasks\.run/);
});

test('SSE router resets reconnect backoff only after a stable connection', () => {
  const onopenIdx = routerSrc.indexOf('es.onopen');
  assert.notEqual(onopenIdx, -1, 'onopen handler must exist');
  const onopenBlock = routerSrc.slice(onopenIdx, onopenIdx + 1400);
  assert.match(onopenBlock, /this\._stableTimer = setTimeout\(\(\) => \{/);
  assert.match(onopenBlock, /_sseReconnectDelay = _SSE_BACKOFF_STEPS\[0\]/);
  assert.match(onopenBlock, /\}, 10000\);/);
  assert.match(routerSrc, /if \(this\._stableTimer\) \{ clearTimeout\(this\._stableTimer\); this\._stableTimer = null; \}/);
  assert.match(dashboardSrc, /window\.performFullDashboardSync = function\(\) \{/);
  assert.match(dashboardSrc, /rpPipelineRefresh\(\)/);
  assert.match(dashboardSrc, /_sseRouter\.on\('reconcile:full', async function\(evt\) \{/);
});

test('Pipeline card patches are coalesced per animation frame', () => {
  assert.match(dashboardSrc, /const _pipelinePatchQueue = new Map\(\)/);
  assert.match(dashboardSrc, /function _queuePipelineCardPatch\(item\)/);
  assert.match(dashboardSrc, /_pipelinePatchQueue\.set\(item\.queueRowId, item\)/);
  assert.match(dashboardSrc, /requestAnimationFrame\(\(\) => \{/);
  assert.match(dashboardSrc, /Array\.from\(_pipelinePatchQueue\.values\(\)\)/);
  assert.match(
    dashboardSrc,
    /rpPipelinePatchSingleCard\([\s\S]*?queuedItem\.promptNumber \|\| queuedItem\.promptNum \|\| queuedItem\.number,[\s\S]*?queuedItem,[\s\S]*?contentOnly: owned/,
  );
  assert.doesNotMatch(dashboardSrc, /if \(item && typeof _rpUpdateSingleCard === 'function'\) _rpUpdateSingleCard\(item\)/);
});
