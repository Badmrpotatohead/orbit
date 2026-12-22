// The dashboard lie (2026-08-21 batch autopsy, §3): the database was honest —
// stranded rows read partial/failed with integrated_commit_hash NULL — but the
// display layer inverted them. landedCommitFor() accepted
// commit_verified_hash / reported_commit_hash / run_commit_hash as "landed",
// and agentReportAuthority() (consulted BEFORE the canonical verdict block)
// turned "committed somewhere" + notes into a COMPLETED card. Five of six
// failed prompts in the 15-prompt batch displayed as ships this way.
//
// The corrected predicate: a hash proves landing only when (1) the integration
// transaction recorded it, (2) integration-named evidence recorded it, or
// (3) persisted canonical verdict evidence proves it reachable from the
// canonical ref. A bare commit hash proves existence, not delivery.
//
// The commit-only caveat is pinned here on purpose: tightening naively to
// integrated_commit_hash alone would invert the error for projects that never
// push upstream — their canonical verdict evidence (reachable=true under a
// commit-only policy) is the landing proof.
import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveDisplayedOutcome } from '../src/displayed-outcome.js';
import { buildCanonicalVerdictResult } from '../src/local-commit-verdict.js';

const RUN_HASH = 'a'.repeat(40);
const INTEGRATED_HASH = 'b'.repeat(40);

// The q10812 shape: the agent did the work, committed it on its run branch,
// documented it, and reported Shipped. Integration never ran. The database
// says failed; the card must not say COMPLETED.
function strandedRow(overrides = {}) {
  return {
    id: 10812,
    project: 'fixture',
    status: 'failed',
    verdict: 'failed',
    run_commit_hash: RUN_HASH,
    reported_commit_hash: RUN_HASH,
    report_status: 'Shipped',
    report_summary: 'Added the feature and committed it.',
    metadata: JSON.stringify({ notes: 'Added the feature and committed it.' }),
    integrated_commit_hash: null,
    ...overrides,
  };
}

test('a stranded commit with notes no longer renders as shipped (q10812 class)', () => {
  const outcome = resolveDisplayedOutcome({ row: strandedRow() });
  assert.notEqual(outcome.verdict, 'shipped', `got ${outcome.verdict}`);
  assert.notEqual(outcome.state, 'SHIPPED');
  assert.notEqual(outcome.displayStatus, 'completed');
});

test('(tier 1) an integration-recorded commit still ships', () => {
  const outcome = resolveDisplayedOutcome({
    row: strandedRow({ integrated_commit_hash: INTEGRATED_HASH }),
  });
  assert.equal(outcome.verdict, 'shipped');
});

test('(tier 2) integration-named evidence still proves landing', () => {
  const outcome = resolveDisplayedOutcome({
    row: strandedRow({
      terminal_reason: JSON.stringify({
        state: 'SHIPPED',
        evidence: { integrationCommit: INTEGRATED_HASH },
      }),
    }),
  });
  assert.equal(outcome.verdict, 'shipped');
});

test('(tier 3) a commit-only row with proven canonical reachability still ships', () => {
  const canonical = buildCanonicalVerdictResult({
    terminalState: 'SHIPPED',
    commitEvidence: { hash: RUN_HASH, attributed: true, reachable: true },
    publishEvidence: { policy: { mode: 'commit-only' } },
  });
  const outcome = resolveDisplayedOutcome({
    row: strandedRow({
      status: 'completed',
      verdict: 'shipped',
      terminal_reason: JSON.stringify({ state: 'SHIPPED', evidence: { canonicalVerdict: canonical } }),
    }),
  });
  assert.equal(outcome.verdict, 'shipped');
});

test('(guard) push-upstream with an integrated but unproven publication stays integrated_not_published', () => {
  const outcome = resolveDisplayedOutcome({
    row: strandedRow({
      integrated_commit_hash: INTEGRATED_HASH,
      gitPublish: { mode: 'push-upstream' },
    }),
  });
  assert.equal(outcome.verdict, 'integrated_not_published');
});

test('(guard) an unverified hash with canonical reachability UNKNOWN does not ship', () => {
  const canonical = buildCanonicalVerdictResult({
    terminalState: 'LOCAL_REACHABILITY_UNKNOWN',
    commitEvidence: { hash: RUN_HASH, attributed: true, reachable: 'unknown' },
  });
  const outcome = resolveDisplayedOutcome({
    row: strandedRow({
      terminal_reason: JSON.stringify({ state: 'LOCAL_REACHABILITY_UNKNOWN', evidence: { canonicalVerdict: canonical } }),
    }),
  });
  assert.notEqual(outcome.verdict, 'shipped');
});
