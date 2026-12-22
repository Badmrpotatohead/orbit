// Shared peak-pricing source of truth. DeepSeek bills at a higher rate during
// fixed UTC windows; both the proxy/capture path (model-prices.js) and the
// background/Sivants path (api-usage-cost.js) must agree on the timing and the
// multiplier, so the canonical definitions live here.

// DeepSeek's published peak schedule is Monday-Friday, in UTC. Windows are
// start-inclusive/end-exclusive and do not wrap past midnight.
export const PEAK_TIMEZONE = 'UTC';
export const PEAK_WEEKDAYS_UTC = Object.freeze([1, 2, 3, 4, 5]);
export const PEAK_WINDOWS_UTC = Object.freeze([
  Object.freeze(['01:00', '04:00']),
  Object.freeze(['06:00', '10:00']),
]);

export const PEAK_MULTIPLIER = 2;

function parseUtcMinute(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value || ''));
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return (hour * 60) + minute;
}

// Accepts an epoch-ms number, a Date, or an ISO string. ISO strings with a Z
// suffix or an explicit offset are parsed by Date as absolute UTC instants, so
// comparing getUTCHours/getUTCMinutes always reflects the true UTC clock — never
// the host's local time. Returns false for invalid or empty input.
export function isWithinPeakWindowUtc(at, windowsUtc = PEAK_WINDOWS_UTC, weekdaysUtc = PEAK_WEEKDAYS_UTC) {
  if (!Array.isArray(windowsUtc) || windowsUtc.length === 0) return false;
  if (!Array.isArray(weekdaysUtc) || weekdaysUtc.length === 0) return false;
  if (at == null || at === '') return false;
  const date = at instanceof Date ? at : new Date(at);
  if (!Number.isFinite(date.getTime())) return false;
  if (!weekdaysUtc.includes(date.getUTCDay())) return false;

  const minuteOfDay = (date.getUTCHours() * 60) + date.getUTCMinutes();
  for (const window of windowsUtc) {
    if (!Array.isArray(window) || window.length < 2) continue;
    const start = parseUtcMinute(window[0]);
    const end = parseUtcMinute(window[1]);
    if (start == null || end == null || end <= start) continue;
    if (minuteOfDay >= start && minuteOfDay < end) return true;
  }
  return false;
}

// Normalizes the model id (lowercase, trim, strip any provider prefix before a
// "/" or ":" separator) and reports whether it is a DeepSeek model.
export function isPeakModel(model) {
  const normalized = String(model || '').trim().toLowerCase();
  if (!normalized) return false;
  const bare = normalized.split(/[/:]/).pop();
  return bare.startsWith('deepseek');
}

// The cost multiplier to apply for a given model at a given instant: the peak
// multiplier only when the model is a peak model AND the instant falls inside a
// peak window, otherwise 1.
export function peakMultiplierForModel(model, at) {
  return isPeakModel(model) && isWithinPeakWindowUtc(at) ? PEAK_MULTIPLIER : 1;
}
