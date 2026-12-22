export const RENDERER_RECOVERY_ACTION = Object.freeze({
  RELOAD: 0,
  RESTART: 1,
  WAIT: 2,
});

export function rendererRecoveryDialogOptions({ interactive = false } = {}) {
  const phase = interactive
    ? 'The dashboard stopped dispatching input.'
    : 'The dashboard stopped dispatching input before startup became interactive.';
  return {
    type: 'warning',
    title: 'Orbit is not responding',
    message: phase,
    detail: 'This recovery dialog is owned by Electron, not the dashboard. Reload the dashboard, restart Orbit while preserving the server, or keep waiting.',
    buttons: ['Reload dashboard', 'Restart Orbit', 'Keep waiting'],
    defaultId: RENDERER_RECOVERY_ACTION.RELOAD,
    cancelId: RENDERER_RECOVERY_ACTION.WAIT,
    noLink: true,
  };
}

export function createRendererUnresponsiveRecovery({
  getWindow,
  showMessageBox,
  restartOrbit,
  log = () => {},
} = {}) {
  let interactive = false;
  let promptInFlight = null;

  function currentWindow() {
    const window = getWindow?.();
    if (!window || window.isDestroyed?.()) return null;
    return window;
  }

  function reloadDashboard(source = 'native-recovery-control') {
    const window = currentWindow();
    const contents = window?.webContents;
    if (!contents || contents.isDestroyed?.()) return false;
    log(`renderer recovery reload requested source=${source}`);
    if (typeof contents.reloadIgnoringCache === 'function') contents.reloadIgnoringCache();
    else contents.reload();
    interactive = false;
    return true;
  }

  function restart(source = 'native-recovery-control') {
    log(`renderer recovery restart requested source=${source}`);
    restartOrbit?.();
    interactive = false;
    return true;
  }

  async function reportUnresponsive() {
    if (promptInFlight) return promptInFlight;
    const window = currentWindow();
    if (!window) return { action: 'window-unavailable' };
    const options = rendererRecoveryDialogOptions({ interactive });
    log(`renderer unresponsive detected interactive=${interactive}`);
    promptInFlight = Promise.resolve(showMessageBox(window, options))
      .then((result) => {
        if (result?.response === RENDERER_RECOVERY_ACTION.RELOAD) {
          reloadDashboard('unresponsive-native-dialog');
          return { action: 'reload' };
        }
        if (result?.response === RENDERER_RECOVERY_ACTION.RESTART) {
          restart('unresponsive-native-dialog');
          return { action: 'restart' };
        }
        log('renderer recovery dialog dismissed; operator chose to keep waiting');
        return { action: 'wait' };
      })
      .catch((error) => {
        log(`renderer recovery dialog failed: ${error?.message || error}`);
        return { action: 'dialog-failed', error };
      })
      .finally(() => { promptInFlight = null; });
    return promptInFlight;
  }

  return {
    markInteractive(details = {}) {
      interactive = details.initialPaint === true && details.inputDispatched === true;
      log(`renderer interactive=${interactive} initialPaint=${details.initialPaint === true} inputDispatched=${details.inputDispatched === true}`);
      return interactive;
    },
    reportResponsive() {
      log('renderer responsive event received');
    },
    reportUnresponsive,
    reloadDashboard,
    restart,
    resetForNavigation() {
      interactive = false;
      log('renderer interactivity reset for navigation');
    },
    snapshot() {
      return { interactive, promptOpen: Boolean(promptInFlight) };
    },
  };
}
