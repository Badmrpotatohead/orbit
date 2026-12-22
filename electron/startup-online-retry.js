export const STARTUP_ONLINE_RETRY_DELAY_MS = 5_000;

export async function waitForStartupOnlineWithRetry({
  waitForOnline,
  graceMs,
  retryDelayMs = STARTUP_ONLINE_RETRY_DELAY_MS,
  getDiagnostics = () => '',
  isTerminal = () => false,
  onTerminal = async () => null,
  log = () => {},
  setTimer = setTimeout,
  phaseClock = null,
} = {}) {
  if (typeof waitForOnline !== 'function') {
    throw new Error('waitForStartupOnlineWithRetry requires waitForOnline');
  }

  let retryCount = 0;
  const waitOnce = async () => {
    phaseClock?.begin?.('server_online_wait', 'poll');
    try {
      return await waitForOnline(graceMs);
    } finally {
      phaseClock?.end?.('server_online_wait');
    }
  };
  while (!(await waitOnce())) {
    const diagnostics = await getDiagnostics();
    if (isTerminal()) {
      const cleanup = await onTerminal({ retryCount, diagnostics });
      log(
        '[startup] startup handoff stopped: server supervisor reported a terminal failure'
        + (diagnostics ? `\n[startup] child exit details:\n${diagnostics}` : ''),
      );
      return { ready: false, retryCount, terminal: true, diagnostics: diagnostics || null, cleanup };
    }
    retryCount += 1;
    log(
      `[startup] server did not become online within ${graceMs}ms; `
      + `retrying startup handoff in ${retryDelayMs}ms (retry ${retryCount})`
      + (diagnostics ? `\n[startup] child failure details:\n${diagnostics}` : ''),
    );
    phaseClock?.begin?.('server_online_retry_sleep', 'sleep');
    try {
      await new Promise(resolve => setTimer(resolve, retryDelayMs));
    } finally {
      phaseClock?.end?.('server_online_retry_sleep');
    }
  }
  return { ready: true, retryCount };
}
