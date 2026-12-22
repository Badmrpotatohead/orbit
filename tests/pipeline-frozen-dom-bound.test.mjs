// Frozen-view DOM growth (2026-07-20).
//
// "pipeline is full-on stuttering now... I can hardly scroll it."
//
// Measured live: 107 card subtrees in the DOM while the render window was 25,
// and scrolling was janky with ZERO JavaScript firing per frame — pure paint
// cost of 100+ heavy cards. The freeze deferral held EVERY current card and
// removed nothing, so during a busy (frozen) session the DOM grew without bound;
// it only self-healed when the freeze released and the reconcile trimmed back to
// the window.
//
// Fix: during deferral, a card the model dropped is removed IF it sits below the
// last pinned card (below the viewport) — invisible to the reader, but it keeps
// the DOM bounded. Cards at or above the last pin are still held verbatim.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const transactionSrc = readFileSync(path.join(root, 'src/modules/pipeline-viewport-transaction.js'), 'utf8');

function extractFunction(name) {
  const m = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(src);
  assert.ok(m, `${name} must exist`);
  const open = src.indexOf('{', m.index);
  let depth = 1, i = open + 1, q = null, esc = false;
  while (i < src.length && depth > 0) {
    const c = src[i++];
    if (esc) { esc = false; continue; }
    if (q) { if (c === '\\') { esc = true; } else if (c === q) { q = null; } continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '{') depth++; else if (c === '}') depth--;
  }
  return src.slice(m.index, i);
}
const consts = ['_RP_AGO_TEXT_RE', '_RP_LIVE_TIMER_TEXT_RE', '_RP_AGO_KIND_TEXT_RE', '_RP_DURATION_TEXT_RE', '_RP_ROOT_STYLE_RE']
  .map((n) => new RegExp(`^const ${n} = .*$`, 'm').exec(src)?.[0]).filter(Boolean).join('\n');

// Sandbox with a controllable pinned set.
function makeWindow(pinnedIds) {
  const dom = new JSDOM('<!doctype html><body><div id="c"></div></body>', { runScripts: 'outside-only' });
  const { window } = dom;
  window._rpFindPipelineScrollContainer = () => null;
  window.eval(transactionSrc);
  window.eval(`
    var _rpCardObserver = null;
    var _pinned = new Set(${JSON.stringify(pinnedIds)});
    var _rpPinnedLayoutCards = { size: _pinned.size, has: (id) => _pinned.has(String(id)) };
    var _rpLayoutFlushInProgress = false;
    var _rpStyleScratchEl = null;
    var _rpPendingLayoutChanges = 0;
    function _rpPinnedLayoutCardId(n){ return n && n.dataset ? n.dataset.itemId : null; }
    function _rpShouldFreezeLayout(){ return true; }
    function _rpIsLayoutPinned(el){ return _pinned.has(el && el.dataset ? String(el.dataset.itemId) : null); }
    function _rpIsEditingCard(){ return false; }
    function _rpIsPointerHeldCard(){ return false; }
    function _rpIsCardInteractionLocked(){ return false; }
    function _rpUnobservePipelineTree(){}
    function _rpMarkProgrammaticPipelineScroll(){}
    function _rpFeelNow(){ return 0; }
    function _rpFeelLog(){}
    function _rpSetPendingLayoutChanges(n){ _rpPendingLayoutChanges = n; }
    function _rpUpdatePendingLayoutBadge(){}
    ${consts}
    ${extractFunction('_rpCanonicalStyleText')}
    ${extractFunction('_rpComparableHtml')}
    ${extractFunction('_rpPipelineNodeKey')}
    ${extractFunction('_rpPatchPipelineContent')}
  `);
  return window;
}

const cardHtml = (ids) => ids.map((id) => `<div class="rp-pipeline-card" data-item-id="${id}">${id}</div>`).join('');
const ids = (c) => [...c.children].map((e) => e.getAttribute('data-item-id'));

test('a dropped card BELOW the last pinned card is trimmed while frozen', () => {
  // Pins are the top two visible cards. The list has accumulated tail cards
  // (t1..t4) that the next model no longer contains.
  const window = makeWindow(['a', 'b']);
  const c = window.document.getElementById('c');
  c.innerHTML = cardHtml(['a', 'b', 'c', 't1', 't2', 't3', 't4']);
  // Model keeps a,b,c only — the tail is gone (beyond the render window).
  window._rpRunViewportTransaction({ reason: 'poll' }, () => window._rpPatchPipelineContent(c, cardHtml(['a', 'b', 'c']), true));
  const after = ids(c);
  assert.deepEqual(after, ['a', 'b', 'c'], 'tail cards below the last pin are trimmed');
});

test('a dropped card AT or ABOVE the last pinned card is HELD (never shifts the view)', () => {
  // Pin is 'c' (index 2). 'a' is above it and the model dropped it — but trimming
  // 'a' would move 'c' up, shifting the reader's view. It must be held.
  const window = makeWindow(['c']);
  const el = window.document.getElementById('c');
  el.innerHTML = cardHtml(['a', 'b', 'c', 't1', 't2']);
  window._rpRunViewportTransaction({ reason: 'poll' }, () => window._rpPatchPipelineContent(el, cardHtml(['b', 'c']), true));
  const after = ids(el);
  // 'a' held (above pin), 'c' pin held, 't1'/'t2' trimmed (below pin). 'b' present in model, held.
  assert.ok(after.includes('a'), 'the dropped card above the pin is held, not trimmed');
  assert.ok(after.includes('c'), 'the pinned card stays');
  assert.ok(!after.includes('t1') && !after.includes('t2'), 'tail below the pin is trimmed');
});

test('with no interaction the DOM stays bounded across repeated frozen renders', () => {
  const window = makeWindow(['a', 'b']);
  const el = window.document.getElementById('c');
  el.innerHTML = cardHtml(['a', 'b', 'c']);
  // Each poll the model is a,b,c but a stale tail keeps getting appended in the DOM
  // — simulate by re-adding tail before each render and confirming it is trimmed.
  for (let i = 0; i < 5; i++) {
    el.appendChild(Object.assign(window.document.createElement('div'), { className: 'rp-pipeline-card' })).dataset.itemId = 'tail-' + i;
    window._rpRunViewportTransaction({ reason: 'poll' }, () => window._rpPatchPipelineContent(el, cardHtml(['a', 'b', 'c']), true));
  }
  assert.deepEqual(ids(el), ['a', 'b', 'c'], 'the DOM never accumulates tail cards');
});

// --- Oversize DOM is trimmed on BOTH refresh paths (2026-07-20) ---------------
//
// "the pipeline is still showing like 100 prompts." The render window is ~25, but
// the DOM drifted to 100+ during a busy session. Two causes converged:
//  - The frozen data-only path (_rpFreezeRefreshDataOnly) patches in place and
//    buffers new items — it never slices the DOM back to the window.
//  - The idle-churn fix stopped the automatic force-refresh from rendering, which
//    used to trim the DOM to the window as a side effect every ~3s.
// A non-forced rpPipelineRender trims to the window even under freeze (verified
// live: 128 -> 25). So BOTH refresh paths now trigger a render when the DOM is
// genuinely oversized ( > window + one page ), gated so it never fires on a
// healthy DOM and cannot reintroduce idle churn.
test('both refresh paths bound the DOM to the render window when oversized', () => {
  const src2 = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
  // The frozen data-only path must trim when oversized.
  const freezeStart = src2.indexOf('async function _rpFreezeRefreshDataOnly(');
  assert.notEqual(freezeStart, -1, '_rpFreezeRefreshDataOnly not found');
  const freezeBody = src2.slice(freezeStart, freezeStart + 2600);
  assert.ok(/_domCards > _win \+ PIPELINE_DOM_WINDOW/.test(freezeBody)
    && /rpPipelineRender\(/.test(freezeBody),
    'the frozen data-only path must render when the DOM is oversized');
  // The normal refresh path must too.
  const refreshStart = src2.indexOf('async function rpPipelineRefresh(');
  const refreshBody = src2.slice(refreshStart, refreshStart + 14000);
  assert.ok(/_rpDomCards > _rpRenderWindow \+ PIPELINE_DOM_WINDOW/.test(refreshBody),
    'the normal refresh path must render when the DOM is oversized');
  // Gated on oversize — a bare per-poll render would be the idle churn we removed.
  assert.ok(!/if \(_domCards > _win\) rpPipelineRender/.test(freezeBody),
    'the trim must require a real overshoot (window + a page), not any excess');
});
