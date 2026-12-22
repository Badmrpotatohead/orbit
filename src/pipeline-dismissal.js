/**
 * Produce the stable identity used to persist a dismissed pipeline row.
 *
 * Pipeline projections use `queued-<project>-<rowId>` while live/history
 * projections use `done-<project>-q<rowId>`. The display/projection prefix is
 * deliberately excluded so one dismissal survives that transition.
 */
export function canonicalDismissKey(itemId) {
  const id = String(itemId || '').trim();
  const match = /^(?:queued|done)-(.+?)-q?(\d+)$/i.exec(id);
  if (!match) return id;

  const [, project, queueRowId] = match;
  return `queue:${project}:${queueRowId}`;
}

/** Canonical key for the numeric queue-row id used by the dismiss endpoint. */
export function canonicalDismissKeyForRow(project, queueRowId) {
  const slug = String(project || '').trim();
  const id = Number(queueRowId);
  return slug && Number.isInteger(id) && id > 0
    ? canonicalDismissKey(`queued-${slug}-${id}`)
    : null;
}

/** Rowless history is identified by its saved commit, never its prompt number. */
export function canonicalDismissKeyForHistory(project, commit) {
  const slug = String(project || '').trim();
  const token = String(commit || '').trim().toLowerCase();
  return slug && /^[0-9a-f]{7,64}$/.test(token)
    ? `done-${slug}-c${token.slice(0, 12)}`
    : null;
}

/**
 * Parse the deliberately small set of request forms accepted by the dismiss API.
 * A bare number is a queue row id. A canonical key must name that same row.
 */
export function parseDismissReference(value) {
  const raw = String(value || '').trim();
  if (/^[1-9]\d*$/.test(raw)) return { rowId: Number(raw), project: null };

  const match = /^queue:([^:\s]+):([1-9]\d*)$/i.exec(raw);
  if (!match) return null;
  return { rowId: Number(match[2]), project: match[1] };
}

/** Resolve a dismissal to a real queue row or a recorded history commit. */
export function resolveDismissRequest(value, getRowById, getHistoryEntries = () => []) {
  const history = /^done-(.+)-c([0-9a-f]{7,12})$/.exec(String(value || '').trim());
  if (history) {
    const [, project] = history;
    const entry = getHistoryEntries(project).find(entry =>
      canonicalDismissKeyForHistory(project, entry?.commit) === value);
    return entry ? {
      row: { ...entry, id: value, project, renderKey: value, queueRowId: null },
      dismissKey: value,
    } : null;
  }
  const reference = parseDismissReference(value);
  if (!reference) return null;
  const row = getRowById(reference.rowId);
  if (!row || (reference.project && String(row.project).toLowerCase() !== String(reference.project).toLowerCase())) {
    return null;
  }
  const dismissKey = canonicalDismissKeyForRow(row.project, row.id);
  return dismissKey ? { row, dismissKey } : null;
}

/**
 * Resolve a persisted dismissal key against the queue. Legacy prompt-number
 * keys are only migrated when a real row can prove their intended identity.
 */
export function resolveStoredDismissKey(value, { getRowById, getRowByProjectNumber }) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (/^done-(.+)-c([0-9a-f]{7,12})$/.test(raw)) return raw;

  const reference = parseDismissReference(raw);
  const legacy = /^(?:queued|done)-(.+?)-(q?)(\d+)$/i.exec(raw);
  const project = reference?.project || legacy?.[1] || null;
  const numeric = reference?.rowId || (legacy ? Number(legacy[3]) : null);
  let row = Number.isInteger(numeric) && numeric > 0 ? getRowById(numeric) : null;
  if (row && project && String(row.project).toLowerCase() !== String(project).toLowerCase()) row = null;

  // `done-<project>-<promptNumber>` from the old projection was normalized to
  // queue:<project>:<promptNumber>. If that number is not a row id, recover it
  // from the project's prompt-number lookup instead of retaining a dead key.
  if (!row && project && Number.isInteger(numeric) && numeric > 0) {
    row = getRowByProjectNumber(project, numeric);
  }

  return row?.id != null ? canonicalDismissKeyForRow(row.project, row.id) : null;
}

export function isPipelineItemDismissed(itemId, dismissedIds) {
  return dismissedIds?.has(canonicalDismissKey(itemId)) || false;
}

// Clearing acknowledges an outcome without rewriting its audit verdict.
export function isClearedRow(item) {
  return !!(item?.clearedAt || item?.cleared_at)
    || String(item?.status ?? '').trim().toLowerCase() === 'cleared_error';
}
