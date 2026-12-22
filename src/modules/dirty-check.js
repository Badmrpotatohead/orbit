// ============================================================
// Orbit — Structural Fingerprint Helpers (Phase 3a-1)
// ============================================================
// Replaces JSON.stringify in _isDirty for performance.
// Dispatched by cache key. All functions return a short string
// suitable for === comparison.

/**
 * Fingerprint for the main pipeline list.
 * items: array of queue item objects from /queue/all
 */
function _fpPipelineList(items) {
  if (!items || items.length === 0) return 'empty';
  var parts = new Array(items.length);
  for (var i = 0; i < items.length; i++) {
    var item = items[i] || {};
    // Key fields that affect card rendering: id, status, and updatedAt
    // (which captures silent changes like metadata/preflight).
    parts[i] = (item.queueRowId || item.id || '') + ':' +
               (item.status || '') + ':' +
               (item.updatedAt || item.created_at || '');
  }
  return parts.join('|') + '#' + items.length;
}

/**
 * Fingerprint for completion lists.
 * entries: array from /completions response
 */
function _fpCompletions(entries) {
  if (!entries || entries.length === 0) return 'empty';
  // Completion logs are mostly appended to or suffixed ('b').
  // Status flips (failed -> shipped) are also common.
  const first = entries[0];
  const last = entries[entries.length - 1];
  return entries.length + ':' +
         (first?.number || '') + ':' +
         (first?.status || '') + ':' +
         (last?.number || '') + '#' + entries.length;
}

/**
 * Fingerprint for the queue tab (per-project).
 * items: array from /queue/:project response
 */
function _fpQueueTab(items) {
  if (!items || items.length === 0) return 'empty';
  // Similar to pipeline but often focused on the head of the queue.
  const first = items[0];
  return items.length + ':' +
         (first?.queueRowId || first?.id || '') + ':' +
         (first?.status || '') + '#' + items.length;
}

/**
 * Fingerprint for coordinator lists.
 */
function _fpCoordinatorList(coordinators) {
  if (!coordinators || coordinators.length === 0) return 'empty';
  var parts = new Array(coordinators.length);
  for (var i = 0; i < coordinators.length; i++) {
    var c = coordinators[i] || {};
    parts[i] = (c.id || '') + ':' + (c.status || '') + ':' + (c.updatedAt || '');
  }
  return parts.join('|') + '#' + coordinators.length;
}
