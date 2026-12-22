import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const transactionSource = readFileSync(path.join(root, 'src/modules/pipeline-viewport-transaction.js'), 'utf8');
const dashboardSource = readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist in production source`);
  const open = source.indexOf('{', match.index);
  let depth = 1;
  let index = open + 1;
  let quote = null;
  let escaped = false;
  while (index < source.length && depth > 0) {
    const char = source[index++];
    if (escaped) { escaped = false; continue; }
    if (quote) {
      if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth++;
    else if (char === '}') depth--;
  }
  return source.slice(match.index, index);
}

const nodeKeySource = extractFunction(pipelineSource, '_rpPipelineNodeKey');
const unobserveSource = extractFunction(pipelineSource, '_rpUnobservePipelineTree');
const patchSource = extractFunction(pipelineSource, '_rpPatchPipelineContent');
// The reconciler compares cards through this normaliser (inline styles are
// re-serialised by any CSSOM write, e.g. the FLIP play), so the sandbox needs the
// real implementation — a stub returning raw outerHTML would restore the churn
// this test measures.
const comparableSource = extractFunction(pipelineSource, '_rpComparableHtml');
const canonicalStyleSource = extractFunction(pipelineSource, '_rpCanonicalStyleText');
// _rpComparableHtml closes over these module-level regexes.
const comparableConsts = ['_RP_AGO_TEXT_RE', '_RP_LIVE_TIMER_TEXT_RE', '_RP_AGO_KIND_TEXT_RE', '_RP_DURATION_TEXT_RE', '_RP_ROOT_STYLE_RE']
  .map(n => new RegExp(`^const ${n} = .*$`, 'm').exec(pipelineSource)?.[0])
  .filter(Boolean).join('\n');
const flipSource = extractFunction(pipelineSource, '_rpPlayPipelineFlip');
const domCountSource = extractFunction(dashboardSource, '_diagDomNodeCount');

function runChurn({ legacy = false, cycles = 25, cardCount = 12 } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="pipeline"></div></body>', { runScripts: 'outside-only' });
  const { window } = dom;
  const observed = new Set();
  window.__observer = {
    observe(node) { observed.add(node); },
    unobserve(node) { observed.delete(node); },
  };
  window._rpFindPipelineScrollContainer = () => null;
  window._rpCapturePipelineViewport = () => null;
  window._rpRestorePipelineViewport = () => {};
  window.eval(transactionSource);
  window.eval(`
    var _rpCardObserver = window.__observer;
    var _rpPinnedLayoutCards = new Set();
    var _rpLayoutFlushInProgress = false;
    function _rpPinnedLayoutCardId(node) { return node && node.dataset ? node.dataset.itemId : null; }
    function _rpShouldFreezeLayout() { return false; }
    function _rpIsLayoutPinned() { return false; }
    // No card has an inline editor open during churn — the reconciler holds
    // editing cards verbatim, which would legitimately suppress the replacement
    // this leak test is measuring.
    function _rpIsEditingCard() { return false; }
    // No pointer is held during churn — a held card is deliberately kept
    // verbatim, which would suppress the replacement this test measures.
    function _rpIsCardInteractionLocked() { return false; }
    function _rpFindPipelineScrollContainer() { return null; }
    function _rpMarkProgrammaticPipelineScroll() {}
    function _rpFeelNow() { return 0; }
    function _rpFeelLog() {}
    ${nodeKeySource}
    var _rpStyleScratchEl = null;
    ${comparableConsts}
    ${canonicalStyleSource}
    ${comparableSource}
    ${unobserveSource}
    ${legacy ? patchSource.replace('_rpUnobservePipelineTree(child);', '') : patchSource}
  `);

  const container = window.document.getElementById('pipeline');
  const html = version => Array.from({ length: cardCount }, (_, index) =>
    `<article class="rp-pipeline-card" data-item-id="card-${index}" data-version="${version}"><button onclick="void 0">card ${index}</button></article>`
  ).join('');
  container.innerHTML = html(0);
  container.querySelectorAll('.rp-pipeline-card').forEach(node => window.__observer.observe(node));

  const samples = [{ cycle: 0, live: container.getElementsByTagName('*').length, observed: observed.size }];
  for (let cycle = 1; cycle <= cycles; cycle++) {
    window._rpRunViewportTransaction({ reason: 'poll' }, () => window._rpPatchPipelineContent(container, html(cycle), true));
    container.querySelectorAll('.rp-pipeline-card').forEach(node => window.__observer.observe(node));
    samples.push({ cycle, live: container.getElementsByTagName('*').length, observed: observed.size });
  }
  return { samples, observed, container };
}

test('pipeline dirty-render churn releases replaced observed card trees', () => {
  const legacy = runChurn({ legacy: true });
  const fixed = runChurn();
  const legacyLast = legacy.samples.at(-1);
  const fixedLast = fixed.samples.at(-1);

  console.log(`[pipeline-dom-leak] legacy observed ${legacy.samples[0].observed} -> ${legacyLast.observed}; fixed observed ${fixed.samples[0].observed} -> ${fixedLast.observed}`);
  assert.ok(legacyLast.observed > legacy.samples[0].observed * 20, 'legacy path must reproduce retained-card staircase');
  assert.equal(fixedLast.observed, fixed.samples[0].observed, 'fixed observer target count must stay flat');
  assert.equal(fixedLast.live, fixed.samples[0].live, 'connected pipeline node count must stay flat');
  assert.equal([...fixed.observed].filter(node => !node.isConnected).length, 0, 'observer must retain no detached cards');
});

test('FLIP timeout removes transition listeners when transitionend never fires', () => {
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
  const { window } = dom;
  const timers = [];
  const listeners = new Map();
  const node = {
    isConnected: true,
    style: {},
    getAttribute() { return 'card-1'; },
    getBoundingClientRect() { return { top: 100 }; },
    addEventListener(type, handler) { listeners.set(type, handler); },
    removeEventListener(type, handler) { if (listeners.get(type) === handler) listeners.delete(type); },
  };
  window.__node = node;
  window.__timers = timers;
  window.setTimeout = fn => { timers.push(fn); return timers.length; };
  window.clearTimeout = () => {};
  window.requestAnimationFrame = fn => fn();
  window.eval(`
    var _rpProgrammaticScrollUntil = 0;
    function _rpMarkProgrammaticPipelineScroll() {}
    function _rpFeelNow() { return 0; }
    function _rpFeelLog() {}
    ${flipSource}
  `);
  window._rpPlayPipelineFlip(new Map([[node, { top: 0 }]]), null);
  assert.equal(listeners.has('transitionend'), true);
  timers.at(-1)();
  assert.equal(listeners.has('transitionend'), false, 'fallback must detach stale transition listener');
});

test('Diagnostics DOM count includes nested same-origin frame documents', () => {
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
  dom.window.eval(domCountSource);
  const leaf = { getElementsByTagName: () => Array(7), querySelectorAll: () => [] };
  const child = { getElementsByTagName: () => Array(11), querySelectorAll: () => [{ contentDocument: leaf }] };
  const inaccessible = {};
  Object.defineProperty(inaccessible, 'contentDocument', { get() { throw new Error('cross-origin'); } });
  const top = { getElementsByTagName: () => Array(13), querySelectorAll: () => [{ contentDocument: child }, inaccessible] };
  const count = dom.window._diagDomNodeCount(top);
  assert.deepEqual({ ...count }, { total: 31, topLevel: 13, frameDocuments: 2, inaccessibleFrames: 1 });
});
