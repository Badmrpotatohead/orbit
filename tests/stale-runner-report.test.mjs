// The one-shot runner report is the string every pipeline and completions card renders.
// When it is written before the commit is attributed it claims no artifact, and
// server.js has a repair that rewrites it once a commit exists — but the repair's
// pattern could not match a real report, so cards kept showing
// "Files changed: (none). Commit: none." for runs that had demonstrably shipped.
//
// Observed on BLC 2026-07-26:
//   #1029  8fbb59e — 8 files, +490/-60  (api/teacher.js, www/app.js, tests, QA script)
//   #1027  6f01908 — 3 files
// Both archive entries carried the full file list and real prose the whole time.
//
// Two independent reasons the old pattern failed:
//   1. `Status:\s*(?:partial|failed)` cannot cross the status ICON that runners emit,
//      so "Status: ❌ Failed" failed at the first character after the colon.
//   2. Only partial|failed were listed, so a runner reporting success before the commit
//      was known — "Status: ✅ Shipped … Commit: none." — was never considered stale.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { isStaleRunnerReport } from '../src/stale-runner-report.js';

describe('stale runner reports — the live BLC rows', () => {
  test('#1029: shipped 8 files, report claimed none', () => {
    assert.equal(isStaleRunnerReport('Status: ✅ Shipped. Files changed: (none). Commit: none.'), true);
  });

  test('#1027: card said Failed while the verdict and commit said shipped', () => {
    assert.equal(isStaleRunnerReport('Status: ❌ Failed. Files changed: (none). Commit: none.'), true);
  });

  test('the emoji is what broke it — same text without the icon always matched', () => {
    assert.equal(isStaleRunnerReport('Status: Failed. Files changed: (none). Commit: none.'), true);
    assert.equal(isStaleRunnerReport('Status: ❌ Failed. Files changed: (none). Commit: none.'), true);
  });

  test('every status icon runners emit is handled', () => {
    for (const icon of ['✅', '❌', '⚠️', '⏭', '🚫', '']) {
      const text = `Status: ${icon} Shipped. Files changed: (none). Commit: none.`;
      assert.equal(isStaleRunnerReport(text), true, `icon ${JSON.stringify(icon)} must not defeat the match`);
    }
  });

  test('shipped/completed/done are covered, not just partial/failed', () => {
    for (const word of ['partial', 'failed', 'shipped', 'completed', 'done']) {
      assert.equal(
        isStaleRunnerReport(`Status: ${word}. Files changed: (none). Commit: none.`), true,
        `${word} with no commit is still a report that contradicts a real commit`,
      );
    }
  });

  test('bare "none" is treated the same as "(none)"', () => {
    assert.equal(isStaleRunnerReport('Status: ✅ Shipped. Files changed: none. Commit: none.'), true);
    assert.equal(isStaleRunnerReport('Status: ✅ Shipped. Files changed: (none). Commit: (none).'), true);
  });
});

describe('what must never be rewritten', () => {
  test('a report that already names its files and commit', () => {
    assert.equal(
      isStaleRunnerReport('Status: ✅ Shipped. Files changed: api/teacher.js, www/app.js. Commit: 8fbb59e.'),
      false,
    );
  });

  test('a genuine partial that recorded real work', () => {
    assert.equal(isStaleRunnerReport('Status: ⚠️ Partial. Files changed: www/app.js. Commit: abc1234.'), false);
  });

  test('a report with files listed but no commit is still stale — the commit is the claim', () => {
    // The caller only acts when a canonical commit exists, so rewriting here is correct.
    assert.equal(isStaleRunnerReport('Status: ✅ Shipped. Files changed: www/app.js. Commit: none.'), true);
  });

  test('unrelated prose is left alone', () => {
    assert.equal(isStaleRunnerReport('Deterministic note: Shipped d0a0691e. Updated scripts/qa/x.mjs'), false);
    assert.equal(isStaleRunnerReport('[Agent did not produce a structured completion report]'), false);
    assert.equal(
      isStaleRunnerReport("Production showed Ariel was already visible but excluded because her active role was Student."),
      false,
    );
  });

  test('empty and non-string input', () => {
    for (const value of ['', null, undefined, 0, {}, []]) {
      assert.equal(isStaleRunnerReport(value), false, `${JSON.stringify(value)} must not be treated as a stale report`);
    }
  });
});

describe('matching is repeatable', () => {
  test('the same input gives the same answer every time', () => {
    const text = 'Status: ✅ Shipped. Files changed: (none). Commit: none.';
    for (let i = 0; i < 5; i += 1) {
      assert.equal(isStaleRunnerReport(text), true, `call ${i + 1} must agree — no lastIndex leakage`);
    }
  });

  test('a multi-line report still matches', () => {
    assert.equal(isStaleRunnerReport('Some preamble\nStatus: ✅ Shipped\nFiles changed: (none)\nCommit: none'), true);
  });
});
