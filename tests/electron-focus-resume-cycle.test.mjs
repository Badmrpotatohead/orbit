import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
  createFocusResumeCycleController,
  focusOrbitWindow,
  prepareOrbitWindowForRestore,
} from '../electron/focus-resume-cycle.js';

const mainSource = await readFile(new URL('../electron/main.js', import.meta.url), 'utf8');

test('native focus restores a hidden minimized window without renderer work', () => {
  const calls = [];
  const scheduled = [];
  const window = {
    isDestroyed: () => false,
    isMinimized: () => true,
    isVisible: () => false,
    restore: () => calls.push('restore'),
    show: () => calls.push('show'),
    focus: () => calls.push('focus'),
    flashFrame: (value) => calls.push(`flash:${value}`),
  };

  assert.equal(focusOrbitWindow(window, {
    platform: 'win32',
    schedule: (callback, delay) => {
      scheduled.push({ callback, delay });
      return 1;
    },
  }), true);
  assert.deepEqual(calls, ['restore', 'show', 'focus', 'flash:true']);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 2_500);
  scheduled[0].callback();
  assert.deepEqual(calls, ['restore', 'show', 'focus', 'flash:true', 'flash:false']);
});

test('focus storms emit one cycle and defer refresh until matching paint-ready', () => {
  let now = 100;
  const sent = [];
  const refreshes = [];
  const diagnostics = [];
  const timers = new Map();
  let timerId = 0;
  const controller = createFocusResumeCycleController({
    idPrefix: 'test-focus',
    now: () => now,
    sendCycle: (payload) => sent.push(payload),
    runDeferredRefresh: (payload) => refreshes.push(payload),
    onDiagnostic: (entry) => diagnostics.push(entry),
    schedule: (callback) => {
      const id = ++timerId;
      timers.set(id, callback);
      return id;
    },
    cancelSchedule: (id) => timers.delete(id),
  });

  const first = controller.begin({ refreshCredits: true });
  for (let index = 0; index < 100; index += 1) controller.begin({ refreshCredits: true });

  assert.equal(first.action, 'started');
  assert.equal(sent.length, 1);
  assert.equal(refreshes.length, 0);
  assert.equal(controller.snapshot().active.coalesced, 100);
  assert.equal(controller.acknowledgePaintReady({ id: 'wrong-cycle' }), false);
  assert.equal(refreshes.length, 0);

  now = 140;
  assert.equal(controller.acknowledgePaintReady({
    id: first.cycleId,
    rendererNotifiedAt: 105,
    firstFrameAt: 120,
    paintReadyAt: 135,
  }), true);
  assert.equal(refreshes.length, 1);
  assert.equal(refreshes[0].focusCycleId, first.cycleId);
  assert.equal(refreshes[0].deferredAfterPaint, true);
  assert.ok(diagnostics.some((entry) => entry.stage === 'paint-ready-acknowledged'));
  assert.ok(diagnostics.some((entry) => entry.stage === 'deferred-refresh-dispatched'));
});

test('missed first frame watchdog is diagnostic-only', () => {
  let timer = null;
  const refreshes = [];
  const diagnostics = [];
  const controller = createFocusResumeCycleController({
    sendCycle: () => {},
    runDeferredRefresh: (payload) => refreshes.push(payload),
    onDiagnostic: (entry) => diagnostics.push(entry),
    schedule: (callback) => {
      timer = callback;
      return 1;
    },
    cancelSchedule: () => {},
  });

  controller.begin({ refreshCredits: true });
  assert.equal(typeof timer, 'function');
  timer();

  assert.equal(refreshes.length, 0);
  assert.equal(controller.snapshot().active, null);
  const watchdog = diagnostics.find((entry) => entry.stage === 'first-frame-watchdog');
  assert.equal(watchdog?.recovery, 'diagnostic-only');
});

test('native minimized restore invalidates before focus and retains the first cold-resume evidence through warm cycles', () => {
  let now = 0;
  const invalidations = [];
  const controller = createFocusResumeCycleController({
    now: () => now,
    sendCycle: () => {},
    schedule: () => 1,
    cancelSchedule: () => {},
  });
  const window = { webContents: { invalidate: () => invalidations.push('invalidate') } };

  controller.noteWindowEvent('minimize');
  now = 10_000;
  assert.equal(prepareOrbitWindowForRestore(window, controller), true);
  assert.deepEqual(invalidations, ['invalidate']);

  now = 10_010;
  const cold = controller.begin();
  now = 10_025;
  assert.equal(controller.acknowledgePaintReady({
    id: cold.cycleId,
    rendererNotifiedAt: 1,
    firstFrameAt: 8,
    paintReadyAt: 16,
    inputReady: true,
    inputReadyAt: 17,
  }), true);
  const firstEvidence = controller.snapshot().firstMinimizedRestore;
  assert.deepEqual(firstEvidence, {
    cycleId: cold.cycleId,
    minimizedAt: 0,
    nativeRestoreAt: 10_000,
    focusAt: 10_010,
    paintAcknowledgedAt: 10_025,
    restoreToFocusMs: 10,
    restoreToPaintAcknowledgedMs: 25,
    rendererNotifiedAt: 1,
    firstFrameAt: 8,
    paintReadyAt: 16,
    inputReady: true,
    inputReadyAt: 17,
  });

  now = 11_000;
  const warm = controller.begin();
  now = 11_016;
  controller.acknowledgePaintReady({ id: warm.cycleId, inputReady: true });
  assert.deepEqual(controller.snapshot().firstMinimizedRestore, firstEvidence);
});

test('Electron window wiring invalidates a minimized restore before it starts focus recovery', () => {
  const restoreWiring = mainSource.slice(
    mainSource.indexOf('win.on(\'minimize\''),
    mainSource.indexOf('// #2268', mainSource.indexOf('win.on(\'minimize\'')),
  );
  assert.match(restoreWiring, /noteWindowEvent\?\.\('minimize'\)/);
  assert.match(restoreWiring, /prepareOrbitWindowForRestore\(win, _focusResumeCycleController\)/);
  assert.ok(
    restoreWiring.indexOf("win.on('minimize'") < restoreWiring.indexOf("win.on('restore'"),
    'minimization must be recorded before the following native restore is handled',
  );
  assert.match(mainSource, /entry\.stage === 'minimized-restore-input-ready'[\s\S]{0,280}console\.info/);
});
