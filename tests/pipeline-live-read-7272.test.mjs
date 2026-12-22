import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const storeSource = readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const queueRouteSource = readFileSync(path.join(root, 'src/routes/queue.js'), 'utf8');
const queueSource = readFileSync(path.join(root, 'src/queue.js'), 'utf8');
const queueMcpSource = readFileSync(path.join(root, 'src/mcp-tools/queue.js'), 'utf8');

function loadStore() {
  const context = { window: {}, console, JSON, Object, Array, Number, String, Date, Set, Map };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(storeSource, context);
  return context.window.OrbitPipelineStore || context.OrbitPipelineStore;
}

function queueItem(id, status, extra = {}) {
  return {
    id: `queued-orbit-${id}`,
    renderKey: `queue:${id}`,
    queueRowId: id,
    project: 'orbit',
    status,
    placementStatus: status,
    updatedAt: extra.updatedAt || `2026-09-07T${String(id).padStart(2, '0')}:00:00.000Z`,
    ...extra,
  };
}

test('#7272 a complete selected-window snapshot replaces retained terminal rows before counts render', () => {
  const store = loadStore();
  const weekFailure = queueItem(12, 'failed', {
    pipelineOutcome: { kind: 'actionable_failure', actionAvailable: true },
  });
  const todayFailure = queueItem(1, 'failed', {
    pipelineOutcome: { kind: 'actionable_failure', actionAvailable: true },
  });
  let state = store.reducePipeline(null, {
    type: 'POLL_SNAPSHOT',
    items: [todayFailure, weekFailure],
    authoritativeForSelectedWindow: true,
  });
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [todayFailure],
    authoritativeForSelectedWindow: true,
  });

  assert.deepEqual(Array.from(state.order), ['queue:1']);
  assert.equal(state.itemsByKey['queue:12'], undefined);
});

test('#7272 a clear replaces a failed card with its settled cleared_error state', () => {
  const store = loadStore();
  const failed = queueItem(5, 'failed', {
    pipelineOutcome: { kind: 'actionable_failure', actionAvailable: true },
  });
  const cleared = queueItem(5, 'cleared_error', {
    clearedAt: '2026-09-07T12:00:00.000Z',
    updatedAt: '2026-09-07T12:00:00.000Z',
    pipelineOutcome: { kind: 'resolved', actionAvailable: false },
  });
  let state = store.reducePipeline(null, { type: 'POLL_SNAPSHOT', items: [failed] });
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [cleared],
    authoritativeForSelectedWindow: true,
  });

  assert.equal(state.itemsByKey['queue:5'].status, 'cleared_error');
  assert.equal(state.itemsByKey['queue:5'].pipelineOutcome.kind, 'resolved');
});

test('#7272 the Pipeline and queue route use the non-snapshot authoritative read path', () => {
  assert.match(pipelineSource, /params\.set\('fresh', '1'\)/);
  assert.match(pipelineSource, /if \(typeof _apiCache680 !== 'undefined'\) _apiCache680\.delete\(url\);/);
  assert.match(pipelineSource, /authoritativeForSelectedWindow: _rpPipelinePollIsAuthoritativeActive/);
  assert.match(queueRouteSource, /const authoritativeRead = req\.query\.fresh === '1' \|\| req\.query\.fresh === 'true';/);
  assert.match(queueRouteSource, /authoritativeRead \? null : _queueAllLastGood\.get\(requestKey\)/);
  assert.match(queueSource, /authoritative \? d\.prepare\(sql\) : _getActiveReadStatement\(d, sql\)/);
  assert.match(queueMcpSource, /queueListActive\(args\.project, args\.status \|\| null, \{ limit, newestFirst: true, authoritative: true \}\)/);
});
