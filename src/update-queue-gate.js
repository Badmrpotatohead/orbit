// ============================================================================
// Orbit — the queue-busy status vocabulary shared by every update-path gate.
// ----------------------------------------------------------------------------
// WHY THIS EXISTS (#7582)
// The same busy-status list had been hand-copied into electron/main.js
// (_queueIdleForUpdateGate) and src/modules/settings.js
// (SETTINGS_UPDATE_BUSY_STATUSES). The rollback needs a third consumer — the
// CLI path, which must refuse while prompts are executing even when the UI is
// broken — and a third copy of a security-relevant list is how the two copies
// drift into disagreeing. This module is the single source for the server-side
// consumers (main process and scripts/rollback-orbit.mjs). The renderer keeps
// its own copy because src/modules/settings.js is a classic script with no
// import mechanism; it is the one consumer that cannot share this.
// ============================================================================

export const UPDATE_BUSY_STATUSES = Object.freeze([
  'pending',
  'pending_approval',
  'pending_review',
  'pending_confirmation',
  'queued',
  'waiting',
  'retrying',
  'launching',
  'running',
  'executing',
  'awaiting_input',
  'needs_input',
  'cancel_requested',
  'decomposing',
  'approved_gate1',
  'pending_gate1',
  'staged',
  'staged-approved',
]);

const BUSY_STATUS_SET = new Set(UPDATE_BUSY_STATUSES);

export function isBusyQueueStatus(status) {
  return BUSY_STATUS_SET.has(String(status == null ? '' : status).trim().toLowerCase());
}

/**
 * Decide whether a queue row set is idle enough for an install.
 *
 * `items === null` means "the queue could not be read" and is treated as BUSY,
 * never as idle: an unverifiable queue is exactly when an installer must not
 * run.
 */
export function evaluateQueueIdle(items) {
  if (!Array.isArray(items)) return { idle: false, reason: 'queue-state-unavailable' };
  const busy = items.filter((row) => isBusyQueueStatus(row?.status));
  if (busy.length > 0) return { idle: false, reason: 'queue-busy', count: busy.length };
  return { idle: true, count: 0 };
}

// ── #7591 — the narrower gate an automatic self-restart uses ────────────────
// An installer must refuse while anything is merely QUEUED: the install
// replaces the binary and the queue would come back to a different Orbit.
// Orbit's own source self-restart is different — a pending row is exactly what
// should be picked up by the new code. What it must never interrupt is a live
// agent session or a launch already in flight, because those die with the
// process. So this list is the ACTIVE statuses only, and it is deliberately
// not the same list as UPDATE_BUSY_STATUSES above.
export const RESTART_BLOCKING_STATUSES = Object.freeze([
  'claimed',
  'launching',
  'running',
  'executing',
  'finalizing',
  'retrying',
  'decomposing',
  'awaiting_input',
  'needs_input',
  'cancel_requested',
]);

const RESTART_BLOCKING_SET = new Set(RESTART_BLOCKING_STATUSES);

export function isRestartBlockingQueueStatus(status) {
  return RESTART_BLOCKING_SET.has(String(status == null ? '' : status).trim().toLowerCase());
}

/**
 * Decide whether a queue row set is idle enough to restart Orbit into new
 * source. An unreadable queue is NEVER idle — the same rule evaluateQueueIdle
 * follows, for the same reason: an unverifiable queue is exactly when a
 * process must not be killed.
 */
export function evaluateRestartIdle(items) {
  if (!Array.isArray(items)) return { idle: false, reason: 'queue-state-unavailable' };
  const active = items.filter((row) => isRestartBlockingQueueStatus(row?.status));
  if (active.length > 0) return { idle: false, reason: 'agent-active', count: active.length };
  return { idle: true, count: 0 };
}
