const DEFAULT_COALESCE_MS = 120;
const DEFAULT_WATCHDOG_MS = 2_000;

function finiteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function safeCall(operation, fallback = undefined) {
  try { return operation(); } catch { return fallback; }
}

/**
 * Keep the native foreground operation deliberately small. Renderer work is
 * owned by createFocusResumeCycleController and starts only after paint-ready.
 */
export function focusOrbitWindow(window, {
  platform = process.platform,
  application = null,
  schedule = setTimeout,
} = {}) {
  if (!window || safeCall(() => window.isDestroyed?.(), false)) return false;
  if (safeCall(() => window.isMinimized?.(), false)) safeCall(() => window.restore());
  if (safeCall(() => window.isVisible?.(), true) === false) safeCall(() => window.show());
  safeCall(() => window.focus());

  if (platform === 'darwin') {
    safeCall(() => application?.focus?.({ steal: true }));
  } else if (platform === 'win32' || platform === 'linux') {
    // Windows and most Linux window managers refuse cross-process focus
    // stealing; flashFrame sets the taskbar flash / X11 urgency hint instead.
    safeCall(() => window.flashFrame?.(true));
    const handle = schedule(() => safeCall(() => window.flashFrame?.(false)), 2_500);
    handle?.unref?.();
  }
  return true;
}

/**
 * A minimized BrowserWindow can regain foreground focus with a compositor
 * surface that Windows discarded while it was hidden. Ask Electron for one
 * native invalidation before the renderer's focus work begins. This replaces
 * the old implicit wait for renderer focus; it performs no dashboard work.
 */
export function prepareOrbitWindowForRestore(window, controller) {
  const restore = controller?.noteWindowEvent?.('restore');
  if (restore?.restoredFromMinimize !== true) return false;
  safeCall(() => window?.webContents?.invalidate?.());
  return true;
}

/**
 * Main-process half of the focus handshake. begin() is O(1): one small IPC
 * message and one watchdog timer. No refresh/reconciliation callback can run
 * until acknowledgePaintReady() validates the renderer's cycle id.
 */
export function createFocusResumeCycleController({
  sendCycle,
  runDeferredRefresh = () => {},
  onDiagnostic = () => {},
  now = () => Date.now(),
  schedule = setTimeout,
  cancelSchedule = clearTimeout,
  coalesceMs = DEFAULT_COALESCE_MS,
  watchdogMs = DEFAULT_WATCHDOG_MS,
  idPrefix = `focus-${process.pid}-${Date.now().toString(36)}`,
} = {}) {
  if (typeof sendCycle !== 'function') throw new TypeError('sendCycle is required');

  let sequence = 0;
  let active = null;
  let lastCompleted = null;
  let minimizedAt = null;
  let pendingRestore = null;
  let firstMinimizedRestore = null;
  const history = [];

  const record = (stage, cycle, detail = {}) => {
    const entry = Object.freeze({
      stage,
      cycleId: cycle?.id || null,
      at: finiteNumber(now()),
      ...detail,
    });
    history.push(entry);
    if (history.length > 64) history.shift();
    try { onDiagnostic(entry); } catch {}
    return entry;
  };

  const clearWatchdog = (cycle) => {
    if (!cycle?.watchdog) return;
    try { cancelSchedule(cycle.watchdog); } catch {}
    cycle.watchdog = null;
  };

  const noteWindowEvent = (eventName) => {
    const name = String(eventName || '').trim();
    const at = finiteNumber(now());
    if (name === 'minimize') {
      minimizedAt = at;
      pendingRestore = null;
      record('native-minimize-observed', null, { minimizedAt });
      return Object.freeze({ minimized: true, minimizedAt });
    }
    if (name !== 'restore' || minimizedAt == null) {
      return Object.freeze({ restoredFromMinimize: false });
    }
    pendingRestore = Object.freeze({ minimizedAt, restoreAt: at });
    minimizedAt = null;
    record('native-restore-observed', null, pendingRestore);
    return Object.freeze({ restoredFromMinimize: true, ...pendingRestore });
  };

  const begin = ({ refreshCredits = false, windowState = null } = {}) => {
    const currentNow = finiteNumber(now());
    if (active) {
      active.coalesced += 1;
      if (refreshCredits) active.refreshCredits = true;
      record('main-focus-coalesced', active, { coalesced: active.coalesced });
      return Object.freeze({ action: 'coalesced', cycleId: active.id });
    }
    if (lastCompleted && currentNow - lastCompleted.completedAt <= Math.max(0, finiteNumber(coalesceMs))) {
      record('main-focus-coalesced-after-paint', lastCompleted, { coalesced: 1 });
      return Object.freeze({ action: 'coalesced', cycleId: lastCompleted.id });
    }

    const nativeRestore = pendingRestore;
    pendingRestore = null;
    const cycle = {
      id: `${idPrefix}-${++sequence}`,
      receivedAt: currentNow,
      nativeRestore,
      refreshCredits: refreshCredits === true,
      windowState: windowState && typeof windowState === 'object' ? { ...windowState } : null,
      coalesced: 0,
      watchdog: null,
    };
    active = cycle;
    record('main-focus-received', cycle, nativeRestore ? {
      minimizedAt: nativeRestore.minimizedAt,
      nativeRestoreAt: nativeRestore.restoreAt,
      restoreToFocusMs: Math.max(0, currentNow - nativeRestore.restoreAt),
    } : {});
    try {
      sendCycle(Object.freeze({
        id: cycle.id,
        mainReceivedAt: cycle.receivedAt,
        refreshCredits: cycle.refreshCredits,
        windowState: cycle.windowState,
      }));
      record('renderer-notification-sent', cycle);
    } catch (error) {
      active = null;
      record('renderer-notification-failed', cycle, { error: String(error?.message || error) });
      return Object.freeze({ action: 'failed', cycleId: cycle.id });
    }

    cycle.watchdog = schedule(() => {
      if (active !== cycle) return;
      active = null;
      record('first-frame-watchdog', cycle, {
        elapsedMs: Math.max(0, finiteNumber(now()) - cycle.receivedAt),
        recovery: 'diagnostic-only',
      });
    }, Math.max(1, finiteNumber(watchdogMs, DEFAULT_WATCHDOG_MS)));
    cycle.watchdog?.unref?.();
    return Object.freeze({ action: 'started', cycleId: cycle.id });
  };

  const acknowledgePaintReady = (payload = {}) => {
    const cycleId = String(payload?.id || payload?.cycleId || '');
    if (!active || !cycleId || active.id !== cycleId) {
      record('paint-ready-ignored', active, { receivedCycleId: cycleId || null });
      return false;
    }
    const cycle = active;
    active = null;
    clearWatchdog(cycle);
    cycle.completedAt = finiteNumber(now());
    lastCompleted = cycle;
    record('paint-ready-acknowledged', cycle, {
      rendererNotifiedAt: finiteNumber(payload.rendererNotifiedAt, null),
      firstFrameAt: finiteNumber(payload.firstFrameAt, null),
      paintReadyAt: finiteNumber(payload.paintReadyAt, null),
      inputReady: payload.inputReady === true,
      inputReadyAt: finiteNumber(payload.inputReadyAt, null),
    });
    if (cycle.nativeRestore) {
      const evidence = Object.freeze({
        cycleId: cycle.id,
        minimizedAt: cycle.nativeRestore.minimizedAt,
        nativeRestoreAt: cycle.nativeRestore.restoreAt,
        focusAt: cycle.receivedAt,
        paintAcknowledgedAt: cycle.completedAt,
        restoreToFocusMs: Math.max(0, cycle.receivedAt - cycle.nativeRestore.restoreAt),
        restoreToPaintAcknowledgedMs: Math.max(0, cycle.completedAt - cycle.nativeRestore.restoreAt),
        rendererNotifiedAt: finiteNumber(payload.rendererNotifiedAt, null),
        firstFrameAt: finiteNumber(payload.firstFrameAt, null),
        paintReadyAt: finiteNumber(payload.paintReadyAt, null),
        inputReady: payload.inputReady === true,
        inputReadyAt: finiteNumber(payload.inputReadyAt, null),
      });
      if (!firstMinimizedRestore) firstMinimizedRestore = evidence;
      record('minimized-restore-input-ready', cycle, evidence);
    }
    if (cycle.refreshCredits) {
      try {
        runDeferredRefresh(Object.freeze({
          focusCycleId: cycle.id,
          deferredAfterPaint: true,
          mainReceivedAt: cycle.receivedAt,
          rendererNotifiedAt: finiteNumber(payload.rendererNotifiedAt, null),
          firstFrameAt: finiteNumber(payload.firstFrameAt, null),
          paintReadyAt: finiteNumber(payload.paintReadyAt, null),
        }));
        record('deferred-refresh-dispatched', cycle, { refresh: 'credits' });
      } catch (error) {
        record('deferred-refresh-failed', cycle, { error: String(error?.message || error) });
      }
    }
    return true;
  };

  const dispose = () => {
    clearWatchdog(active);
    active = null;
  };

  const snapshot = () => Object.freeze({
    active: active ? Object.freeze({
      id: active.id,
      receivedAt: active.receivedAt,
      refreshCredits: active.refreshCredits,
      coalesced: active.coalesced,
    }) : null,
    firstMinimizedRestore,
    history: Object.freeze(history.slice()),
  });

  return Object.freeze({ acknowledgePaintReady, begin, dispose, noteWindowEvent, snapshot });
}

export const FOCUS_RESUME_DEFAULTS = Object.freeze({
  coalesceMs: DEFAULT_COALESCE_MS,
  watchdogMs: DEFAULT_WATCHDOG_MS,
});
