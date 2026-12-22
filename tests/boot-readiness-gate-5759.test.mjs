import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BOOT_HEADLESS_CAP_MS,
  BOOT_PAINT_BASELINE_MS,
  BOOT_READINESS_CAP_MS,
  BOOT_RESPAWN_CAP_MS,
  BootReadinessGate,
} from '../src/boot-readiness-gate.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const arm = (gate, bootId) => {
  assert.equal(gate.beginPrimaryNavigation({
    bootId,
    primary: true,
    navigationId: `${bootId}-nav`,
  }), true);
};
const paint = (gate, bootId, extra = {}) => gate.signalPaint({
  bootId,
  primary: true,
  navigationId: `${bootId}-nav`,
  ...extra,
});

function fakeClock() {
  let now = 0;
  const timers = [];
  return {
    now: () => now,
    setTimeoutFn(callback, delayMs) {
      const timer = { callback, at: now + delayMs, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeoutFn(timer) { timer.cleared = true; },
    advance(ms) {
      now += ms;
      for (const timer of timers.filter(item => !item.cleared && item.at <= now)) {
        timer.cleared = true;
        timer.callback();
      }
    },
  };
}

test('paint signal holds then releases gated work exactly once', async () => {
  const clock = fakeClock();
  const gate = new BootReadinessGate({
    bootId: 'boot-a',
    ...clock,
  });
  arm(gate, 'boot-a');
  let runs = 0;
  const request = gate.request('external-sync', async () => { runs += 1; });
  await flush();
  assert.equal(runs, 0);
  assert.equal(paint(gate, 'boot-a'), true);
  await request;
  await gate.whenIdle();
  assert.equal(runs, 1);
  assert.equal(paint(gate, 'boot-a'), false);
});

test('the UI cap opens recovery at 60 seconds but holds maintenance until paint', async () => {
  assert.equal(BOOT_READINESS_CAP_MS, 60_000);
  assert.ok(BOOT_READINESS_CAP_MS > BOOT_PAINT_BASELINE_MS);
  assert.ok(BOOT_HEADLESS_CAP_MS < BOOT_READINESS_CAP_MS);
  const clock = fakeClock();
  const gate = new BootReadinessGate({ bootId: 'boot-cap', ...clock });
  let ran = false;
  const request = gate.request('capture-retention+prewarm', () => { ran = true; });
  clock.advance(59_999);
  await flush();
  assert.equal(ran, false);
  clock.advance(1);
  await gate.whenOpen();
  await flush();
  assert.equal(ran, false);
  assert.equal(gate.status(), 'recovery-open-awaiting-paint');
  assert.equal(gate.navigationStarted, false);
  arm(gate, 'boot-cap');
  paint(gate, 'boot-cap');
  await request;
  assert.equal(ran, true);
  assert.equal(gate.openTrigger, 'cap');
  assert.equal(gate.navigationStarted, true);
});

test('headless boot uses its separate shorter fail-open policy', async () => {
  const clock = fakeClock();
  const gate = new BootReadinessGate({ bootId: 'headless', headless: true, ...clock });
  clock.advance(BOOT_HEADLESS_CAP_MS);
  await gate.whenOpen();
  assert.equal(gate.openTrigger, 'headless');
});

test('a server-only respawn fails open and releases the first queue pickup without renderer signals', async () => {
  assert.ok(BOOT_RESPAWN_CAP_MS >= 15_000 && BOOT_RESPAWN_CAP_MS <= 30_000);
  const clock = fakeClock();
  const gate = new BootReadinessGate({ bootId: 'server-respawn', respawn: true, ...clock });
  let firstPolls = 0;
  gate.whenOpen().then(() => { firstPolls += 1; });
  clock.advance(BOOT_RESPAWN_CAP_MS - 1);
  await flush();
  assert.equal(firstPolls, 0);
  clock.advance(1);
  await gate.whenOpen();
  await flush();
  assert.equal(gate.openTrigger, 'respawn-cap');
  assert.equal(gate.status(), 'failed-open-respawn');
  assert.equal(firstPolls, 1, 'the dashboard-ready continuation must kick the first poll');
});

test('a primary navigation replaces the respawn cap with the normal paint window', async () => {
  const clock = fakeClock();
  const gate = new BootReadinessGate({ bootId: 'respawn-navigation', respawn: true, ...clock });
  clock.advance(BOOT_RESPAWN_CAP_MS - 1);
  arm(gate, 'respawn-navigation');
  clock.advance(1);
  await flush();
  assert.equal(gate.opened, false, 'the former respawn cap must not shorten a real navigation');
  // The normal cap begins one millisecond before the cancelled respawn cap
  // would have fired, so only 59,998ms remain after the next tick.
  clock.advance(BOOT_READINESS_CAP_MS - 2);
  await flush();
  assert.equal(gate.opened, false);
  clock.advance(1);
  await gate.whenOpen();
  assert.equal(gate.openTrigger, 'cap');
});

test('stale, secondary, reload, did-finish-load, and unprofiled ready-to-show signals cannot open', () => {
  const gate = new BootReadinessGate({ bootId: 'boot-primary' });
  assert.equal(paint(gate, 'boot-primary'), false, 'paint cannot define the desktop boot epoch');
  assert.equal(gate.beginPrimaryNavigation({ bootId: 'stale', primary: true, navigationId: 'stale-nav' }), false);
  arm(gate, 'boot-primary');
  assert.equal(gate.signalPaint({ bootId: 'stale', primary: true, navigationId: 'boot-primary-nav' }), false);
  assert.equal(gate.signalPaint({ bootId: 'boot-primary', primary: false, navigationId: 'boot-primary-nav' }), false);
  assert.equal(paint(gate, 'boot-primary', { reload: true }), false);
  assert.equal(gate.signalPaint({ bootId: 'boot-primary', primary: true, navigationId: 'other-nav' }), false);
  assert.equal(gate.observeDidFinishLoad(), false);
  assert.equal(gate.signalReadyToShow({ bootId: 'boot-primary', primary: true }), false);
  assert.equal(gate.opened, false);
  gate.open('cap');
});

test('startup, interval, and runNow requests coalesce while closed', async () => {
  const gate = new BootReadinessGate({ bootId: 'boot-coalesce' });
  arm(gate, 'boot-coalesce');
  let runs = 0;
  const requests = Array.from({ length: 8 }, () => (
    gate.request('git-truth', async () => { runs += 1; })
  ));
  paint(gate, 'boot-coalesce');
  await Promise.all(requests);
  await gate.whenIdle();
  assert.equal(runs, 1);
});

test('shared budget bounds actual per-project operations across fanning tasks', async () => {
  const gate = new BootReadinessGate({
    bootId: 'boot-budget',
    ioConcurrency: 2,
    taskConcurrency: 4,
  });
  arm(gate, 'boot-budget');
  paint(gate, 'boot-budget');
  let concurrent = 0;
  let maximum = 0;
  const task = prefix => ({ runOperation }) => Promise.all(
    Array.from({ length: 6 }, (_, index) => runOperation(`${prefix}-${index}`, async () => {
      concurrent += 1;
      maximum = Math.max(maximum, concurrent);
      await delay(8);
      concurrent -= 1;
    })),
  );
  await Promise.all([
    gate.request('external-sync', task('external')),
    gate.request('git-truth', task('truth')),
    gate.request('reconcile+integrity', task('reconcile')),
  ]);
  await gate.whenIdle();
  assert.equal(maximum, 2);
});

test('a throwing and a hung released task cannot prevent later tasks from draining', async () => {
  const gate = new BootReadinessGate({
    bootId: 'boot-faults',
    taskConcurrency: 2,
    taskTimeoutMs: 25,
  });
  arm(gate, 'boot-faults');
  const thrown = gate.request('throws', () => { throw new Error('boom'); });
  const hung = gate.request('hangs', () => new Promise(() => {}));
  let laterRan = false;
  const later = gate.request('later', () => { laterRan = true; });
  paint(gate, 'boot-faults');
  await assert.rejects(thrown, /boom/);
  await assert.rejects(hung, /timed out/);
  await later;
  await gate.whenIdle();
  assert.equal(laterRan, true);
});

test('late registrations still pass through the same operation budget', async () => {
  const gate = new BootReadinessGate({ bootId: 'boot-late', ioConcurrency: 1 });
  arm(gate, 'boot-late');
  paint(gate, 'boot-late');
  let concurrent = 0;
  let maximum = 0;
  const lateTask = name => gate.request(name, ({ runOperation }) => runOperation(name, async () => {
    concurrent += 1;
    maximum = Math.max(maximum, concurrent);
    await delay(6);
    concurrent -= 1;
  }));
  await Promise.all([lateTask('late-a'), lateTask('late-b')]);
  assert.equal(maximum, 1);
});
