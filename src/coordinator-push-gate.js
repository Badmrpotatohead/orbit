import { isCoordinatorChildRow } from './coordinator-child-identity.js';

export const COORDINATOR_SUBTASK_PUSH_REFUSAL =
  'Coordinator subtasks do not push to the canonical branch; the coordinator merge is the integration path.';

export function coordinatorSubtaskPushFailure(row, { commit = null, noVerify = false } = {}) {
  if (!isCoordinatorChildRow(row)) return null;
  return {
    ok: false,
    skipped: false,
    code: 'COORDINATOR_SUBTASK_PUSH_REFUSED',
    kind: 'coordinator-subtask-push-refused',
    queueRowId: Number(row.id) || null,
    commit: commit || null,
    statusMessage: COORDINATOR_SUBTASK_PUSH_REFUSAL,
    noVerifyIgnored: noVerify === true,
  };
}
