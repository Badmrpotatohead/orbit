// Marking a row shipped by hand records the VERDICT but never attributed the COMMIT, and
// manual verdicts are deliberately terminal — shouldRecheckTerminalRow returns false for
// verdict_source 'manual' ahead of every other rule. So a hand-marked row could never
// self-attribute afterwards: it showed notes and no commit permanently.
//
// Observed on BLC 2026-07-26: #1034, #1035, #1037 and #1038 were marked shipped after
// their work was committed. All four commits existed, were reachable from HEAD, and
// named their own prompt number in the subject:
//
//   951b3a3 [BLC] Prompt #1034 — Improve systemic contrast
//   7075272 [BLC] Prompt #1035 — Show actual available booking dates
//
// Nothing had to be inferred; the link simply was never written. This finds that commit
// so a manual verdict can carry its evidence.
//
// Attribution is refused unless it is unambiguous. A wrong commit on a shipped row is
// worse than no commit: it makes a false claim look verified.

// Bookkeeping commits mention a prompt number without being its implementation.
// e.g. "chore: completion log for prompt #1025 [orbit-auto]"
const BOOKKEEPING_SUBJECT = /^(?:chore|docs)(?:\(|:)/i;

/**
 * Parse `git log --format=%H %s` output into {hash, subject} records.
 */
export function parseCommitLines(stdout) {
  return String(stdout ?? '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      const space = line.indexOf(' ');
      if (space < 0) return null;
      const hash = line.slice(0, space).trim();
      if (!/^[0-9a-f]{7,40}$/i.test(hash)) return null;
      return { hash, subject: line.slice(space + 1).trim() };
    })
    .filter(Boolean);
}

/**
 * True when a subject names exactly this prompt — "Prompt #1034" must not match a query
 * for 103 or 10340. The boundary is what keeps sibling numbers apart.
 */
export function subjectNamesPrompt(subject, promptNumber) {
  const n = String(promptNumber ?? '').trim();
  if (!n || !/^\d+[a-z]?$/i.test(n)) return false;
  return new RegExp(`\\bprompt\\s*#${n}(?![0-9a-z])`, 'i').test(String(subject ?? ''));
}

/**
 * Choose the commit to attribute to a manually-shipped row, or null.
 *
 * @param {Array<{hash:string,subject:string}>} commits  newest first
 * @param {string|number} promptNumber
 * @returns {{hash:string, subject:string}|null}
 */
export function selectCommitForPrompt(commits, promptNumber) {
  const list = Array.isArray(commits) ? commits : [];
  const named = list.filter(c => subjectNamesPrompt(c?.subject, promptNumber));
  if (!named.length) return null;

  // Bookkeeping mentions the number without being the work.
  const implementation = named.filter(c => !BOOKKEEPING_SUBJECT.test(c.subject));
  if (!implementation.length) return null;

  // More than one implementation commit for one prompt is genuinely ambiguous — a
  // re-run, a revert, a split. Refuse rather than pick; a wrong commit on a shipped
  // row makes a false claim look verified.
  const distinct = [...new Map(implementation.map(c => [c.hash.toLowerCase(), c])).values()];
  if (distinct.length > 1) return null;

  return distinct[0];
}
