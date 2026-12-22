import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadUmd(relativePath, additions = {}) {
  const module = { exports: {} };
  const sandbox = {
    module,
    exports: module.exports,
    console,
    Map,
    Set,
    WeakRef,
    Object,
    Array,
    Number,
    String,
    Math,
    Date,
    TypeError,
    RangeError,
    Error,
    ...additions,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(readFileSync(path.join(root, relativePath), 'utf8'), sandbox, { filename: relativePath });
  return { api: module.exports, sandbox };
}

const virtualizerApi = loadUmd('src/modules/pipeline-history-virtualizer.js').api;
const nodeIndexApi = loadUmd('src/modules/pipeline-node-index.js').api;

const rows = (count, prefix = 'row') => Array.from({ length: count }, (_, index) => ({
  renderKey: `${prefix}:${index}`,
  item: { queueRowId: index + 1 },
}));

function connectedNode(key, section = 'history') {
  return {
    isConnected: true,
    dataset: { renderKey: key, rpReducerOwned: section },
    parentElement: { dataset: { rpReducerCards: section } },
  };
}

test('Prompt #6579 calculates a bounded virtual window and plateaus after 500 off-screen rows', () => {
  const virtualizer = virtualizerApi.createHistoryVirtualizer({ estimatedHeight: 100, overscan: 6, maxMounted: 100 });
  virtualizer.setModels(rows(650));
  const baseline = virtualizer.calculateWindow({ scrollTop: 24_000, viewportHeight: 900 });
  assert.ok(baseline.mountedCount <= 100);
  virtualizer.setModels(rows(1150));
  const expanded = virtualizer.calculateWindow({ scrollTop: 24_000, viewportHeight: 900 });
  assert.equal(expanded.mountedCount, baseline.mountedCount);
  assert.equal(expanded.topSpacer, baseline.topSpacer);
  assert.ok(expanded.bottomSpacer > baseline.bottomSpacer);
});

test('Prompt #6579 corrects variable heights and preserves a downstream scroll anchor', () => {
  const virtualizer = virtualizerApi.createHistoryVirtualizer({ estimatedHeight: 100 });
  virtualizer.setModels(rows(20));
  const anchor = virtualizer.captureAnchor(550);
  assert.equal(anchor.key, 'row:5');
  const correction = virtualizer.measure('row:2', 180, anchor);
  assert.equal(correction.scrollCorrection, 80);
  assert.equal(virtualizer.restoreAnchor(anchor), 630);
  assert.equal(virtualizer.measure('row:8', 220, anchor).scrollCorrection, 0);
});

test('Prompt #6579 preserves the canonical anchor across insert, removal, reorder, and filtering', () => {
  const virtualizer = virtualizerApi.createHistoryVirtualizer({ estimatedHeight: 50 });
  virtualizer.setModels(rows(30));
  const anchor = virtualizer.captureAnchor(525);
  assert.equal(anchor.key, 'row:10');
  virtualizer.setModels([{ renderKey: 'new:top' }, ...rows(30)]);
  assert.equal(virtualizer.restoreAnchor(anchor), 575);
  const reordered = rows(30).filter((row) => row.renderKey !== 'row:3').reverse();
  virtualizer.setModels(reordered);
  assert.equal(virtualizer.indexOf(anchor.key), 19);
  assert.equal(virtualizer.restoreAnchor(anchor), 975);
});

test('Prompt #6579 directly positions and mounts first, middle, and last off-screen rows', () => {
  const virtualizer = virtualizerApi.createHistoryVirtualizer({ estimatedHeight: 72, maxMounted: 100 });
  virtualizer.setModels(rows(1150));
  for (const key of ['row:0', 'row:575', 'row:1149']) {
    const position = virtualizer.positionForKey(key, { viewportHeight: 800, align: 'center' });
    const window = virtualizer.windowForKey(key);
    assert.ok(position);
    assert.ok(window.keys.includes(key));
    assert.ok(window.mountedCount <= 100);
  }
});

test('Prompt #6579 rejects duplicate history keys without retaining card nodes', () => {
  const virtualizer = virtualizerApi.createHistoryVirtualizer();
  assert.throws(() => virtualizer.setModels([{ renderKey: 'same' }, { renderKey: 'same' }]), /Duplicate Pipeline History render key/);
  virtualizer.setModels(rows(10));
  virtualizer.measure('row:3', 240);
  const snapshot = virtualizer.snapshot();
  assert.equal(snapshot.measuredCount, 1);
  assert.equal(Object.values(snapshot).some((value) => value?.nodeType), false);
});

test('Prompt #6579 keyed node registration rejects duplicates, disconnected nodes, and wrong sections', () => {
  const index = nodeIndexApi.createPipelineNodeIndex();
  const first = connectedNode('row:1');
  assert.equal(index.register('row:1', first, 'history'), true);
  assert.equal(index.get('row:1', 'history'), first);
  assert.throws(() => index.register('row:1', connectedNode('row:1'), 'history'), /Duplicate mounted Pipeline render key/);
  assert.equal(index.register('row:2', { ...connectedNode('row:2'), isConnected: false }, 'history'), false);
  assert.equal(index.register('row:3', connectedNode('row:3', 'running'), 'history'), false);
  first.isConnected = false;
  assert.equal(index.get('row:1'), null);
  assert.equal(index.snapshot().size, 0);
});

test('Prompt #6579 keyed disposal returns fifty mount/unmount cycles to baseline', () => {
  const index = nodeIndexApi.createPipelineNodeIndex();
  for (let cycle = 0; cycle < 50; cycle += 1) {
    const mounted = rows(80, `cycle-${cycle}`).map((model) => connectedNode(model.renderKey));
    mounted.forEach((node) => index.register(node.dataset.renderKey, node, 'history'));
    assert.equal(index.snapshot().size, 80);
    mounted.forEach((node) => {
      assert.equal(index.unregisterNode(node), true);
      node.isConnected = false;
    });
    assert.equal(index.snapshot().size, 0);
  }
  assert.equal(index.snapshot().invalid.length, 0);
});

test('Prompt #6579 node-index rebuilds are fenced to explicit recovery reasons', () => {
  const index = nodeIndexApi.createPipelineNodeIndex();
  const node = connectedNode('row:1');
  const fakeRoot = { querySelectorAll: () => [node] };
  assert.throws(() => index.rebuild(fakeRoot, 'normal-poll'), /not allowed/);
  assert.equal(index.rebuild(fakeRoot, 'initial-load'), 1);
  assert.equal(index.rebuild(fakeRoot, 'sequence-recovery'), 1);
  assert.equal(index.snapshot().rebuilds, 2);
});

test('Prompt #6579 rollout switches are independent, default-on, and fully reversible', () => {
  const storage = new Map();
  const localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
  };
  const performance = { now: () => 1 };
  const { api } = loadUmd('src/modules/renderer-performance-recovery.js', {
    localStorage,
    performance,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
  const names = ['pipelineHistoryVirtualization', 'pipelineKeyedNodeIndex', 'pipelineDeltaOnlyPolling'];
  assert.ok(names.every((name) => api.flag(name) === true));
  names.forEach((name) => assert.equal(api.setFlag(name, false), true));
  assert.ok(names.every((name) => api.flag(name) === false));
  api.setFlag('pipelineKeyedNodeIndex', true);
  assert.equal(api.flag('pipelineKeyedNodeIndex'), true);
  assert.equal(api.flag('pipelineHistoryVirtualization'), false);
  assert.equal(api.flag('pipelineDeltaOnlyPolling'), false);
});

test('Pipeline History mounted-card bound is enforced only while virtualization is enabled', () => {
  const pipeline = readFileSync(path.join(root, 'src', 'modules', 'pipeline.js'), 'utf8');
  assert.match(
    pipeline,
    /mountedHistoryCards = virtualHistory[\s\S]*querySelectorAll\(':scope > \[data-render-key\]'\)\.length[\s\S]*if \(virtualHistory && mountedHistoryCards > historyMountedBound\)/,
    'the virtualized-card safety bound must not reject the unvirtualized control authority',
  );
});

test('direct Pipeline History navigation commits its virtual window inside a viewport transaction', () => {
  const pipeline = readFileSync(path.join(root, 'src', 'modules', 'pipeline.js'), 'utf8');
  assert.match(
    pipeline,
    /selectionCard && selection\?\.isCollapsed === false[\s\S]*return false;[\s\S]*focusedHistoryCard\.blur\(\)/,
    'direct navigation must preserve active text selection and release only transferable focus',
  );
  assert.match(
    pipeline,
    /_rpRunViewportTransaction\(\{ reason: 'navigation' \}, \(\) => \{\s*_rpPipelineReconcileSectionDom\('history'/,
  );
});

test('Prompt #6579 production seams enforce lifecycle cleanup, delta polls, and static visual fallback', () => {
  const dashboard = readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
  const pipeline = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
  const store = readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
  assert.match(dashboard, /pipeline-node-index\.js/);
  assert.match(dashboard, /pipeline-history-virtualizer\.js/);
  assert.match(pipeline, /_RP_HISTORY_MAX_MOUNTED = 100/);
  assert.match(pipeline, /OrbitRendererLifecycleRegistry\.dispose\(_rpPipelineHistoryCardOwner/);
  assert.match(pipeline, /pipelineDeltaOnlyPolling/);
  assert.match(pipeline, /const changedSections = new Set\(\)/);
  assert.match(pipeline, /_rpPollStoreChanged && _rpPipelinePerfFlag\('pipelineDeltaOnlyPolling'\)/);
  assert.match(pipeline, /const requestedSections = Array\.isArray\(options\.sections\)/);
  assert.match(pipeline, /historyOffscreenMutations/);
  assert.match(pipeline, /_rpPipelineNavigateHistoryKey/);
  assert.match(pipeline, /pipeline-layout-measurement/);
  assert.match(store, /adapter\.didMount/);
  assert.match(store, /adapter\.willUnmount/);
  assert.match(store, /adapter\.didRetain/);
  assert.match(pipeline, /function _rpPipelinePatchOwnedCardStateInPlace[\s\S]{0,900}_rpPipelineNodeIndex\.get\(renderKey\)/);
});
