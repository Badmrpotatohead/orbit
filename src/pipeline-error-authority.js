// The queue/finalization coordinator owns terminal truth. This projection only
// describes whether that already-authoritative result needs a user action; it
// never changes a verdict, status, or final-state field.
import { projectLaunchFailureEvidence } from './launch-failure-pipeline-evidence.js';
import { completionVerdictForRow } from './completion-verdict-authority.js';
import { resolvePromptOutcomeRow } from './prompt-outcome-row.js';
import { isClearedRow } from './pipeline-dismissal.js';
import { notMergedDisplay } from './not-merged-display.js';

const RESOLVED_VERDICTS = new Set(['shipped', 'integrated_not_published', 'cancelled', 'superseded']);
const REVIEW_VERDICTS = new Set(['partial', 'evidence_incomplete', 'evidence_conflict']);

export function projectPipelineOutcome(item, rows = []) {
  const outcome = resolvePromptOutcomeRow({ row: item, rows });
  if (outcome.successorQueueRowId != null || outcome.row !== item) {
    const carrier = outcome.row || item;
    const completion = completionVerdictForRow(carrier);
    return {
      kind: 'resolved',
      finalState: String(completion.verdict || 'superseded').toUpperCase(),
      actionAvailable: false,
      replacedByQueueId: outcome.successorQueueRowId || carrier?.queueRowId || carrier?.id || null,
      replacedByPromptNumber: carrier?.replacedByPromptNumber ?? carrier?.promptNumber ?? outcome.successorQueueRowId ?? null,
    };
  }
  const completion = completionVerdictForRow(item);
  const finalState = String(completion.verdict || '').toUpperCase();
  if (isClearedRow(item)) return { kind: 'resolved', finalState, actionAvailable: false };
  // Terminal truth outranks stale launch-retry evidence. A completed retry may
  // leave an older paused-launch marker behind, but it must never re-enter the
  // Errors projection on account of that historical state.
  if (RESOLVED_VERDICTS.has(completion.verdict)) {
    return { kind: 'resolved', finalState, actionAvailable: false };
  }
  if (REVIEW_VERDICTS.has(completion.verdict)) {
    return { kind: 'review', finalState, actionAvailable: true };
  }
  if (completion.verdict === 'failed') {
    // #8640: display only. Finished work waiting on an unmerged branch is not an error.
    const notMerged = notMergedDisplay(item);
    if (notMerged) {
      item.notMerged = notMerged;
      return { kind: 'not_merged', finalState, actionAvailable: false, notMerged };
    }
    return {
      kind: item?.retryable === false ? 'resolved' : 'actionable_failure',
      finalState,
      actionAvailable: item?.retryable !== false,
    };
  }
  const launchFailureEvidence = projectLaunchFailureEvidence(item);
  if (launchFailureEvidence?.recoverablePause) {
    return {
      kind: 'actionable_failure',
      finalState: finalState || 'LAUNCH_FAILED',
      actionAvailable: true,
      launchFailureEvidence,
    };
  }
  // Unknown or legacy-only values intentionally remain neutral. A missing
  // final-state is evidence incomplete, not permission to manufacture red.
  return { kind: 'neutral', finalState, actionAvailable: false };
}

export function applyPipelineOutcome(item, rows = []) {
  if (!item || typeof item !== 'object') return item;
  item.pipelineOutcome = projectPipelineOutcome(item, rows);
  return item;
}
