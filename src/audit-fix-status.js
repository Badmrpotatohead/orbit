import { resolveDisplayedOutcome } from './displayed-outcome.js';

const DIAGNOSIS_OUTCOMES = new Set(['commit', 'file_write', 'deploy', 'db_change']);
const ACTIVE_PROMPT_STATUSES = new Set([
  'pending', 'pending_approval', 'pending_review', 'queued', 'launching',
  'running', 'retrying', 'waiting', 'paused',
]);

function normalized(value) {
  return String(value || '').trim().toLowerCase();
}

/**
 * Classifies a diagnosis audit using its source prompt metadata, then uses the
 * shared displayed-outcome resolver for the prompt's delivery truth.
 */
export function resolveAuditFixStatus(sourcePrompt = null) {
  const expectedOutcome = normalized(sourcePrompt?.expected_outcome ?? sourcePrompt?.expectedOutcome);
  if (!DIAGNOSIS_OUTCOMES.has(expectedOutcome)) {
    return { kind: 'standalone', label: 'Audit', status: 'audit', sourceQueueId: null };
  }

  const sourceQueueId = Number(sourcePrompt?.id) || null;
  const promptStatus = normalized(sourcePrompt?.status);
  if (ACTIVE_PROMPT_STATUSES.has(promptStatus)) {
    return { kind: 'diagnosis', label: 'Phase 1 · diagnosis · fix in progress', status: 'in-progress', sourceQueueId };
  }

  const displayed = resolveDisplayedOutcome({ row: sourcePrompt });
  const verifiedCommit = String(
    displayed.verifiedOwnedTaskCommit || sourcePrompt?.commit_verified_hash || sourcePrompt?.commitVerifiedHash || '',
  ).trim();
  const hasVerifiedCommit = displayed.authoritativeShipped
    || (!!verifiedCommit && (sourcePrompt?.has_verified_owned_task_commit === true || Number(sourcePrompt?.has_verified_owned_task_commit) === 1));

  if (hasVerifiedCommit && (promptStatus === 'partial' || displayed.displayStatus === 'partial')) {
    return { kind: 'diagnosis', label: 'Phase 1 · fix committed · awaiting live acceptance', status: 'awaiting-acceptance', sourceQueueId, shortHash: verifiedCommit.slice(0, 8) || null };
  }
  if (displayed.authoritativeShipped) {
    return { kind: 'diagnosis', label: `Phase 1 · fix shipped · ${verifiedCommit.slice(0, 8)}`, status: 'shipped', sourceQueueId, shortHash: verifiedCommit.slice(0, 8) };
  }
  return { kind: 'diagnosis', label: 'Phase 1 · fix NOT committed', status: 'not-committed', sourceQueueId };
}
