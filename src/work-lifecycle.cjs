'use strict';

// One lifecycle authority for the native board and external write-back. Input is
// the phase/verdict projection, never a second status-to-phase vocabulary.
const COLUMNS = Object.freeze(['Backlog', 'Ready for approval', 'Approved', 'In development',
  'Agent review', 'Ready for human review', 'Done']);
const CANCELLED = new Set(['cancelled', 'superseded', 'replaced', 'canceled-by-parent',
  'cancelled_with_parent', 'orphaned_after_parent_cancel', 'orphaned_discarded', 'moved', 'unqueued',
  'archived', 'canceled', 'rejected']);

function lifecycle(row) {
  if (!row) return null;
  const { phase, verdict } = row;
  if (['review', 'approval', 'confirmation'].includes(phase)) return 'awaiting_approval';
  if (phase !== 'terminal') return phase ? 'running' : null;
  if (row.status === 'done') return 'completed';
  if (row.status === 'completed_with_failures') return 'partial';
  if (row.status === 'error') return 'failed';
  if (['cancelled', 'superseded'].includes(verdict)) return 'cancelled';
  if (['shipped', 'integrated_not_published'].includes(verdict)) return 'completed';
  if (verdict === 'partial') return 'partial';
  if (verdict) return 'failed';
  if (['completed', 'integrated_not_published'].includes(row.status)) return 'completed';
  if (row.status === 'partial') return 'partial';
  return CANCELLED.has(row.status) ? 'cancelled' : 'failed';
}

function mapWorkLifecycle(row, { accepted = false, complexity = null } = {}) {
  if (!row) return { column: COLUMNS[0], lifecycle: null, event: null, badge: null, hidden: false };
  const stage = lifecycle(row);
  if (!stage) throw new Error('A work card requires a declared queue phase.');
  let column;
  let badge = null;
  switch (row.phase) {
    case 'review': case 'approval': column = COLUMNS[1]; break;
    case 'scheduled': column = COLUMNS[2]; break;
    case 'confirmation': case 'needs_input': case 'attention':
      column = COLUMNS[3]; badge = 'Needs you'; break;
    case 'starting': case 'running': case 'finalizing': column = COLUMNS[3]; break;
    case 'terminal':
      column = ['completed', 'partial'].includes(stage) ? COLUMNS[5] : COLUMNS[3];
      if (stage === 'failed') badge = 'Problem';
      if (accepted || (String(complexity).toLowerCase() === 'low' && row.verdict === 'shipped')) column = COLUMNS[6];
      break;
    default: throw new Error(`Queue phase '${row.phase}' has no Work mapping.`);
  }
  if (['orphaned', 'detachment_failed', 'failed_to_cancel', 'cleared_error', 'error'].includes(row.status)) badge = 'Problem';
  const hidden = CANCELLED.has(row.status) || ['cancelled', 'superseded'].includes(row.verdict);
  const event = row.phase === 'terminal' ? 'finished' : row.phase === 'scheduled' ? 'approved'
    : row.phase === 'starting' || row.phase === 'running' ? 'started' : 'queued';
  return { column, lifecycle: stage, event, badge, hidden, reviewEvent: row.review_verdict ? `Review verdict · ${row.review_verdict}` : null };
}

// #8479 agent review. A finished prompt whose toggle was on carries one review
// record; the card follows it. Labels are plain words: `green` and `findings`
// are internal values only.
const REVIEW_BADGES = Object.freeze({ running: 'Reviewing', findings: 'Review found problems', failed: 'Review failed' });
const REVIEW_NOTES = Object.freeze({ green: 'Review passed', not_reviewed: 'Not reviewed' });

/**
 * Fold the latest attempt's agent review into the card's own projection.
 * Queued or running reviews hold the card in Agent review; a settled review
 * returns it to Ready for human review (Done once accepted, and Done for a
 * green Low card). A not-reviewed record only adds its note.
 */
function mapAgentReview(base, review, { accepted = false, complexity = null } = {}) {
  if (!review || !base || base.lifecycle == null || !['completed', 'partial'].includes(base.lifecycle)) return { ...base, reviewNote: review ? REVIEW_NOTES[review.status] || null : null };
  if (accepted) return { ...base, column: COLUMNS[6], badge: null, reviewNote: REVIEW_NOTES[review.status] || null };
  if (['queued', 'running'].includes(review.status)) return { ...base, column: COLUMNS[4], badge: REVIEW_BADGES.running, reviewNote: null };
  if (review.status === 'green') {
    const low = String(complexity || '').toLowerCase() === 'low';
    return { ...base, column: low ? COLUMNS[6] : COLUMNS[5], badge: null, reviewNote: REVIEW_NOTES.green };
  }
  if (review.status === 'findings') return { ...base, column: COLUMNS[5], badge: REVIEW_BADGES.findings, reviewNote: null };
  if (review.status === 'failed') return { ...base, column: COLUMNS[5], badge: REVIEW_BADGES.failed, reviewNote: null };
  return { ...base, reviewNote: REVIEW_NOTES.not_reviewed };
}

module.exports = { COLUMNS, REVIEW_BADGES, lifecycle, mapWorkLifecycle, mapAgentReview };
