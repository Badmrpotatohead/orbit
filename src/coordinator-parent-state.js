export const COORDINATOR_REQUIRED_FAILURE_STATUSES = new Set(['failed', 'timeout', 'blocked', 'orphaned', 'failed_to_cancel', 'detachment_failed']);
export const COORDINATOR_SUCCESS_STATUSES = new Set(['completed', 'skipped']);
export const COORDINATOR_PARENT_CANCEL_STATUSES = new Set(['cancelled', 'canceled-by-parent', 'orphaned_discarded']);
export const COORDINATOR_TERMINAL_SUBTASK_STATUSES = new Set([...COORDINATOR_SUCCESS_STATUSES, ...COORDINATOR_REQUIRED_FAILURE_STATUSES, ...COORDINATOR_PARENT_CANCEL_STATUSES]);

function subtaskIsOptional(subtask) {
  return subtask?.optional === true || subtask?.required === false || subtask?.required === 0;
}

function coordinatorPhaseFailureLabel(subtask) {
  const phase = Number.isFinite(Number(subtask?.phase)) ? Number(subtask.phase) : '?';
  const title = String(subtask?.title || `Subtask #${subtask?.id || '?'}`).trim();
  return `Phase ${phase} — ${title} failed.`;
}

export function deriveCoordinatorParentState(subtasks = []) {
  const list = Array.isArray(subtasks) ? subtasks : [];
  if (list.length === 0) {
    return { status: 'failed', label: 'Failed', reason: 'Coordinator has no subtasks.' };
  }

  const required = list.filter(st => !subtaskIsOptional(st));
  if (required.length > 0 && required.every(st => COORDINATOR_PARENT_CANCEL_STATUSES.has(st.status))) {
    return { status: 'cancelled', label: 'Cancelled', reason: 'Coordinator was cancelled and all required subtasks were retired.' };
  }

  const blockingFailure = required.find(st => COORDINATOR_REQUIRED_FAILURE_STATUSES.has(st.status));
  if (blockingFailure) {
    const reason = coordinatorPhaseFailureLabel(blockingFailure);
    return {
      status: 'blocked_by_failed_subtask',
      label: 'Blocked by failed subtask',
      reason,
      failedSubtaskId: blockingFailure.id ?? null,
      failedPhase: blockingFailure.phase ?? null,
      failedTitle: blockingFailure.title || null,
    };
  }

  const requiredAllSucceeded = required.every(st => COORDINATOR_SUCCESS_STATUSES.has(st.status));
  if (requiredAllSucceeded) {
    return { status: 'pending_gate2', label: 'Completed', reason: 'All required subtasks completed.' };
  }

  if (required.some(st => st.status === 'running')) {
    return { status: 'running', label: 'Running', reason: 'Required subtask is running.' };
  }

  return { status: 'running', label: 'Waiting on subtask', reason: 'Waiting for required subtasks to complete.' };
}
