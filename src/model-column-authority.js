/**
 * Model-column authority (#7571) — `prompts.model` carries two different
 * meanings that were previously indistinguishable to the launch path:
 *
 *   - a model the operator chose for one row (queue form, or
 *     `PATCH /api/queue/:id/model`), which must keep being honored for that row;
 *   - a model Orbit stamped from tier resolution at launch, which is a record of
 *     what the last attempt resolved and must NOT be read back as an explicit
 *     override on a later attempt.
 *
 * The distinction lives in the row's existing metadata under
 * `modelColumnSource` — no column, table, timer, or sweep was added. Rows
 * written before this provenance existed carry no record and keep the historic
 * reading (a non-empty column is an operator choice); that default is what
 * stops this change from silently dropping an operator's per-row model.
 *
 * Measured 2026-09-16, Image Studio: #870/#871/#872/#874 failed on
 * gemini-3.8-flash and every retry (870a, 871a, 871b, 872a, 872b, 874a)
 * relaunched on the same dead model because the tier stamp was copied into the
 * successor's column and read back as an override.
 */

export const MODEL_COLUMN_SOURCE_KEY = 'modelColumnSource';

export const MODEL_COLUMN_SOURCE = Object.freeze({
  OPERATOR: 'operator',
  TIER: 'tier',
});

function normalizeModel(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function parseMetadata(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * The recorded provenance of the current `prompts.model` value, or null when
 * none is usable. A record is only trusted when it carries both a known source
 * and the value it was written for.
 */
export function readModelColumnSource(row) {
  const record = parseMetadata(row?.metadata)?.[MODEL_COLUMN_SOURCE_KEY];
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const source = normalizeModel(record.source);
  const model = normalizeModel(record.model);
  if (!source || !model) return null;
  return { source, model };
}

/**
 * The operator-chosen value of `prompts.model` for this row, or null when the
 * column is empty or holds a value Orbit stamped from tier resolution.
 *
 * Fail-open by design: a missing, malformed, or stale record reads as an
 * operator choice, so an unrecorded column is never silently discarded. The
 * value guard makes the record self-healing — if the column has changed since
 * the record was written, the change came from somewhere else and wins.
 */
export function operatorModelColumn(row) {
  const column = normalizeModel(row?.model);
  if (!column) return null;
  const record = readModelColumnSource(row);
  if (!record || record.source !== MODEL_COLUMN_SOURCE.TIER) return column;
  if (record.model !== column) return column;
  return null;
}

/**
 * The provenance record to persist beside a `prompts.model` write.
 * `model` is the value being written into the column; `operatorColumn` is the
 * operator-chosen value for the same row, or null when the write is not one.
 * Returns null when there is no column value to describe.
 */
export function modelColumnSourceRecord(model, operatorColumn = null) {
  const column = normalizeModel(model);
  if (!column) return null;
  return {
    source: normalizeModel(operatorColumn) === column ? MODEL_COLUMN_SOURCE.OPERATOR : MODEL_COLUMN_SOURCE.TIER,
    model: column,
  };
}

/**
 * The model a launch will actually run, mirroring the runner's own precedence:
 * an operator's per-row choice wins over the model resolved from content tags
 * or the current tier configuration. Exported so the retry and precedence tests
 * exercise the real rule instead of a hand-built expression.
 */
export function resolveLaunchModel({ row, tags = null, releaseGateSyntheticAgent = false } = {}) {
  const tagModel = normalizeModel(tags?.model);
  if (releaseGateSyntheticAgent) return tagModel;
  return operatorModelColumn(row) || tagModel;
}
