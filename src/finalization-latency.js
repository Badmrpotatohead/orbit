import { timestampMs } from './canonical-completion-resolver.js';

const FINALIZATION_LATENCY_TARGET_MS = 60_000;
const FINALIZATION_LATENCY_ALERT_MS = 5 * 60_000;

function percentile(values, fraction) {
  if (!values.length) return null;
  const index = Math.max(0, Math.ceil(values.length * fraction) - 1);
  return values[index];
}

function formatDuration(ms) {
  if (!Number.isFinite(ms)) return 'n/a';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  return `${(ms / 60_000).toFixed(1)}m`;
}

export function finalizationLatencyMsForRow(row) {
  const seenMs = timestampMs(row?.report_seen_at);
  const writtenMs = timestampMs(row?.verdict_written_at);
  if (!Number.isFinite(seenMs) || !Number.isFinite(writtenMs) || writtenMs < seenMs) return null;
  return writtenMs - seenMs;
}

export function getFinalizationLatencyMetrics(db, { since = null, limit = 5000 } = {}) {
  const boundedLimit = Math.max(1, Math.min(50_000, Number(limit) || 5000));
  const rows = since
    ? db.prepare(`
        SELECT id, report_seen_at, verdict_written_at
          FROM prompts
         WHERE report_seen_at IS NOT NULL
           AND verdict_written_at IS NOT NULL
           AND verdict_written_at >= ?
         ORDER BY verdict_written_at DESC
         LIMIT ?
      `).all(since, boundedLimit)
    : db.prepare(`
        SELECT id, report_seen_at, verdict_written_at
          FROM prompts
         WHERE report_seen_at IS NOT NULL
           AND verdict_written_at IS NOT NULL
         ORDER BY verdict_written_at DESC
         LIMIT ?
      `).all(boundedLimit);
  const samples = rows
    .map(row => ({ queueRowId: row.id, latencyMs: finalizationLatencyMsForRow(row) }))
    .filter(sample => sample.latencyMs != null)
    .sort((a, b) => a.latencyMs - b.latencyMs);
  const latencies = samples.map(sample => sample.latencyMs);
  const p50Ms = percentile(latencies, 0.50);
  const p95Ms = percentile(latencies, 0.95);
  return {
    count: samples.length,
    p50Ms,
    p95Ms,
    maxMs: latencies.length ? latencies[latencies.length - 1] : null,
    targetMs: FINALIZATION_LATENCY_TARGET_MS,
    alertThresholdMs: FINALIZATION_LATENCY_ALERT_MS,
    targetMet: p95Ms == null || p95Ms < FINALIZATION_LATENCY_TARGET_MS,
    alert: p95Ms != null && p95Ms > FINALIZATION_LATENCY_ALERT_MS,
  };
}

export function formatFinalizationLatencyPattern(metrics) {
  const p50 = formatDuration(metrics?.p50Ms);
  const p95 = formatDuration(metrics?.p95Ms);
  const alert = !!metrics?.alert;
  return {
    id: 'finalization-latency',
    category: 'failure_rate',
    icon: 'timer',
    tone: alert ? 'red' : metrics?.targetMet ? 'green' : 'yellow',
    text: alert
      ? `Finalization latency alert: p50 ${p50}; p95 ${p95} exceeds 5m.`
      : `Finalization latency: p50 ${p50}; p95 ${p95}; target under 60s.`,
  };
}
