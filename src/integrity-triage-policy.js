import { COMPLETION_LOG_MISSING_ENTRY_CLASS } from './completion-log-accounting.js';

// integrity_triage used to ask a model to narrate each deterministic flag. The
// flags are already decided by code, so the explanation is now fixed wording per
// problem type, kept in this one table. Every class the scanner can raise has an
// entry; anything else gets the generic fallback line, so the text is never blank.
export const INTEGRITY_TRIAGE_WORDING = Object.freeze({
  ORPHANED: Object.freeze({
    text: 'The run was marked running but its session process is gone, so it most likely died mid-execution.',
    action: 'Check the run log, then re-queue the prompt or cancel the row.',
  }),
  STUCK_PENDING: Object.freeze({
    text: 'The prompt has been waiting far longer than expected and never started, so the queue is probably not picking it up.',
    action: 'Check the queue is not paused and a slot is free, then re-queue or cancel the row.',
  }),
  GHOST_SHIP: Object.freeze({
    text: 'The prompt is marked shipped, but the only commits attributed to it touch nothing but logs or plumbing, so no real work landed.',
    action: 'Open the attributed commit; if the work is missing, re-queue the prompt.',
  }),
  WORK_NOT_COMMITTED: Object.freeze({
    text: 'The files the prompt declared are changed on disk but not committed, so the work exists only in the working tree.',
    action: 'Review the uncommitted files and commit them, or discard them if they are not wanted.',
  }),
  MISATTRIBUTED: Object.freeze({
    text: 'The commit recorded for this prompt looks like it belongs to something else, so the shipped record may point at the wrong work.',
    action: 'Compare the attributed commit with the prompt and correct the attribution.',
  }),
  STALE_PARTIAL: Object.freeze({
    text: 'The row still shows partial or failed, but a real commit for this prompt now exists in git.',
    action: 'Re-run the completion reconcile so the row is promoted to shipped.',
  }),
  completion_log_missing_entry: Object.freeze({
    text: 'The prompt reached a terminal state without an entry in the configured completion log.',
    action: 'Add the completion log entry for this prompt, or confirm the project no longer keeps a log.',
  }),
});

export const INTEGRITY_TRIAGE_FALLBACK_WORDING = Object.freeze({
  text: 'Orbit raised an integrity flag for this prompt; the detail above says what the check found.',
  action: 'Read the flag detail and evidence, then fix or dismiss the row.',
});

/**
 * Plain-code replacement for the old model call. Pure and synchronous: returns
 * the fixed explanation/action for the flag's class (or the generic fallback).
 */
export function plainIntegrityTriage(flag) {
  const entry = INTEGRITY_TRIAGE_WORDING[String(flag?.class || '')] || INTEGRITY_TRIAGE_FALLBACK_WORDING;
  return { triageText: entry.text, triageAction: entry.action, model: null, fallbackNote: null };
}

// A flag that keeps failing triage forever re-bills the same doomed row every
// cooldown window. Attempts escalate through this schedule (index = attempt
// number - 1); once triage_attempts reaches the schedule length the flag is
// excluded from the selection query outright.
export const INTEGRITY_TRIAGE_BACKOFF_SCHEDULE_MS = Object.freeze([
  6 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
  72 * 60 * 60 * 1000,
]);
export const INTEGRITY_TRIAGE_MAX_ATTEMPTS = INTEGRITY_TRIAGE_BACKOFF_SCHEDULE_MS.length;

// Classes belong here only when their deterministic detail already tells the
// operator what happened. Exemption skips paid explanation generation; it does
// not suppress, resolve, downgrade, or otherwise mutate the underlying flag.
export const INTEGRITY_TRIAGE_EXEMPT_CLASSES = Object.freeze([
  COMPLETION_LOG_MISSING_ENTRY_CLASS,
]);

const INTEGRITY_TRIAGE_EXEMPT_CLASS_SET = new Set(INTEGRITY_TRIAGE_EXEMPT_CLASSES);

export function integrityFlagsEligibleForLlmTriage(flags) {
  return (Array.isArray(flags) ? flags : [])
    .filter(flag => !INTEGRITY_TRIAGE_EXEMPT_CLASS_SET.has(String(flag?.class || '')));
}
