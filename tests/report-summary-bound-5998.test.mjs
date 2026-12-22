import assert from 'node:assert/strict';
import test from 'node:test';

import { MAX_REPORT_FIELD_CHARS, normalizeCompletionReport } from '../src/completion-report-ingestion.js';

const summaryOf = text => normalizeCompletionReport({ status: 'Shipped', summary: text })?.summary ?? null;

const BLOCK = [
  'Built a two-pass script that reads the drill mapping at runtime rather than from the prompt.',
  'It resolves to exactly 19 files across 14 drills and never overwrites an existing key.',
  'Did not execute against real media, which lives only on the Windows machine.',
].join('\n');

// The ingest UPDATE, setReportSummaryIfEmpty, the coordinator write and the
// canonical-completion write once stored whatever the agent emitted. blc #1130
// landed 18,428 characters in report_summary and every line rendered in its
// pipeline card.
// Deliberately non-repeating: dedup runs first, so a repeated fixture would
// collapse below the bound and never exercise the clamp at all.
const LONG_UNIQUE = Array.from(
  { length: 400 },
  (_, i) => `Step ${i}: resolved drill ${i * 7 % 131} and uploaded clip ${i * 13 % 197} to its new key.`,
).join('\n');

test('a long report is bounded no matter which writer stores it', () => {
  const summary = summaryOf(LONG_UNIQUE);

  assert.ok(LONG_UNIQUE.length > 10000, 'fixture must exceed the bound');
  assert.ok(summary.length <= MAX_REPORT_FIELD_CHARS + 1, `expected <= ${MAX_REPORT_FIELD_CHARS + 1}, got ${summary.length}`);
  assert.match(summary, /…$/);
});

test('dedup runs before the clamp, so a redrawn report keeps its whole single copy', () => {
  const summary = summaryOf([BLOCK, BLOCK, BLOCK].join('\n'));

  assert.equal(summary, BLOCK);
  assert.doesNotMatch(summary, /…$/, 'collapsing a redraw should not also truncate it');
});

// PTY capture reads a scrollback that may have been redrawn, so one extraction
// can contain the same report several times over — #1130 carried its three times.
test('a redrawn capture is collapsed to a single copy', () => {
  assert.equal(summaryOf([BLOCK, BLOCK, BLOCK].join('\n')), BLOCK);
});

test('dedup is conservative enough not to eat ordinary prose', () => {
  assert.equal(summaryOf(BLOCK), BLOCK, 'a single report is untouched');
  assert.equal(summaryOf('Fixed it.'), 'Fixed it.', 'a short report is untouched');

  // A short repeating cycle re-matches the probe part-way through a pattern.
  // Requiring the repeat to begin a line is what stops it being cut mid-stream.
  const cycle = 'ABCDEFGHIJ'.repeat(60);
  assert.equal(summaryOf(cycle), cycle);
});

test('notes are bounded on the same terms as the summary', () => {
  const report = normalizeCompletionReport({ status: 'Shipped', notes: LONG_UNIQUE });

  assert.ok(report.notes.length <= MAX_REPORT_FIELD_CHARS + 1);
});

test('bounding does not disturb the rest of the report', () => {
  const report = normalizeCompletionReport({
    status: 'Shipped',
    commit: 'ABCDEF1234567890abcdef1234567890abcdef12',
    summary: BLOCK,
  });

  assert.equal(report.status, 'Shipped');
  assert.equal(report.commit, 'abcdef1234567890abcdef1234567890abcdef12');
  assert.equal(report.summary, BLOCK);
});
