import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../src/modules/focus-resume-performance.js', import.meta.url), 'utf8');

function loadApi(overrides = {}) {
  const context = {
    module: { exports: {} },
    exports: {},
    console,
    Promise,
    Set,
    Map,
    ...overrides,
  };
  context.globalThis = context;
  vm.runInNewContext(source, context, { filename: 'focus-resume-performance.js' });
  return context.module.exports;
}

test('renderer focus lazily establishes the barrier before pipeline installs the native bridge', async () => {
  const frames = [];
  const tasks = [];
  const watchdogs = [];
  const acknowledgements = [];
  const trace = [];
  let bridgeListener = null;
  const api = loadApi({
    requestAnimationFrame(callback) { frames.push(callback); return frames.length; },
    cancelAnimationFrame() {},
    setTimeout(callback, delay = 0) {
      if (delay === 0) tasks.push(callback);
      else watchdogs.push(callback);
      return tasks.length + watchdogs.length;
    },
    clearTimeout() {},
  });

  assert.equal(api.beginRendererFocus().action, 'started');
  const work = [];
  const deferred = api.deferUntilPaint('terminal-focus-resume', () => work.push('terminal'));
  assert.equal(deferred.deferred, true, 'the pre-pipeline focus owns a real barrier');

  const controller = api.install({
    bridge: {
      subscribe(callback) { bridgeListener = callback; return () => { bridgeListener = null; }; },
      markPaintReady(id) { acknowledgements.push(id); },
    },
    trace: event => trace.push(event),
  });
  assert.equal(controller.isAwaitingPaint(), true, 'attaching the bridge preserves the provisional cycle');
  bridgeListener({ id: 'native-focus-before-pipeline' });

  frames.shift()();
  frames.shift()();
  assert.deepEqual(work, []);
  tasks.splice(0).forEach(callback => callback());
  await deferred.promise;

  assert.deepEqual(work, ['terminal']);
  assert.deepEqual(acknowledgements, ['native-focus-before-pipeline']);
  assert.ok(trace.some(event => event.stage === 'paint-ready'));
});

test('pipeline refresh and reconcile remain behind the first-paint barrier', async () => {
  const api = loadApi();
  const frames = [];
  const tasks = [];
  const timers = [];
  const trace = [];
  const acknowledgements = [];
  const work = [];
  let now = 10;
  const controller = api.createController({
    now: () => now,
    requestFrame: (callback) => {
      frames.push(callback);
      return frames.length;
    },
    cancelFrame: () => {},
    scheduleTask: (callback) => tasks.push(callback),
    setTimer: (callback) => {
      timers.push(callback);
      return timers.length;
    },
    clearTimer: () => {},
    trace: (event) => trace.push(event),
    notifyPaintReady: (id, timings) => acknowledgements.push({ id, timings }),
  });

  controller.receive({ id: 'focus-1', mainReceivedAt: 1 });
  const refresh = controller.deferUntilPaint('pipeline-refresh', () => work.push('refresh'), {
    reason: 'sse',
    mutationId: 'batch-17',
  });
  const reconcile = controller.deferUntilPaint('pipeline-reconcile', () => work.push('reconcile'), {
    reason: 'sse',
    mutationId: 'batch-17',
  });

  assert.equal(refresh.deferred, true);
  assert.equal(reconcile.deferred, true);
  assert.deepEqual(work, []);
  assert.equal(acknowledgements.length, 0);

  now = 20;
  frames.shift()();
  assert.deepEqual(work, []);
  assert.equal(acknowledgements.length, 0);
  assert.equal(trace.at(-1).stage, 'first-animation-frame');

  now = 30;
  frames.shift()();
  assert.deepEqual(work, []);
  assert.equal(acknowledgements.length, 1);
  assert.equal(acknowledgements[0].id, 'focus-1');
  assert.equal(tasks.length, 2);
  assert.ok(trace.find((entry) => entry.stage === 'paint-ready'));
  assert.ok(trace.find((entry) => entry.stage === 'deferred-work-released'
    && entry.mutationId === 'batch-17'));

  tasks.splice(0).forEach((task) => task());
  await Promise.all([refresh.promise, reconcile.promise]);
  assert.deepEqual(work.sort(), ['reconcile', 'refresh']);
});

test('input dispatch is proven before any deferred focus recovery is released', () => {
  const api = loadApi();
  const frames = [];
  const tasks = [];
  const trace = [];
  const order = [];
  const controller = api.createController({
    requestFrame: (callback) => { frames.push(callback); return frames.length; },
    cancelFrame: () => {},
    setTimer: () => 1,
    clearTimer: () => {},
    scheduleTask: (callback) => tasks.push(callback),
    probeInput: () => { order.push('input-probe'); return true; },
    trace: (entry) => trace.push(entry),
  });

  controller.receive({ id: 'cold-input-order' });
  controller.deferUntilPaint('terminal-focus-resume', () => order.push('terminal-recovery'));
  frames.shift()();
  frames.shift()();

  assert.deepEqual(order, ['input-probe']);
  assert.equal(trace.findIndex((entry) => entry.stage === 'input-ready')
    < trace.findIndex((entry) => entry.stage === 'deferred-work-released'), true);
  tasks.shift()();
  assert.deepEqual(order, ['input-probe', 'terminal-recovery']);
});

test('rapid duplicate focus events coalesce into one two-frame handshake', () => {
  const api = loadApi();
  const frames = [];
  const acknowledgements = [];
  const controller = api.createController({
    requestFrame: (callback) => {
      frames.push(callback);
      return frames.length;
    },
    cancelFrame: () => {},
    setTimer: () => 1,
    clearTimer: () => {},
    scheduleTask: (callback) => callback(),
    notifyPaintReady: (id) => acknowledgements.push(id),
  });

  assert.equal(controller.receive({ id: 'focus-storm' }).action, 'started');
  for (let index = 0; index < 250; index += 1) {
    assert.equal(controller.receive({ id: 'focus-storm' }).action, 'coalesced');
  }
  assert.equal(frames.length, 1);
  assert.equal(controller.snapshot().active.coalesced, 250);

  frames.shift()();
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.deepEqual(acknowledgements, ['focus-storm']);
});

test('repeated work for one focus key shares one bounded settlement promise', async () => {
  const api = loadApi();
  const frames = [];
  const tasks = [];
  let executions = 0;
  const controller = api.createController({
    requestFrame: (callback) => {
      frames.push(callback);
      return frames.length;
    },
    cancelFrame: () => {},
    setTimer: () => 1,
    clearTimer: () => {},
    scheduleTask: (callback) => tasks.push(callback),
  });

  controller.receive({ id: 'focus-work-storm' });
  const promises = [];
  for (let index = 0; index < 1_000; index += 1) {
    const deferred = controller.deferUntilPaint('pipeline-refresh', () => {
      executions += 1;
      return index;
    });
    promises.push(deferred.promise);
  }
  assert.equal(new Set(promises).size, 1, 'coalesced callers must not allocate an unbounded waiter ledger');
  assert.deepEqual([...controller.snapshot().deferredKeys], ['pipeline-refresh']);

  frames.shift()();
  frames.shift()();
  tasks.shift()();
  assert.equal(await promises[0], 999, 'the newest retained operation owns the shared settlement');
  assert.equal(executions, 1);
});

test('renderer watchdog records a diagnostic and performs no recovery work', async () => {
  const api = loadApi();
  let watchdog = null;
  let ran = false;
  const trace = [];
  const controller = api.createController({
    requestFrame: () => 1,
    cancelFrame: () => {},
    setTimer: (callback) => {
      watchdog = callback;
      return 1;
    },
    clearTimer: () => {},
    scheduleTask: (callback) => callback(),
    trace: (event) => trace.push(event),
  });

  controller.receive({ id: 'focus-watchdog' });
  const deferred = controller.deferUntilPaint('pipeline-refresh', () => { ran = true; });
  watchdog();

  assert.equal(ran, false);
  const diagnostic = trace.find((entry) => entry.stage === 'first-frame-watchdog');
  assert.equal(diagnostic?.recovery, 'diagnostic-only');
  assert.equal(controller.isAwaitingPaint(), false);
  await assert.doesNotReject(deferred.promise);
});

test('wait-only barrier preserves an in-flight continuation through watchdog fail-open', async () => {
  const api = loadApi();
  let watchdog = null;
  let commits = 0;
  const controller = api.createController({
    requestFrame: () => 1,
    cancelFrame: () => {},
    setTimer: (callback) => {
      watchdog = callback;
      return 1;
    },
    clearTimer: () => {},
    scheduleTask: (callback) => callback(),
  });

  controller.receive({ id: 'focus-inflight-watchdog' });
  const waiting = controller.waitUntilPaint('pipeline-refresh-inflight-commit', {
    reason: 'poll',
    mutationId: 'poll-before-focus',
  });
  const continuation = waiting.promise.then(() => { commits += 1; });

  assert.equal(waiting.deferred, true);
  assert.equal(commits, 0);
  watchdog();
  await continuation;
  assert.equal(commits, 1);
  assert.equal(controller.isAwaitingPaint(), false);
});
