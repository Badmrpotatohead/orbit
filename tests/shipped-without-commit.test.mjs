// A "shipped" completion-log entry with no commit is a claim with no evidence behind it.
//
// Real shape, BLC #1026 on 2026-07-25. A deep-review prompt spawned by #1024's
// auto-triage wrote its own completion row:
//   | #1026 | ✅ | — Deep review evidence-incomplete row q36 | none | 2026-07-26T02:26:07.816Z |
// at 02:26:07. The process never registered a session; phantom-slot reconcile ruled it
// FAILED at 02:31:17 with evidence "no-git-verified-commit". The queue said failed and
// the log said shipped, and the log row stayed authoritative — so any later resolution
// reading completionLogEntryId would have resurrected the false verdict.
//
// Refusing authority is not a guess about the outcome. It defers to git truth, which is
// the only thing that can say whether work landed.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  verdictFromCompletionLogStatus,
  verdictFromAgentReport,
  resolveCompletionVerdictAuthority,
} from '../src/completion-verdict-authority.js';
import { buildReportIngestion } from '../src/completion-report-ingestion.js';

describe('shipped without a commit', () => {
  test('the exact #1026 row does not mint an authoritative SHIPPED', () => {
    // completion-log.js normalizes the bare "✅" column to "✅ Shipped" (line 185/420)
    // before a verdict is derived, so that is the shape this function actually sees.
    const verdict = verdictFromCompletionLogStatus('✅ Shipped', {
      number: '1026',
      commit: 'none',
      sourceTimestamp: '2026-07-26T02:26:07.816Z',
    });
    assert.equal(verdict.authoritative, false);
    assert.equal(verdict.reason, 'shipped-without-commit');
  });

  for (const commit of ['none', 'null', 'n/a', 'pending', '', '   ']) {
    test(`commit ${JSON.stringify(commit)} is treated as no evidence`, () => {
      const verdict = verdictFromCompletionLogStatus('Shipped', { number: '1', commit });
      assert.equal(verdict.authoritative, false, `commit ${JSON.stringify(commit)} must not be authoritative`);
      assert.equal(verdict.reason, 'shipped-without-commit');
    });
  }

  test('a missing commit field entirely is also refused', () => {
    const verdict = verdictFromCompletionLogStatus('✅ Shipped', { number: '2' });
    assert.equal(verdict.authoritative, false);
  });

  test('every shipped synonym is covered, not just the emoji', () => {
    for (const status of ['shipped', 'completed', 'done', 'success', 'successful', '✅ Shipped']) {
      const verdict = verdictFromCompletionLogStatus(status, { number: '3', commit: 'none' });
      assert.equal(verdict.authoritative, false, `${status} with no commit must be refused`);
    }
  });
});

describe('what must keep working', () => {
  test('an exact row-bound Unchanged report authorizes a declared no-commit completion', () => {
    const verdict = resolveCompletionVerdictAuthority({
      row: {
        id: 42,
        prompt_number: '9',
        authoritative_prompt_number: '9',
        expected_outcome: 'none',
        metadata: JSON.stringify({ expectedOutcomeSource: 'explicit' }),
        report_seen_at: 'captured',
        report_status: 'Unchanged',
      },
      entries: [{
        number: '9',
        queueRowId: 42,
        status: '✅ Shipped',
        commit: 'none',
      }],
    });
    assert.equal(verdict.authoritative, true);
    assert.equal(verdict.status, 'completed');
    assert.equal(verdict.terminalReason.state, 'ALREADY_DONE');
  });

  test('an inferred no-commit label cannot self-authorize commitlessness', () => {
    const verdict = resolveCompletionVerdictAuthority({
      row: {
        id: 44,
        prompt_number: '11',
        authoritative_prompt_number: '11',
        expected_outcome: 'none',
        metadata: JSON.stringify({ expectedOutcomeSource: 'inferred' }),
        report_seen_at: 'captured',
        report_status: 'Unchanged',
      },
      entries: [{
        number: '11',
        queueRowId: 44,
        status: '✅ Shipped',
        commit: 'none',
      }],
    });
    assert.equal(verdict.authoritative, false);
    assert.equal(verdict.reason, 'shipped-without-commit');
  });

  test('the same row-bound no-commit evidence is refused when a commit was expected', () => {
    const verdict = resolveCompletionVerdictAuthority({
      row: {
        id: 43,
        prompt_number: '10',
        authoritative_prompt_number: '10',
        expected_outcome: 'commit',
        report_seen_at: 'captured',
        report_status: 'Unchanged',
      },
      entries: [{
        number: '10',
        queueRowId: 43,
        status: '✅ Shipped',
        commit: 'none',
      }],
    });
    assert.equal(verdict.authoritative, false);
    assert.equal(verdict.reason, 'shipped-without-commit');
  });

  test('a real shipped row with a commit is still authoritative — #1025', () => {
    const verdict = verdictFromCompletionLogStatus('✅ Shipped', {
      number: '1025',
      commit: 'b8ab701254ea6d0af3d7bab17a290dfda61f0fa6',
    });
    assert.equal(verdict.authoritative, true);
    assert.equal(verdict.status, 'completed');
    assert.equal(verdict.terminalReason?.state ?? verdict.state, 'SHIPPED');
  });

  test('"no changes" still resolves without a commit — that branch is untouched', () => {
    // A genuinely commitless success, handled by ALREADY_DONE earlier in the function.
    const verdict = verdictFromCompletionLogStatus('✅ No changes needed', { number: '4' });
    assert.equal(verdict.authoritative, true);
    assert.equal(verdict.status, 'completed');
  });

  test('cancelled still resolves without a commit', () => {
    const verdict = verdictFromCompletionLogStatus('Cancelled', { number: '5' });
    assert.equal(verdict.authoritative, true);
    assert.equal(verdict.status, 'cancelled');
  });

  test('failed still resolves without a commit — a failure needs no evidence of work', () => {
    const verdict = verdictFromCompletionLogStatus('Failed', { number: '6' });
    assert.equal(verdict.authoritative, true);
    assert.equal(verdict.status, 'failed');
  });

  test('partial still resolves without a commit', () => {
    const verdict = verdictFromCompletionLogStatus('Partial', { number: '7' });
    assert.equal(verdict.authoritative, true);
    assert.equal(verdict.status, 'partial');
  });
});

describe('the agent-report path closes at the source', () => {
  test('an expected_outcome none report is usable without entering classification', () => {
    const report = { status: 'Shipped', commit: 'none', summary: 'No repository changes were made.' };
    assert.equal(buildReportIngestion({ report, expectedOutcome: 'none' }).ingested, true);
    ['commit', 'file_write', 'db_change', 'deploy'].forEach(expectedOutcome =>
      assert.equal(buildReportIngestion({ report, expectedOutcome }).ingested, false, expectedOutcome));
  });

  test('an agent self-reporting shipped with no commit is not authoritative', () => {
    const verdict = verdictFromAgentReport({ status: 'shipped', commit: 'none', summary: 'Deep review' });
    assert.equal(verdict.authoritative, false);
    assert.equal(verdict.reason, 'unmappable-report-status');
  });

  test('an agent report carrying a real commit still is', () => {
    const verdict = verdictFromAgentReport({
      status: 'shipped',
      commit: '65c419ca7fa0c0d73a385275d42ff7264028631b',
    });
    assert.equal(verdict.authoritative, true);
    assert.equal(verdict.status, 'completed');
  });
});
