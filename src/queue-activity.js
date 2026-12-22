export function queueTimestampMs(value) {
  if (!value) return 0;
  const raw = String(value).trim();
  if (!raw) return 0;
  const normalized = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const direct = Date.parse(normalized);
  if (Number.isFinite(direct)) return direct;
  return 0;
}

export function runningRowActivityMs(row) {
  return queueTimestampMs(row?.last_stream_activity_at)
    || queueTimestampMs(row?.updated_at)
    || queueTimestampMs(row?.started_at)
    || queueTimestampMs(row?.created_at)
    || 0;
}
