// Surfacing for runs that finish without emitting a completion_report.
//
// Orbit's PTY completion is deliberately two-signal: a latched terminal report
// plus its verified prompt-owned commit. _fireCompletionSignal refuses to close
// a row on any other observation, because finalizing without a report once made
// prompts vanish outright — no completion entry, no error (orbit #2965a,
// wow-player #35). That invariant is load-bearing and this module does not
// touch it.
//
// The gap is not that Orbit declines to finalize. It is that when an agent
// finishes its work and never emits a report, NOTHING tells the user. The
// turn-idle detector already observes exactly this state and only logs
// "waiting for terminal completion_report" — so the row sits at "running"
// indefinitely, and the completion log has no entry, which later surfaces as
// "No completion entry found for #N" when the user tries to close it by hand.
//
// So: notify, do not finalize. The user closes it out with
// orbit_register_completion once they have looked at what actually landed.

export const STALL_NOTICE_REASON = 'pty-idle-without-completion-report';

/**
 * Decide whether an idle PTY run warrants a stalled-run notice.
 *
 * @param {object}  state
 * @param {boolean} state.completionSignalFired        run already closed normally
 * @param {boolean} state.sessionHasCompletionMarker   a report is in flight; the marker path owns it
 * @param {boolean} state.alreadyNotified              one notice per run
 * @param {boolean} state.pendingQuestion              blocked on a question — already surfaced as needs-input
 * @returns {boolean}
 */
export function shouldNotifyStalledRun({
  completionSignalFired = false,
  sessionHasCompletionMarker = false,
  alreadyNotified = false,
  pendingQuestion = false,
} = {}) {
  if (completionSignalFired) return false;
  if (sessionHasCompletionMarker) return false;
  if (alreadyNotified) return false;
  if (pendingQuestion) return false;
  return true;
}

export const UNVERIFIED_COMMIT_REASON = 'pty-report-latched-commit-never-verified';

// Default grace before calling an unverified commit stuck rather than pending.
// A report is normally emitted AFTER its commit, so a report-before-commit gap
// is short. Past this window the commit almost certainly exists but is not
// recognizably prompt-owned — typically a subject with no #N tag, which is what
// `git commit --no-verify` produces when it skips the prompt-number commit-msg
// hook. Generous on purpose: a false notice is noise, and the run is not lost.
export const UNVERIFIED_COMMIT_GRACE_MS = 5 * 60_000;

/**
 * Decide whether a latched report whose commit never verifies warrants a notice.
 *
 * The verification loop re-arms on backoff forever and only logs, so without
 * this the row sits at "running" with no indication anything is wrong.
 *
 * @param {object}  state
 * @param {boolean} state.completionSignalFired  run already closed normally
 * @param {boolean} state.reportLatched          a completion report has latched
 * @param {?string} state.verificationReason     last failure reason; null once verified
 * @param {number}  state.unverifiedForMs        elapsed since the first failure
 * @param {boolean} state.alreadyNotified        one notice per run
 * @param {number}  [state.graceMs]
 * @returns {boolean}
 */
export function shouldNotifyUnverifiedCommit({
  completionSignalFired = false,
  reportLatched = false,
  verificationReason = null,
  unverifiedForMs = 0,
  alreadyNotified = false,
  graceMs = UNVERIFIED_COMMIT_GRACE_MS,
} = {}) {
  if (completionSignalFired) return false;
  if (!reportLatched) return false;
  if (!verificationReason) return false;
  if (alreadyNotified) return false;
  return Number(unverifiedForMs) >= Number(graceMs);
}

export function buildUnverifiedCommitMessage({
  promptLabel = null,
  commitHash = null,
  reason = null,
} = {}) {
  const label = promptLabel ? `#${promptLabel}` : 'This prompt';
  const commit = commitHash ? ` (${String(commitHash).slice(0, 8)})` : '';
  const why = reason ? ` [${reason}]` : '';
  return `${label} reported completion, but Orbit cannot confirm the commit${commit} belongs to it${why}. `
    + `The most common cause is a commit subject with no "#${promptLabel || 'N'}" tag — `
    + '`git commit --no-verify` skips the hook that adds it. '
    + 'If that commit is not pushed, amend the subject to include the tag and Orbit will pick it up. '
    + 'If it is already pushed, close the row with orbit_register_completion using a commitless status.';
}

/**
 * Operator-facing message. Names the concrete next step, because the failure
 * the user hits otherwise is "No completion entry found for #N" with no
 * indication of what to do about it.
 */
export function buildStalledRunMessage({ promptLabel = null, idleSeconds = 0 } = {}) {
  const label = promptLabel ? `#${promptLabel}` : 'This prompt';
  const mins = Math.max(1, Math.round(Number(idleSeconds) / 60));
  return `${label} has been idle at a prompt for ${mins} min with no completion report. `
    + 'The work may have landed — Orbit will not close it automatically, because closing without a report '
    + 'can lose the entry entirely. Review what changed, then close it out with orbit_register_completion '
    + '(or Cancel the row if nothing landed).';
}
