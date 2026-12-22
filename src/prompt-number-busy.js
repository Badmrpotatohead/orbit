// Requested retry cadence follows the observed 10s relay / 30s CLI timeouts:
// 2s, 5s, then 10s backoff, with a total budget of about one minute.
export const PRIMARY_BUSY_CODE = 'PROMPT_NUMBER_PRIMARY_BUSY';
export const primaryBusyError = () => Object.assign(new Error('Primary busy, retrying the prompt-number reservation.'), { code: PRIMARY_BUSY_CODE });

export async function withPrimaryBusyResponse(operation, timeoutMs = 2_000) {
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => {
      timer = setTimeout(() => reject(primaryBusyError()), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

export async function retryPrimaryBusy(operation, {
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => performance.now(), budgetMs = 60_000,
  onBusy = () => {},
} = {}) {
  const started = now();
  const delays = [2_000, 5_000, 10_000];
  let attempt = 0;
  for (;;) {
    try { return await operation(); } catch (error) {
      if (error?.code !== PRIMARY_BUSY_CODE) throw error;
      onBusy(error.message);
      const delay = delays[Math.min(attempt++, delays.length - 1)];
      if (now() - started + delay >= budgetMs) {
        throw Object.assign(new Error('Primary busy: prompt-number reservation retry budget exhausted. Retry with the same request key.'), { code: PRIMARY_BUSY_CODE });
      }
      await sleep(delay);
    }
  }
}
