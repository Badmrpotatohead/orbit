import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const dashboardSource = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const pipelineSource = await readFile(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

function span(source, start, end) {
  const startIndex = source.indexOf(start);
  assert.notEqual(startIndex, -1, `missing ${start}`);
  const endIndex = source.indexOf(end, startIndex + start.length);
  assert.notEqual(endIndex, -1, `missing ${end}`);
  return source.slice(startIndex, endIndex);
}

function functionSource(source, name, nextName) {
  const asyncStart = source.indexOf(`async function ${name}(`);
  const start = asyncStart >= 0 ? asyncStart : source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing function ${name}`);
  const asyncEnd = source.indexOf(`async function ${nextName}(`, start + 1);
  const syncEnd = source.indexOf(`function ${nextName}(`, start + 1);
  const candidates = [asyncEnd, syncEnd].filter(index => index >= 0);
  assert.ok(candidates.length > 0, `missing function ${nextName}`);
  return source.slice(start, Math.min(...candidates));
}

test('hidden refresh fetches and updates pipeline data without render or layout work', async () => {
  const hiddenRefresh = functionSource(pipelineSource, '_rpPipelineRefreshHidden', 'rpPipelineRefresh');
  const calls = [];
  const context = {
    document: {
      getElementById: () => ({ value: '1' }),
      querySelector: () => { throw new Error('hidden refresh must not query rendered layout'); },
      querySelectorAll: () => { throw new Error('hidden refresh must not query rendered layout'); },
    },
    _apiCache680: new Map(),
    _cachedSafeFetch: async (url) => {
      calls.push(url);
      return { items: [{ id: 'pending-review', section: 'approval', status: 'pending_review' }], total: 1, dataVersion: 2 };
    },
    _rpPipelineQueueUrl: value => `/api/queue/all?days=${value}&fresh=1`,
    _rpPipelineReplaceSnapshot: (_previous, payload) => payload.items,
    _rpPipelineData: [],
    _rpPipelineHistoryWarming: false,
    _rpPipelineMeta: null,
    _rpPipelineLastFetchOk: null,
    _rpNormalizeViewportReason: value => String(value),
  };
  vm.createContext(context);
  vm.runInContext(`${hiddenRefresh}\nthis.refreshHidden = _rpPipelineRefreshHidden;`, context);

  const result = await context.refreshHidden({ reason: 'hidden-poll' });
  assert.deepEqual(calls, ['/api/queue/all?days=1&fresh=1']);
  assert.equal(context._rpPipelineData[0].status, 'pending_review');
  assert.equal(context._rpPipelineMeta.total, 1);
  assert.equal(result.backgroundOnly, true);
  assert.equal(result.applied, true);
});

test('six minimized hours keep the 30s fetch cadence and execute zero renders', () => {
  const startPolling = functionSource(dashboardSource, 'startRpPipelinePolling', 'stopRpPipelinePolling');
  const callbacks = [];
  const refreshes = [];
  let renders = 0;
  const context = {
    _rpPipelineSurfaceIsActive: () => true,
    _rpOperatorCanSeeWindow: () => false,
    _rpPipelineData: [{ id: 'existing' }],
    _rightPanels: ['pipeline'],
    rpPipelineRender: () => { renders += 1; },
    restoreQueueLedgerState: () => { throw new Error('hidden start must not restore DOM-backed ledger state'); },
    rpPipelineRefresh: options => refreshes.push(options),
    stopRpPipelinePolling: () => {},
    _rpPipelineDesiredIntervalMs: () => 30_000,
    _rpPipelineStartTimer: null,
    _rpPipelineTimer: null,
    _rpPipelineTimerMs: 0,
    POLL_OFFSET_RP_PIPELINE: 1_500,
    setTimeout: callback => { callback(); return 1; },
    setInterval: (callback, delay) => { callbacks.push({ callback, delay }); return 2; },
  };
  vm.createContext(context);
  vm.runInContext(`${startPolling}\nthis.startPolling = startRpPipelinePolling;`, context);
  context.startPolling();

  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0].delay, 30_000);
  for (let tick = 0; tick < (6 * 60 * 60) / 30; tick += 1) callbacks[0].callback();
  assert.equal(refreshes.length, 721, 'one immediate fetch plus 720 hidden cadence fetches');
  assert.ok(refreshes.every(options => options.backgroundOnly === true && options.reason === 'hidden-poll'));
  assert.equal(renders, 0);
});

test('hidden-to-visible transition forces the newest snapshot through the stale focus barrier', () => {
  const subscription = span(
    dashboardSource,
    'window.orbit?.operatorVisibility?.subscribe?.((visible) => {',
    "window.addEventListener('hashchange'",
  );
  const starts = [];
  let reconcileCalls = 0;
  let subscriber = null;
  const context = {
    window: {
      orbit: { operatorVisibility: { subscribe: callback => { subscriber = callback; } } },
    },
    _rpPipelineSurfaceIsActive: () => true,
    _rpOperatorCanSeeWindow: () => true,
    startRpPipelinePolling: options => starts.push(options),
    reconcileCliTabsWithLiveSessions: () => { reconcileCalls += 1; },
  };
  vm.createContext(context);
  vm.runInContext(subscription, context);

  subscriber(false);
  subscriber(true);
  assert.deepEqual(JSON.parse(JSON.stringify(starts)), [
    { reason: 'hidden-poll' },
    { force: true, reason: 'window-restore', focusResumeReleased: true },
  ]);
  assert.equal(reconcileCalls, 1);

  const barrier = functionSource(pipelineSource, '_rpDeferPipelineWorkUntilFocusPaint', '_rpWaitForPipelineFocusPaint');
  let deferred = 0;
  const barrierContext = {
    _rpNormalizeMutationOptions: options => options,
    _rpNormalizeViewportReason: reason => reason,
    _rpFocusResumePerformance: {
      isAwaitingPaint: () => true,
      deferUntilPaint: () => { deferred += 1; return { deferred: true }; },
    },
  };
  vm.createContext(barrierContext);
  vm.runInContext(`${barrier}\nthis.deferWork = _rpDeferPipelineWorkUntilFocusPaint;`, barrierContext);
  assert.equal(barrierContext.deferWork('pipeline-refresh', starts[1], () => {}), null);
  assert.equal(deferred, 0, 'restore refresh must not be parked behind the stale focus-paint cycle');
});

test('restore path renders cached hidden data and immediately requests an authoritative refresh', () => {
  const startPolling = functionSource(dashboardSource, 'startRpPipelinePolling', 'stopRpPipelinePolling');
  const events = [];
  const context = {
    _rpPipelineSurfaceIsActive: () => true,
    _rpOperatorCanSeeWindow: () => true,
    _rpPipelineData: [{ id: 'pending-review' }],
    _rightPanels: ['pipeline'],
    rpPipelineRender: options => events.push(['render', options]),
    restoreQueueLedgerState: () => events.push(['ledger']),
    rpPipelineRefresh: options => events.push(['fetch', options]),
    stopRpPipelinePolling: () => {},
    _rpPipelineDesiredIntervalMs: () => 30_000,
    _rpPipelineStartTimer: null,
    _rpPipelineTimer: null,
    _rpPipelineTimerMs: 0,
    POLL_OFFSET_RP_PIPELINE: 1_500,
    setTimeout: () => 1,
    setInterval: () => 2,
  };
  vm.createContext(context);
  vm.runInContext(`${startPolling}\nthis.startPolling = startRpPipelinePolling;`, context);
  context.startPolling({ force: true, reason: 'window-restore', focusResumeReleased: true });
  assert.equal(events[0][0], 'render');
  assert.equal(events[2][0], 'fetch');
  assert.equal(events[2][1].focusResumeReleased, true);
});
