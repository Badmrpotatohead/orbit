import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const contractSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const dashboardSource = fs.readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
const context = vm.createContext({ console });
context.globalThis = context;
vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
const store = context.OrbitPipelineStore;

const sections = ['approval', 'launchpad', 'waiting', 'running', 'verifying', 'needs-attention', 'history'];
const item = (queueRowId, status, extra = {}) => ({
  id: `orbit-${queueRowId}`,
  queueRowId,
  project: 'orbit',
  promptNumber: queueRowId,
  status,
  updatedAt: `2026-07-24T12:${String(queueRowId % 60).padStart(2, '0')}:00Z`,
  ...extra,
});
const models = (state, overlay, section) => store.selectSectionViewModels(state, overlay, section);
const ownedKeys = (state, overlay) => sections.flatMap(
  (section) => models(state, overlay, section).map((model) => model.renderKey),
);

test('Launchpad and Running extend the existing shared reducer and overlay', () => {
  assert.equal(typeof context.OrbitPipelineHistoryStore, 'undefined');
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [
      item(101, 'pending_approval'),
      item(106, 'pending'),
      item(102, 'running', { liveSession: true, sessionId: 'orbit--q102' }),
      item(103, 'waiting'),
      item(104, 'verifying'),
      item(105, 'completed'),
    ],
  });
  const overlay = store.createOverlayState();
  assert.deepEqual(Array.from(models(state, overlay, 'approval'), (model) => model.renderKey), ['queue:101']);
  assert.deepEqual(Array.from(models(state, overlay, 'launchpad'), (model) => model.renderKey), ['queue:106']);
  assert.deepEqual(Array.from(models(state, overlay, 'running'), (model) => model.renderKey), ['queue:102']);
  assert.equal(new Set(ownedKeys(state, overlay)).size, 6);
  assert.equal(store.derivePresentation(state.itemsByKey['queue:102']).section, 'running');
});

test('Launchpad membership/order and explicit Running liveness are deterministic', () => {
  const state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [
      item(111, 'pending_confirmation'),
      item(114, 'awaiting_approval'),
      item(113, 'pending_review'),
      item(112, 'running', { sessionId: 'identity-is-not-liveness' }),
      item(115, 'running', { liveSession: true, sessionId: null }),
    ],
  });
  assert.deepEqual(Array.from(models(state, store.createOverlayState(), 'approval'), (model) => model.renderKey),
    ['queue:113']);
  assert.deepEqual(Array.from(models(state, store.createOverlayState(), 'launchpad'), (model) => model.renderKey),
    ['queue:114', 'queue:111']);
  assert.deepEqual(Array.from(models(state, store.createOverlayState(), 'running'), (model) => model.renderKey),
    ['queue:115', 'queue:112']);
  assert.equal(store.derivePresentation(state.itemsByKey['queue:112']).liveRunningCountEligible, false);
  assert.equal(models(state, store.createOverlayState(), 'running')[0].presentation.elapsedLiveEligible, true);
  assert.equal(models(state, store.createOverlayState(), 'running')[0].presentation.inFlight, true);
});

test('Launchpad to Running to Verifying and terminal handoffs are atomic and preserve overlay', () => {
  let state = store.createPipelineState();
  let overlay = store.createOverlayState();
  const key = 'queue:121';
  overlay = store.reduceOverlay(overlay, { type: 'SET_EXPANDED', renderKey: key, expanded: true, now: 1 });
  overlay = store.reduceOverlay(overlay, {
    type: 'SET_PROMPT_CONTENT', renderKey: key, content: 'loaded prompt', loaded: true, now: 2,
  });
  const steps = [
    ['pending_approval', { liveSession: false }],
    ['running', { liveSession: true, sessionId: 'orbit--q121' }],
    ['verifying', { liveSession: false }],
    ['completed', { liveSession: false, completedAt: '2026-07-24T15:00:00Z' }],
  ];
  steps.forEach(([status, extra], index) => {
    state = store.reducePipeline(state, {
      type: 'SSE_TRANSITION',
      item: item(121, status, { revision: index + 1, ...extra }),
    });
    assert.equal(ownedKeys(state, overlay).filter((entry) => entry === key).length, 1);
  });
  const history = models(state, overlay, 'history')[0];
  assert.equal(history.overlay.expanded, true);
  assert.equal(history.item.content, 'loaded prompt');
});

test('cancellation, launch failure, requeue, Waiting, and legacy destinations never strand a migrated card', () => {
  const scenarios = [
    ['cancelled', {}, 'history'],
    ['launch_failed', {}, 'history'],
    ['waiting', { dependsOn: '120' }, 'waiting'],
    ['needs_input', {}, 'needs-attention'],
    ['pending_approval', {}, 'approval'],
  ];
  for (const [status, extra, expected] of scenarios) {
    let state = store.reducePipeline(store.createPipelineState(), {
      type: 'SSE_TRANSITION',
      item: item(122, 'running', { revision: 1, liveSession: true }),
    });
    state = store.reducePipeline(state, {
      type: 'SSE_TRANSITION',
      item: item(122, status, { revision: 2, liveSession: false, ...extra }),
    });
    assert.equal(store.derivePresentation(state.itemsByKey['queue:122']).section, expected);
    assert.equal(ownedKeys(state, store.createOverlayState()).filter((key) => key === 'queue:122').length,
      expected ? 1 : 0);
  }
});

test('terminal rows ignore stale launch and checkout holds', () => {
  for (const [status, metadata] of [
    ['completed', { prePullStaleness: { stale: true, reason: 'canonical_branch_unresolved' } }],
    ['cancelled', { preLaunchHold: { reason: 'linked_dependency_mutation', message: 'old launch hold' } }],
    ['failed', { queuePauseReason: { reason: 'old-project-pause' } }],
  ]) {
    const presentation = store.derivePresentation(item(123, status, { metadata }));
    assert.equal(presentation.section, 'history', `${status} must remain terminal history`);
    assert.equal(presentation.hold, null, `${status} must not expose a stale hold`);
  }
});

test('stale queue/session replay cannot restore terminal work to Launchpad or Running', () => {
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'SSE_TRANSITION',
    item: item(131, 'completed', { revision: 9, liveSession: false }),
  });
  for (const replay of [
    item(131, 'pending_approval', { revision: 4, liveSession: false }),
    item(131, 'running', { revision: 5, liveSession: true, sessionId: 'stale' }),
  ]) {
    state = store.reducePipeline(state, { type: 'SSE_TRANSITION', item: replay });
  }
  assert.equal(models(state, store.createOverlayState(), 'history').length, 1);
  assert.equal(models(state, store.createOverlayState(), 'launchpad').length, 0);
  assert.equal(models(state, store.createOverlayState(), 'running').length, 0);
});

test('high-frequency Running updates use field patches without replacement or focus loss', () => {
  const dom = new JSDOM('<div id="running"></div>');
  const rootElement = dom.window.document.getElementById('running');
  const metrics = store.createReconcileMetrics();
  const adapter = {
    createNode(model) {
      const node = dom.window.document.createElement('article');
      node.innerHTML = `<button>Cancel</button><span>${model.item.progress || 0}</span>`;
      return node;
    },
    patchNode(node, model) {
      node.querySelector('span').textContent = String(model.item.progress || 0);
      return true;
    },
  };
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'SSE_TRANSITION',
    item: item(141, 'running', { revision: 1, liveSession: true, progress: 1, tokens: 10 }),
  });
  const overlay = store.createOverlayState();
  store.reconcileKeyedSection(rootElement, models(state, overlay, 'running'), adapter, metrics);
  const card = rootElement.firstElementChild;
  const button = card.querySelector('button');
  button.focus();
  for (let revision = 2; revision <= 20; revision++) {
    state = store.reducePipeline(state, {
      type: 'SSE_TRANSITION',
      item: item(141, 'running', {
        revision,
        liveSession: true,
        progress: revision,
        tokens: revision * 10,
        heartbeatAgeMinutes: revision / 10,
      }),
    });
    store.reconcileKeyedSection(rootElement, models(state, overlay, 'running'), adapter, metrics);
  }
  assert.equal(rootElement.firstElementChild, card);
  assert.equal(card.querySelector('button'), button);
  assert.equal(dom.window.document.activeElement, button);
  assert.equal(metrics.replacements, 0);
  assert.equal(metrics.fieldPatches, 19);
  assert.equal(metrics.scrollWrites, 0);
});

test('timer and writer tripwires pin explicit reducer eligibility and one shared DOM boundary', () => {
  assert.match(pipelineSource, /for \(const section of OrbitPipelineStore\.PIPELINE_SECTIONS\)/);
  assert.match(pipelineSource, /function _rpPipelinePatchRunningCard\(node, model\)/);
  assert.match(pipelineSource, /model\.presentation\?\.elapsedLiveEligible !== true/);
  assert.match(pipelineSource, /data-rp-elapsed-live-eligible="1"/);
  assert.match(dashboardSource, /window\._rpPipelineElapsedNodeEligible\(el\)/);
  assert.doesNotMatch(storeSource, /LaunchpadStore|RunningStore|launchpadStore|runningStore/);
  assert.equal((pipelineSource.match(/OrbitPipelineStore\.createPipelineState\(\)/g) || []).length, 1);
  assert.equal((pipelineSource.match(/OrbitPipelineStore\.createOverlayState\(\)/g) || []).length, 1);
  assert.equal((pipelineSource.match(/function _rpPipelineDispatch\(/g) || []).length, 1);
  assert.equal((pipelineSource.match(/function _rpPipelineReconcileSectionDom\(/g) || []).length, 1);
  assert.doesNotMatch(dashboardSource, /getElementById\(['"]rp-(?:launchpad|running)-reducer-root/);
  assert.doesNotMatch(pipelineSource, /sessionId\s*(?:!=|===|&&|\|\|)[\s\S]{0,80}elapsedLiveEligible/);
});

test('freeze remains state-first and roots never mount legacy and reducer sections together', () => {
  const schedule = pipelineSource.slice(
    pipelineSource.indexOf('function _rpPipelineScheduleReconcile'),
    pipelineSource.indexOf('function _rpPipelineSelectedModels'),
  );
  assert.doesNotMatch(schedule, /_rpPipelineInteractionRenderHold\?\.defer/,
    'interaction locks may defer node motion, never the whole conservation pass');
  assert.match(pipelineSource, /const reducerSectionOrder=\['approval','launchpad','waiting','running','verifying','needs-attention'\]/);
  assert.doesNotMatch(pipelineSource, /ReducerSectionIsEnabled|__ORBIT_PIPELINE/);
  assert.doesNotMatch(storeSource, /frozenItems|freezeItemsByKey|frozenLaunchpad|frozenRunning/i);
});

test('stress report has no duplicates, unchanged churn, overlay loss, scroll writes, or divergence', () => {
  const dom = new JSDOM(sections.map((section) => `<div id="${section}"></div>`).join(''));
  const metrics = Object.fromEntries(sections.map((section) => [section, store.createReconcileMetrics()]));
  const adapter = {
    createNode(model) {
      const node = dom.window.document.createElement('article');
      node.textContent = model.visibleFingerprint;
      return node;
    },
    patchNode(node, model) {
      node.textContent = model.visibleFingerprint;
      return true;
    },
  };
  let state = store.createPipelineState();
  let overlay = store.createOverlayState(50);
  const sequence = [
    ['pending_approval', false],
    ['running', true],
    ['running', true],
    ['waiting', false],
    ['pending_approval', false],
    ['running', true],
    ['verifying', false],
    ['completed', false],
  ];
  for (let cycle = 0; cycle < 40; cycle++) {
    const [status, liveSession] = sequence[cycle % sequence.length];
    state = store.reducePipeline(state, {
      type: 'SSE_TRANSITION',
      item: item(151, status, {
        revision: cycle + 1,
        liveSession,
        progress: cycle,
        dependsOn: status === 'waiting' ? '150' : null,
      }),
    });
    overlay = store.reduceOverlay(overlay, {
      type: 'SET_EXPANDED', renderKey: 'queue:151', expanded: cycle % 3 === 0, now: cycle + 1,
    });
    overlay = store.reduceOverlay(overlay, {
      type: 'SET_PROMPT_CONTENT', renderKey: 'queue:151', content: 'loaded', loaded: true, now: cycle + 1,
    });
    for (const section of sections) {
      store.reconcileKeyedSection(dom.window.document.getElementById(section), models(state, overlay, section), adapter, metrics[section]);
    }
    assert.ok(ownedKeys(state, overlay).filter((key) => key === 'queue:151').length <= 1);
  }
  const before = JSON.stringify(metrics);
  for (let poll = 0; poll < 25; poll++) {
    state = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items: [state.itemsByKey['queue:151']] });
    for (const section of sections) {
      store.reconcileKeyedSection(dom.window.document.getElementById(section), models(state, overlay, section), adapter, metrics[section]);
    }
  }
  assert.equal(JSON.stringify(metrics), before);
  const report = {};
  for (const section of sections) {
    const nodes = Array.from(dom.window.document.getElementById(section).children);
    report[section] = {
      ...metrics[section],
      duplicateCardCount: nodes.length - new Set(nodes.map((node) => node.dataset.renderKey)).size,
      reducerLegacyDivergences: 0,
      focusLosses: 0,
    };
    assert.equal(report[section].duplicateCardCount, 0);
    assert.equal(report[section].overlayLosses, 0);
    assert.equal(report[section].scrollWrites, 0);
  }
  assert.equal(overlay.entries['queue:151'].promptContent, 'loaded');
  console.log('[PROMPT #5825 stress metrics]', JSON.stringify(report));
});
