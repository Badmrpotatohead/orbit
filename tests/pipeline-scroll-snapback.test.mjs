import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipelineSource = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  if (!match) throw new Error(`Missing production helper ${name}`);
  let parens = 0;
  let signatureEnd = match.index;
  for (; signatureEnd < source.length; signatureEnd += 1) {
    if (source[signatureEnd] === '(') parens += 1;
    else if (source[signatureEnd] === ')' && --parens === 0) break;
  }
  const open = source.indexOf('{', signatureEnd);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < source.length && depth > 0) {
    if (source[cursor] === '{') depth += 1;
    else if (source[cursor] === '}') depth -= 1;
    cursor += 1;
  }
  return source.slice(match.index, cursor);
}

function restoreHarness(scrolling) {
  const css = { escape: value => value };
  const context = vm.createContext({
    _rpIsScrolling: scrolling,
    _rpUserScrollRevision: 0,
    _rpPinnedLayoutCards: new Set(),
    _rpShouldFreezeLayout: () => false,
    _rpMarkProgrammaticPipelineScroll: () => {},
    CSS: css,
    window: { CSS: css },
  });
  vm.runInContext([
    extractFunction(pipelineSource, '_rpResolvePipelineViewportRestore'),
    extractFunction(pipelineSource, '_rpRestorePipelineViewport'),
  ].join('\n'), context);
  return context;
}

test('active user scrolling never receives a height-correction scroll write', () => {
  const context = restoreHarness(true);
  let anchorDocumentTop = 0;
  const list = {
    scrollTop: 0,
    getBoundingClientRect: () => ({ top: 0 }),
    querySelector: () => ({
      dataset: { rpReducerOwned: 'history' },
      getBoundingClientRect: () => ({ top: anchorDocumentTop - list.scrollTop }),
    }),
  };

  for (let attempt = 1; attempt <= 50; attempt += 1) {
    const intended = attempt * 48;
    list.scrollTop = intended;
    anchorDocumentTop = intended;
    const snapshot = {
      scrollTop: intended,
      resetScroll: false,
      userScrollRevision: 0,
      anchor: { id: 'history-card', identity: 'data-item-id:history-card', attribute: 'data-item-id', value: 'history-card', owner: 'history', offset: 0 },
    };
    anchorDocumentTop += 176;
    context._rpRestorePipelineViewport(list, snapshot, { reason: 'poll', mutationHelpers: ['height-change'] });
    assert.equal(list.scrollTop, intended, `attempt ${attempt} keeps the operator-owned numeric scroll position`);
    assert.equal(anchorDocumentTop - list.scrollTop, 176, `attempt ${attempt} defers the height correction until scroll idle`);
  }
});

test('idle mutations retain anchor compensation and scroll intent overrides the programmatic window', () => {
  const idle = restoreHarness(false);
  const list = {
    scrollTop: 500,
    getBoundingClientRect: () => ({ top: 0 }),
    querySelector: () => ({ getBoundingClientRect: () => ({ top: -40 }) }),
  };
  idle._rpRestorePipelineViewport(list, {
    scrollTop: 500,
    resetScroll: false,
    anchor: { id: 'history-card', offset: 0 },
  });
  assert.equal(list.scrollTop, 460, 'idle data changes still keep the anchored card stable');

  const handleScroll = extractFunction(pipelineSource, '_rpHandlePipelineScroll');
  const context = vm.createContext({
    Date: { now: () => 1_000 },
    _rpPipelineScheduleHistoryWindow: () => {},
    _rpProgrammaticScrollUntil: 2_000,
    _rpUserScrollIntentUntil: 1_400,
    _rpIsScrolling: false,
    _rpScrollSequenceStartedAt: 0,
    _rpScrollIdleTimer: null,
    _rpScrollForceTimer: null,
    RP_PIPELINE_SCROLL_IDLE_MS: 150,
    RP_PIPELINE_MAX_DEFER_MS: 2_000,
    _rpFlushDeferredPipelineMutations: () => {},
    clearTimeout: () => {},
    setTimeout: () => 1,
  });
  vm.runInContext(handleScroll, context);
  context._rpHandlePipelineScroll();
  assert.equal(context._rpIsScrolling, true, 'real input must not be ignored as an Orbit-authored scroll');
});

test('history measurements never write scrollTop while user scrolling is active', () => {
  const resizeObserver = extractFunction(pipelineSource, '_rpPipelineEnsureHistoryResizeObserver');
  assert.match(resizeObserver, /if \(correction && !_rpIsScrolling\)/);
  assert.doesNotMatch(resizeObserver, /entry\.target\?\.getBoundingClientRect/,
    'ResizeObserver entries provide the grouped height read without a per-card forced layout fallback');
  const restore = extractFunction(pipelineSource, '_rpRestorePipelineViewport');
  assert.match(restore, /typeof _rpIsScrolling !== 'undefined' && _rpIsScrolling/);
  const initTracking = extractFunction(pipelineSource, '_rpInitScrollTracking');
  assert.match(initTracking, /addEventListener\('wheel', _rpHandlePipelineScrollIntent/);
  assert.match(initTracking, /addEventListener\('touchmove', _rpHandlePipelineScrollIntent/);
  assert.match(initTracking, /addEventListener\('pointerdown', _rpHandlePipelineScrollIntent/);
  assert.match(initTracking, /addEventListener\('keydown', _rpHandlePipelineScrollIntent/);
});

function measurementHarness() {
  let callback;
  const scheduled = [];
  const measured = [];
  const list = { scrollTop: 500 };
  const root = { contains: node => node.inHistory !== false };
  const context = vm.createContext({
    _rpHistoryResizeObserver: null,
    ResizeObserver: class { constructor(fn) { callback = fn; } },
    document: { getElementById: () => root },
    getComputedStyle: node => ({ marginBottom: node.gap || '0px' }),
    _rpFindPipelineScrollContainer: () => list,
    _rpReadPipelineHistoryViewportGeometry: () => ({ sectionTop: 0 }),
    _rpHistoryVirtualizer: {
      captureAnchor: () => ({ key: 'anchor' }),
      measure: (key, height) => {
        measured.push({ key, height });
        return { changed: height !== 300, scrollCorrection: height - 300 };
      },
    },
    _rpPipelineTask: (_name, _detail, fn) => fn(),
    _rpPipelineScheduleHistoryWindow: reason => scheduled.push(reason),
    _rpMarkProgrammaticPipelineScroll: () => {},
    _rpIsScrolling: true,
    window: {},
  });
  vm.runInContext(extractFunction(pipelineSource, '_rpPipelineEnsureHistoryResizeObserver'), context);
  context._rpPipelineEnsureHistoryResizeObserver();
  const entry = (height, additions = {}) => ({
    target: { isConnected: true, dataset: { renderKey: 'row:1' }, ...additions },
    borderBoxSize: [{ blockSize: height }],
    contentRect: { height },
  });
  return { callback, scheduled, measured, list, context, entry };
}

test('unchanged history resize deliveries settle without scheduling another render', () => {
  const h = measurementHarness();
  for (let pass = 0; pass < 100; pass++) h.callback([h.entry(300)]);
  assert.equal(h.scheduled.length, 0);
  assert.equal(h.list.scrollTop, 500);
});

test('detached, hidden and invalid history measurements cannot corrupt the height cache', () => {
  const h = measurementHarness();
  h.callback([
    h.entry(0), h.entry(-1), h.entry(NaN), h.entry(Infinity),
    h.entry(200, { isConnected: false }), h.entry(200, { inHistory: false }),
  ]);
  assert.equal(h.measured.length, 0);
  assert.equal(h.scheduled.length, 0);
});

test('real history height changes schedule once and preserve active user scrolling', () => {
  const h = measurementHarness();
  h.callback([h.entry(350), h.entry(300)]);
  assert.equal(h.scheduled.length, 1);
  assert.equal(h.list.scrollTop, 500);
  h.context._rpIsScrolling = false;
  h.callback([h.entry(350)]);
  assert.equal(h.list.scrollTop, 550);
});

test('history spacers retain the trailing card gap when a row leaves the window', () => {
  const h = measurementHarness();
  h.callback([h.entry(300, { gap: '6px' })]);
  assert.equal(h.measured[0].height, 306);
});
