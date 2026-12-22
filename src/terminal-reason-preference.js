// A run's terminal reason is written more than once, and the writers do not arrive in
// order of usefulness. BLC #1012 issued two failure writes one second apart:
//
//   15:07:24  reason=Session killed: exceeded 30-minute maximum runtime (ran 30 min)
//   15:07:25  reason=Process terminated by signal 9
//
// The accurate reason was captured and then destroyed. What reached the operator was a
// SIGKILL that Orbit itself had sent, with no indication of why. #1008 produced the same
// shape: `Process terminated by signal 15` masked
// `[agent-pty] idle 3min after completion marker — killing PTY`.
//
// The signal IS the mechanism, but the mechanism is never the explanation — something
// decided to send it, and that decision is what the operator needs. These descriptions are
// therefore treated as a floor: they may fill an empty reason, never replace a real one.

const GENERIC_REASON_PATTERNS = [
  /^process\s+(?:was\s+)?terminated\s+by\s+signal\s+\d+\.?$/i,
  /^(?:process\s+)?killed\s+by\s+signal\s+\w+\.?$/i,
  /^sig(?:kill|term|int|hup|abrt|quit)\.?$/i,
  /^process\s+exited\s+with\s+(?:code|status)\s+-?\d+\.?$/i,
  /^(?:command\s+)?(?:failed|exited)\s+with\s+(?:exit\s+)?(?:code|status)\s+-?\d+\.?$/i,
  /^exit\s+(?:code|status)\s+-?\d+\.?$/i,
  /^non-?zero\s+exit(?:\s+code)?\.?$/i,
  /^process\s+(?:ended|exited|terminated)\.?$/i,
  /^unknown\s+error\.?$/i,
];

/**
 * True when `text` describes only HOW a process ended, not why.
 *
 * Deliberately anchored and narrow. A reason that merely *contains* a signal name —
 * "idle 3min after completion marker — killing PTY (SIGTERM)" — carries the diagnosis and
 * must not be classified as generic. Only a reason that is nothing but the mechanism
 * qualifies.
 */
export function isGenericTerminalReason(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return false;
  return GENERIC_REASON_PATTERNS.some(pattern => pattern.test(trimmed));
}

/**
 * Choose between the reason already on the row and the one a later writer is offering.
 *
 * Returns the incoming reason in every case except the one that cost two diagnoses: a
 * generic description arriving on top of a specific one. Order of writes is not order of
 * authority, and there is no way to recover the specific reason once it has been
 * overwritten.
 */
export function preferSpecificTerminalReason(existing, incoming) {
  const existingText = String(existing ?? '').trim();
  if (!existingText) return incoming;
  if (isGenericTerminalReason(existingText)) return incoming;
  return isGenericTerminalReason(incoming) ? existing : incoming;
}

// ── #5962 — the same rule, one level up, for the verdict-resolver's JSON reason ──
// The text contract above protects the `error`/stderr column. The verdict resolver
// (applyCanonicalVerdict) writes a *structured* `{ state, headline, evidence }` reason
// into terminal_reason, and nothing protected it: a later `failed` writer that carried
// no reason fell through to `_defaultTerminalReason('failed', …)` = { state:'FAILED',
// headline:'Failed' } and erased a specific, actionable reason already on the row
// (#5955: COMPLETED_NEEDS_SAFE_COMMIT with worktreePreserved was replaced by a bare
// "Failed" and the commit was nearly lost; #1124: a finalization-deadline kill's
// CONCURRENT_CHANGE_UNATTRIBUTED was the same shape). This extends the identical
// floor-not-veto rule to the object so the resolver honours it instead of forking one.

// Coarse verdict labels a default reason carries when the writer supplied nothing
// specific. These are the object-level analogue of the signal/exit-code phrases above:
// they say only WHICH bucket the row fell into, never WHY.
const GENERIC_HEADLINES = new Set(['failed', 'partial', 'shipped', 'cancelled', 'error', 'completed']);

// Evidence keys that, on their own, are bookkeeping the default writer also emits.
// A reason whose evidence carries nothing beyond these is not diagnostic.
const NON_DIAGNOSTIC_EVIDENCE_KEYS = new Set(['source', 'detail']);

/**
 * True when a structured terminal reason describes only WHICH terminal bucket a run
 * landed in, not why. The mirror of isGenericTerminalReason for `{state, headline}`
 * objects.
 *
 * A reason is specific — and therefore must never be classified generic — the moment it
 * carries an operator affordance (affordance/nextStep/body/detail), a diagnostic state
 * that is not a coarse bucket, an Orbit-deadline stamp (see withOrbitDeadlineContext),
 * or evidence beyond the default writer's {source, detail}. Only a bare coarse bucket
 * with a one-word headline qualifies as generic.
 */
export function isGenericTerminalReasonObject(reason) {
  if (reason == null) return false;
  if (typeof reason === 'string') {
    let parsed = null;
    try { parsed = JSON.parse(reason); } catch { parsed = null; }
    if (parsed && typeof parsed === 'object') return isGenericTerminalReasonObject(parsed);
    return isGenericTerminalReason(reason);
  }
  if (typeof reason !== 'object') return false;

  // Any explicit operator-facing affordance makes the reason diagnostic.
  if (reason.affordance || reason.nextStep || reason.body) return false;
  const headline = String(reason.headline ?? '').trim();
  if (!headline) return false; // absent, not generic — absent loses to anything.

  const evidence = reason.evidence && typeof reason.evidence === 'object' ? reason.evidence : {};
  // A deadline stamp is the whole point of #5962: a deadline-killed run's reason must
  // survive, so it is never generic regardless of headline.
  if (evidence.orbitDeadline) return false;
  const hasDiagnosticEvidence = Object.keys(evidence)
    .some(key => !NON_DIAGNOSTIC_EVIDENCE_KEYS.has(key) && evidence[key] != null && evidence[key] !== '' && !(Array.isArray(evidence[key]) && evidence[key].length === 0));
  if (hasDiagnosticEvidence) return false;

  // A `detail` at the top level (not under evidence) is diagnostic copy.
  if (String(reason.detail ?? '').trim()) return false;

  // Left with a bare coarse bucket: generic when the headline is one of the coarse
  // verdict words, or is itself a mechanism-only string (signal/exit code).
  return GENERIC_HEADLINES.has(headline.toLowerCase()) || isGenericTerminalReason(headline);
}

/**
 * Object-level counterpart to preferSpecificTerminalReason: keep the reason already on
 * the row when a later writer offers a generic one on top of a specific one. Same
 * floor-not-veto contract — a generic reason still fills an empty slot, and two reasons
 * of equal specificity keep last-writer-wins.
 */
export function preferSpecificTerminalReasonObject(existing, incoming) {
  if (existing == null) return incoming;
  if (isGenericTerminalReasonObject(existing)) return incoming;
  return isGenericTerminalReasonObject(incoming) ? existing : incoming;
}
