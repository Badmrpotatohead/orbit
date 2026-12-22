// User scroll authority must prevent corrective writes (updated 2026-10-09).
//
// "the screen is moving on me right now, and I'm not touching anything... it just
// keeps jumping up. it keeps redrawing itself as I'm trying to scroll and click."
//
// The original regression appeared under layout pinning, but viewport authority
// is now expressed directly: active user scrolling receives no correction; a
// newer user-scroll revision defeats stale anchors; idle transactions preserve
// the visual anchor; and explicit reset/override transactions remain possible.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { extractFunction as extractSourceFunction } from './helpers/source-function.mjs';

const src = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'modules', 'pipeline.js'),
  'utf8',
);

function extractFunction(name) {
  return extractSourceFunction(src, name);
}

// Rebuild the function in isolation with injectable dependencies so we can prove
// behaviour, not just grep for it.
function buildRestore({ isScrolling = false, userScrollRevision = 0 } = {}) {
  const body = extractFunction('_rpRestorePipelineViewport');
  const scrollSets = [];
  const list = {
    _scrollTop: 1000,
    get scrollTop() { return this._scrollTop; },
    set scrollTop(v) { this._scrollTop = v; scrollSets.push(v); },
    getBoundingClientRect: () => ({ top: 0 }),
    querySelector: () => ({
      dataset: {},
      closest: () => null,
      getBoundingClientRect: () => ({ top: 200 }),
    }),
  };
  const scope = {
    _rpIsScrolling: isScrolling,
    _rpUserScrollRevision: userScrollRevision,
    _rpResolvePipelineViewportRestore: (snap, next) => {
      if (snap.resetScroll) return 0;
      if (next.userMovedDuringTransaction) return next.scrollTop;
      return snap.anchor && Number.isFinite(next.anchorOffset)
        ? snap.scrollTop + (next.anchorOffset - snap.anchor.offset)
        : snap.scrollTop;
    },
    _rpMarkProgrammaticPipelineScroll: () => {},
    CSS: { escape: (value) => String(value) },
    window: { CSS: { escape: (value) => String(value) }, OrbitPipelineScrollTrace: null },
  };
  const fn = new Function(...Object.keys(scope), `${body}; return _rpRestorePipelineViewport;`)(...Object.values(scope));
  return { fn, list, scrollSets };
}

test('active user scrolling receives no corrective scroll write', () => {
  const { fn, list, scrollSets } = buildRestore({ isScrolling: true, userScrollRevision: 1 });
  list._scrollTop = 40;
  const moved = fn(list, { scrollTop: 1000, userScrollRevision: 1, anchors: [{ id: 'c1', offset: 268 }] });
  assert.equal(list.scrollTop, 40);
  assert.equal(scrollSets.length, 0);
  assert.equal(moved, 0);
});

test('an explicit transaction override may correct scroll during a gesture', () => {
  const { fn, list, scrollSets } = buildRestore({ isScrolling: true, userScrollRevision: 1 });
  list._scrollTop = 40;
  fn(
    list,
    { scrollTop: 1000, userScrollRevision: 1, anchors: [{ id: 'c1', offset: 268 }] },
    { allowScrollCorrection: true },
  );
  assert.equal(scrollSets.at(-1), 932);
});

test('an explicit resetScroll snapshot is not blocked by active scrolling', () => {
  const { fn, list, scrollSets } = buildRestore({ isScrolling: true, userScrollRevision: 1 });
  fn(list, { scrollTop: 1000, userScrollRevision: 1, resetScroll: true, anchor: null });
  assert.equal(scrollSets.at(-1), 0);
});

test('an idle transaction compensates to keep the visual anchor stable', () => {
  const { fn, list, scrollSets } = buildRestore({ userScrollRevision: 1 });
  const moved = fn(list, { scrollTop: 1000, userScrollRevision: 1, anchors: [{ id: 'c1', offset: 268 }] });
  assert.notEqual(scrollSets.length, 0, 'non-frozen renders must still anchor-compensate');
  assert.equal(moved, 200 - 268, 'compensation equals the anchor offset delta');
});

test('a newer user scroll revision wins over stale captured anchors', () => {
  const { fn, list, scrollSets } = buildRestore({ userScrollRevision: 2 });
  list._scrollTop = 777;
  const moved = fn(list, { scrollTop: 1000, userScrollRevision: 1, anchors: [{ id: 'c1', offset: 268 }] });
  assert.equal(list.scrollTop, 777);
  assert.equal(scrollSets.length, 0);
  assert.equal(moved, 0);
});
