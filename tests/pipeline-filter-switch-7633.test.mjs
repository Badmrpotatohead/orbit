import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const dashboardSource = fs.readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`(?:^|\\n)(\\s*)((?:async\\s+)?function\\s+${name}\\s*\\()`);
  const found = match.exec(source);
  assert.ok(found, `${name} must exist`);
  const start = found.index + (found[0].startsWith('\n') ? 1 : 0) + found[1].length;
  const open = source.indexOf('{', source.indexOf(')', start));
  let depth = 1;
  let index = open + 1;
  let quote = null;
  let escaped = false;
  while (index < source.length && depth > 0) {
    const char = source[index++];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
  }
  assert.equal(depth, 0, `${name} must have balanced braces`);
  return source.slice(start, index);
}

function createHarness() {
  const dom = new JSDOM('<!doctype html><body><div id="pipeline"></div></body>', {
    runScripts: 'outside-only',
    url: 'https://orbit.test/',
  });
  const { window } = dom;
  window.eval(storeSource);
  window.eval(extractFunction(pipelineSource, '_rpCreatePipelineInteractionRenderHold'));

  window.__liveSnapshot = [
    { queueRowId: 1, status: 'pending', section: 'waiting' },
    { queueRowId: 2, status: 'completed', section: 'history' },
  ];
  window.__frozenSnapshot = window.__liveSnapshot;
  window.__renderedCards = [];
  window.__fetches = 0;
  window.__freezeExits = [];
  window._rpFeedFilter = 'active';
  window._rpFreezeSticky = true;
  window._rpIsScrolling = false;
  window._rpPipelineReconcilePending = false;
  window._rpNormalizeMutationOptions = (options) => options || {};
  window._rpDeferPipelineWorkUntilFocusPaint = () => false;
  window._rpPipelineMonotonicNow = () => 0;
  window._rpFeelNow = () => 0;
  window._rpPipelineTraceEvent = () => {};
  window._rpFreezeUpdateRefreshButton = () => {};
  window._rpFreezeExit = (reason) => window.__freezeExits.push(reason);
  window._rpPipelineRenderInTransaction = () => {
    const snapshot = window._rpFreezeSticky ? window.__frozenSnapshot : window.__liveSnapshot;
    const view = window.OrbitPipelineStore.partitionPipelineView(snapshot, {
      feedFilter: window._rpFeedFilter,
    });
    window.__renderedCards = view.items.map((item) => item.queueRowId);
  };
  window._rpRunViewportTransaction = (_options, render) => render();
  window._rpPipelineInteractionRenderHold = window._rpCreatePipelineInteractionRenderHold({
    leaveReleaseMs: 3_000,
    onRelease: (options) => window.rpPipelineRender(options),
  });
  const container = window.document.getElementById('pipeline');
  window._rpPipelineInteractionRenderHold.bind(container);
  window.eval(extractFunction(pipelineSource, 'rpPipelineRender'));
  window.eval(extractFunction(dashboardSource, 'rpSetFeedFilter'));

  return { window, container };
}

function renderedCards(window) {
  return JSON.parse(JSON.stringify(window.__renderedCards));
}

test('filter changes paint immediately through the interaction hold while background renders stay deferred', () => {
  const { window, container } = createHarness();

  window.rpPipelineRender({ force: true, reason: 'initial' });
  assert.deepEqual(renderedCards(window), [1]);

  container.dispatchEvent(new window.Event('pointerenter'));
  window.rpPipelineRender({ force: true, reason: 'poll' });
  assert.deepEqual(renderedCards(window), [1], 'background renders remain held under the pointer');

  window.rpSetFeedFilter('all');
  assert.deepEqual(renderedCards(window), [1, 2], 'the filter switch paints in the same call');
  assert.equal(window.__freezeExits.length, 0, 'Show all keeps sticky freeze active');
});

test('#7859 a background render during the post-leave hold flushes on release', () => {
  const { window, container } = createHarness();
  window._rpFreezeSticky = false;
  window.rpPipelineRender({ force: true, reason: 'initial' });
  container.dispatchEvent(new window.Event('pointermove'));
  container.dispatchEvent(new window.Event('pointerleave'));
  window.__liveSnapshot = [
    ...window.__liveSnapshot,
    { queueRowId: 3, status: 'pending', section: 'waiting' },
  ];
  window.rpPipelineRender({ force: true, reason: 'poll' });
  assert.deepEqual(renderedCards(window), [1], 'background insert stays held after pointerleave');
  assert.equal(window._rpPipelineInteractionRenderHold.snapshot().pending, true);
  window._rpPipelineInteractionRenderHold.release('pointer-left');
  assert.deepEqual(renderedCards(window), [1, 3], 'the existing release flushes the deferred render');
  assert.equal(window._rpPipelineInteractionRenderHold.snapshot().pending, false);
});

test('Show all filters the frozen snapshot without fetching or merging data', () => {
  const { window, container } = createHarness();
  const frozenSnapshot = window.__frozenSnapshot;

  window.rpPipelineRender({ force: true, reason: 'initial' });
  container.dispatchEvent(new window.Event('pointerenter'));
  window.rpSetFeedFilter('all');

  assert.deepEqual(renderedCards(window), [1, 2], 'the frozen snapshot is immediately re-filtered');
  assert.equal(window.__fetches, 0, 'a filter switch does not fetch');
  assert.strictEqual(window.__liveSnapshot, frozenSnapshot, 'a filter switch does not merge new data');
  assert.equal(window._rpFreezeSticky, true, 'sticky freeze remains active');
});

test('Active and Errors retain their existing exit-freeze behavior', () => {
  for (const filter of ['active', 'errors']) {
    const { window } = createHarness();
    window.rpSetFeedFilter(filter);
    assert.deepEqual(JSON.parse(JSON.stringify(window.__freezeExits)), [`tab-switch:${filter}`]);
  }
});

test('filter switches use the existing interaction-release render bypass', () => {
  const filterFunction = extractFunction(dashboardSource, 'rpSetFeedFilter');
  assert.match(filterFunction, /rpPipelineRender\(\{ force: true, interactionRelease: true, reason: 'filter-change' \}\)/);
  assert.doesNotMatch(filterFunction, /_rpPipelineInteractionRenderHold/);
});
