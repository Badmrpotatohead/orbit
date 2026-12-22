// A runner writes one "Status: … / Files changed: … / Commit: …" report at the end of a
// run. That single string is what every pipeline and completions card renders. When it
// is written before the commit is attributed, it claims no artifact — and it was never
// repaired afterwards, so cards kept showing "Files changed: (none). Commit: none." for
// runs that had demonstrably shipped.
//
// Observed on BLC 2026-07-26:
//   #1029  8fbb59e — 8 files, +490/-60   card read "Files changed: (none). Commit: none."
//   #1027  6f01908 — 3 files             card read "Status: ❌ Failed. … Commit: none."
// Both archive entries were correct the entire time, with the full file list and real
// prose. Only the one-shot runner report was stale.
//
// server.js has a repair that rewrites such a report once a commit exists, but its
// pattern could not match reality for two reasons:
//
//   1. Runners emit the status icon — "Status: ❌ Failed", "Status: ✅ Shipped" — and the
//      pattern went straight from `Status:\s*` to the word, so it failed at the emoji.
//   2. It listed only partial|failed. A runner that reports success before the commit is
//      known writes a SHIPPED report that is still wrong about the artifact.
//
// Widening is safe because the caller already requires a canonical SHIPPED verdict and a
// non-empty commit before rewriting: this can only replace a report that contradicts a
// commit which demonstrably exists.

// [^\p{L}\n]* skips an icon or punctuation between the label and the status word.
export const STALE_RUNNER_REPORT_RE =
  /(?:^|\n)\s*Status:\s*[^\p{L}\n]*(?:partial|failed|shipped|completed|done)\b[\s\S]*?Files changed:\s*(?:\(none\)|none)?[\s\S]*?Commit:\s*(?:none|\(none\))/iu;

/**
 * True when a runner report claims no commit. Says nothing about whether one exists —
 * the caller supplies that, and must only act when it does.
 */
export function isStaleRunnerReport(text) {
  const value = typeof text === 'string' ? text : '';
  if (!value) return false;
  // Fresh regex per call: the shared literal carries no /g, but constructing here keeps
  // lastIndex irrelevant even if a flag is added later.
  return new RegExp(STALE_RUNNER_REPORT_RE.source, STALE_RUNNER_REPORT_RE.flags).test(value);
}
