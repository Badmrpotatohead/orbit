import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const contractSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const storeContext = vm.createContext({ console });
storeContext.globalThis = storeContext;
vm.runInContext(contractSource, storeContext, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, storeContext, { filename: 'pipeline-store.js' });
const store = storeContext.OrbitPipelineStore;

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const open = source.indexOf('{', source.indexOf(')', match.index));
  let depth = 1;
  let quote = '';
  let escaped = false;
  for (let index = open + 1; index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = '';
      continue;
    }
    if (character === "'" || character === '"' || character === '`') { quote = character; continue; }
    if (character === '{') depth += 1;
    if (character === '}' && --depth === 0) return source.slice(match.index, index + 1);
  }
  assert.fail(`${name} has no complete body`);
}

function makeItems(count) {
  return Array.from({ length: count }, (_, index) => {
    const status = index % 7 === 0 ? 'failed' : index % 5 === 0 ? 'completed' : 'running';
    return {
      id: `item-${index}`,
      queueRowId: count - index,
      renderKey: `queue:${count - index}`,
      project: `project-${index % 3}`,
      sourceNode: index % 2 === 0 ? 'local' : 'remote',
      status,
      section: status === 'completed' ? 'history' : status === 'failed' ? 'needs-attention' : 'running',
      title: index % 4 === 0 ? `needle ${index}` : `prompt ${index}`,
    };
  });
}

test('#6797 render windows mount exact 25-item batches for every filter population', () => {
  const items = makeItems(160);
  const mountedCounts = [];
  let previousKeys = [];
  for (let limit = 25; limit <= 175; limit += 25) {
    const window = store.selectPipelineRenderWindow(items, limit, 25);
    mountedCounts.push(window.mountedCount);
    // The window is no longer the feed's first N: live lanes are admitted before
    // history, so a long history cannot push waiting or running rows out of the
    // mounted set (2026-09-10 — 28 items against a 25 limit left both
    // dependency-waiting rows unrendered while the header still counted them).
    // Assert the invariants that actually matter for paging, plus the new rule.
    const keys = Array.from(window.items, item => item.renderKey);
    assert.equal(new Set(keys).size, keys.length, `limit ${limit} has no duplicates`);
    for (const key of previousKeys) {
      assert.ok(keys.includes(key), `limit ${limit} never drops a previously mounted row`);
    }
    previousKeys = keys;
    const sectionOf = (item) => store.derivePresentation(item).section;
    const mountedHistory = window.items.filter(item => sectionOf(item) === 'history').length;
    const totalLive = items.filter(item => sectionOf(item) !== 'history').length;
    const mountedLive = keys.length - mountedHistory;
    assert.ok(
      mountedHistory === 0 || mountedLive === Math.min(totalLive, limit),
      `limit ${limit}: history is admitted last, never ahead of a live lane`,
    );
  }
  assert.deepEqual(mountedCounts, [25, 50, 75, 100, 125, 150, 160]);
  assert.deepEqual(mountedCounts.slice(1).map((count, index) => count - mountedCounts[index]), [25, 25, 25, 25, 25, 10]);

  const filters = [
    { name: 'project', projectMatches: item => item.project === 'project-1' },
    { name: 'node', nodeMatches: item => item.sourceNode === 'local' },
    { name: 'search', searchMatches: item => item.title.includes('needle') },
    { name: 'status', feedFilter: 'errors', isActionableFailure: item => item.status === 'failed' },
    {
      name: 'composed',
      feedFilter: 'active',
      projectMatches: item => item.project === 'project-2',
      nodeMatches: item => item.sourceNode === 'remote',
      searchMatches: item => item.title.includes('prompt'),
    },
  ];
  for (const { name, ...options } of filters) {
    const view = store.partitionPipelineView(items, options);
    const window = store.selectPipelineRenderWindow(view.items, 25, 25);
    assert.equal(window.mountedCount, Math.min(25, view.items.length), `${name} initial cap`);
    assert.equal(window.totalCount, view.items.length, `${name} full matching count`);
    assert.equal(window.remainingCount, Math.max(0, view.items.length - 25), `${name} remaining count`);
  }

  const fullHeaderCounts = store.selectHeaderDisplayCounts(null, items);
  const mountedHeaderCounts = store.selectHeaderDisplayCounts(null, store.selectPipelineRenderWindow(items, 25, 25).items);
  assert.ok(Object.values(fullHeaderCounts).reduce((sum, value) => sum + value, 0)
    > Object.values(mountedHeaderCounts).reduce((sum, value) => sum + value, 0));
  assert.match(pipelineSource, /_rpPipelineHeaderCounts\(\)[\s\S]*?_rpPipelineLiveItems\(\)/);
  assert.match(pipelineSource, />Show 25 more<\/button>/);
});

test('retried History predecessors do not consume the visible render window', () => {
  const context = vm.createContext({ OrbitPipelineStore: store });
  context._rpPipelineReducerSectionForItem = item => store.derivePresentation(item).section;
  vm.runInContext([
    extractFunction(pipelineSource, '_rpIsRetriedItem'),
    extractFunction(pipelineSource, '_rpPipelineItemEligibleForWindow'),
  ].join('\n'), context);

  const live = [
    { queueRowId: 1, renderKey: 'queue:1', status: 'running', section: 'running' },
    { queueRowId: 2, renderKey: 'queue:2', status: 'running', section: 'running' },
  ];
  const history = Array.from({ length: 22 }, (_, index) => ({
    queueRowId: index + 3,
    renderKey: `queue:${index + 3}`,
    status: 'completed',
    section: 'history',
    pipelineOutcome: index < 19
      ? { kind: 'resolved', replacedByQueueId: index + 100 }
      : { kind: 'terminal' },
  }));
  const feed = [...live, ...history];
  const eligible = feed.filter(context._rpPipelineItemEligibleForWindow);
  const window = store.selectPipelineRenderWindow(eligible, 25, 25);

  assert.deepEqual(
    Array.from(window.items, item => item.renderKey),
    ['queue:1', 'queue:2', 'queue:22', 'queue:23', 'queue:24'],
    'the initial window contains every real card and no hidden retry predecessor',
  );
  assert.equal(window.totalCount, 5, 'the total reflects cards the renderer can actually show');
  assert.equal(window.remainingCount, 0, 'hidden retry predecessors do not create a false remainder');
  assert.equal(
    (pipelineSource.match(/visibleItems\.filter\(_rpPipelineItemEligibleForWindow\)/g) || []).length,
    2,
    'full renders and fast filter switches both filter hidden predecessors before pagination',
  );
});

test('#6797 ordinary refreshes preserve reveal count and filter changes reset it intentionally', () => {
  const renderCalls = [];
  const context = vm.createContext({
    OrbitPipelineStore: store,
    PIPELINE_DOM_WINDOW: 25,
    _rpPipelineWindowSize: 25,
    _rpPipelineWindowContextKey: null,
    rpPipelineRender: options => renderCalls.push(options),
  });
  vm.runInContext([
    extractFunction(pipelineSource, 'rpPipelineResetWindow'),
    extractFunction(pipelineSource, '_rpPipelineSyncWindowContext'),
    extractFunction(pipelineSource, 'rpPipelineLoadMore'),
    'this.api = { rpPipelineResetWindow, _rpPipelineSyncWindowContext, rpPipelineLoadMore };',
  ].join('\n'), context);

  const filters = { date: 'all', feed: 'all', node: 'all', project: 'all', search: '' };
  context.api._rpPipelineSyncWindowContext(filters);
  context.api.rpPipelineLoadMore();
  context.api.rpPipelineLoadMore();
  assert.equal(context._rpPipelineWindowSize, 75);
  context.api._rpPipelineSyncWindowContext({ ...filters });
  assert.equal(context._rpPipelineWindowSize, 75, 'ordinary refresh with unchanged filters preserves reveal count');
  context.api._rpPipelineSyncWindowContext({ ...filters, search: 'needle' });
  assert.equal(context._rpPipelineWindowSize, 25, 'an intentional filter change resets the window');
  assert.deepEqual(renderCalls.map(call => call.reason), ['load-more', 'load-more']);
});

test('#6797 off-window lane movements cannot bypass selector admission', () => {
  const context = vm.createContext({
    Set,
    OrbitPipelineStore: { PIPELINE_SECTIONS: ['running', 'waiting'] },
    _rpPipelineReducerSectionForItem: item => item.section,
    _rpPipelineSelectorOptionsBySection: {
      running: { allowedKeys: new Set(['mounted']) },
      waiting: { allowedKeys: new Set() },
    },
    _rpPipelinePendingLaneMovements: new Map(),
  });
  vm.runInContext(`${extractFunction(pipelineSource, '_rpPipelineStageLaneMovements')}\nthis.stage = _rpPipelineStageLaneMovements;`, context);
  const before = {
    order: ['mounted', 'off-window'],
    itemsByKey: {
      mounted: { renderKey: 'mounted', section: 'running' },
      'off-window': { renderKey: 'off-window', section: 'running' },
    },
  };
  const after = {
    order: before.order,
    itemsByKey: {
      mounted: { renderKey: 'mounted', section: 'waiting' },
      'off-window': { renderKey: 'off-window', section: 'waiting' },
    },
  };
  context.stage(before, after);
  assert.deepEqual([...context._rpPipelineSelectorOptionsBySection.waiting.allowedKeys], ['mounted']);
  assert.deepEqual([...context._rpPipelinePendingLaneMovements.keys()], ['mounted']);
});

test('#6797 refresh stress retains nodes, bounds memory/resources, scroll, and health latency', async () => {
  global.gc?.();
  const beforeHeap = process.memoryUsage().heapUsed;
  const items = makeItems(200);
  const dom = new JSDOM('<!doctype html><div id="pipeline"></div>');
  const document = dom.window.document;
  const section = document.getElementById('pipeline');
  section.scrollTop = 640;
  const versions = new Map();
  const modelsFor = (population) => store.selectPipelineRenderWindow(population, 25, 25).items.map(item => ({
    renderKey: item.renderKey,
    item,
    structuralFingerprint: `structure:${item.renderKey}`,
    visibleFingerprint: `visible:${item.renderKey}:${versions.get(item.renderKey) || 0}`,
  }));
  const adapter = {
    createNode(model) {
      const node = document.createElement('article');
      node.textContent = model.visibleFingerprint;
      return node;
    },
    patchNode(node, model) {
      node.textContent = model.visibleFingerprint;
      return true;
    },
  };

  store.reconcileKeyedSection(section, modelsFor(items), adapter);
  assert.equal(section.children.length, 25);
  const initialNodes = new Map([...section.children].map(node => [node.dataset.renderKey, node]));

  const server = http.createServer((request, response) => {
    if (request.url !== '/health') { response.writeHead(404).end(); return; }
    response.setHeader('content-type', 'application/json');
    response.end('{"ok":true}');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const healthUrl = `http://127.0.0.1:${address.port}/health`;
  const healthLatencies = [];
  let probing = true;
  const probe = (async () => {
    while (probing) {
      const started = performance.now();
      const response = await fetch(healthUrl);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true });
      healthLatencies.push(performance.now() - started);
      await new Promise(resolve => setImmediate(resolve));
    }
  })();

  try {
    for (let cycle = 0; cycle < 400; cycle += 1) {
      const target = items[cycle % 25].renderKey;
      versions.set(target, (versions.get(target) || 0) + 1);
      const population = cycle % 3 === 0
        ? [...items, { ...items.at(-1), id: `poll-${cycle}`, renderKey: `poll:${cycle}` }]
        : items;
      store.reconcileKeyedSection(section, modelsFor(population), adapter);
      assert.equal(section.children.length, 25, `cycle ${cycle} mounted count`);
      assert.equal(section.scrollTop, 640, `cycle ${cycle} scroll position`);
      for (const [key, node] of initialNodes) {
        assert.equal([...section.children].find(candidate => candidate.dataset.renderKey === key), node, `${key} identity`);
      }
      if (cycle % 10 === 0) await new Promise(resolve => setImmediate(resolve));
    }
  } finally {
    probing = false;
    await probe;
    await new Promise(resolve => server.close(resolve));
  }

  const overlay = store.createOverlayState();
  const state = store.reducePipeline(store.createPipelineState(), { type: 'POLL_SNAPSHOT', items });
  store.resetSelectorCacheInstrumentation();
  for (let index = 0; index < store.SELECTOR_CACHE_MAX_ENTRIES + 20; index += 1) {
    store.selectSectionViewModels(state, overlay, 'running', { allowedKeys: new Set([items[index].renderKey]) });
  }
  const cacheMetrics = store.selectorCacheInstrumentationSnapshot();
  assert.ok(cacheMetrics.evictions > 0, 'selector cache evicts old filter/window variants');
  assert.match(pipelineSource, /if \(_rpScrollTrackingWired\) return true;/);
  assert.match(pipelineSource, /if \(!_rpScrollTrackingObserver && typeof MutationObserver === 'function'\)/);
  assert.match(pipelineSource, /singletonKey: 'scroll-container-discovery'/);
  assert.match(pipelineSource, /if \(_rpHistoryResizeObserver \|\| typeof ResizeObserver === 'undefined'\)/);

  global.gc?.();
  const afterHeap = process.memoryUsage().heapUsed;
  const heapDelta = afterHeap - beforeHeap;
  const maxHealthLatencyMs = Math.max(...healthLatencies);
  assert.ok(healthLatencies.length > 0, 'health endpoint was probed during refresh stress');
  assert.ok(maxHealthLatencyMs < 1_000, `health latency stayed below one second (max ${maxHealthLatencyMs.toFixed(1)}ms)`);
  assert.ok(heapDelta < 64 * 1024 * 1024, `heap growth stayed bounded (${heapDelta} bytes)`);
  assert.equal(section.children.length, 25);

  console.log('[pipeline-pagination-stress]', JSON.stringify({
    dataset: items.length,
    mountedBefore: initialNodes.size,
    mountedAfter: section.children.length,
    refreshCycles: 400,
    healthProbes: healthLatencies.length,
    maxHealthLatencyMs: Number(maxHealthLatencyMs.toFixed(1)),
    heapDeltaBytes: heapDelta,
    selectorCacheEvictions: cacheMetrics.evictions,
    observerSingletons: 2,
  }));
  dom.window.close();
});
