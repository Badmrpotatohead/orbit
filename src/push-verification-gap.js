// push-verification-gap.js — an agent push that skipped Orbit's pre-push hook.
//
// Prompt #7610, task 4. Measured 2026-09-17: after #7602/q12265 committed
// f907377bd and #7600/q12263 committed c4ca3c5a4, the agent merged origin/master
// and pushed twice with `--no-verify` (2de5becc5, 23bf37749) — so the push never
// met any required check.
//
// The detection is a missing record, not an accusation, and it is deliberately
// asymmetric: a committed hash sitting on the remote proves a push happened, and
// the run-scoped pre-push hook writes a record every time it runs. Both facts
// together mean "this push did not run the hook". A run that never pushed (the
// ordinary isolated-worktree flow, where Orbit integrates and publishes) produces
// no published commits and therefore no gap.
//
// Only facts the caller already established are consulted; this module runs no
// git command and no clock of its own.

export const PUSH_VERIFICATION_GAP_REASON = Object.freeze({
  PRE_PUSH_RECORD_MISSING: 'pre-push-record-missing',
});

export const PUSH_VERIFICATION_GAP_HEADLINE =
  'Published by a push that did not run the pre-push hook (--no-verify): the required checks never saw this commit.';

function normalizeHashSet(values) {
  const set = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const hash = String(value || '').trim().toLowerCase();
    if (/^[a-f0-9]{7,64}$/.test(hash)) set.add(hash);
  }
  return set;
}

function normalizePublished(commits) {
  const out = [];
  const seen = new Set();
  for (const entry of Array.isArray(commits) ? commits : []) {
    const hash = String(typeof entry === 'string' ? entry : entry?.hash || '').trim().toLowerCase();
    if (!/^[a-f0-9]{7,64}$/.test(hash) || seen.has(hash)) continue;
    seen.add(hash);
    out.push({ hash, source: (typeof entry === 'object' && entry?.source) || null });
  }
  return out;
}

/**
 * @param {object} options
 * @param {string|null} options.runToken  the run whose pushes are being judged;
 *   records from any other attempt are ignored rather than treated as evidence.
 * @param {Array} options.recordedPushes  output of getRecordedRunPushes().
 * @param {Array} options.publishedCommits one of the run's OWN commits that is
 *   now reachable from the configured remote branch (caller-established).
 */
export function classifyPushVerificationGap({
  runToken = null,
  recordedPushes = [],
  publishedCommits = [],
} = {}) {
  const published = normalizePublished(publishedCommits);
  if (!published.length) {
    return { detected: false, reason: 'no-published-commits', commits: [], recordedPushCount: 0 };
  }
  // Records are already scoped to one run's own record directory
  // (q<row>-<token>), so a record that does not name its run is this run's.
  // A record that DOES name a different run is discarded rather than counted.
  const records = (Array.isArray(recordedPushes) ? recordedPushes : [])
    .filter(record => (!runToken || !record?.runToken ? true : String(record.runToken) === String(runToken)));
  if (!records.length) {
    return {
      detected: true,
      reason: PUSH_VERIFICATION_GAP_REASON.PRE_PUSH_RECORD_MISSING,
      recordedPushCount: 0,
      commits: published,
      headline: PUSH_VERIFICATION_GAP_HEADLINE,
      detail: `${published.length} commit(s) reached the remote with no pre-push record for this run at all.`,
    };
  }
  const covered = new Set();
  for (const record of records) {
    for (const hash of normalizeHashSet(record?.pushedCommits)) covered.add(hash);
    // A ref update that names the commit directly covers it even when the
    // recorder could not enumerate the range (shallow clone, missing object).
    for (const ref of Array.isArray(record?.refs) ? record.refs : []) {
      for (const hash of normalizeHashSet([ref?.localSha])) covered.add(hash);
    }
  }
  const uncovered = published.filter(commit => !covered.has(commit.hash));
  if (!uncovered.length) {
    return {
      detected: false,
      reason: 'all-commits-covered',
      commits: [],
      recordedPushCount: records.length,
    };
  }
  return {
    detected: true,
    reason: PUSH_VERIFICATION_GAP_REASON.PRE_PUSH_RECORD_MISSING,
    recordedPushCount: records.length,
    commits: uncovered,
    headline: PUSH_VERIFICATION_GAP_HEADLINE,
    detail: `${uncovered.length} of ${published.length} published commit(s) are not named by any of this run's ${records.length} pre-push record(s).`,
  };
}

/** The row metadata patch for a detected gap, or null when there is none. */
export function pushVerificationGapPatch(gap, { now = Date.now() } = {}) {
  if (!gap?.detected) return null;
  return {
    reason: gap.reason,
    headline: gap.headline || PUSH_VERIFICATION_GAP_HEADLINE,
    detail: gap.detail || null,
    commits: gap.commits.map(commit => commit.hash),
    recordedPushCount: gap.recordedPushCount,
    detectedAt: new Date(now).toISOString(),
  };
}
