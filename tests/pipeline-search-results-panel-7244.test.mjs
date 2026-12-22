// tests/pipeline-search-results-panel-7244.test.mjs
//
// #7244 — Pipeline search opens a read-only results popover and never
// filters/re-renders/reconciles the pipeline list.
//
// Strategy: extract the real production block (from _rpEnsurePipelineSearchPanel
// through the card-modal helpers) out of src/modules/pipeline.js and eval it in
// jsdom with the minimum stubs it transitively touches, so this exercises the
// real source rather than a shadow copy.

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

function extractFn(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const open = source.indexOf('{', source.indexOf(')', match.index));
  let depth = 1;
  for (let index = open + 1; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}' && --depth === 0) return source.slice(match.index, index + 1);
  }
  assert.fail(`${name} has no complete body`);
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
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <div class="rp-pipeline-header"></div>
    <div id="rp-pipeline-content"><div id="rp-pipeline-list"><div id="seed-card">seed</div></div></div>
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
  win.rpPipelineRelativeTime = () => '2h ago';
  win._rpParseDateValue = (value) => {
    if (!value) return null;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  };
  win._rpCachedPromptContent = () => '';
  win._rpRememberPromptContent = () => {};
  win.safeFetch = async () => ({ ok: true, data: {} });
  win._rpCardHtml = (item) => `<div class="rp-pipeline-card" data-item-id="${item.id}" data-queue-row-id="${item.queueRowId ?? ''}"><div id="rp-pl-prompt-section-${item.id}"><pre id="rp-pl-full-${item.id}">${esc(item.content || '')}</pre></div><span data-expanded="${item._pipelineOverlay?.expanded === true}"></span></div>`;
  win._rpCoordinatorCardHtml = (item) => `<div id="rp-coord-card-${item.coordinatorId}" class="rp-coordinator-card" data-expanded="${item._pipelineOverlay?.expanded === true}">coord</div>`;
  win.rpPipelineRenderCalls = 0;
  win.rpPipelineRender = () => { win.rpPipelineRenderCalls += 1; };
  win.reconcileCalls = 0;
  win._rpPipelineScheduleReconcile = () => { win.reconcileCalls += 1; };
  for (const file of ['pipeline-item-contract.js', 'pipeline-store.js']) {
    win.eval(fs.readFileSync(path.join(root, 'src/modules', file), 'utf8'));
  }
  win._rpPipelinePresentation = win.OrbitPipelineStore.derivePresentation;
  win.eval(searchAndModalSrc);
  return win;
}

test('#7244 typing a query never calls rpPipelineRender or reconcile, and leaves #rp-pipeline-list untouched', () => {
  const items = [
    { id: 'a1', queueRowId: 1, project: 'orbit', status: 'pending_approval', description: 'needle in launchpad', time: '2026-09-01T00:00:00Z' },
    { id: 'a2', queueRowId: 2, project: 'orbit', status: 'completed', description: 'unrelated row', time: '2026-09-02T00:00:00Z' },
  ];
  const win = buildWindow({ items });
  const beforeHtml = win.document.getElementById('rp-pipeline-list').innerHTML;

  win.rpPipelineToggleSearch(true);
  win.rpPipelineSearchFilter('needle');

  assert.equal(win.rpPipelineRenderCalls, 0, 'typing must never call rpPipelineRender');
  assert.equal(win.reconcileCalls, 0, 'typing must never schedule a reconcile');
  assert.equal(win.document.getElementById('rp-pipeline-list').innerHTML, beforeHtml, '#rp-pipeline-list children must stay untouched');

  const rows = Array.from(win.document.querySelectorAll('#rp-pipeline-search-results [data-search-result-index]'));
  assert.equal(rows.length, 1, 'only the matching row should render');
  assert.match(rows[0].textContent, /needle in launchpad/);
  assert.equal(win.document.getElementById('rp-pipeline-search-status').textContent, '1 matching prompt');
});

test('#7244 a match in history outside any mounted window still appears in results', () => {
  // _rpPipelineSearchResults reads straight from _rpPipelineData (the full,
  // unwindowed store) — it has no notion of a render window at all. Seed 40
  // history rows with the match last to prove it is never window-bounded.
  const items = Array.from({ length: 40 }, (_, i) => ({
    id: `h${i}`,
    queueRowId: i,
    project: 'orbit',
    status: 'completed',
    description: `history row ${i}`,
    time: `2026-08-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`,
  }));
  items[39].description = 'needle-only-in-oldest-history-row';
  items[39].time = '2026-01-01T00:00:00Z';
  const win = buildWindow({ items });

  win.rpPipelineToggleSearch(true);
  win.rpPipelineSearchFilter('needle-only-in-oldest-history-row');

  const rows = Array.from(win.document.querySelectorAll('#rp-pipeline-search-results [data-search-result-index]'));
  assert.equal(rows.length, 1);
  assert.match(rows[0].textContent, /needle-only-in-oldest-history-row/);
});

test('#7244 results are capped at 50, newest first, with a "Showing 50 of N" footer', () => {
  const items = Array.from({ length: 60 }, (_, i) => ({
    id: `c${i}`,
    queueRowId: i,
    project: 'orbit',
    status: 'completed',
    description: 'needle common row',
    time: new Date(2026, 0, i + 1).toISOString(),
  }));
  const win = buildWindow({ items });

  win.rpPipelineToggleSearch(true);
  win.rpPipelineSearchFilter('needle');

  const rows = Array.from(win.document.querySelectorAll('#rp-pipeline-search-results [data-search-result-index]'));
  assert.equal(rows.length, 50);
  assert.match(win.document.getElementById('rp-pipeline-search-results').textContent, /Showing 50 of 60/);
  assert.equal(win.document.getElementById('rp-pipeline-search-status').textContent, '60 matching prompts');
  // newest first: item 59 has the latest `time` of the whole set (day 60), so
  // it must render first; the 50th (last shown) row is item 10 (day 11) — the
  // 50 newest of 60 span items 59 down through 10.
  assert.match(rows[0].innerHTML, /#59</);
  assert.match(rows[rows.length - 1].innerHTML, /#10</);
});

test('#7244 closing the search panel does not schedule a reconcile', () => {
  const win = buildWindow({ items: [{ id: 'a1', queueRowId: 1, project: 'orbit', status: 'pending', description: 'needle' }] });
  win.rpPipelineToggleSearch(true);
  win.rpPipelineSearchFilter('needle');
  win.reconcileCalls = 0;
  win.rpPipelineRenderCalls = 0;

  win.rpPipelineToggleSearch(false);

  assert.equal(win.reconcileCalls, 0, 'closing the search must not trigger a reconcile');
  assert.equal(win.rpPipelineRenderCalls, 0);
  assert.equal(win.document.getElementById('rp-pipeline-search-panel').style.display, 'none');
});

test('#7244 typing/closing search never calls rpPipelineRender / _rpPipelineScheduleReconcile / viewport transactions', () => {
  const typingPathSrc = [
    'rpPipelineSearchFilter',
    'rpPipelineToggleSearch',
    '_rpPipelineRenderSearchResults',
    '_rpPipelineSearchSyncHighlight',
    '_rpPipelineSearchInputKeydown',
  ].map((name) => extractFn(pipelineSource, name)).join('\n');
  assert.doesNotMatch(typingPathSrc, /\brpPipelineRender\s*\(/);
  assert.doesNotMatch(typingPathSrc, /_rpPipelineScheduleReconcile\s*\(/);
  assert.doesNotMatch(typingPathSrc, /_rpRunViewportTransaction/);
});

test('#7244 ArrowDown/ArrowUp move the highlighted row, Enter opens the highlighted result, and Escape closes the panel', () => {
  const items = [
    { id: 'a1', queueRowId: 1, project: 'orbit', status: 'pending', description: 'needle row one', time: '2026-09-01T00:00:00Z' },
    { id: 'a2', queueRowId: 2, project: 'orbit', status: 'pending', description: 'needle row two', time: '2026-09-02T00:00:00Z' },
    { id: 'a3', queueRowId: 3, project: 'orbit', status: 'pending', description: 'needle row three', time: '2026-09-03T00:00:00Z' },
  ];
  const win = buildWindow({ items });
  win.rpPipelineToggleSearch(true);
  win.rpPipelineSearchFilter('needle');

  // Newest first ⇒ row 0 is a3, highlighted by default after typing.
  const active = () => win.document.querySelector('#rp-pipeline-search-results [aria-selected="true"]');
  assert.equal(active().getAttribute('data-search-result-index'), '0');

  win._rpPipelineSearchInputKeydown({ key: 'ArrowDown', preventDefault() {} });
  assert.equal(active().getAttribute('data-search-result-index'), '1');
  win._rpPipelineSearchInputKeydown({ key: 'ArrowDown', preventDefault() {} });
  assert.equal(active().getAttribute('data-search-result-index'), '2');
  win._rpPipelineSearchInputKeydown({ key: 'ArrowUp', preventDefault() {} });
  assert.equal(active().getAttribute('data-search-result-index'), '1');

  let opened = null;
  win._rpPipelineOpenCardModal = (item) => { opened = item; };
  win._rpPipelineSearchInputKeydown({ key: 'Enter', preventDefault() {} });
  assert.equal(opened?.id, 'a2', 'Enter must open the currently highlighted row, not always the first');

  win._rpPipelineSearchInputKeydown({ key: 'Escape', preventDefault() {} });
  assert.equal(win.document.getElementById('rp-pipeline-search-panel').style.display, 'none');
});
