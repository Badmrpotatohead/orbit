// Pipeline redraw loop from inline-style re-serialisation (2026-07-20).
//
// Reported as "the refresh button never stops for more than a microsecond... the
// prompts aren't reordering per se, but redrawing in the history panel."
//
// The reconciler kept a card only when `current.outerHTML === nextNode.outerHTML`.
// The FLIP play sets node.style.transform / node.style.transition on cards, and
// ANY CSSOM write makes the browser re-serialise the whole inline style attribute
// into canonical longhand — `background:#FFFFFF` becomes
// `background: rgb(255, 255, 255);` — and it STAYS rewritten after the animation
// clears transform and transition. Freshly rendered HTML is still in authored
// form, so once a card had been animated even once it could never match again:
// every card was replaced on every poll, which re-ran FLIP, which re-normalised,
// which guaranteed the next mismatch. A self-sustaining redraw loop with no data
// change behind it.
//
// Measured on the live renderer before the fix: 18 patch calls and 61 node
// replacements in 10s across ~14 cards, the only diff being style spelling.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { JSDOM } from 'jsdom';

const src = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'modules', 'pipeline.js'),
  'utf8',
);

function extractFunction(name) {
  const start = src.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} not found`);
  const braceStart = src.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  assert.fail(`unbalanced braces in ${name}`);
}


function extractConsts() {
  const names = ['_RP_AGO_TEXT_RE', '_RP_LIVE_TIMER_TEXT_RE', '_RP_AGO_KIND_TEXT_RE', '_RP_DURATION_TEXT_RE', '_RP_ROOT_STYLE_RE'];
  return names.map((n) => {
    const re = new RegExp(`^const ${n} = .*$`, 'm');
    const m = re.exec(src);
    assert.ok(m, `${n} must exist in production source`);
    return m[0];
  }).join('\n');
}

const AUTHORED = 'background:#FFFFFF;border-left:4px solid #0EA5E9;padding:10px 12px';

function makeWindow() {
  const dom = new JSDOM('<!doctype html><body><div id="c"></div></body>', { runScripts: 'outside-only' });
  // _rpComparableHtml closes over module-level regexes; the sandbox needs the
  // real ones, not stubs, or it would not exercise the actual exclusions.
  dom.window.eval([
    'let _rpStyleScratchEl = null;',
    extractConsts(),
    extractFunction('_rpCanonicalStyleText'),
    extractFunction('_rpComparableHtml'),
  ].join('\n'));
  return dom.window;
}

test('a CSSOM write re-serialises the inline style attribute (the bug premise)', () => {
  const { document } = makeWindow();
  const el = document.createElement('article');
  el.setAttribute('style', AUTHORED);
  const authored = el.getAttribute('style');
  el.style.transform = 'translateY(3px)';
  el.style.transition = 'none';
  // FLIP's own cleanup clears both properties again...
  el.style.transform = '';
  el.style.transition = '';
  // ...but the attribute does NOT go back to how it was authored. This is the
  // whole bug: the mismatch is permanent after a single animation.
  assert.notEqual(el.getAttribute('style'), authored,
    'if this ever passes, the premise changed and the fix can be revisited');
});

test('a FLIP-touched card still compares equal to its freshly rendered HTML', () => {
  const window = makeWindow();
  const { document, _rpComparableHtml } = window;

  // The live card: rendered from authored HTML, then animated by FLIP.
  const live = document.createElement('article');
  live.className = 'rp-pipeline-card';
  live.dataset.itemId = 'card-1';
  live.setAttribute('style', AUTHORED);
  live.textContent = 'same content';
  live.style.transform = 'translateY(12px)';
  live.style.transition = 'none';
  live.style.transform = '';
  live.style.transition = '';

  // The candidate: parsed fresh from the model's HTML, never animated.
  const holder = document.createElement('div');
  holder.innerHTML = `<article class="rp-pipeline-card" data-item-id="card-1" style="${AUTHORED}">same content</article>`;
  const candidate = holder.firstElementChild;

  assert.notEqual(live.outerHTML, candidate.outerHTML,
    'raw outerHTML must still differ — otherwise this test proves nothing');
  assert.equal(_rpComparableHtml(live), _rpComparableHtml(candidate),
    'normalised comparison must treat these as identical, so the card is KEPT');
});

test('a real content change is still detected after normalisation', () => {
  const window = makeWindow();
  const { document, _rpComparableHtml } = window;
  const a = document.createElement('article');
  a.setAttribute('style', AUTHORED);
  a.textContent = 'running 3s';
  a.style.transform = '';
  const b = document.createElement('article');
  b.setAttribute('style', AUTHORED);
  b.textContent = 'running 4s';
  assert.notEqual(_rpComparableHtml(a), _rpComparableHtml(b),
    'normalisation must not blind the reconciler to genuine changes');
});

test('a genuine style change is still detected after normalisation', () => {
  const window = makeWindow();
  const { document, _rpComparableHtml } = window;
  // Card colour encodes the project, so a style-only difference is meaningful
  // and must not be normalised away.
  const a = document.createElement('article');
  a.setAttribute('style', 'border-left:4px solid #0EA5E9');
  const b = document.createElement('article');
  b.setAttribute('style', 'border-left:4px solid #B23A3A');
  assert.notEqual(_rpComparableHtml(a), _rpComparableHtml(b));
});

test('normalisation is idempotent and safe on a card with no style attribute', () => {
  const window = makeWindow();
  const { document, _rpComparableHtml } = window;
  const el = document.createElement('article');
  el.textContent = 'x';
  assert.equal(_rpComparableHtml(el), _rpComparableHtml(el));
  assert.equal(_rpComparableHtml(null), '');
});

// --- Wall-clock label churn (2026-07-20) -------------------------------------
//
// "the history section is nauseating to watch." Relative labels tick on the
// clock, not on data: "finished 3m ago" → "4m ago", "queued 1m ago" → "2m ago",
// "running 10m 15s" → "10m 16s". Each tick changed the card's HTML, so the
// reconciler rebuilt the whole card. With ~80 history rows, roughly one crosses
// a minute boundary every second, so the list rebuilt cards continuously while
// nothing had actually happened.
//
// These labels are now owned by in-place tickers (_rpTickRelativeAgoLabels for
// data-rp-ago, the existing rp-elapsed-live ticker for running elapsed), so the
// comparison must ignore their TEXT while still seeing everything else.
// Measured live: forced renders rebuilt 8 of 25 cards before, 1 of 25 after.

function agoCard(window, agoText, rest = 'Prompt #1') {
  const holder = window.document.createElement('div');
  holder.innerHTML = `<article class="rp-pipeline-card" data-item-id="c1">${rest}`
    + `<span data-rp-ago="2026-07-20T04:00:00Z" data-rp-ago-prefix="finished ">${agoText}</span></article>`;
  return holder.firstElementChild;
}

test('a card whose only change is the relative-time text compares equal', () => {
  const window = makeWindow();
  const { _rpComparableHtml } = window;
  const a = agoCard(window, 'finished 3m ago');
  const b = agoCard(window, 'finished 4m ago');
  assert.notEqual(a.outerHTML, b.outerHTML, 'raw HTML must differ or this proves nothing');
  assert.equal(_rpComparableHtml(a), _rpComparableHtml(b),
    'a ticking ago-label must not rebuild the card');
});

test('a card whose only change is the live elapsed text compares equal', () => {
  const window = makeWindow();
  const { document, _rpComparableHtml } = window;
  const mk = (t) => {
    const holder = document.createElement('div');
    holder.innerHTML = `<article class="rp-pipeline-card" data-item-id="c2">x`
      + `<span class="rp-elapsed-live rp-elapsed-warm" data-started="2026-07-20T04:00:00Z">${t}</span></article>`;
    return holder.firstElementChild;
  };
  assert.equal(_rpComparableHtml(mk('running 10m 15s')), _rpComparableHtml(mk('running 10m 16s')));
});

test('a real change is still detected on a card that also has a ticking label', () => {
  const window = makeWindow();
  const { _rpComparableHtml } = window;
  // Same ago text, different body — the reconciler must still rebuild this one.
  const a = agoCard(window, 'finished 3m ago', 'Prompt #1 SHIPPED');
  const b = agoCard(window, 'finished 3m ago', 'Prompt #1 PARTIAL');
  assert.notEqual(_rpComparableHtml(a), _rpComparableHtml(b),
    'excluding the label must not blind the reconciler to the rest of the card');
});

test('the ago exclusion is scoped to the tagged span only', () => {
  const window = makeWindow();
  const { _rpComparableHtml } = window;
  // A change in a DIFFERENT span must survive even when an ago span is present.
  const a = agoCard(window, 'finished 3m ago', '<span>status: ok</span>');
  const b = agoCard(window, 'finished 9m ago', '<span>status: failed</span>');
  assert.notEqual(_rpComparableHtml(a), _rpComparableHtml(b));
});

test('comparing a card must not mutate it', () => {
  // The first version canonicalised via `el.style.cssText = el.style.cssText`,
  // which is correct but WRITES to the live DOM on every comparison. A
  // MutationObserver on the real feed caught it: 1039 mutations in 15s, almost
  // all "ATTR style" on history cards, ~25 per card — the comparison itself was
  // repainting the history list. Canonicalisation now happens on a detached
  // scratch element, so comparing is read-only.
  const window = makeWindow();
  const { document, _rpComparableHtml } = window;
  const el = document.createElement('article');
  el.setAttribute('style', AUTHORED);
  el.textContent = 'card';

  let styleWrites = 0;
  const obs = new window.MutationObserver((muts) => {
    for (const m of muts) if (m.type === 'attributes') styleWrites++;
  });
  document.body.appendChild(el);
  obs.observe(el, { attributes: true });
  const before = el.getAttribute('style');
  for (let i = 0; i < 5; i++) _rpComparableHtml(el);
  obs.takeRecords().forEach((m) => { if (m.type === 'attributes') styleWrites++; });
  obs.disconnect();

  assert.equal(el.getAttribute('style'), before, 'the style attribute must be untouched');
  assert.equal(styleWrites, 0, 'comparison must produce zero attribute mutations');
});

test('the reconciler compares through the normaliser, never raw outerHTML', () => {
  const body = extractFunction('_rpPatchPipelineContent');
  assert.ok(!/current\.outerHTML === nextNode\.outerHTML/.test(body),
    'the keep check must not compare raw outerHTML');
  assert.ok(!/current\.outerHTML !== nextNode\.outerHTML/.test(body),
    'the pinned check must not compare raw outerHTML');
  assert.ok(!/nextNode\.outerHTML !== child\.outerHTML/.test(body),
    'the defer path must not compare raw outerHTML');
  assert.ok(/_rpComparableHtml\(current\) === _rpComparableHtml\(nextNode\)/.test(body));
});

// --- Live run duration (2026-07-20) ------------------------------------------
//
// "there's a constant delay when clicking approve... I often have to hit approve
// twice." Running cards in Advanced density rendered item.elapsed as plain text.
// The server increments that every poll, so the card's HTML changed every second
// and the reconciler rebuilt the whole card. A rebuild between mousedown and
// mouseup cancels the click outright — the browser only fires `click` when both
// land on the same node — so button presses were being silently swallowed.
//
// The duration is now marked with data-rp-duration-since, excluded from the
// comparison, and advanced in place by _rpTickRelativeAgoLabels off the START
// timestamp rather than the server's counter.

function durationCard(window, text) {
  const holder = window.document.createElement('div');
  holder.innerHTML = `<article class="rp-pipeline-card" data-item-id="d1">Prompt`
    + `<span data-rp-duration-since="2026-07-20T04:00:00Z">${text}</span>`
    + `<span>running...</span></article>`;
  return holder.firstElementChild;
}

test('a card whose only change is the live run duration compares equal', () => {
  const window = makeWindow();
  const { _rpComparableHtml } = window;
  const a = durationCard(window, '3m 2s');
  const b = durationCard(window, '3m 5s');
  assert.notEqual(a.outerHTML, b.outerHTML, 'raw HTML must differ or this proves nothing');
  assert.equal(_rpComparableHtml(a), _rpComparableHtml(b),
    'the ticking duration must not force a card rebuild');
});

test('a real change elsewhere on the card is still detected', () => {
  const window = makeWindow();
  const { _rpComparableHtml } = window;
  const a = durationCard(window, '3m 2s');
  const b = durationCard(window, '3m 2s');
  b.setAttribute('data-status', 'completed');
  assert.notEqual(_rpComparableHtml(a), _rpComparableHtml(b),
    'excluding the duration must not blind the reconciler to everything else');
});

test('the duration span is rendered with its start timestamp, not bare text', () => {
  // Without the attribute there is nothing to exclude and nothing to tick.
  const idx = src.indexOf('data-rp-duration-since="${esc(String(item.startedAt || item.started_at))}"');
  assert.notEqual(idx, -1, 'the running-card duration must carry its start timestamp');
  const runningBlock = src.slice(src.indexOf('_runningProExtras'), src.indexOf('_failedSubtitle'));
  assert.ok(runningBlock.includes('data-rp-duration-since'),
    'the running-card duration must be marked so it can be excluded and ticked');
  // A bare span remains ONLY as the fallback for a row with no start timestamp,
  // which cannot tick and therefore cannot churn.
  assert.ok(runningBlock.includes('item.startedAt || item.started_at'),
    'the marked/bare choice must be driven by the presence of a start timestamp');
});

test('the in-place duration ticker clamps and parses zone-aware', () => {
  const body = extractFunction('_rpTickRelativeAgoLabels');
  assert.ok(/data-rp-duration-since/.test(body), 'the ticker must update duration spans');
  assert.ok(/Math\.max\(0, Math\.round\(\(Date\.now\(\) - started\)/.test(body),
    'a start in the future must never render a negative duration');
  assert.ok(/_rpParseDateValue\(raw\)/.test(body),
    'must use the zone-aware parse, not a bare new Date');
});
