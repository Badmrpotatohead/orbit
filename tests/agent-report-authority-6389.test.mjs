import assert from 'node:assert/strict';
import test from 'node:test';

import { agentReportAuthority, resolveDisplayedOutcome } from '../src/displayed-outcome.js';

const COMMIT = 'f42fbb592484cad20a4225fc9415b99559dab578';

test('#6389 the agent reporting Shipped with a landed commit is shipped', () => {
  // The live failure: #6388's agent reported Shipped with notes and a commit,
  // the commit was on origin/master, and the card read PARTIAL because Orbit
  // could not confirm the remote.
  const a = agentReportAuthority({ row: { report_status: 'Shipped', integrated_commit_hash: COMMIT } });
  assert.equal(a.verdict, 'shipped');
  assert.equal(a.commit, COMMIT);
});

test('#6389 only the agent can say partial', () => {
  const a = agentReportAuthority({ row: { report_status: 'Partial', integrated_commit_hash: COMMIT } });
  assert.equal(a.verdict, 'partial');
  assert.match(a.reason, /agent reported partial/);
});

test('#6389 a shortfall needs no corroborating commit', () => {
  for (const status of ['Partial', 'Failed']) {
    const a = agentReportAuthority({ row: { report_status: status } });
    assert.equal(a.verdict, status.toLowerCase());
  }
});

test('#6389 Shipped without any commit falls through rather than asserting delivery', () => {
  assert.equal(agentReportAuthority({ row: { report_status: 'Shipped' } }), null);
});

test('#6389 no report at all yields no authority', () => {
  assert.equal(agentReportAuthority({ row: {} }), null);
  assert.equal(agentReportAuthority({ row: { report_status: '   ' } }), null);
});

test('#6389 an unrecognised report status does not decide', () => {
  assert.equal(agentReportAuthority({ row: { report_status: 'weird-new-thing', integrated_commit_hash: COMMIT } }), null);
});

test('#6389 any of the four commit fields counts as landed', () => {
  for (const field of ['integrated_commit_hash', 'commit_verified_hash', 'reported_commit_hash', 'run_commit_hash']) {
    const a = agentReportAuthority({ row: { report_status: 'Shipped', [field]: COMMIT } });
    assert.equal(a?.verdict, 'shipped', field);
  }
});

test('#6389 a malformed commit hash is not evidence of landing', () => {
  assert.equal(agentReportAuthority({ row: { report_status: 'Shipped', integrated_commit_hash: 'not-a-hash' } }), null);
});

test('#6389 REMOTE_STATUS_UNKNOWN can no longer demote an agent-reported ship', () => {
  // Orbit not knowing the remote state is not evidence the run failed.
  const outcome = resolveDisplayedOutcome({
    row: { id: 10622, report_status: 'Shipped', integrated_commit_hash: COMMIT, integration_push_state: 'integrated-awaiting-push' },
    terminalReason: JSON.stringify({ state: 'REMOTE_STATUS_UNKNOWN', headline: 'Remote status unavailable' }),
  });
  assert.equal(outcome.verdict, 'shipped');
  assert.equal(outcome.verdictSource, 'agent_report');
  assert.equal(outcome.authoritativeShipped, true);
});

test('#6389 an agent-reported Partial still reads partial', () => {
  const outcome = resolveDisplayedOutcome({
    row: { id: 10620, report_status: 'Partial', integrated_commit_hash: COMMIT, integration_push_state: 'integrated-awaiting-push' },
    terminalReason: JSON.stringify({ state: 'REMOTE_STATUS_UNKNOWN', headline: 'Remote status unavailable' }),
  });
  assert.equal(outcome.verdict, 'partial');
  assert.equal(outcome.verdictSource, 'agent_report');
});

// ── #6391 correction: report_status is downstream of the downgrade ──────────

const DOWNGRADED = JSON.stringify({
  state: 'REMOTE_STATUS_UNKNOWN',
  headline: 'Remote status unavailable — Shipped claim awaiting verification',
  evidence: { claimedVerdict: 'shipped', claimedSource: 'git_truth_reconciler' },
});

test('#6391 a downgraded Shipped claim outranks the rewritten report_status', () => {
  // The live shape of #6390/#6386/#6385/#1145: the reconciler concluded
  // shipped, queue.js:14663 forced partial for want of remote proof, and the
  // real conclusion survives only in evidence.claimedVerdict.
  const a = agentReportAuthority({
    row: { report_status: 'Partial', terminal_reason: DOWNGRADED, integrated_commit_hash: COMMIT },
  });
  assert.equal(a.verdict, 'shipped');
  assert.match(a.reason, /before publication was checked/);
});

test('#6391 an unchecked remote cannot make a delivered run partial', () => {
  const outcome = resolveDisplayedOutcome({
    row: { id: 10624, report_status: 'Partial', terminal_reason: DOWNGRADED, integrated_commit_hash: COMMIT },
    terminalReason: DOWNGRADED,
  });
  assert.equal(outcome.verdict, 'shipped');
  assert.notEqual(outcome.verdict, 'partial');
});

test('#6391 a genuine agent shortfall is still honoured over a shipped claim', () => {
  const claimedPartial = JSON.stringify({ state: 'X', evidence: { claimedVerdict: 'partial' } });
  const a = agentReportAuthority({ row: { report_status: 'Shipped', terminal_reason: claimedPartial, integrated_commit_hash: COMMIT } });
  assert.equal(a.verdict, 'partial');
});

test('#6391 a claim without any commit does not assert delivery', () => {
  assert.equal(agentReportAuthority({ row: { report_status: 'Partial', terminal_reason: DOWNGRADED } })?.verdict, 'partial');
});

test('#6391 rows with no preserved claim fall back to the reported status', () => {
  const a = agentReportAuthority({ row: { report_status: 'Shipped', integrated_commit_hash: COMMIT } });
  assert.equal(a.verdict, 'shipped');
  assert.match(a.reason, /agent reported shipped/);
});

test('#6391 malformed terminal_reason is ignored rather than throwing', () => {
  const a = agentReportAuthority({ row: { report_status: 'Shipped', terminal_reason: '{not json', integrated_commit_hash: COMMIT } });
  assert.equal(a.verdict, 'shipped');
});

test('#6468 older completion-log shipments stay shipped when remote verification times out', () => {
  // Historical rows store the agent summary in metadata and the original
  // completion-log conclusion as claimedTerminalState.  A later fetch timeout
  // may rewrite report_status to Partial, but it is not evidence that the
  // documented, locally committed work disappeared.
  const terminalReason = JSON.stringify({
    state: 'REMOTE_STATUS_UNKNOWN',
    headline: 'Committed locally — remote status unavailable',
    evidence: {
      commit: COMMIT,
      claimedTerminalState: 'SHIPPED',
    },
  });
  const row = {
    id: 4509,
    report_status: 'Partial',
    terminal_reason: terminalReason,
    metadata: JSON.stringify({ notes: 'Added the completed feature and focused regression coverage.' }),
  };

  const authority = agentReportAuthority({ row });
  assert.equal(authority?.verdict, 'shipped');
  assert.equal(authority?.commit, COMMIT);

  const outcome = resolveDisplayedOutcome({ row, terminalReason });
  assert.equal(outcome.verdict, 'shipped');
  assert.equal(outcome.displayStatus, 'completed');
  assert.equal(outcome.verdictSource, 'agent_report');
});
