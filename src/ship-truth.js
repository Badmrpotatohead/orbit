// ============================================================
// Orbit — Ship-Truth helpers (git-as-source, Phase 2a / #3387)
// ============================================================
// Pure, side-effect-free helpers that source the completed-vs-partial DECISION
// from the git projection instead of an in-the-moment commit check. The
// moment-check (`_terminalSuccess ? (_madeCommit ? 'completed' : 'partial')`)
// misses commits that land a beat late or arrive via a parked agent's inert
// result file, defaulting to 'partial' while git already holds the #N-tagged
// commit. These helpers ask the one signal that cannot lie: does a qualifying
// #N-tagged commit exist?
//
// Uses the singleton projection worker, so attribution stays identical to the
// projection the Completions view reads without blocking the main event loop:
// #N-tag-only, chore/completion-log-only commits filtered, no run-window guess.
// ============================================================

import { buildProjectionOffThread } from './completion-projection-worker-client.js';

/**
 * Does a fresh projection over `commits` show `promptNumber` as SHIPPED — a
 * 'completed' entry carrying a real commit hash? Returns the commit hash, or
 * null when the prompt has no qualifying #N-tagged commit.
 *
 * `commits` must be a freshly-fetched git commit list (newest-first) — pass the
 * output of `fetchGitCommits(projectPath)`; do NOT pass a cached projection,
 * which can lag the just-made commit. Persisted run rows only resolve UUIDs.
 *
 * @param {Array<{hash:string, committedAt?:string, message:string}>} commits
 * @param {string|null} slug
 * @param {string|number|null} promptNumber
 * @param {(hash:string,entry?:object)=>boolean} [opts.isCommitReachable]
 * @returns {Promise<string|null>} the shipping commit hash, or null
 */
export async function projectionShippedCommit(commits, slug, promptNumber, { isCommitReachable = () => true, runAttributionRows = [] } = {}) {
  if (promptNumber == null || !Array.isArray(commits) || commits.length === 0) return null;
  const want = String(promptNumber).trim().toLowerCase();
  let entries = [];
  try {
    entries = await buildProjectionOffThread({ commits, runAttributionRows, slug: slug || null });
  } catch {
    return null;
  }
  const hit = (entries || []).find((e) =>
    e && e.number != null
    && String(e.number).trim().toLowerCase() === want
    && e.status === 'completed'
    && e.commit);
  if (!hit) return null;
  try {
    if (isCommitReachable(hit.commit, hit) !== true) return null;
  } catch {
    return null;
  }
  return hit.commit;
}

/**
 * Promote-only ship-truth decision. A clean run that the scrape stamped
 * 'partial' but git shows shipped becomes 'completed'. EVERYTHING else is
 * returned unchanged — a crash ('failed'), a lock violation, or a genuinely
 * commit-less run (shippedCommit == null) is never promoted, and a 'completed'
 * value is never demoted. This is the only value the card stops trusting from
 * the scrape; the terminalizing WRITE itself is unchanged.
 *
 * @param {string} status              the scrape-computed terminal status
 * @param {object} opts
 * @param {boolean} opts.cleanExit     run reached terminal success (exit 0 / idle-success)
 * @param {string|null} opts.shippedCommit  projectionShippedCommit() result
 * @returns {string} the status to actually stamp
 */
export function promoteStatusFromShipTruth(status, { cleanExit = false, shippedCommit = null } = {}) {
  if (status === 'partial' && cleanExit && shippedCommit) return 'completed';
  return status;
}
