// Keeps active terminal streams repainting while Orbit is not focused without
// globally opting the dashboard out of Electron's hidden-window throttling.

function createLiveSessionBackgroundThrottlingController({
  getWindow,
  log = console.debug,
  graceMs = 2_500,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  let activeSessionCount = 0;
  let throttlingEnabled = true;
  let restoreTimer = null;

  const cancelRestore = () => {
    if (!restoreTimer) return;
    clearTimeoutFn(restoreTimer);
    restoreTimer = null;
  };

  const setThrottling = (enabled, reason) => {
    const window = typeof getWindow === 'function' ? getWindow() : null;
    if (!window || window.isDestroyed?.() || window.webContents?.isDestroyed?.()) return false;
    try {
      window.webContents.setBackgroundThrottling(enabled);
      throttlingEnabled = enabled;
      log?.(`[live-session-throttling] background throttling ${enabled ? 'enabled' : 'disabled'} (${reason})`);
      return true;
    } catch (error) {
      console.debug('[live-session-throttling] unable to update background throttling', error);
      return false;
    }
  };

  const restoreDefault = () => {
    restoreTimer = null;
    if (activeSessionCount === 0 && !throttlingEnabled) {
      setThrottling(true, 'no active terminal sessions');
    }
  };

  return {
    setActiveSessionCount(count) {
      const nextCount = Math.max(0, Number.isFinite(Number(count)) ? Math.floor(Number(count)) : 0);
      if (nextCount === activeSessionCount) return;
      activeSessionCount = nextCount;
      if (activeSessionCount > 0) {
        cancelRestore();
        if (throttlingEnabled) setThrottling(false, `${activeSessionCount} active terminal session${activeSessionCount === 1 ? '' : 's'}`);
        return;
      }
      if (!throttlingEnabled && !restoreTimer) restoreTimer = setTimeoutFn(restoreDefault, graceMs);
    },
    setWindow() {
      if (activeSessionCount > 0) {
        setThrottling(false, `${activeSessionCount} active terminal session${activeSessionCount === 1 ? '' : 's'}`);
      }
    },
    dispose() {
      cancelRestore();
    },
  };
}

module.exports = { createLiveSessionBackgroundThrottlingController };
