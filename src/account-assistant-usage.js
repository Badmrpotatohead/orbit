// Account authority for Orbit's existing usage indicator. Admission and credit
// decisions remain at the API; a local history/config cannot refill this meter.
export async function readAccountAssistantUsage({ jwt, fetchFn = fetch } = {}) {
  if (!jwt) throw Object.assign(new Error('Sign in to view account assistant usage.'), { status: 401 });
  const response = await fetchFn('https://api.sivants.com/assistant/status', {
    headers: { Authorization: `Bearer ${jwt}` }, signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw Object.assign(new Error('Account assistant usage is unavailable.'), { status: response.status });
  const payload = await response.json();
  const w = payload?.usage_window;
  if (w?.scope !== 'account' || w.authority !== 'sivants_api' || w.unit !== 'usd'
    || !['available', 'exhausted'].includes(w.status)
    || ![w.limit, w.used, w.reserved, w.remaining, w.seconds].every(v => Number.isFinite(v) && v >= 0)
    || w.limit <= 0 || w.seconds <= 0) {
    throw new Error('Account assistant usage returned an invalid status.');
  }
  return {
    enabled: true, scope: 'account', authority: w.authority,
    blocked: w.status === 'exhausted' || payload.access?.allowed === false,
    capUsd: w.limit, spentUsd: w.used + w.reserved, remainingUsd: w.remaining,
    usedFraction: Math.min(1, (w.used + w.reserved) / w.limit),
    windowHours: w.seconds / 3600,
    clearsAtMs: w.next_release_at ? Date.parse(w.next_release_at) : null,
    measuredAt: w.measured_at,
  };
}
