import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const contractSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const dashboardCss = fs.readFileSync(path.join(root, 'src/dashboard.css'), 'utf8');
const context = vm.createContext({ console });
context.globalThis = context;
vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
const store = context.OrbitPipelineStore;

const item = (queueRowId, status = 'pending_approval', extra = {}) => ({
  id: `orbit-${queueRowId}`,
  queueRowId,
  project: 'orbit',
  promptNumber: queueRowId,
  status,
  revision: extra.revision ?? 1,
  updatedAt: extra.updatedAt || '2026-07-25T12:00:00Z',
  ...extra,
});

function installSurfaceHandlers(win, toggles) {
  win.rpPipelineToggleExpand = (renderKey) => toggles.push(renderKey);
  const start = pipelineSource.indexOf('const _RP_PIPELINE_CARD_INTERACTIVE_SELECTOR');
  const end = pipelineSource.indexOf('function rpPipelineToggleExpand(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  win.eval(pipelineSource.slice(start, end));
}

test('background click toggles once while nested interactive descendants never toggle', () => {
  const dom = new JSDOM(`
    <article class="rp-pipeline-card" data-rp-card-toggle="queue:1" tabindex="0" role="button"
      aria-expanded="false" aria-controls="rp-pl-expand-orbit-1">
      <span class="surface">Prompt surface</span>
      <button type="button">Approve</button>
      <a href="#details">Details</a>
      <input value="review">
      <select><option>One</option></select>
      <div role="menuitem">Menu action</div>
      <div onclick="void 0">Review control</div>
    </article>
  `, { runScripts: 'outside-only' });
  const toggles = [];
  installSurfaceHandlers(dom.window, toggles);
  const card = dom.window.document.querySelector('.rp-pipeline-card');

  card.querySelector('.surface').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, button: 0 }));
  assert.deepEqual(toggles, ['queue:1']);
  assert.equal(dom.window.document.activeElement, card);

  for (const selector of ['button', 'a', 'input', 'select', '[role="menuitem"]', '[onclick]']) {
    card.querySelector(selector).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, button: 0 }));
  }
  assert.deepEqual(toggles, ['queue:1']);

  card.querySelector('.surface').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, button: 0 }));
  assert.deepEqual(toggles, ['queue:1', 'queue:1']);
});

test('Enter and Space activate the focused card surface with accessible state semantics', () => {
  const dom = new JSDOM(`
    <article class="rp-pipeline-card" data-rp-card-toggle="queue:2" tabindex="0" role="button"
      aria-expanded="true" aria-controls="rp-pl-expand-orbit-2">
      <button type="button">Cancel</button>
      <div id="rp-pl-expand-orbit-2"></div>
    </article>
  `, { runScripts: 'outside-only' });
  const toggles = [];
  installSurfaceHandlers(dom.window, toggles);
  const card = dom.window.document.querySelector('.rp-pipeline-card');
  const button = card.querySelector('button');

  card.focus();
  for (const key of ['Enter', ' ']) {
    const event = new dom.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key });
    card.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
  }
  button.focus();
  button.dispatchEvent(new dom.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }));

  assert.deepEqual(toggles, ['queue:2', 'queue:2']);
  assert.equal(card.getAttribute('role'), 'button');
  assert.equal(card.getAttribute('aria-expanded'), 'true');
  assert.equal(card.getAttribute('aria-controls'), 'rp-pl-expand-orbit-2');
});

test('delegated handlers bind once after repeated renders', () => {
  const dom = new JSDOM(
    '<article class="rp-pipeline-card" data-rp-card-toggle="queue:3" tabindex="0" role="button"><span>Surface</span></article>',
    { runScripts: 'outside-only' },
  );
  const toggles = [];
  installSurfaceHandlers(dom.window, toggles);
  for (let render = 0; render < 20; render++) dom.window._rpBindPipelineCardSurfaceEvents();
  dom.window.document.querySelector('span').dispatchEvent(
    new dom.window.MouseEvent('click', { bubbles: true, button: 0 }),
  );
  assert.deepEqual(toggles, ['queue:3']);
});

test('canonical overlay survives poll, SSE, field patch, refresh, and eligible section transition', () => {
  const key = 'queue:11';
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [item(11)],
  });
  let overlay = store.reduceOverlay(store.createOverlayState(), {
    type: 'SET_EXPANDED', renderKey: key, expanded: true, now: 1,
  });
  overlay = store.reduceOverlay(overlay, {
    type: 'SET_PROMPT_CONTENT', renderKey: key, content: 'Full prompt', loaded: true, now: 2,
  });
  const assertExpanded = (section) => {
    const model = store.selectSectionViewModels(state, overlay, section)[0];
    assert.equal(model.renderKey, key);
    assert.equal(model.overlay.expanded, true);
    assert.equal(model.item.content, 'Full prompt');
  };

  assertExpanded('approval');
  state = store.reducePipeline(state, { type: 'POLL_SNAPSHOT', items: [item(11)] });
  assertExpanded('approval');
  state = store.reducePipeline(state, {
    type: 'SSE_TRANSITION',
    item: item(11, 'pending_approval', { revision: 2, updatedAt: '2026-07-25T12:01:00Z' }),
  });
  assertExpanded('approval');
  state = store.reducePipeline(state, {
    type: 'SSE_TRANSITION',
    item: item(11, 'pending_approval', { revision: 3, progress: 50, updatedAt: '2026-07-25T12:02:00Z' }),
  });
  assertExpanded('approval');
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [item(11, 'pending_approval', { revision: 3, progress: 50, updatedAt: '2026-07-25T12:02:00Z' })],
  });
  assertExpanded('approval');
  state = store.reducePipeline(state, {
    type: 'SSE_TRANSITION',
    item: item(11, 'running', { revision: 4, liveSession: true, updatedAt: '2026-07-25T12:03:00Z' }),
  });
  assertExpanded('running');
});

test('independent expansion and dismissal/removal affect only the canonical target overlay', () => {
  let overlay = store.createOverlayState();
  overlay = store.reduceOverlay(overlay, { type: 'SET_EXPANDED', renderKey: 'queue:21', expanded: true, now: 1 });
  overlay = store.reduceOverlay(overlay, { type: 'SET_EXPANDED', renderKey: 'queue:22', expanded: true, now: 2 });
  assert.equal(overlay.entries['queue:21'].expanded, true);
  assert.equal(overlay.entries['queue:22'].expanded, true);

  overlay = store.reduceOverlay(overlay, { type: 'SET_DISMISSED', renderKey: 'queue:21', dismissed: true, now: 3 });
  assert.equal(overlay.entries['queue:21'].expanded, false);
  assert.equal(overlay.entries['queue:21'].dismissed, true);
  assert.equal(overlay.entries['queue:22'].expanded, true);

  overlay = store.reduceOverlay(overlay, { type: 'REMOVE_ITEM', renderKey: 'queue:21' });
  assert.equal(overlay.entries['queue:21'], undefined);
  assert.equal(overlay.entries['queue:22'].expanded, true);
});

test('overlay-only toggles patch the target in place with zero unrelated churn or focus loss', () => {
  const dom = new JSDOM('<div id="approval"></div>');
  const rootElement = dom.window.document.getElementById('approval');
  const metrics = store.createReconcileMetrics();
  const nodes = new Map();
  const adapter = {
    createNode(model) {
      const node = dom.window.document.createElement('article');
      node.dataset.expanded = String(model.overlay.expanded === true);
      node.innerHTML = `<button>${model.renderKey}</button>`;
      nodes.set(model.renderKey, node);
      return node;
    },
    patchNode(node, model) {
      node.dataset.expanded = String(model.overlay.expanded === true);
      return true;
    },
  };
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [item(31), item(32)],
  });
  let overlay = store.createOverlayState();
  const render = () => store.reconcileKeyedSection(
    rootElement,
    store.selectSectionViewModels(state, overlay, 'approval'),
    adapter,
    metrics,
  );
  render();
  const target = rootElement.querySelector('[data-render-key="queue:31"]');
  const unrelated = rootElement.querySelector('[data-render-key="queue:32"]');
  const unrelatedButton = unrelated.querySelector('button');
  unrelatedButton.focus();

  overlay = store.reduceOverlay(overlay, {
    type: 'SET_EXPANDED', renderKey: 'queue:31', expanded: true, now: 1,
  });
  render();
  for (let pass = 0; pass < 25; pass++) render();

  assert.equal(rootElement.querySelector('[data-render-key="queue:31"]'), target);
  assert.equal(rootElement.querySelector('[data-render-key="queue:32"]'), unrelated);
  assert.equal(dom.window.document.activeElement, unrelatedButton);
  assert.equal(metrics.replacements, 0);
  assert.equal(metrics.moves, 0);
  assert.equal(metrics.scrollWrites, 0);
  assert.equal(metrics.overlayLosses, 0);
  assert.equal(overlay.entries['queue:31'].expanded, true);
});

test('architecture and Basic/Advanced tripwires keep the overlay and keyed renderer authoritative', () => {
  assert.match(pipelineSource, /data-rp-card-toggle="\$\{esc\(renderKey\)\}"/);
  assert.match(pipelineSource, /tabindex="0" role="button" aria-expanded=/);
  assert.match(dashboardCss, /\.rp-pipeline-card:focus-visible,[\s\S]*?\.rp-coordinator-card:focus-visible/);
  assert.match(pipelineSource, /patchNode: _rpPipelinePatchReducerCard/);
  assert.match(pipelineSource, /type: 'REMOVE_ITEM',[\s\S]*?renderKey/);
  assert.doesNotMatch(pipelineSource, /_rpPipelineExpanded|_savePipelineExpandState|_restorePipelineExpandState/);
  assert.doesNotMatch(pipelineSource, /onclick="rpPipelineToggleExpand/);
  assert.equal((pipelineSource.match(/document\.addEventListener\('click', _rpPipelineHandleCardSurfaceClick\)/g) || []).length, 1);
  assert.equal((pipelineSource.match(/document\.addEventListener\('keydown', _rpPipelineHandleCardSurfaceKeydown\)/g) || []).length, 1);
  assert.match(pipelineSource, /document\.addEventListener\('focusout',[\s\S]*?_resumeDeferredReconcile/);
  assert.match(pipelineSource, /if \(_rpDensityMode === 'basic'\) return true/);
  assert.match(pipelineSource, /if \(isCardCollapsed\) \{/);
  assert.doesNotMatch(pipelineSource, /innerHTML\s*=\s*(?:pipelineHtml|cardsHtml|sectionHtml)/);
});
