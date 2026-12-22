// Run: node --test --test-force-exit tests/commitless-contract-grades-completed.test.mjs
//
// A prompt whose contract declares `expected_outcome: none` produces no commit
// BY DESIGN. Two such rows finished cleanly on 2026-08-25 (q10964, q10965) and
// were graded PARTIAL, with a terminal reason that stated the contradiction
// outright:
//
//   state:    PARTIAL
//   headline: "No commit was required by this prompt's contract
//              (expected_outcome: none)"
//   evidence: { noCommitRequired: true, observedVerdict: 'partial' }
//
// The row said the commit was not required and then graded the run amber for
// not producing it. Amber means "fell short of the contract"; these runs met
// theirs exactly.
//
// FOUR gates had to agree before a satisfied commitless contract could settle
// green, and each one is pinned below:
//   1. the grade itself (isSatisfiedCommitlessContract, consumed by server.js);
//   2. run-truth `integrated: 'no'` -> failed (WORK_NOT_INTEGRATED);
//   3. running + automatic writer + shipped + no commit -> failed;
//   4. canWriteCompletedStatus refusing a commitless shipped row.
// Gates 2-4 live in applyCanonicalVerdict and are pinned by the queue-level
// suite, tests/commitless-contract-settles-completed-queue.test.mjs.
//
// The boundary matters more than the fix: 'none' is the ONLY thing excused here
// beyond 'read-only'. A commit / file_write / db_change / deploy contract DOES
// expect an artifact this code cannot see, and must still fail without one.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  attributeAtProcessExit,
  expectedOutcomeSourceOf,
  isCommitlessContractSettlement,
  isDeclaredCommitlessContract,
  isSatisfiedCommitlessContract,
} from '../src/exit-attribution.js';

// The exact shape of q10964 as recorded in ~/.orbit/queue.db: an explicitly
// declared commitless contract, exit 0, no commit anywhere, and NO durable
// completion report ingested onto the row before exit (report_seen_at IS NULL).
// That missing report is what the old grade required and this run never had.
function liveRow(overrides = {}) {
  return {
    id: 10964,
    expected_outcome: 'none',
    metadata: JSON.stringify({ expectedOutcomeSource: 'explicit' }),
    started_at: '2026-08-25 17:32:45',
    report_seen_at: null,
    commit_verified_hash: null,
    reported_commit_hash: null,
    ...overrides,
  };
}

function liveGrade(overrides = {}) {
  return {
    row: liveRow(),
    terminalSuccess: true,
    failureReason: null,
    durableReportStatus: null,
    hasCommit: false,
    ...overrides,
  };
}

test('q10964 shape: a satisfied commitless contract grades green', () => {
  assert.equal(isSatisfiedCommitlessContract(liveGrade()), true);
});

test('the grade no longer requires a durable completion report on the row', () => {
  // This is the whole defect. `_terminalSuccess` in server.js already means
  // exit 0, no signal, and EITHER a completed final status OR a durable report,
  // so demanding the report a second time only excluded runs that took the
  // first route -- which is how q10964/q10965 ended up amber.
  assert.equal(isSatisfiedCommitlessContract(liveGrade({ durableReportStatus: null })), true);
  assert.equal(isSatisfiedCommitlessContract(liveGrade({ durableReportStatus: 'completed' })), true);
});

test("an agent's own Partial or Failed report is never overruled by the contract shape", () => {
  // Honouring a commitless contract must not mean assuming success. If the
  // agent durably reported that its own work fell short, that report wins.
  for (const reported of ['partial', 'failed', 'Partial', 'FAILED']) {
    assert.equal(
      isSatisfiedCommitlessContract(liveGrade({ durableReportStatus: reported })),
      false,
      `a durable ${reported} report keeps its own grade`,
    );
  }
});

test('every disqualifier is a real signal, not merely an absent one', () => {
  assert.equal(
    isSatisfiedCommitlessContract(liveGrade({ terminalSuccess: false })), false,
    'a non-zero exit or a signal is not a satisfied contract',
  );
  assert.equal(
    isSatisfiedCommitlessContract(liveGrade({ failureReason: 'max-runtime exceeded' })), false,
    'a tripped failure condition leaves a reason, and that reason wins',
  );
  assert.equal(
    isSatisfiedCommitlessContract(liveGrade({ hasCommit: true })), false,
    'a commit exists after all, so the ordinary commit-bearing grade applies',
  );
});

test('only an EXPLICIT declaration is excused; an inferred one is not', () => {
  // The queue infers `expected_outcome` from prompt text for un-annotated
  // prompts. An inferred 'none' must never excuse a prompt that was really
  // expected to commit, so the metadata source is part of the contract.
  for (const source of ['inferred', '', null]) {
    const row = liveRow({ metadata: JSON.stringify({ expectedOutcomeSource: source }) });
    assert.equal(isDeclaredCommitlessContract(row), false, `source '${source}' is not a declaration`);
    assert.equal(isSatisfiedCommitlessContract(liveGrade({ row })), false);
  }
  assert.equal(isDeclaredCommitlessContract(liveRow()), true);
});

test('contracts that expect an artifact are untouched by this change', () => {
  // These four DO promise something -- a commit, a file, a row, a deploy -- and
  // nothing in this path can see whether it was produced. Grading them green
  // for a clean exit would be a claim, not an observation.
  for (const outcome of ['commit', 'file_write', 'db_change', 'deploy']) {
    const row = liveRow({ expected_outcome: outcome });
    assert.equal(isDeclaredCommitlessContract(row), false, `${outcome} is not commitless`);
    assert.equal(
      isSatisfiedCommitlessContract(liveGrade({ row })), false,
      `${outcome} must not grade green merely for exiting cleanly`,
    );
  }
});

test('an undeclared outcome defaults to commit, so nothing becomes green by accident', () => {
  const row = liveRow({ expected_outcome: null });
  assert.equal(isDeclaredCommitlessContract(row), false);
  assert.equal(isSatisfiedCommitlessContract(liveGrade({ row })), false);
  assert.equal(isSatisfiedCommitlessContract({}), false, 'a bare call grades nothing');
});

test('expectedOutcomeSourceOf reads both key spellings and survives junk metadata', () => {
  assert.equal(expectedOutcomeSourceOf({ metadata: '{"expectedOutcomeSource":"explicit"}' }), 'explicit');
  assert.equal(expectedOutcomeSourceOf({ metadata: '{"expected_outcome_source":"EXPLICIT"}' }), 'explicit');
  assert.equal(expectedOutcomeSourceOf({ metadata: { expectedOutcomeSource: ' Explicit ' } }), 'explicit');
  assert.equal(expectedOutcomeSourceOf({ metadata: 'not json at all' }), null);
  assert.equal(expectedOutcomeSourceOf({ metadata: null }), null);
  assert.equal(expectedOutcomeSourceOf(null), null);
});

// ---------------------------------------------------------------------------
// isCommitlessContractSettlement is the key the three settlement gates in
// applyCanonicalVerdict check. It is deliberately narrower than "this row has a
// commitless contract": it also demands the `noCommitRequired` flag that ONLY
// attributeAtProcessExit stamps, and only after reading the contract. Without
// that, any writer could settle any commitless row green by claiming 'shipped'.
// ---------------------------------------------------------------------------

test('the settlement key requires evidence the contract was actually read', () => {
  const excused = attributeAtProcessExit({ expectedOutcome: 'none', observedVerdict: 'shipped' });
  assert.equal(excused.terminalReason.evidence.noCommitRequired, true);
  assert.equal(isCommitlessContractSettlement(liveRow(), excused.terminalReason), true);
  assert.equal(
    isCommitlessContractSettlement(liveRow(), JSON.stringify(excused.terminalReason)), true,
    'the reason arrives as stored JSON on some paths',
  );
});

test('a shipped claim WITHOUT the process-exit excusal is not a settlement key', () => {
  for (const reason of [
    null,
    'not json',
    { state: 'SHIPPED', headline: 'Shipped', evidence: {} },
    { state: 'SHIPPED', evidence: { noCommitRequired: false } },
    { state: 'SHIPPED', evidence: { noCommitRequired: 'true' } },
  ]) {
    assert.equal(
      isCommitlessContractSettlement(liveRow(), reason), false,
      'only attributeAtProcessExit can mint this exemption',
    );
  }
});

test('an attributable commit still wins outright, so the exemption never applies to it', () => {
  const withCommit = attributeAtProcessExit({
    attributedCommit: 'fe0b17aa2ebb513555c02880cf5fb6854563f296',
    expectedOutcome: 'none',
    observedVerdict: 'shipped',
  });
  assert.equal(isCommitlessContractSettlement(liveRow(), withCommit.terminalReason), false);
});

test('the excused verdict is SHIPPED, and the headline no longer contradicts it', () => {
  // The defect was readable in one line: state PARTIAL under a headline saying
  // no commit was required. Pin that the two now agree.
  const excused = attributeAtProcessExit({ expectedOutcome: 'none', observedVerdict: 'shipped' });
  assert.equal(excused.verdict, 'shipped');
  assert.equal(excused.terminalReason.state, 'SHIPPED');
  assert.match(excused.terminalReason.headline, /No commit was required/);
  assert.equal(excused.terminalReason.evidence.observedVerdict, 'shipped');
});
