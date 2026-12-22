const TERMINAL_STATUSES = new Set([
  'completed',
  'partial',
  'failed',
  'evidence_incomplete',
  'evidence_conflict',
]);

export const VERDICT_RECANT_WINDOW_DAYS = 3;
export const BULK_HEAL_MINUTE_THRESHOLD = 20;
export const VERDICT_RECANT_TARGET_RATE = 0.01;

function normalizedStatus(value) {
  return String(value || '').trim().toLowerCase();
}

function transitionMs(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function minuteKey(ms) {
  return Math.floor(ms / 60_000);
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * Cohort measurement used by the product metric and tests. A publication is a
 * non-terminal -> terminal transition. A recant is a later terminal -> different
 * terminal transition for that same row. Minutes containing 20+ corrections to
 * completed are classified as bulk heals and removed from the recant numerator.
 */
export function deriveVerdictRecantMetrics(transitions, {
  windowDays = VERDICT_RECANT_WINDOW_DAYS,
  nowMs = Date.now(),
  bulkHealMinuteThreshold = BULK_HEAL_MINUTE_THRESHOLD,
} = {}) {
  const cutoffMs = Number(nowMs) - (Number(windowDays) * 24 * 60 * 60 * 1000);
  const ordered = (Array.isArray(transitions) ? transitions : [])
    .map((row) => ({
      ...row,
      queueRowId: Number(row.queue_row_id ?? row.queueRowId),
      fromStatus: normalizedStatus(row.from_status ?? row.fromStatus),
      toStatus: normalizedStatus(row.to_status ?? row.toStatus),
      atMs: transitionMs(row.transitioned_at ?? row.transitionedAt),
    }))
    .filter((row) => Number.isSafeInteger(row.queueRowId)
      && row.atMs != null
      && row.atMs >= cutoffMs
      && row.atMs <= Number(nowMs))
    .sort((a, b) => a.atMs - b.atMs || Number(a.id || 0) - Number(b.id || 0));

  const correctionToCompletedByMinute = new Map();
  for (const row of ordered) {
    if (TERMINAL_STATUSES.has(row.fromStatus)
      && row.toStatus === 'completed'
      && row.fromStatus !== row.toStatus) {
      const key = minuteKey(row.atMs);
      correctionToCompletedByMinute.set(key, (correctionToCompletedByMinute.get(key) || 0) + 1);
    }
  }
  const bulkHealMinutes = new Set(
    [...correctionToCompletedByMinute.entries()]
      .filter(([, count]) => count >= bulkHealMinuteThreshold)
      .map(([key]) => key),
  );

  const publicationByRow = new Map();
  const recantByRow = new Map();
  let excludedBulkHealRows = 0;
  for (const row of ordered) {
    const fromTerminal = TERMINAL_STATUSES.has(row.fromStatus);
    const toTerminal = TERMINAL_STATUSES.has(row.toStatus);
    if (toTerminal && !fromTerminal && !publicationByRow.has(row.queueRowId)) {
      publicationByRow.set(row.queueRowId, row);
      continue;
    }
    if (!fromTerminal || !toTerminal || row.fromStatus === row.toStatus) continue;
    if (bulkHealMinutes.has(minuteKey(row.atMs))) {
      excludedBulkHealRows++;
      continue;
    }
    const published = publicationByRow.get(row.queueRowId);
    if (!published || recantByRow.has(row.queueRowId)) continue;
    recantByRow.set(row.queueRowId, {
      ...row,
      wrongDisplayMs: Math.max(0, row.atMs - published.atMs),
    });
  }

  const terminalPublished = publicationByRow.size;
  const subsequentlyCorrected = recantByRow.size;
  const wrongDisplayMinutes = [...recantByRow.values()].map((row) => row.wrongDisplayMs / 60_000);
  const medianWrongMinutes = median(wrongDisplayMinutes);
  return {
    windowDays,
    terminalPublished,
    subsequentlyCorrected,
    recantRate: terminalPublished > 0 ? subsequentlyCorrected / terminalPublished : 0,
    targetRate: VERDICT_RECANT_TARGET_RATE,
    medianWrongMinutes: medianWrongMinutes == null ? null : Number(medianWrongMinutes.toFixed(1)),
    bulkHealMinuteThreshold,
    excludedBulkHealMinutes: bulkHealMinutes.size,
    excludedBulkHealRows,
  };
}

const metricCache = new WeakMap();

export function getVerdictRecantMetrics(db, options = {}) {
  if (!db?.prepare) throw new TypeError('getVerdictRecantMetrics requires a database');
  const nowMs = Number(options.nowMs ?? Date.now());
  const ttlMs = Number(options.ttlMs ?? 30_000);
  const cached = metricCache.get(db);
  if (cached && nowMs - cached.readAtMs < ttlMs) return cached.value;
  const windowDays = Number(options.windowDays ?? VERDICT_RECANT_WINDOW_DAYS);
  const cutoff = new Date(nowMs - (windowDays * 24 * 60 * 60 * 1000)).toISOString();
  const rows = db.prepare(`
    SELECT id, queue_row_id, from_status, to_status, transitioned_at
      FROM prompt_state_transitions
     WHERE julianday(transitioned_at) >= julianday(?)
     ORDER BY transitioned_at ASC, id ASC
  `).all(cutoff);
  const value = deriveVerdictRecantMetrics(rows, { ...options, nowMs, windowDays });
  metricCache.set(db, { readAtMs: nowMs, value });
  return value;
}

export function attachLatestVerdictCorrections(items, db) {
  if (!Array.isArray(items) || !db?.prepare) return items;
  const rowIds = [...new Set(items
    .map((item) => Number(item?.queueRowId ?? item?.queue_row_id))
    .filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!rowIds.length) return items;
  const placeholders = rowIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT queue_row_id, old_verdict, new_verdict, message, correction_reason, created_at, id
      FROM prompt_verdict_history
     WHERE queue_row_id IN (${placeholders})
       AND event_type IN ('completion_log_correction', 'manual_override_correction')
     ORDER BY id DESC
  `).all(...rowIds);
  const latest = new Map();
  for (const row of rows) {
    if (!latest.has(Number(row.queue_row_id))) latest.set(Number(row.queue_row_id), row);
  }
  for (const item of items) {
    const row = latest.get(Number(item?.queueRowId ?? item?.queue_row_id));
    if (!row) continue;
    item.verdictCorrection = {
      oldVerdict: row.old_verdict || null,
      newVerdict: row.new_verdict || null,
      reason: row.correction_reason || null,
      message: row.message || 'This status was corrected after reconciliation.',
    };
  }
  return items;
}
