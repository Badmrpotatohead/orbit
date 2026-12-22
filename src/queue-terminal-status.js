const QUEUE_TERMINAL_STATUSES = new Set(['completed', 'partial', 'failed', 'evidence_incomplete', 'evidence_conflict', 'failed_setup', 'launch_failed', 'guard_dead', 'cancelled', 'superseded', 'replaced', 'cleared_error', 'needs_input', 'stuck', 'timeout', 'failed_to_cancel', 'detachment_failed', 'orphaned', 'canceled-by-parent', 'moved']);
export function isQueueTerminalStatus(status) {
  return QUEUE_TERMINAL_STATUSES.has(String(status || '').trim().toLowerCase());
}
export { QUEUE_TERMINAL_STATUSES };
