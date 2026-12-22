import assert from 'node:assert/strict';
import test from 'node:test';

import { parseCompletionReport } from '../src/completion-log.js';
import {
  normalizeCompletionReport,
  parseCompletionReportText,
} from '../src/completion-report-ingestion.js';
import { scanPtyCompletionReportTail } from '../src/pty-completion-report-scanner.js';
import { planCompletionReportPersistence } from '../src/queue.js';

function reportBlock({
  summary,
  files = 'src/real.js',
  commit = 'abcdef12',
  status = 'Shipped',
} = {}) {
  return `<completion_report>
STATUS: ${status}
SUMMARY: ${summary}
FILES: ${files}
COMMIT: ${commit}
NOTES: none
TOKENS: unknown
</completion_report>`;
}

test('normalizeCompletionReport is the canonical lowercase shape boundary', () => {
  const normalized = normalizeCompletionReport({
    found: true,
    trusted: true,
    partial: false,
    report: {
      STATUS: '  ✅ Shipped  ',
      SUMMARY: '  Résumé shipped.\r\nInternal line preserved.  ',
      FILES: ' src/a.js, src/b.js ',
      COMMIT: 'ABCDEF12',
      TESTS: '  node --test  ',
      NOTES: '  none  ',
    },
  });

  assert.deepEqual(normalized, {
    status: 'Shipped',
    summary: 'Résumé shipped.\nInternal line preserved.',
    commit: 'abcdef12',
    filesChanged: ['src/a.js', 'src/b.js'],
    tests: 'node --test',
    notes: 'none',
  });
  assert.deepEqual(Object.keys(normalized), ['status', 'summary', 'commit', 'filesChanged', 'tests', 'notes']);
});

test('fallback parser trims edges and preserves indented multiline SUMMARY content', () => {
  const parsed = parseCompletionReportText(`<completion_report>
STATUS: Shipped
SUMMARY: First line.
  Second useful line — café.
FILES: src/a.js
COMMIT: abcdef12
NOTES: none
</completion_report>`);

  assert.equal(parsed.summary, 'First line.\nSecond useful line — café.');
  assert.deepEqual(parsed.filesChanged, ['src/a.js']);
});

test('template rejection requires the exact shipped SUMMARY + FILES + COMMIT combination', () => {
  const exactTemplate = reportBlock({
    summary: 'Implement feature X and fix bug Y.',
    files: 'src/components/Button.jsx, src/utils/helpers.js',
    commit: '8a4b2c1d',
  });
  const parsed = parseCompletionReport(exactTemplate);
  assert.equal(parsed.templateLeak, true);
  assert.equal(parsed.trusted, false);
  assert.equal(normalizeCompletionReport({
    STATUS: 'Shipped',
    SUMMARY: 'Implement feature X and fix bug Y.',
    FILES: 'src/components/Button.jsx, src/utils/helpers.js',
    COMMIT: '8a4b2c1d',
  }), null);
});

for (const phrase of ['brief summary', 'summary here', 'feature x', 'bug y']) {
  test(`ordinary English phrase is valid report content: ${phrase}`, () => {
    const parsed = parseCompletionReport(reportBlock({ summary: `Implemented ${phrase} handling safely.` }));
    assert.equal(parsed.templateLeak, false);
    assert.equal(parsed.trusted, true);
    assert.equal(normalizeCompletionReport(parsed).summary, `Implemented ${phrase} handling safely.`);
  });
}

test('PTY scanning preserves valid Unicode and returns the canonical report shape', () => {
  const scan = scanPtyCompletionReportTail(`\x1b[32m${reportBlock({ summary: 'Résumé — 日本語 — naïve façade.' })}\x1b[0m`, {
    ansiRegex: /\x1b\[[0-9;]*m/g,
  });
  assert.equal(scan.shouldClose, true);
  assert.equal(scan.parsedReport.summary, 'Résumé — 日本語 — naïve façade.');
  assert.equal(scan.parsedReport.status, 'Shipped');
});

test('completion report persistence is fail-closed for empty and stale summaries', () => {
  const existing = {
    report_seen_at: '2026-07-20T04:00:00.000Z',
    report_summary: 'Stored agent testimony.',
    reported_commit_hash: 'abcdef12',
    report_status: 'Unchanged',
  };
  const missing = planCompletionReportPersistence(existing, { status: 'Shipped', commit: 'abcdef12' }, '2026-07-20T04:01:00.000Z');
  const empty = planCompletionReportPersistence(existing, { status: 'Shipped', summary: '   ', commit: 'abcdef12' }, '2026-07-20T04:01:00.000Z');
  const stale = planCompletionReportPersistence(existing, { status: 'Shipped', summary: 'Older text.', commit: 'abcdef12' }, '2026-07-20T03:59:59.000Z');
  const same = planCompletionReportPersistence(existing, { status: 'Shipped', summary: 'Validated replacement.', commit: 'abcdef12' }, '2026-07-20T04:00:00.000Z');

  assert.equal(missing.nextSummary, existing.report_summary);
  assert.equal(empty.nextSummary, existing.report_summary);
  assert.equal(stale.nextSummary, existing.report_summary);
  assert.equal(same.nextSummary, 'Validated replacement.');
  assert.equal(stale.nextStatus, 'Unchanged');
  assert.equal(same.nextStatus, 'Shipped');
});

