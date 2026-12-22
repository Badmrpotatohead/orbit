import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function makeTimerHarness() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();

  function runDueTimers(targetTime) {
    while (true) {
      let nextTimer = null;
      for (const timer of timers.values()) {
        if (!timer.active) continue;
        if (timer.due > targetTime) continue;
        if (!nextTimer || timer.due < nextTimer.due || (timer.due === nextTimer.due && timer.id < nextTimer.id)) {
          nextTimer = timer;
        }
      }
      if (!nextTimer) break;
      now = nextTimer.due;
      nextTimer.active = false;
      timers.delete(nextTimer.id);
      nextTimer.fn();
    }
    now = targetTime;
  }

  return {
    now: () => now,
    setTimeout(fn, delay) {
      const id = nextId++;
      timers.set(id, { id, due: now + Math.max(0, delay), fn, active: true });
      return id;
    },
    clearTimeout(id) {
      const timer = timers.get(id);
      if (timer) timer.active = false;
      timers.delete(id);
    },
    tick(ms) {
      runDueTimers(now + ms);
    },
  };
}

function makeFakeDocument() {
  const listeners = new Map();
  return {
    visibilityState: 'visible',
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) ?? []) fn(event);
    },
  };
}

await import(new URL('../src/modules/sse-connection-state.js', import.meta.url));

test('SSE reconnect pill waits 8s on web, stays silent through brief backgrounding, and shows after a transport loss', () => {
  const clock = makeTimerHarness();
  const doc = makeFakeDocument();
  const events = [];
  const controller = globalThis.createSseReconnectPillController({
    document: doc,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    debounceMs: 8_000,
    onShow: () => events.push(['show', clock.now()]),
    onHide: () => events.push(['hide', clock.now()]),
  });

  controller.markHeartbeat();
  assert.equal(controller.getState(), 'connected');
  assert.deepEqual(events, [['hide', 0]]);

  clock.tick(9);
  assert.equal(controller.getState(), 'connected');
  assert.deepEqual(events, [['hide', 0]]);

  clock.tick(1);
  controller.markPending('transport-error');
  assert.equal(controller.getState(), 'pending');
  assert.deepEqual(events, [['hide', 0], ['hide', 10]]);

  clock.tick(7999);
  assert.equal(controller.getState(), 'pending');
  assert.deepEqual(events, [['hide', 0], ['hide', 10]]);

  clock.tick(1);
  assert.equal(controller.getState(), 'disconnected');
  assert.deepEqual(events, [['hide', 0], ['hide', 10], ['show', 8010]]);

  controller.markHeartbeat();
  assert.equal(controller.getState(), 'connected');
  assert.deepEqual(events, [['hide', 0], ['hide', 10], ['show', 8010], ['hide', 8010]]);

  doc.visibilityState = 'hidden';
  doc.dispatchEvent({ type: 'visibilitychange' });
  controller.markPending('transport-error');
  clock.tick(100);
  assert.equal(controller.getState(), 'pending');
  assert.deepEqual(events, [['hide', 0], ['hide', 10], ['show', 8010], ['hide', 8010], ['hide', 8010]]);

  clock.tick(7000);
  doc.visibilityState = 'visible';
  doc.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(controller.getState(), 'pending');
  assert.equal(events.at(-1)[0], 'hide');

  clock.tick(899);
  assert.equal(controller.getState(), 'pending');
  assert.equal(events.at(-1)[0], 'hide');

  clock.tick(1);
  assert.equal(controller.getState(), 'disconnected');
  assert.equal(events.at(-1)[0], 'show');

  controller.markHeartbeat();
  assert.equal(controller.getState(), 'connected');
  assert.equal(events.at(-1)[0], 'hide');
});

test('source trace shows the pill controller is wired to heartbeat and transport events', () => {
  const routerSrc = readFileSync(new URL('../src/modules/sse-router.js', import.meta.url), 'utf8');
  const controllerSrc = readFileSync(new URL('../src/modules/sse-connection-state.js', import.meta.url), 'utf8');
  const dashboardSrc = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(routerSrc, /markHeartbeat\(\);/);
  assert.match(routerSrc, /markPending\('transport-error'\)/);
  assert.match(routerSrc, /_sseReconnectPillStateMachine\.reset\(\)/);
  assert.match(controllerSrc, /DEFAULT_WEB_PENDING_DEBOUNCE_MS = 8_000/);
  assert.match(controllerSrc, /global\.orbit\?\.isElectron \? DEFAULT_PENDING_DEBOUNCE_MS : DEFAULT_WEB_PENDING_DEBOUNCE_MS/);
  assert.match(dashboardSrc, /modules\/sse-connection-state\.js/);
  assert.match(dashboardSrc, /return; \/\/ Replaced by the visibility-aware reconnect pill state machine\./);
  assert.match(dashboardSrc, /_sseReconnectPillStateMachine\.syncVisibility\(\)/);
});
