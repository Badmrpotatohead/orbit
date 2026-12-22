import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const transactionSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-viewport-transaction.js'), 'utf8');
const recorderSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-scroll-flight-recorder.js'), 'utf8');
const ANCHOR_TOLERANCE_PX = 0.75;
const VIEWPORT_HEIGHT = 620;
const PAGE_SIZE = 25;
const SECTION_ORDER = ['approval', 'launchpad', 'waiting', 'running', 'verifying', 'history'];

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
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

function createHarness({ attach = true } = {}) {
  let monoMs = 0;
  let wallMs = 10_000;
  let visibleLimit = PAGE_SIZE;
  const saves = [];
  const mutationObservers = [];
  const globalListeners = new Map();

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      mutationObservers.push(this);
    }
    observe() {}
    disconnect() {}
  }

  class FakeCustomEvent {
    constructor(type, init) { this.type = type; this.detail = init?.detail; }
  }

  const context = vm.createContext({
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    WeakSet,
    Object,
    Array,
    Number,
    String,
    Promise,
    MutationObserver: FakeMutationObserver,
    CustomEvent: FakeCustomEvent,
    performance: { now: () => monoMs },
    document: { getElementsByTagName: () => Array.from({ length: 240 }) },
    addEventListener(name, handler) {
      if (!globalListeners.has(name)) globalListeners.set(name, new Set());
      globalListeners.get(name).add(handler);
    },
    dispatchEvent() {},
    setInterval: () => 1,
    clearInterval: () => {},
  });
  context.globalThis = context;
  context.window = context;
  context.CSS = { escape: value => String(value) };
  context._rpUserScrollRevision = 0;
  context._rpIsScrolling = true;
  context._rpMarkProgrammaticPipelineScroll = () => {};
  context._rpFindPipelineScrollContainer = () => container;

  const canonical = Array.from({ length: 75 }, (_, index) => ({
    id: `queue:${index + 1}`,
    ordinal: index,
    baseHeight: 92 + (index % 7) * 23,
    height: 92 + (index % 7) * 23,
    expanded: index % 4 === 0,
    section: SECTION_ORDER[index % SECTION_ORDER.length],
    mounted: index < PAGE_SIZE,
    approvalDepartures: 0,
  }));

  const orderedCards = () => canonical
    .filter(card => card.mounted)
    .sort((left, right) => SECTION_ORDER.indexOf(left.section) - SECTION_ORDER.indexOf(right.section)
      || left.ordinal - right.ordinal);

  const cardTop = (card) => {
    let top = 0;
    for (const candidate of orderedCards()) {
      if (candidate === card) return top;
      top += candidate.height;
    }
    return top;
  };

  const totalHeight = () => orderedCards().reduce((height, card) => height + card.height, 0);
  const listeners = new Map();
  const container = {
    _scrollTop: 0,
    clientHeight: VIEWPORT_HEIGHT,
    get scrollTop() { return this._scrollTop; },
    set scrollTop(value) {
      this._scrollTop = Math.max(0, Math.min(Number(value) || 0, Math.max(0, totalHeight() - VIEWPORT_HEIGHT)));
    },
    addEventListener(name, handler) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(handler);
    },
    removeEventListener(name, handler) { listeners.get(name)?.delete(handler); },
    dispatch(type, detail = {}) {
      const event = { type, target: container, ...detail };
      for (const handler of listeners.get(type) || []) handler(event);
    },
    getBoundingClientRect: () => ({ top: 0, bottom: VIEWPORT_HEIGHT, height: VIEWPORT_HEIGHT }),
    querySelectorAll: () => orderedCards().map(cardNode),
    querySelector(selector) {
      const match = /\[data-(?:render-key|item-id|queue-row-id)="([^"]+)"\]/.exec(selector);
      if (!match) return null;
      const card = canonical.find(candidate => candidate.mounted && candidate.id === match[1]);
      return card ? cardNode(card) : null;
    },
  };

  const nodes = new Map();
  function cardNode(card) {
    if (nodes.has(card)) return nodes.get(card);
    const node = {
      get dataset() {
        return { renderKey: card.id, itemId: card.id, queueRowId: card.id, rpReducerOwned: card.section };
      },
      hasAttribute(name) { return ['data-render-key', 'data-item-id', 'data-queue-row-id'].includes(name); },
      getAttribute(name) {
        return ['data-render-key', 'data-item-id', 'data-queue-row-id'].includes(name) ? card.id : null;
      },
      closest() { return { dataset: { rpReducerCards: card.section } }; },
      getBoundingClientRect() {
        const top = cardTop(card) - container.scrollTop;
        return { top, bottom: top + card.height, height: card.height };
      },
    };
    nodes.set(card, node);
    return node;
  }

  vm.runInContext(recorderSource, context, { filename: 'pipeline-scroll-flight-recorder.js' });
  const recorder = context.OrbitPipelineScrollFlightRecorder.createRecorder({
    root: context,
    eventLimit: 4096,
    rollingLimit: 1024,
    now: () => monoMs,
    wallNow: () => wallMs,
    postEvidence: async (evidence, reason) => {
      saves.push({ evidence, reason });
      return { location: `.orbit/tmp/pipeline-scroll-trace-6822-${saves.length}.json` };
    },
  });
  context.OrbitPipelineScrollTrace = recorder;
  vm.runInContext([
    extractFunction(pipelineSource, '_rpResolvePipelineViewportRestore'),
    extractFunction(pipelineSource, '_rpCapturePipelineViewport'),
    extractFunction(pipelineSource, '_rpRestorePipelineViewport'),
  ].join('\n'), context, { filename: 'pipeline-viewport-functions.js' });
  vm.runInContext(transactionSource, context, { filename: 'pipeline-viewport-transaction.js' });

  const stateProvider = () => ({
    mountedCardCount: orderedCards().length,
    totalDomNodeCount: 240 + orderedCards().length * 18,
    visibleLimit,
    baseItemCap: PAGE_SIZE,
    capBypassed: orderedCards().length > visibleLimit,
  });
  if (attach) recorder.attachPipeline(container, stateProvider);

  const advance = (amount = 16) => { monoMs += amount; wallMs += amount; };
  const observe = records => mutationObservers.at(-1)?.callback(records);
  const snapshot = () => context._rpCapturePipelineViewport(container);
  const visibleAnchor = capture => {
    for (const candidate of capture?.anchors || []) {
      const card = canonical.find(entry => entry.mounted && entry.id === candidate.value && entry.section === candidate.owner);
      if (card) return { candidate, card };
    }
    return null;
  };
  const assertAnchor = (capture, label) => {
    const expected = visibleAnchor(capture);
    const captured = (capture?.anchors || []).map(candidate => `${candidate.value}@${candidate.owner}`).join(',');
    assert.ok(expected, `${label}: at least one captured card survives in its original section (captured ${captured})`);
    const actualOffset = cardNode(expected.card).getBoundingClientRect().top;
    assert.ok(Math.abs(actualOffset - expected.candidate.offset) <= ANCHOR_TOLERANCE_PX,
      `${label}: ${expected.card.id} offset ${actualOffset} stays within ${ANCHOR_TOLERANCE_PX}px of ${expected.candidate.offset}`);
  };
  const assertConservation = (label) => {
    const mounted = orderedCards();
    const ids = mounted.map(card => card.id);
    assert.equal(new Set(ids).size, ids.length, `${label}: no duplicate mounted cards`);
    assert.ok(mounted.length <= visibleLimit, `${label}: mounted cards remain within visible limit ${visibleLimit}`);
    assert.deepEqual(
      new Set(ids),
      new Set(canonical.slice(0, visibleLimit).map(card => card.id)),
      `${label}: every admitted canonical card is mounted exactly once`,
    );
  };
  const reconcileWindow = () => {
    const admitted = new Set(canonical.slice(0, visibleLimit));
    for (const card of canonical) card.mounted = admitted.has(card);
  };
  const mutate = (label, operations, activity = {}) => {
    const capture = snapshot();
    const operatorScrollTop = container.scrollTop;
    context._rpRunViewportTransaction({ reason: activity.reason || 'poll' }, () => {
      for (const operation of operations) {
        context._rpViewportTransactionMarkMutation(`${label}:${operation.kind}`);
        const beforeMounted = operation.card?.mounted === true;
        operation.run();
        const afterMounted = operation.card?.mounted === true;
        observe([{
          type: operation.kind === 'height' ? 'attributes' : 'childList',
          addedNodes: !beforeMounted && afterMounted ? [cardNode(operation.card)] : operation.kind === 'move' ? [cardNode(operation.card)] : [],
          removedNodes: beforeMounted && !afterMounted ? [cardNode(operation.card)] : operation.kind === 'move' ? [cardNode(operation.card)] : [],
        }]);
      }
    });
    recorder.onPipelineActivity('pipeline-refresh', {
      reason: activity.reason || 'poll',
      affectedCardCount: operations.length,
      visibleContentChanged: true,
      durationMs: activity.durationMs || 8,
    });
    if (context._rpIsScrolling) {
      assert.equal(container.scrollTop, operatorScrollTop,
        `${label}: active scrolling keeps the operator-owned numeric scroll position`);
    } else {
      assertAnchor(capture, label);
    }
    assertConservation(label);
  };
  const showMore = () => {
    const previous = visibleLimit;
    visibleLimit += PAGE_SIZE;
    const additions = canonical.slice(previous, visibleLimit).map(card => ({
      kind: 'insert', card, run: () => { card.mounted = true; },
    }));
    mutate(`show-more-${visibleLimit}`, additions, { reason: 'load-more' });
    recorder.onPipelineActivity('load-more', { visibleLimit, affectedCardCount: visibleLimit - previous });
    assert.equal(visibleLimit - previous, PAGE_SIZE, 'Show 25 more advances by exactly 25');
  };

  return {
    canonical,
    container,
    context,
    recorder,
    saves,
    advance,
    cardNode,
    mutate,
    observe,
    orderedCards,
    reconcileWindow,
    setVisibleLimit(value) { visibleLimit = value; },
    showMore,
    stateProvider,
    visibleLimit: () => visibleLimit,
    attach: () => recorder.attachPipeline(container, stateProvider),
  };
}

test('#6822 deterministic mixed-height Pipeline stress preserves visual anchors and lifecycle conservation', async () => {
  const harness = createHarness();
  harness.container.scrollTop = 720;
  harness.recorder.start();
  assert.equal(harness.orderedCards().length, PAGE_SIZE, 'only 25 cards mount before Show 25 more');
  const actionCounts = new Map();
  const inputs = ['wheel', 'touchmove', 'pointerdown', 'keydown'];
  const actions = ['approve', 'retry', 'dismiss', 'cancel', 'completion', 'relocate'];

  for (let cycle = 0; cycle < 36; cycle += 1) {
    harness.advance(18);
    const input = inputs[cycle % inputs.length];
    const direction = cycle % 2 === 0 ? 1 : -1;
    harness.context._rpUserScrollRevision += 1;
    harness.container.dispatch(input, input === 'keydown'
      ? { key: direction > 0 ? 'PageDown' : 'PageUp', code: direction > 0 ? 'PageDown' : 'PageUp' }
      : { deltaY: direction * (80 + (cycle % 5) * 24), pointerType: input.startsWith('touch') ? 'touch' : 'mouse' });
    harness.container.scrollTop = Math.max(320,
      harness.container.scrollTop + direction * (46 + (cycle % 4) * 17));
    harness.container.dispatch('scroll');
    harness.recorder.record('sse-patch', { eventType: 'queue:changed', reason: 'sse-burst', fallback: false });
    if (cycle % 9 === 0) harness.recorder.record('frame-gap', { gapMs: 380, droppedFrames: 21, delayedBurst: true });

    const action = actions[cycle % actions.length];
    actionCounts.set(action, (actionCounts.get(action) || 0) + 1);
    const source = action === 'approve' ? 'approval'
      : action === 'retry' ? 'history'
        : action === 'cancel' || action === 'completion' ? 'running'
          : null;
    const visibleCards = harness.orderedCards().filter(candidate => {
      const rect = harness.cardNode(candidate).getBoundingClientRect();
      return rect.bottom > 1 && rect.top < VIEWPORT_HEIGHT - 1;
    });
    const outsideViewport = harness.orderedCards().filter(candidate => {
      const rect = harness.cardNode(candidate).getBoundingClientRect();
      return rect.bottom <= 1 || rect.top >= VIEWPORT_HEIGHT - 1;
    });
    let card = cycle % 10 === 5 && visibleCards.length > 1
      ? visibleCards[0]
      : outsideViewport.find(candidate => !source || candidate.section === source);
    if (!card) card = harness.orderedCards().find(candidate => !source || candidate.section === source);
    if (visibleCards.length === 1 && card === visibleCards[0] && outsideViewport.length > 0) {
      card = outsideViewport[0];
    }
    if (!card) card = harness.orderedCards()[cycle % harness.orderedCards().length];
    const operations = [];
    const above = harness.orderedCards().filter(candidate => harness.cardNode(candidate).getBoundingClientRect().bottom <= 0).at(-1);
    const below = harness.orderedCards().find(candidate => harness.cardNode(candidate).getBoundingClientRect().top >= VIEWPORT_HEIGHT);
    const heightCard = cycle % 2 === 0 ? above : below;
    if (heightCard && heightCard !== card) {
      operations.push({
        kind: 'height',
        card: heightCard,
        run: () => {
          heightCard.expanded = !heightCard.expanded;
          heightCard.height = heightCard.expanded ? heightCard.baseHeight + 138 : heightCard.baseHeight;
        },
      });
    }
    if (action === 'dismiss') {
      operations.push({
        kind: 'remove', card,
        run: () => {
          const index = harness.canonical.indexOf(card);
          harness.canonical.splice(index, 1);
          card.mounted = false;
          harness.reconcileWindow();
        },
      });
    } else {
      const destination = action === 'approve' || action === 'retry' ? 'launchpad'
        : action === 'cancel' || action === 'completion' ? 'history'
          : card.section === 'waiting' ? 'running' : 'waiting';
      operations.push({
        kind: 'move', card,
        run: () => {
          if (action === 'approve') card.approvalDepartures += 1;
          card.section = destination;
        },
      });
    }
    if (cycle % 9 === 0) {
      const delayed = harness.orderedCards().find(candidate => candidate !== card && candidate !== heightCard);
      if (delayed) operations.push({
        kind: 'height', card: delayed,
        run: () => { delayed.height += cycle % 18 === 0 ? 64 : -Math.min(32, delayed.height - 72); },
      });
    }
    harness.mutate(`${action}-${cycle}`, operations, { reason: cycle % 3 === 0 ? 'poll-burst' : 'sse-burst', durationMs: cycle % 9 === 0 ? 420 : 9 });
    if (cycle === 11 || cycle === 23) harness.showMore();
  }

  assert.deepEqual(Object.fromEntries(actionCounts), {
    approve: 6, retry: 6, dismiss: 6, cancel: 6, completion: 6, relocate: 6,
  });
  assert.ok(harness.canonical.filter(card => card.approvalDepartures > 0).every(card => card.approvalDepartures === 1),
    'every approved card makes exactly one immediate departure');
  assert.equal(harness.visibleLimit(), 75, 'two Show 25 more operations advance the requested window by exactly 50');
  assert.ok(harness.orderedCards().length <= harness.visibleLimit(), 'final mounted count remains bounded');

  const result = await harness.recorder.stopAndSave();
  assert.equal(result.status, 'saved', 'manual Stop & Save remains functional');
  const manual = harness.saves.find(save => save.evidence.reason === 'operator-stop');
  assert.ok(manual, 'manual trace is persisted');
  const events = manual.evidence.events;
  assert.ok(events.some(event => event.type === 'pipeline-attached'), 'trace contains Pipeline attachment');
  assert.ok(events.some(event => event.type.startsWith('input:')), 'trace contains wheel/touch/scrollbar/keyboard input');
  assert.ok(events.some(event => event.type === 'dom-mutations'), 'trace contains Pipeline mutation batches');
  assert.ok(events.some(event => event.type === 'frame-gap' && event.detail.delayedBurst), 'trace retains the stall preceding a delayed batch');
  assert.equal(events.some(event => event.type === 'scroll-correction' && Math.abs(Number(event.detail?.deltaPx) || 0) > 0), false,
    'active-scroll mutations never write a corrective viewport position');
  assert.ok(manual.evidence.diagnosis.some(candidate => candidate.supportingEvents.length > 0),
    'diagnosis cites the exact responsible event IDs');
});

test('#6822 startup stalls do not arm capture or suppress later stall, mutation, and scroll incidents', async () => {
  const harness = createHarness({ attach: false });
  harness.recorder.record('frame-gap', { gapMs: 420, droppedFrames: 24, startup: true });
  await Promise.resolve();
  assert.equal(harness.saves.length, 0, 'startup-only frame gap does not consume an automatic-save cooldown');

  harness.attach();
  harness.container.scrollTop = 640;
  harness.container.dispatch('wheel', { deltaY: 120 });
  harness.container.scrollTop += 120;
  harness.container.dispatch('scroll');
  harness.observe([{
    type: 'childList',
    addedNodes: [harness.cardNode(harness.orderedCards()[0])],
    removedNodes: [harness.cardNode(harness.orderedCards()[1])],
  }]);
  harness.recorder.onPipelineActivity('pipeline-render', {
    reason: 'poll-after-startup-stall', durationMs: 340, affectedCardCount: 25, visibleContentChanged: true,
  });
  harness.recorder.record('frame-gap', { gapMs: 360, droppedFrames: 20, realPipelineIncident: true });
  harness.recorder.recordIncident('noop-refresh-mutated-dom', { mutationVolume: 2 });
  for (let index = 0; index < 4; index += 1) {
    harness.advance(40);
    harness.recorder.recordScrollCorrection({
      caller: '_rpRestorePipelineViewport',
      reason: 'visual-anchor-restore',
      deltaPx: 12,
      anchorIdentity: 'data-render-key:queue:7',
      mutationHelpers: ['stress-delayed-batch'],
    });
  }
  await Promise.resolve();
  await Promise.resolve();

  const reasons = harness.saves.map(save => save.evidence.reason);
  assert.ok(reasons.includes('automatic:frame-gap'), 'real attached stall is saved despite the earlier startup frame gap');
  assert.ok(reasons.includes('automatic:noop-refresh-mutated-dom'), 'mutation category has an independent cooldown');
  assert.ok(reasons.includes('automatic:repeated-scroll-corrections'), 'scroll category has an independent cooldown');
  const scrollSave = harness.saves.find(save => save.evidence.reason === 'automatic:repeated-scroll-corrections');
  assert.ok(scrollSave.evidence.events.some(event => event.type === 'pipeline-attached'));
  assert.ok(scrollSave.evidence.events.some(event => event.type.startsWith('input:')));
  assert.ok(scrollSave.evidence.events.some(event => event.type === 'dom-mutations'));
  assert.ok(scrollSave.evidence.events.some(event => event.type === 'frame-gap' && event.detail.startup),
    'the real incident retains its startup-stall lead-up without letting it suppress capture');
  assert.ok(scrollSave.evidence.events.some(event => event.type === 'scroll-correction'
    && event.detail.mutationHelpers?.includes('stress-delayed-batch')),
    'saved evidence names the responsible correction and mutation');
  assert.ok(scrollSave.evidence.events.some(event => Number(event.detail.mountedCardCount) === 25),
    'saved evidence proves the mounted Pipeline window was present');

  const fixturePath = path.join(root, '.orbit', 'tmp', 'pipeline-scroll-trace-6822-fixture.json');
  fs.mkdirSync(path.dirname(fixturePath), { recursive: true });
  fs.writeFileSync(fixturePath, JSON.stringify(scrollSave.evidence, null, 2));
});
