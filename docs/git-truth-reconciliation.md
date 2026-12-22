# Git-truth reconciliation

Orbit's shipped definition for this service is explicit: **a row-attributed
commit is present on the project's canonical branch**. Reachability proves
integration, not task quality. This is a deliberate product policy; the service
does not claim that Git ancestry proves the implementation is correct.

The independent reconciler examines recent Failed, Partial, Evidence Incomplete,
and Remote Status Unknown rows. Its default window is 48 hours and can be changed
with `settings.gitTruthReconciler.windowHours`. Cancelled rows, no-commit audits,
and current deliberate manual Failed/Partial verdicts are excluded.

For each project, one repository root, canonical ref, and canonical tip are
captured per sweep. Candidate precedence is:

1. verified commit field;
2. completion-log commit linked to the queue row;
3. reported commit field;
4. deterministic-note commit.

Short hashes must resolve to exactly one commit in that repository. Every
candidate must also match the row's prompt number, its durable ownership record,
or a completion-log queue-row identity. When candidates disagree, a weaker
reachable candidate cannot overrule stronger evidence.

Corrections pass through the canonical verdict writer with a fresh verification
object and an atomic eligibility check. The writer persists one immutable
`git_truth_correction_events` row per heal. Rechecks are keyed by both canonical
tip and candidate set, so later integration is noticed; missing repository or ref
configuration remains retryable diagnostic state.
