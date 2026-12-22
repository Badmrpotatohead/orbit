import test from 'node:test';
import assert from 'node:assert/strict';

import { isTerminalReportStatus, normalizeTerminalStatusCandidate } from '../src/pty-two-signal.js';

// Every string below was taken from `[report-scan] template-rejection` lines in
// the live logs on 2026-08-18. Each carried a real terminal status that the
// exact-match test discarded, leaving the PTY open and the queue row running
// forever.
const OBSERVED_REJECTIONS = [
  ['Shipped[1C', 'orphaned cursor-forward payload'],
  ['Shipped[K', 'orphaned erase-in-line payload'],
  ['<Shipped,', 'leading angle bracket and trailing comma'],
  ["Shipped',", 'quote and comma from an echoed neighbour line'],
  ["Shipped',6", 'quote, comma and stray digit'],
];

test('accepts terminal statuses carrying terminal redraw debris', () => {
  for (const [raw, why] of OBSERVED_REJECTIONS) {
    assert.equal(isTerminalReportStatus(raw), true, `${why}: ${JSON.stringify(raw)}`);
  }
});

test('still accepts clean statuses and the checkmark form', () => {
  for (const status of ['Shipped', 'Completed', 'Unchanged', 'Partial', 'Failed', '✅ Shipped']) {
    assert.equal(isTerminalReportStatus(status), true, status);
  }
});

test('rejects an echoed template that offers several statuses', () => {
  // The prompt's own completion_report template is echoed into the same stream.
  // Latching on it would settle a run before it had done any work.
  for (const template of [
    'Shipped|Partial|Failed',
    'Shipped | Partial | Failed',
    '[Shipped|Completed|Unchanged|Partial|Failed]',
    'Shipped or Failed',
  ]) {
    assert.equal(isTerminalReportStatus(template), false, template);
  }
});

test('rejects empty and non-status fields', () => {
  // raw="" was the single most common rejection (4050 occurrences) and must
  // stay rejected — an absent status is not a completion.
  for (const value of ['', '   ', '[m', '8', undefined, null, '\\s\\S/i.test(scope))']) {
    assert.equal(isTerminalReportStatus(value), false, JSON.stringify(value));
  }
});

test('does not invent a status from an unrelated word', () => {
  for (const value of ['Shipping', 'unship', 'partially', 'failure']) {
    assert.equal(isTerminalReportStatus(value), false, value);
  }
});

test('normalizer exposes the cleaned token for diagnostics', () => {
  assert.equal(normalizeTerminalStatusCandidate('Shipped[1C'), 'shipped');
  assert.equal(normalizeTerminalStatusCandidate('<Partial,'), 'partial');
  assert.equal(normalizeTerminalStatusCandidate('✅ Shipped'), '✅ shipped');
  assert.equal(normalizeTerminalStatusCandidate('Shipped|Failed'), '');
});

// A dropped character (`Shippd`, 155 occurrences) is NOT accepted here. Fuzzy
// matching a status is how a run latches on garbage; that shape is fixed by
// reading the rendered screen instead of the raw byte stream.
test('does not fuzzy-match a corrupted token', () => {
  assert.equal(isTerminalReportStatus('Shippd'), false);
  assert.equal(isTerminalReportStatus("Shippd',"), false);
});
