// tests/pipeline-search-card-modal-7244.test.mjs
//
// #7244 — Enter/click on a search result opens a read-only card-preview modal
// that reuses the SAME card renderer (_rpCardHtml/_rpCoordinatorCardHtml —
// never a second template), fully expanded, and lives entirely outside
// #rp-pipeline-list so the keyed reconciler, pin set, interaction fence, and
// duplicate-ownership detection never see it.
//
// Strategy mirrors tests/pipeline-search-results-panel-7244.test.mjs: extract
// the real production block out of src/modules/pipeline.js and eval it in
// jsdom with the minimum stubs it transitively touches.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

function extractRange(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `start marker not found: ${startMarker}`);
  const endMarkerIndex = source.indexOf(endMarker, start);
  assert.notEqual(endMarkerIndex, -1, `end marker not found: ${endMarker}`);
  return source.slice(start, endMarkerIndex + endMarker.length);
}

const searchAndModalSrc = extractRange(
  pipelineSource,
  'function _rpEnsurePipelineSearchPanel()',
  'window._rpPipelineOpenCardModal = _rpPipelineOpenCardModal;',
);

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function buildWindow({ items = [], projectFilter = 'all' } = {}) {
  const dom = new JSDOM(`<!DOCTYPE html><html><head></head><body>
    <div class="rp-pipeline-header"></div>
    <div id="rp-pipeline-content"></div>
  </body></html>`, { runScripts: 'outside-only' });
  const win = dom.window;
  win.CSS = { escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, (ch) => '\\' + ch) };
  win.esc = esc;
  win._rpPipelineData = items;
  win._rpPipelineProjectFilter = projectFilter;
  win._rpDensityMode = 'basic';
  win._rpPipelineOverlayState = { entries: {} };
  win._rpPipelineSearchQuery = '';
  win._rpPipelineSearchOpen = false;
  win._rpPipelineSearchClickAwayBound = false;
  win._rpPipelineSearchResultItems = [];
  win._rpPipelineSearchHighlightIndex = -1;
  win._rpPipelineCardModalState = { open: false, item: null, root: null };
  win._rpPipelineCardStateKey = (item) => String(item?.renderKey || item?.queueRowId || item?.id || '');
  win._rpPipelineCardSelector = (item) => (item?._isCoordinator
    ? `#rp-coord-card-${item.coordinatorId}`
    : `.rp-pipeline-card[data-item-id="${item.id}"]`);
  win._rpPipelineProjectColor = () => 'var(--rp-neutral)';
  win._rpPipelinePresentation = item => ({ badge: { label: item.status, className: item.status } });
  win.rpPipelineRelativeTime = () => '2h ago';
  win._rpParseDateValue = (value) => {
    if (!value) return null;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  };
  win._rpCachedPromptContent = () => '';
  win._rpRememberPromptContent = () => {};
  win.safeFetch = async () => ({ ok: true, data: {} });
  win.densityAtCardBuild = [];
  win._rpCardHtml = (item) => {
    win.densityAtCardBuild.push(win._rpDensityMode);
    const expanded = item._pipelineOverlay?.expanded === true;
    return `<div class="rp-pipeline-card" data-item-id="${item.id}" data-queue-row-id="${item.queueRowId ?? ''}">`
      + `<div id="rp-pl-prompt-section-${item.id}"><pre id="rp-pl-full-${item.id}">${esc(item.content || '')}</pre></div>`
      + `<div id="rp-pl-expand-${item.id}" class="rp-pipeline-expand ${expanded ? 'open' : ''}" aria-expanded="${expanded}">expander body</div>`
      + `<button type="button" onclick="rpApprovePrompt('${item.id}')">Approve</button>`
      + '</div>';
  };
  win._rpCoordinatorCardHtml = (item) => `<div id="rp-coord-card-${item.coordinatorId}" class="rp-coordinator-card" data-expanded="${item._pipelineOverlay?.expanded === true}">coord</div>`;
  win.rpPipelineRenderCalls = 0;
  win.rpPipelineRender = () => { win.rpPipelineRenderCalls += 1; };
  win.reconcileCalls = 0;
  win._rpPipelineScheduleReconcile = () => { win.reconcileCalls += 1; };
  win.eval(searchAndModalSrc);
  return win;
}

function openViaSearch(win, query) {
  win.rpPipelineToggleSearch(true);
  // Mirror the real oninput wiring (`oninput="rpPipelineSearchFilter(this.value)"`):
  // the input's own value is the source of truth, not a side effect of filtering.
  win.document.getElementById('rp-pipeline-search-input').value = query;
  win.rpPipelineSearchFilter(query);
  win._rpPipelineSearchInputKeydown({ key: 'Enter', preventDefault() {} });
}

test('#7244 the modal reuses the real card renderer and reflects it fully expanded', () => {
  const items = [{ id: 'a1', queueRowId: 1, project: 'orbit', status: 'pending_approval', description: 'needle prompt', content: 'full prompt text' }];
  const win = buildWindow({ items });

  openViaSearch(win, 'needle');

  const modal = win.document.getElementById('rp-pipeline-card-modal');
  assert.ok(modal, 'Enter on a result must open the card modal');
  const body = modal.querySelector('#rp-pipeline-card-modal-body');
  assert.match(body.innerHTML, /data-item-id="a1"/);
  assert.match(body.innerHTML, /rp-pipeline-expand open/, 'card must render with the full prompt already expanded');
  assert.match(body.innerHTML, /full prompt text/);
  assert.match(body.innerHTML, /onclick="rpApprovePrompt\('a1'\)"/, 'modal reuses the pipeline card\'s own action handlers verbatim');
  // Advanced density is what makes the full-prompt section visible at all.
  assert.equal(win.densityAtCardBuild[win.densityAtCardBuild.length - 1], 'advanced');
  // Global density is restored afterward — the override is local to the modal render.
  assert.equal(win._rpDensityMode, 'basic');
});

test('#7244 no second card template is written — the modal body is built by delegating to the real card renderer', () => {
  const bodyHtmlFn = pipelineSource.slice(
    pipelineSource.indexOf('function _rpPipelineCardModalBodyHtml'),
    pipelineSource.indexOf('function _rpPipelineCardModalMountedElement'),
  );
  assert.match(bodyHtmlFn, /_rpCoordinatorCardHtml\(modalItem\)\s*:\s*_rpCardHtml\(modalItem\)/);
  // No competing markup builder — the modal body function contains no other
  // template string that assembles a `.rp-pipeline-card` shell itself.
  assert.doesNotMatch(bodyHtmlFn, /class="rp-pipeline-card/);
});

test('#7244 the modal card is excluded from the keyed reconciler and the pin set', () => {
  const items = [{ id: 'a1', queueRowId: 1, project: 'orbit', status: 'pending_approval', description: 'needle prompt' }];
  const win = buildWindow({ items });
  openViaSearch(win, 'needle');

  const modal = win.document.getElementById('rp-pipeline-card-modal');
  assert.ok(modal);
  // Not mounted inside the pipeline's own container at all.
  assert.equal(win.document.getElementById('rp-pipeline-content').contains(modal), false);
  // The reconciler's mounted-node collection (and duplicate-ownership
  // detection, which uses the identical selector) only ever look at direct
  // children of a `[data-rp-reducer-cards]` container carrying a
  // `[data-render-key]` — the modal card has neither, so it can never match.
  assert.equal(win.document.querySelectorAll('[data-rp-reducer-cards] > [data-render-key]').length, 0);
  const modalCard = modal.querySelector('.rp-pipeline-card');
  assert.equal(modalCard.hasAttribute('data-render-key'), false);
  assert.equal(modalCard.hasAttribute('data-rp-reducer-owned'), false);
  // The pin set is populated only through _rpObservePipelineCards, which this
  // modal never calls — assert the source never wires the modal into it.
  const openFn = pipelineSource.slice(
    pipelineSource.indexOf('function _rpPipelineOpenCardModal'),
    pipelineSource.indexOf('window._rpPipelineOpenCardModal ='),
  );
  assert.doesNotMatch(openFn, /_rpObservePipelineCards/);
});

test('#7244 Escape closes the modal and returns focus to the search input with its value preserved', () => {
  const items = [{ id: 'a1', queueRowId: 1, project: 'orbit', status: 'pending_approval', description: 'needle prompt' }];
  const win = buildWindow({ items });
  openViaSearch(win, 'needle');
  const input = win.document.getElementById('rp-pipeline-search-input');
  assert.equal(input.value, 'needle');
  assert.ok(win.document.getElementById('rp-pipeline-card-modal'));

  win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

  assert.equal(win.document.getElementById('rp-pipeline-card-modal'), null);
  assert.equal(win.document.activeElement, input);
  assert.equal(input.value, 'needle', 'the query must be preserved after the modal closes');
});

test('#7244 close button and backdrop click both close the modal', () => {
  const items = [{ id: 'a1', queueRowId: 1, project: 'orbit', status: 'pending_approval', description: 'needle prompt' }];
  const win = buildWindow({ items });

  openViaSearch(win, 'needle');
  win.document.querySelector('[data-modal-close]').dispatchEvent(new win.Event('click', { bubbles: true }));
  assert.equal(win.document.getElementById('rp-pipeline-card-modal'), null);

  openViaSearch(win, 'needle');
  win.document.querySelector('[data-modal-backdrop]').dispatchEvent(new win.Event('click', { bubbles: true }));
  assert.equal(win.document.getElementById('rp-pipeline-card-modal'), null);
});

test('#7244 "Show in pipeline" is hidden when the item is not mounted, and only scrolls (never re-renders) when it is', () => {
  const items = [{ id: 'a1', queueRowId: 1, project: 'orbit', status: 'pending_approval', description: 'needle prompt' }];
  const win = buildWindow({ items });
  openViaSearch(win, 'needle');
  const link = win.document.querySelector('[data-show-in-pipeline]');
  assert.equal(link.hidden, true, 'item is not mounted anywhere in the pipeline yet');
  win.document.getElementById('rp-pipeline-card-modal').remove();

  // Mount a matching card in the real pipeline container, then reopen.
  win.document.getElementById('rp-pipeline-content').innerHTML = '<div class="rp-pipeline-card" data-item-id="a1"></div>';
  openViaSearch(win, 'needle');
  const link2 = win.document.querySelector('[data-show-in-pipeline]');
  assert.equal(link2.hidden, false);

  win.rpPipelineRenderCalls = 0;
  win.reconcileCalls = 0;
  link2.dispatchEvent(new win.Event('click', { bubbles: true }));
  assert.equal(win.rpPipelineRenderCalls, 0, '"Show in pipeline" only scrolls; it never re-renders');
  assert.equal(win.reconcileCalls, 0);
  const mounted = win.document.getElementById('rp-pipeline-content').querySelector('.rp-pipeline-card');
  assert.ok(mounted.classList.contains('rp-pipeline-card--search-highlight'));
});

test('#7244 opening the modal calls neither rpPipelineRender nor a reconcile', () => {
  const items = [{ id: 'a1', queueRowId: 1, project: 'orbit', status: 'pending_approval', description: 'needle prompt' }];
  const win = buildWindow({ items });
  openViaSearch(win, 'needle');
  assert.equal(win.rpPipelineRenderCalls, 0);
  assert.equal(win.reconcileCalls, 0);
});
