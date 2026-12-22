(function bootstrapSseReconnectPill(global) {
  const DEFAULT_PENDING_DEBOUNCE_MS = 3_000;
  const DEFAULT_WEB_PENDING_DEBOUNCE_MS = 8_000;

  function createSseReconnectPillController(options = {}) {
    const doc = options.document ?? global.document ?? null;
    const onShow = options.onShow ?? (() => {});
    const onHide = options.onHide ?? (() => {});
    const now = options.now ?? (() => Date.now());
    const setTimeoutFn = options.setTimeout ?? global.setTimeout?.bind(global);
    const clearTimeoutFn = options.clearTimeout ?? global.clearTimeout?.bind(global);
    const debounceMs = options.debounceMs ?? (global.orbit?.isElectron ? DEFAULT_PENDING_DEBOUNCE_MS : DEFAULT_WEB_PENDING_DEBOUNCE_MS);
    const attachVisibilityListener = options.attachVisibilityListener !== false;
    const isSuppressed = options.isSuppressed ?? (() => false);

    let armed = false;
    let state = 'connected';
    let reason = null;
    let pendingSinceAt = null;
    let debounceTimer = null;
    let visibilityHandler = null;

    const isVisible = () => {
      if (!doc || typeof doc.visibilityState !== 'string') return true;
      return doc.visibilityState === 'visible';
    };

    const clearTimer = (timerId) => {
      if (timerId != null && clearTimeoutFn) clearTimeoutFn(timerId);
      return null;
    };

    function cancelDebounceTimer() {
      debounceTimer = clearTimer(debounceTimer);
    }

    function getPendingElapsedMs() {
      if (pendingSinceAt == null) return 0;
      return now() - pendingSinceAt;
    }

    function showBanner() {
      if (isSuppressed()) return;
      onShow(reason, state);
    }

    function hideBanner() {
      onHide(reason, state);
    }

    function markPending(newReason) {
      armed = true;
      reason = newReason;

      if (state === 'disconnected') {
        return;
      }

      if (state !== 'pending') {
        pendingSinceAt = now();
      }
      state = 'pending';
      hideBanner();

      if (isVisible()) {
        if (isSuppressed()) {
          cancelDebounceTimer();
          return;
        }
        scheduleDebounceTimer();
      } else {
        cancelDebounceTimer();
      }
    }

    function scheduleDebounceTimer() {
      cancelDebounceTimer();
      if (!isVisible() || !setTimeoutFn) return;

      const remaining = debounceMs - getPendingElapsedMs();
      if (remaining <= 0) {
        if (armed && state === 'pending') {
          state = 'disconnected';
          showBanner();
        }
        return;
      }

      debounceTimer = setTimeoutFn(() => {
        debounceTimer = null;
        if (!armed || state !== 'pending' || !isVisible()) return;
        state = 'disconnected';
        showBanner();
      }, remaining);
    }

    function syncVisibility() {
      if (!armed) return;
      if (isVisible()) {
        if (isSuppressed()) {
          cancelDebounceTimer();
          if (state === 'disconnected') hideBanner();
          return;
        }
        if (state === 'pending') {
          scheduleDebounceTimer();
        } else if (state === 'disconnected') {
          showBanner();
        }
      } else {
        cancelDebounceTimer();
      }
    }

    function markHeartbeat() {
      armed = true;
      reason = null;
      state = 'connected';
      pendingSinceAt = null;
      cancelDebounceTimer();
      hideBanner();
    }

    function reset() {
      armed = false;
      reason = null;
      state = 'connected';
      pendingSinceAt = null;
      cancelDebounceTimer();
      hideBanner();
    }

    if (doc && attachVisibilityListener && typeof doc.addEventListener === 'function') {
      visibilityHandler = () => syncVisibility();
      doc.addEventListener('visibilitychange', visibilityHandler);
    }

    return {
      markHeartbeat,
      markPending,
      reset,
      syncVisibility,
      getState: () => state,
      getReason: () => reason,
      destroy() {
        cancelDebounceTimer();
        if (doc && visibilityHandler && typeof doc.removeEventListener === 'function') {
          doc.removeEventListener('visibilitychange', visibilityHandler);
        }
        visibilityHandler = null;
      },
    };
  }

  global.createSseReconnectPillController = createSseReconnectPillController;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createSseReconnectPillController };
  }

  if (global.document && typeof global._updateSseBannerMessage === 'function' && typeof global._setSseBannerDisplay === 'function') {
    global._sseReconnectPillStateMachine = global._sseReconnectPillStateMachine || createSseReconnectPillController({
      document: global.document,
      debounceMs: global.orbit?.isElectron ? DEFAULT_PENDING_DEBOUNCE_MS : DEFAULT_WEB_PENDING_DEBOUNCE_MS,
      isSuppressed() {
        return !!global._apolloWindowVisible || global.location?.hash === '#apollo';
      },
      onShow() {
        global._updateSseBannerMessage();
        global._setSseBannerDisplay('flex');
      },
      onHide() {
        global._setSseBannerDisplay('none');
        const hint = global.document.getElementById('sse-stale-hint');
        if (hint) hint.style.display = 'none';
      },
    });
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
