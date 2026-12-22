// Focus/resume performance authority. Classic-script UMD so the renderer and
// deterministic VM tests share the exact same coalescing and paint barrier.
(function installFocusResumePerformance(root, factory) {
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.OrbitFocusResumePerformance = api;
})(typeof globalThis !== 'undefined' ? globalThis : window, function createFocusResumePerformanceApi(root) {
  'use strict';

  const TRACE_LIMIT = 128;
  const DEFAULT_WATCHDOG_MS = 1_500;
  const traceBuffer = [];
  let installedController = null;
  let unsubscribeBridge = null;
  let installedBridge = null;
  let installedTrace = null;

  function numeric(value, fallback = null) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function defaultNow() {
    try { return Number(root.performance?.now?.()) || 0; } catch { return 0; }
  }

  // A detached button is intentionally enough here: Chromium dispatches its
  // activation synchronously without causing a layout, paint, or DOM mutation.
  // It proves that the restored renderer can accept an input dispatch before
  // any terminal or pipeline recovery is allowed through the barrier.
  function defaultInputProbe() {
    try {
      const button = root.document?.createElement?.('button');
      if (!button?.addEventListener || typeof button.click !== 'function') return true;
      let dispatched = false;
      button.addEventListener('click', () => { dispatched = true; }, { once: true });
      button.click();
      return dispatched;
    } catch {
      return false;
    }
  }

  function createController({
    requestFrame = (callback) => typeof root.requestAnimationFrame === 'function'
      ? root.requestAnimationFrame(callback)
      : root.setTimeout(callback, 16),
    cancelFrame = (handle) => typeof root.cancelAnimationFrame === 'function'
      ? root.cancelAnimationFrame(handle)
      : root.clearTimeout(handle),
    scheduleTask = (callback) => root.setTimeout(callback, 0),
    setTimer = (callback, delay) => root.setTimeout(callback, delay),
    clearTimer = (handle) => root.clearTimeout(handle),
    now = defaultNow,
    probeInput = defaultInputProbe,
    watchdogMs = DEFAULT_WATCHDOG_MS,
    notifyPaintReady = () => {},
    trace = () => {},
  } = {}) {
    let active = null;
    let watchdog = null;
    let firstFrameHandle = null;
    let paintFrameHandle = null;
    let disposed = false;
    let rendererFocusSequence = 0;
    const deferred = new Map();
    const completedIds = new Set();
    const completedOrder = [];

    const record = (stage, cycle = active, detail = {}) => {
      const entry = Object.freeze({
        stage,
        focusCycleId: cycle?.id || null,
        at: numeric(now(), 0),
        ...detail,
      });
      traceBuffer.push(entry);
      if (traceBuffer.length > TRACE_LIMIT) traceBuffer.shift();
      try { trace(entry); } catch {}
      try { root.dispatchEvent?.(new root.CustomEvent('orbit:focus-resume-trace', { detail: entry })); } catch {}
      return entry;
    };

    const cancelWatchdog = () => {
      if (watchdog == null) return;
      try { clearTimer(watchdog); } catch {}
      watchdog = null;
    };

    const releaseDeferred = (cycle) => {
      const entries = Array.from(deferred.values());
      deferred.clear();
      for (const entry of entries) {
        record('deferred-work-released', cycle, {
          workKey: entry.key,
          reason: entry.meta.reason || null,
          mutationId: entry.meta.mutationId || null,
        });
        scheduleTask(() => {
          let result;
          try { result = entry.operation(); }
          catch (error) {
            entry.reject(error);
            return;
          }
          Promise.resolve(result).then(
            entry.resolve,
            entry.reject,
          );
        });
      }
    };

    const rememberCompletedId = (id) => {
      if (completedIds.has(id)) return;
      completedIds.add(id);
      completedOrder.push(id);
      while (completedOrder.length > 64) completedIds.delete(completedOrder.shift());
    };

    const abandonDeferred = (cycle, reason) => {
      const result = Object.freeze({ applied: false, deferred: true, reason });
      for (const entry of deferred.values()) {
        record('deferred-work-abandoned', cycle, {
          workKey: entry.key,
          reason,
          mutationId: entry.meta.mutationId || null,
        });
        entry.resolve(result);
      }
      deferred.clear();
    };

    const finishPaint = () => {
      paintFrameHandle = null;
      if (!active || disposed) return;
      const cycle = active;
      cycle.paintReadyAt = numeric(now(), 0);
      cancelWatchdog();
      record('paint-ready', cycle, {
        rendererNotifiedAt: cycle.rendererNotifiedAt,
        firstFrameAt: cycle.firstFrameAt,
        paintReadyAt: cycle.paintReadyAt,
      });
      let inputReady = false;
      try { inputReady = probeInput() === true; } catch {}
      cycle.inputReadyAt = numeric(now(), 0);
      record(inputReady ? 'input-ready' : 'input-probe-failed', cycle, {
        inputReady,
        inputReadyAt: cycle.inputReadyAt,
      });
      for (const id of cycle.ids) {
        rememberCompletedId(id);
        try {
          notifyPaintReady(id, Object.freeze({
            rendererNotifiedAt: cycle.rendererNotifiedAt,
            firstFrameAt: cycle.firstFrameAt,
            paintReadyAt: cycle.paintReadyAt,
            inputReady,
            inputReadyAt: cycle.inputReadyAt,
          }));
        } catch {}
      }
      active = null;
      releaseDeferred(cycle);
    };

    const onFirstFrame = () => {
      firstFrameHandle = null;
      if (!active || disposed) return;
      active.firstFrameAt = numeric(now(), 0);
      record('first-animation-frame', active, { firstFrameAt: active.firstFrameAt });
      // A second animation frame is the first point after Chromium had an
      // opportunity to paint the preserved snapshot from the first callback.
      paintFrameHandle = requestFrame(finishPaint);
    };

    const receive = (payload = {}) => {
      if (disposed) return Object.freeze({ action: 'disposed' });
      const rendererProvisional = payload?.rendererProvisional === true;
      const id = String(payload?.id || payload?.cycleId || '').trim();
      if (!id) return Object.freeze({ action: 'ignored', reason: 'missing-id' });
      if (completedIds.has(id)) {
        record('renderer-focus-coalesced', { id }, { reason: 'already-painted' });
        try { notifyPaintReady(id, { replay: true }); } catch {}
        return Object.freeze({ action: 'coalesced', cycleId: id });
      }
      if (active) {
        // Renderer focus is observable before the main-process IPC is delivered
        // on Windows.  A provisional cycle starts the barrier synchronously in
        // that focus handler, then the authoritative native cycle joins it here.
        // Only native ids are acknowledged back to the main process.
        if (!rendererProvisional) active.ids.add(id);
        active.coalesced += 1;
        record('renderer-focus-coalesced', active, { receivedCycleId: id, coalesced: active.coalesced });
        return Object.freeze({ action: 'coalesced', cycleId: active.id });
      }

      active = {
        id,
        ids: new Set(rendererProvisional ? [] : [id]),
        rendererProvisional,
        mainReceivedAt: numeric(payload.mainReceivedAt),
        rendererNotifiedAt: numeric(now(), 0),
        firstFrameAt: null,
        paintReadyAt: null,
        inputReadyAt: null,
        coalesced: 0,
      };
      record(rendererProvisional ? 'renderer-focus-began' : 'main-focus-received', active, {
        mainReceivedAt: active.mainReceivedAt,
      });
      record('renderer-notified', active, { rendererNotifiedAt: active.rendererNotifiedAt });
      firstFrameHandle = requestFrame(onFirstFrame);
      watchdog = setTimer(() => {
        watchdog = null;
        if (!active || disposed) return;
        const cycle = active;
        record('first-frame-watchdog', cycle, {
          elapsedMs: Math.max(0, numeric(now(), 0) - cycle.rendererNotifiedAt),
          recovery: 'diagnostic-only',
        });
        // Never turn a missed animation frame into a permanent global barrier.
        // Drop this cycle's automatic work; a later ordinary event can retry.
        active = null;
        abandonDeferred(cycle, 'focus-first-frame-timeout');
      }, Math.max(1, numeric(watchdogMs, DEFAULT_WATCHDOG_MS)));
      return Object.freeze({ action: 'started', cycleId: id });
    };

    const beginRendererFocusCycle = () => receive({
      id: `renderer-focus-${++rendererFocusSequence}`,
      rendererProvisional: true,
    });

    const deferUntilPaint = (key, operation, meta = {}) => {
      if (!active || disposed || typeof operation !== 'function') {
        return Object.freeze({ deferred: false, promise: null });
      }
      const workKey = String(key || 'focus-resume-work');
      let entry = deferred.get(workKey);
      if (!entry) {
        let resolveEntry;
        let rejectEntry;
        const promise = new Promise((resolve, reject) => {
          resolveEntry = resolve;
          rejectEntry = reject;
        });
        entry = {
          key: workKey,
          operation,
          meta: { ...meta },
          promise,
          resolve: resolveEntry,
          reject: rejectEntry,
          coalesced: 0,
        };
        deferred.set(workKey, entry);
      } else {
        // Coalesce to the latest snapshot/mutation while settling every caller.
        entry.operation = operation;
        entry.meta = { ...entry.meta, ...meta };
        entry.coalesced += 1;
      }
      record('automatic-work-deferred', active, {
        workKey,
        reason: entry.meta.reason || null,
        mutationId: entry.meta.mutationId || null,
        coalesced: entry.coalesced,
      });
      return Object.freeze({ deferred: true, promise: entry.promise });
    };

    // In-flight work has already paid its I/O/admission cost and owns data that
    // must not be discarded.  Give commit boundaries a wait-only form of the
    // barrier: paint release runs a no-op and settles the promise, while the
    // watchdog's fail-open settlement also lets the caller resume its exact
    // continuation.  A distinct API keeps this contract separate from entry
    // deferrals, whose operations are intentionally coalesced by work key.
    const waitUntilPaint = (key, meta = {}) => deferUntilPaint(
      key,
      () => undefined,
      { ...meta, waitOnly: true },
    );

    const isAwaitingPaint = () => active != null && !disposed;

    const dispose = () => {
      disposed = true;
      cancelWatchdog();
      if (firstFrameHandle != null) try { cancelFrame(firstFrameHandle); } catch {}
      if (paintFrameHandle != null) try { cancelFrame(paintFrameHandle); } catch {}
      firstFrameHandle = null;
      paintFrameHandle = null;
      active = null;
      for (const entry of deferred.values()) {
        const error = new Error('focus resume controller disposed');
        entry.reject(error);
      }
      deferred.clear();
    };

    const snapshot = () => Object.freeze({
      active: active ? Object.freeze({
        id: active.id,
        mainReceivedAt: active.mainReceivedAt,
        rendererNotifiedAt: active.rendererNotifiedAt,
        firstFrameAt: active.firstFrameAt,
        paintReadyAt: active.paintReadyAt,
        inputReadyAt: active.inputReadyAt,
        coalesced: active.coalesced,
      }) : null,
      deferredKeys: Object.freeze(Array.from(deferred.keys())),
      trace: Object.freeze(traceBuffer.slice()),
    });

    return Object.freeze({
      beginRendererFocus: beginRendererFocusCycle,
      deferUntilPaint,
      dispose,
      isAwaitingPaint,
      receive,
      snapshot,
      waitUntilPaint,
    });
  }

  function install(options = {}) {
    const {
      bridge = root.orbit?.focusCycle,
      trace,
      ...dependencies
    } = options || {};
    if (typeof trace === 'function') installedTrace = trace;
    if (!installedController) {
      // The terminal focus listener is registered by the inline dashboard long
      // before pipeline.js loads. Establish a local controller even when the
      // preload bridge is not ready yet; a later install() attaches the bridge
      // without replacing the in-flight first-paint barrier.
      installedController = createController({
        ...dependencies,
        trace: (event) => {
          try { installedTrace?.(event); } catch {}
        },
        notifyPaintReady: (id, timings) => {
          try { installedBridge?.markPaintReady?.(id, timings); } catch {}
        },
      });
    }
    const validBridge = bridge
      && typeof bridge.subscribe === 'function'
      && typeof bridge.markPaintReady === 'function';
    if (validBridge && installedBridge !== bridge) {
      try { unsubscribeBridge?.(); } catch {}
      installedBridge = bridge;
      unsubscribeBridge = bridge.subscribe((payload) => installedController?.receive(payload));
    }
    return installedController;
  }

  function uninstall() {
    try { unsubscribeBridge?.(); } catch {}
    unsubscribeBridge = null;
    installedBridge = null;
    installedTrace = null;
    installedController?.dispose?.();
    installedController = null;
  }

  function deferUntilPaint(key, operation, meta = {}) {
    return installedController?.deferUntilPaint(key, operation, meta)
      || Object.freeze({ deferred: false, promise: null });
  }

  function beginRendererFocus() {
    // Focus can arrive while the parser is still loading the modules between
    // this authority and pipeline.js. Lazily create/attach now so that early
    // Windows focus never falls through to synchronous terminal recovery.
    return (installedController || install())?.beginRendererFocus?.()
      || Object.freeze({ action: 'unavailable' });
  }

  function isAwaitingPaint() {
    return installedController?.isAwaitingPaint?.() === true;
  }

  function waitUntilPaint(key, meta = {}) {
    return installedController?.waitUntilPaint?.(key, meta)
      || Object.freeze({ deferred: false, promise: null });
  }

  function snapshot() {
    return installedController?.snapshot?.() || Object.freeze({ active: null, deferredKeys: Object.freeze([]), trace: Object.freeze(traceBuffer.slice()) });
  }

  return Object.freeze({ beginRendererFocus, createController, deferUntilPaint, install, isAwaitingPaint, snapshot, uninstall, waitUntilPaint });
});
