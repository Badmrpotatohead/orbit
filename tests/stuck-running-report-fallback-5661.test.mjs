// Regression guard for the "finished but still running" card (2026-07-21, q9903/#5661).
//
// The chain, as observed live:
//   1. Agent exits at 17:46:48. Orbit captures its report at 17:47:00 — the row
//      gets report_seen_at, a real report_summary, and reported_commit_hash.
//   2. The stall sweep finds the report and logs
//      "[sweep] q9903: found completion report in result file — finalizing as Partial".
//   3. The recovery gate sees hasAgentReportVerdict(row) === true and returns
//      { kind: 'valid-report', ingestion: { ingested: true, source: 'cached-agent-report' } }
//      — deliberately WITHOUT a decision, because it was already ingested once.
//   4. _finalizeRecoveredReportThroughCoordinator read only decision.report,
//      found nothing, and returned a BARE `false`.
//   5. That surfaced as "[finalize-blocked] reason=terminal-write-rejected" with no
//      reason, and every later finalizer (interval, queue-poll, ghost-detect) hit
//      the same deterministic bail. The row never left 'running'; the card counted
//      up for 27 minutes.
//
// The fix: reconstruct the report from the row when the decision has none, and
// never fail with a reasonless `false`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { agentReportFromRow, hasAgentReportVerdict } from '../src/completion-report-ingestion.js';

// The real q9903 row, verbatim from queue.db.
const q9903 = {
  id: 9903,
  prompt_number: 5661,
  status: 'running',
  report_seen_at: '2026-07-21T17:47:00.543Z',
  report_summary: 'Committed distinct In Queue, Running, and History divider hues. '
    + 'Orbit blocked the remaining Launchpad and Patterns hunk as potentially owned by another active run.',
  reported_commit_hash: 'd8321403',
  report_status: null,
  commit_verified_hash: null,
};

test('the row that hung for 27 minutes yields a usable report', () => {
  assert.equal(hasAgentReportVerdict(q9903), true, 'precondition: this is the row shape that sends the gate down the cached branch');
  const report = agentReportFromRow(q9903);
  assert.ok(report, 'must NOT be null — returning null here is what stranded the row at running');
  assert.match(report.summary, /divider hues/);
  assert.equal(report.commit, 'd8321403');
});

test('a verified commit outranks a merely reported one', () => {
  const report = agentReportFromRow({ ...q9903, commit_verified_hash: 'abc1234', reported_commit_hash: 'd8321403' });
  assert.equal(report.commit, 'abc1234');
});

test('a non-hash commit is dropped rather than propagated', () => {
  const report = agentReportFromRow({ ...q9903, reported_commit_hash: 'none', commit_verified_hash: null });
  assert.ok(report, 'the summary alone still makes a usable report');
  assert.equal(report.commit, null, '"none" must not be treated as a commit hash');
});

test('report_status is carried through when present', () => {
  const report = agentReportFromRow({ ...q9903, report_status: 'Partial' });
  assert.equal(report.status, 'Partial');
});

test('a row with no captured report yields null, not a fabricated one', () => {
  // The fallback must never invent a verdict for a row Orbit never heard from —
  // that would turn a genuinely hung agent into a false terminal state.
  for (const row of [
    null,
    {},
    { id: 1, report_seen_at: null, report_summary: 'x' },            // never seen
    { id: 1, report_seen_at: '2026-07-21T00:00:00Z' },               // seen, but empty
    { id: 1, report_seen_at: '2026-07-21T00:00:00Z', report_summary: '', reported_commit_hash: '' },
  ]) {
    assert.equal(agentReportFromRow(row), null, `must not fabricate a report for ${JSON.stringify(row)}`);
  }
});

test('the coordinator finalizer never returns a bare false', () => {
  // Source-level assertion: server.js cannot be imported (it boots a server).
  // A bare `false` carries no reason, so the failure logs as
  // "terminal-write-rejected" with nothing to diagnose — the exact reason this
  // bug read as a mystery for hours.
  const src = readFileSync(fileURLToPath(new URL('../src/server.js', import.meta.url)), 'utf8');
  const start = src.indexOf('async function _finalizeRecoveredReportThroughCoordinator');
  assert.notEqual(start, -1, 'finalizer not found — was it renamed?');
  const body = src.slice(start, start + 2200);
  assert.ok(/agentReportFromRow\(freshRow\)/.test(body), 'must fall back to the report persisted on the row');
  assert.ok(!/if \(!freshRow\?\.id \|\| !report\) return false;/.test(body), 'the reasonless bare-false bail must be gone');
  assert.ok(/'no-report-on-decision-or-row'/.test(body), 'the failure must carry an actionable reason');
  assert.ok(/finalized: false/.test(body), 'the failure must be a shaped result, not a bare boolean');
});
